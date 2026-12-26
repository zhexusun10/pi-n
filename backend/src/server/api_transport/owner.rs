//! Each registry owns a fresh, non-transferable HTTP epoch. A dropped guard
//! cannot make a dispatched write repeatable, even after memory eviction.
use super::*;
use std::{
    path::PathBuf,
    sync::{Arc, Mutex, MutexGuard, RwLock, Weak},
};

pub(in crate::server) struct ReceiptOwner {
    root: PathBuf,
    epoch: String,
    cache: Mutex<Receipts>,
    // Serialize deletion with the journal + cache publication, never with a
    // whole command. No publisher or lookup takes a Runtime lock under this gate.
    publication: RwLock<()>,
}

pub(in crate::server) enum Begin {
    New(ReceiptGuard),
    Reply(u16, Value),
}

pub(in crate::server) struct ReceiptGuard {
    // An abandoned producer cannot extend the registry lifetime or reopen its
    // database after the last service has gone away.
    owner: Weak<ReceiptOwner>,
    token: String,
    finished: bool,
}

impl ReceiptOwner {
    pub(in crate::server) fn new(root: PathBuf) -> Arc<Self> {
        Arc::new(Self {
            root,
            epoch: Uuid::new_v4().to_string(),
            cache: Mutex::default(),
            publication: RwLock::default(),
        })
    }

    pub(in crate::server) fn epoch(&self) -> &str {
        &self.epoch
    }

    fn cache(&self) -> MutexGuard<'_, Receipts> {
        self.cache.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(in crate::server) fn begin(
        self: &Arc<Self>,
        token: &str,
        command: &crate::server::commands::Command,
        body: &Value,
        port: u16,
        request_id: &str,
    ) -> Begin {
        let now = now_ms();
        let Some((_, created)) = parse_token(token).filter(|(epoch, time)| {
            *epoch == self.epoch
                && *time <= now.saturating_add(60_000)
                && now.saturating_sub(*time) < RETENTION_MS
        }) else {
            let (status, body) = error(ErrorCode::OperationOutcomeUnknown, "Operation belongs to a restarted backend or has expired; inspect current state before retrying", request_id);
            return Begin::Reply(status, body);
        };
        let mut hash = Sha1::new();
        hash.update(port.to_be_bytes());
        hash.update(command.name.as_bytes());
        hash.update([0]);
        hash.update(serde_json::to_vec(body).unwrap_or_default());
        let fingerprint = hash.try_finalize();
        if fingerprint.has_collision() {
            let (status, body) = error(
                ErrorCode::InvalidRequest,
                "Invalid operation fingerprint",
                request_id,
            );
            return Begin::Reply(status, body);
        }
        let fingerprint = fingerprint.hash();

        let _publication = self.publication.read().unwrap_or_else(|e| e.into_inner());
        let mut receipts = self.cache();
        if let Err((status, body)) = receipts.reserve(token, &fingerprint, created, now, request_id)
        {
            return Begin::Reply(status, body);
        }
        let receipt = receipts.entries.get_mut(token).expect("reserved receipt");
        receipt.run = body["runId"]
            .as_str()
            .or_else(|| body["revisionRunId"].as_str())
            .filter(|id| !id.is_empty() && id.len() <= 128)
            .map(str::to_owned);
        receipt.policy = command.receipt;
        Begin::New(ReceiptGuard {
            owner: Arc::downgrade(self),
            token: token.into(),
            finished: false,
        })
    }

    pub(in crate::server) fn status(&self, token: &str) -> Value {
        let _publication = self.publication.read().unwrap_or_else(|e| e.into_inner());
        let now = now_ms();
        if parse_token(token).is_some_and(|(epoch, _)| epoch != self.epoch) {
            if let Some(status) = journal::lookup(&self.root, token, now) {
                return status;
            }
        }
        operation_status_at(&self.cache(), token, now)
    }

    /// Retire responses only on successful deletion. Keep their fingerprints
    /// so that no duplicate can be admitted again in the same epoch.
    pub(in crate::server) fn forget_runs(
        &self,
        runs: Option<&[String]>,
        delete: impl FnOnce() -> Result<(), String>,
    ) -> Result<(), String> {
        let _publication = self.publication.write().unwrap_or_else(|e| e.into_inner());
        delete()?;
        let mut receipts = self.cache();
        let runs = runs.map(|ids| ids.iter().collect::<std::collections::HashSet<_>>());
        let mut released = 0;
        for receipt in receipts.entries.values_mut() {
            // A cleanup command must be able to publish its own acknowledgement.
            if receipt.policy == ReceiptPolicy::Cleanup
                && matches!(receipt.state, ReceiptState::Pending(_))
            {
                continue;
            }
            if let Some(ids) = &runs {
                if !receipt.run.as_ref().is_some_and(|id| ids.contains(id)) {
                    continue;
                }
            }
            released += std::mem::take(&mut receipt.cached_bytes);
            receipt.state = ReceiptState::Unknown;
        }
        receipts.result_bytes -= released;
        Ok(())
    }
}

impl ReceiptGuard {
    // Publish only an admitted identity (never a provisional request field).
    // A connection lost before run_started can then follow the same live log.
    pub(in crate::server) fn planner_started(&mut self, run_id: &str, planning_id: &str) {
        let Some(owner) = self.owner.upgrade() else {
            return;
        };
        let _publication = owner.publication.read().unwrap_or_else(|e| e.into_inner());
        // Keep the provisional IDs out of status while SQLite checks for a
        // tombstone. The guard is exclusive and deletion waits for publication.
        if !matches!(
            owner
                .cache()
                .entries
                .get(&self.token)
                .map(|entry| &entry.state),
            Some(ReceiptState::Pending(None))
        ) {
            return;
        }
        if !journal::admit(&owner.root, &self.token, run_id, planning_id) {
            self.invalidate(&owner);
            return;
        }
        let mut receipts = owner.cache();
        if let Some(receipt) = receipts.entries.get_mut(&self.token) {
            receipt.run = Some(run_id.to_owned());
            receipt.state =
                ReceiptState::Pending(Some((run_id.to_owned(), planning_id.to_owned())));
        }
    }

    /// Routing failed before dispatch. Keep the fingerprint, but allow one
    /// later, identical request to claim this token again.
    pub(in crate::server) fn not_dispatched(mut self) {
        let Some(owner) = self.owner.upgrade() else {
            return;
        };
        if let Some(receipt) = owner.cache().entries.get_mut(&self.token) {
            if matches!(receipt.state, ReceiptState::Pending(None)) {
                receipt.state = ReceiptState::NotDispatched;
            }
        }
        self.finished = true;
    }

    pub(in crate::server) fn finish(self, status: u16, body: &Value) {
        let bytes = body.to_string().len();
        self.finish_with_size(status, body, bytes);
    }

    pub(in crate::server) fn finish_with_size(mut self, status: u16, body: &Value, bytes: usize) {
        let Some(owner) = self.owner.upgrade() else {
            return;
        };
        let mut outcome = compact_outcome(status, body);
        let mut bound_error = None;
        let _publication = owner.publication.read().unwrap_or_else(|e| e.into_inner());
        let (policy, target) = {
            let mut receipts = owner.cache();
            let Some(receipt) = receipts.entries.get_mut(&self.token) else {
                return;
            };
            let ReceiptState::Pending(attempt) = &receipt.state else {
                return;
            };
            if let Some((run, planning)) = attempt {
                // A failed response projection may have lost both IDs.
                outcome.run_id = Some(run.clone());
                outcome.planning_id = Some(planning.clone());
                if status >= 400 && body["summary"].is_null() {
                    let mut error = body.clone();
                    error["runId"] = json!(run);
                    error["planningId"] = json!(planning);
                    bound_error = Some(error);
                }
            }
            if let Some(id) = &outcome.run_id {
                receipt.run = Some(id.clone());
            }
            // Failure responses often omit the Run. Keep the request target
            // as an erasure key only, never as a claimed execution identity.
            let target = if receipt.policy == ReceiptPolicy::Cleanup {
                None
            } else {
                receipt.run.clone()
            };
            (receipt.policy, target)
        };
        if policy != ReceiptPolicy::MemoryOnly
            && !journal::finish(&owner.root, &self.token, &outcome, target.as_deref())
        {
            return;
        }
        let (body, bytes) = bound_error
            .as_ref()
            .map_or((body, bytes), |v| (v, v.to_string().len()));
        owner
            .cache()
            .finish_with_outcome(&self.token, outcome, body, bytes, now_ms());
        self.finished = true;
    }

    fn invalidate(&self, owner: &ReceiptOwner) {
        if let Some(receipt) = owner.cache().entries.get_mut(&self.token) {
            if matches!(receipt.state, ReceiptState::Pending(_)) {
                receipt.state = ReceiptState::Unknown;
            }
        }
    }
}

impl Drop for ReceiptGuard {
    fn drop(&mut self) {
        if !self.finished {
            if let Some(owner) = self.owner.upgrade() {
                self.invalidate(&owner);
            }
        }
    }
}
