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
    command: &'static str,
    projection: Option<OperationProjection>,
    progress: Progress,
}

enum Progress {
    Reserved,
    Dispatched,
    Committed(OperationOutcome),
    Released,
}

enum CommitEvidence {
    Finished(OperationOutcome),
    Planning { run: String, planning: String },
}

// Runs under the publication gate on return, error or unwind. Do not
// infer COMMIT from the projection callback returning successfully.
struct CommitHandoff<'a> {
    owner: &'a ReceiptOwner,
    guard: &'a mut ReceiptGuard,
    receipt: crate::store::CommandReceipt,
    evidence: CommitEvidence,
}

impl Drop for CommitHandoff<'_> {
    fn drop(&mut self) {
        if !self.receipt.committed.get() {
            return;
        }
        match &self.evidence {
            CommitEvidence::Planning { run, planning } => {
                self.guard.publish_planner(self.owner, run, planning);
                return;
            }
            CommitEvidence::Finished(outcome) => {
                self.guard.progress = Progress::Committed(outcome.clone());
            }
        }
        // Bind a newly created Run (or transfer a fork to its child) only
        // after COMMIT. Startup reclaims provisional cleanup owners and
        // must not erase a rolled-back creation's redacted failure.
        if let Some(entry) = self.owner.cache().entries.get_mut(&self.guard.token) {
            entry.run = self.receipt.run.clone();
        }
    }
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
        // Derive the projection from the exact command/body being fingerprinted.
        // A caller cannot supply a different projection or an unrelated policy.
        let contract = match command.contract(body) {
            Ok(contract) if contract.policy.identity == crate::api_contract::RequestIdentity::ConnectionToken => contract,
            _ => {
                let (status, body) = error(ErrorCode::InvalidRequest, "Unexpected operation token", request_id);
                return Begin::Reply(status, body);
            }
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
            command: command.name,
            projection: contract.compact_projection,
            progress: Progress::Reserved,
        })
    }

    pub(in crate::server) fn status(&self, token: &str) -> Value {
        let _publication = self.publication.read().unwrap_or_else(|e| e.into_inner());
        let now = now_ms();
        if let Some((epoch, created)) = parse_token(token) {
            if epoch != self.epoch {
                if let Some(status) = journal::lookup(&self.root, token, now) {
                    return status;
                }
            } else {
                let cache = self.cache();
                // The cache includes terminal keystrokes and may turn over much
                // faster than the journal. A live reservation, a tombstone or
                // a known refusal always wins. Never lock the cache during I/O.
                if cache.entries.get(token).is_some_and(|entry| {
                    matches!(entry.state, ReceiptState::Unconfirmed) && entry.is_live_at(now)
                }) {
                    let unresolved = operation_status_at(&cache, token, now);
                    drop(cache);
                    return journal::evicted_outcome(&self.root, token, now).unwrap_or(unresolved);
                }
                if cache.entries.contains_key(token)
                    || cache.retired_through.is_none_or(|limit| created > limit)
                {
                    return operation_status_at(&cache, token, now);
                }
                drop(cache);
                if let Some(status) = journal::evicted_outcome(&self.root, token, now) {
                    return status;
                }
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
    pub(in crate::server) fn authorize(
        &self,
        owner: &Arc<ReceiptOwner>,
        command: &str,
    ) -> Result<(), ApiError> {
        if self.command != command
            || !self.owner.ptr_eq(&Arc::downgrade(owner))
            || !matches!(self.progress, Progress::Reserved)
        {
            return Err(ApiError::conflict(
                "Command admission no longer belongs to this service",
            ));
        }
        Ok(())
    }

    /// An event transaction can publish evidence only through its own
    /// registration. This lock order is Runtime -> publication -> SQLite,
    /// identical to Run deletion. Never hold the cache mutex over I/O.
    fn bound_owner(&self, root: &std::path::Path) -> Result<Arc<ReceiptOwner>, ApiError> {
        self.owner
            .upgrade()
            .filter(|owner| {
                owner.root == root
                    && matches!(self.progress, Progress::Reserved | Progress::Dispatched)
            })
            .ok_or_else(|| ApiError::conflict("Command service changed"))
    }

    fn check_pending(&self, owner: &ReceiptOwner, run: Option<&str>) -> Result<(), ApiError> {
        owner.cache()
            .entries
            .get(&self.token)
            .filter(|entry| {
                matches!(entry.state, ReceiptState::Pending(None))
                    && entry.policy == ReceiptPolicy::Journal
                    && (entry.run.as_deref() == run
                        || (self.projection == Some(OperationProjection::Snapshot) && entry.run.is_none()))
            })
            .map(|_| ())
            .ok_or_else(|| ApiError::conflict("Command receipt is no longer current"))
    }

    pub(in crate::server) fn intent(
        &mut self,
        root: &std::path::Path,
        run: &str,
        effect: ExternalEffect,
        cursor: i64,
        planning: Option<Uuid>,
    ) -> Result<(), ApiError> {
        if !matches!(self.progress, Progress::Reserved) {
            return Err(ApiError::conflict("Command was already dispatched"));
        }
        let owner = self.bound_owner(root)?;
        let _publication = owner.publication.read().unwrap_or_else(|e| e.into_inner());
        self.check_pending(&owner, Some(run))?;
        effect.record_intent(root, &self.token, run, cursor, planning)?;
        if let Some(entry) = owner.cache().entries.get_mut(&self.token) {
            entry.run = Some(run.to_owned());
        }
        self.progress = Progress::Dispatched;
        Ok(())
    }

    pub(in crate::server) fn commit_snapshot(
        &mut self,
        root: &std::path::Path,
        source: &str,
        destination: &str,
        commit: impl FnOnce(&crate::store::CommandReceipt) -> Result<(), ApiError>,
    ) -> Result<(), ApiError> {
        self.commit_projection(root, Some(source), Some(destination), OperationProjection::Snapshot, commit)
    }

    /// A creation has no prior Run. Bind the cache to its destination only
    /// after COMMIT, or retain a read-only uncertainty fence on lost evidence.
    pub(in crate::server) fn commit_opening(
        &mut self,
        root: &std::path::Path,
        run: &str,
        commit: impl FnOnce(&crate::store::CommandReceipt) -> Result<(), ApiError>,
    ) -> Result<(), ApiError> {
        let result = self.commit_projection(root, None, Some(run), OperationProjection::Snapshot, commit);
        if result.as_ref().is_err_and(|error| error.code == ErrorCode::OperationOutcomeUnknown)
            && matches!(self.progress, Progress::Reserved)
        {
            if let Some(owner) = self.owner.upgrade() {
                let _publication = owner.publication.read().unwrap_or_else(|e| e.into_inner());
                if let Some(entry) = owner.cache().entries.get_mut(&self.token) {
                    if matches!(entry.state, ReceiptState::Pending(None)) {
                        entry.run = Some(run.to_owned());
                        entry.state = ReceiptState::Unconfirmed;
                    }
                }
            }
            self.progress = Progress::Released;
        }
        result
    }

    pub(in crate::server) fn commit_settings(
        &mut self,
        root: &std::path::Path,
        run: Option<&str>,
        commit: impl FnOnce(&crate::store::CommandReceipt) -> Result<(), ApiError>,
    ) -> Result<(), ApiError> {
        self.commit_projection(root, run, run, OperationProjection::Bootstrap, commit)
    }

    fn commit_projection(
        &mut self,
        root: &std::path::Path,
        source: Option<&str>,
        destination: Option<&str>,
        projection: OperationProjection,
        commit: impl FnOnce(&crate::store::CommandReceipt) -> Result<(), ApiError>,
    ) -> Result<(), ApiError> {
        if self.projection != Some(projection) {
            return Err(ApiError::internal("Unexpected command receipt projection"));
        }
        let (receipt, outcome) = journal::command_receipt(&self.token, destination, projection)?;
        self.commit_evidence(root, source, receipt, CommitEvidence::Finished(outcome), commit)
    }

    pub(in crate::server) fn commit_planning(
        &mut self,
        root: &std::path::Path,
        source: Option<&str>,
        run: &str,
        planning: &str,
        commit: impl FnOnce(&crate::store::CommandReceipt) -> Result<(), ApiError>,
    ) -> Result<(), ApiError> {
        if self.projection != Some(OperationProjection::Planner)
            || source.is_some_and(|id| id != run)
            || !matches!(self.progress, Progress::Reserved)
        {
            return Err(ApiError::conflict("Unexpected planning receipt target"));
        }
        let receipt = journal::planning_receipt(&self.token, run, planning)?;
        let evidence = CommitEvidence::Planning { run: run.to_owned(), planning: planning.to_owned() };
        self.commit_evidence(root, source, receipt, evidence, commit)
    }

    fn commit_evidence(
        &mut self,
        root: &std::path::Path,
        source: Option<&str>,
        receipt: crate::store::CommandReceipt,
        evidence: CommitEvidence,
        commit: impl FnOnce(&crate::store::CommandReceipt) -> Result<(), ApiError>,
    ) -> Result<(), ApiError> {
        let owner = self.bound_owner(root)?;
        let _publication = owner.publication.read().unwrap_or_else(|e| e.into_inner());
        self.check_pending(&owner, source)?;
        let handoff = CommitHandoff { owner: &owner, guard: self, receipt, evidence };
        commit(&handoff.receipt)?;
        if !handoff.receipt.committed.get() {
            return Err(ApiError::internal("Command returned without committing its receipt"));
        }
        Ok(())
    }

    // Existing graph turns without PlanningStarted keep their independent
    // admission journal. Initial attempts always use commit_planning instead.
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
        self.publish_planner(&owner, run_id, planning_id);
    }

    fn publish_planner(&mut self, owner: &ReceiptOwner, run_id: &str, planning_id: &str) {
        self.progress = Progress::Dispatched;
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
        if !matches!(self.progress, Progress::Reserved) {
            return;
        }
        let Some(owner) = self.owner.upgrade() else {
            return;
        };
        if let Some(receipt) = owner.cache().entries.get_mut(&self.token) {
            if matches!(receipt.state, ReceiptState::Pending(None)) {
                receipt.state = ReceiptState::NotDispatched;
            }
        }
        self.progress = Progress::Released;
    }

    pub(in crate::server) fn finish(self, status: u16, body: &Value) {
        let bytes = body.to_string().len();
        self.finish_with_size(status, body, bytes);
    }

    pub(in crate::server) fn finish_with_size(mut self, status: u16, body: &Value, bytes: usize) {
        let Some(owner) = self.owner.upgrade() else {
            return;
        };
        // A reply projection can fail after the durable command. Retain the
        // committed snapshot identity instead of recording a second outcome.
        let mut outcome = compact_outcome(self.projection, status, body);
        if matches!(&self.progress, Progress::Committed(saved) if status != 200
            || saved.run_id != outcome.run_id || saved.projection != outcome.projection)
        {
            return;
        }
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
        if !matches!(self.progress, Progress::Committed(_))
            && policy != ReceiptPolicy::MemoryOnly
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
        self.progress = Progress::Released;
    }

    fn invalidate(&self, owner: &ReceiptOwner) {
        if let Some(receipt) = owner.cache().entries.get_mut(&self.token) {
            if matches!(receipt.state, ReceiptState::Pending(_)) {
                receipt.state = match &self.progress {
                    Progress::Committed(outcome) => ReceiptState::Finished {
                        completed_at: now_ms(),
                        response: None,
                        outcome: Some(Box::new(outcome.clone())),
                    },
                    // The producer unwound after admission. Do not erase the
                    // committed IDs or let clients poll a dead stream forever.
                    _ => match &receipt.state {
                        ReceiptState::Pending(Some(ids)) => ReceiptState::Interrupted(ids.clone()),
                        _ => ReceiptState::Unknown,
                    },
                };
            }
        }
    }
}

impl Drop for ReceiptGuard {
    fn drop(&mut self) {
        if !matches!(self.progress, Progress::Released) {
            if let Some(owner) = self.owner.upgrade() {
                self.invalidate(&owner);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn committed_planning_transfers_before_observers_even_on_unwind() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("events.sqlite");
        let db = crate::store::Store::open(&path).unwrap();
        let reader = crate::store::Store::open_reader(&path).unwrap();
        let owner = ReceiptOwner::new(root.path().to_owned());
        let run = Uuid::new_v4().to_string();
        let planning = Uuid::new_v4().to_string();
        let token = format!("{}:{}:{}", owner.epoch(), now_ms(), Uuid::new_v4());
        let command = crate::server::commands::lookup("plan_goal_stream").unwrap();
        let body = json!({"mode":"graph", "goal":"private"});
        let Begin::New(mut guard) = owner.begin(&token, command, &body, 1, "first") else {
            panic!("expected a new operation");
        };
        let mut state = crate::model::Snapshot { run_id: run.clone(), ..Default::default() };
        let event = crate::model::EventKind::PlanningStarted {
            goal: "private".into(),
            config: serde_json::from_value(json!({"repository":"/repo","model":"mock/model"})).unwrap(),
            plan_type: Some("graph".into()),
            planning: crate::model::PlanningSummary {
                run_id: Some(run.clone()), planning_id: planning.clone(), ..Default::default()
            },
        };
        let transferred = std::cell::Cell::new(false);
        let observed = std::cell::Cell::new(false);
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            guard.commit_planning(root.path(), None, &run, &planning, |receipt| {
                db.commit_command(&mut state, vec![event], |_| {
                    observed.set(transferred.get());
                    panic!("post-commit observer failed");
                }, crate::store::CommitOptions {
                    receipt: Some(receipt),
                    select_run: true,
                    after_commit: Some(Box::new(|| {
                        assert_eq!(reader.selected_run().unwrap().as_deref(), Some(run.as_str()));
                        assert!(reader.contains_run(&run).unwrap());
                        let row = reader.read_receipt(&token, now_ms()).unwrap().unwrap();
                        assert!(row.contains(&planning) && !row.contains("private"));
                        transferred.set(true);
                    })),
                    ..Default::default()
                })?;
                Ok(())
            })
        }));
        assert!(result.is_err() && observed.get());
        let status = owner.status(&token);
        assert_eq!(status["pendingRunId"], run);
        assert_eq!(status["pendingPlanningId"], planning);
        assert!(matches!(owner.begin(&token, command, &body, 1, "again"), Begin::Reply(409, _)));
        drop(guard);
        assert_eq!(owner.status(&token)["state"], "interrupted");
    }

    #[test]
    fn eviction_recovers_a_sealed_result_but_never_authorizes_another_dispatch() {
        let root = tempfile::tempdir().unwrap();
        let db = crate::store::Store::open(&root.path().join("events.sqlite")).unwrap();
        let owner = ReceiptOwner::new(root.path().to_owned());
        let run = Uuid::new_v4().to_string();
        let created = now_ms().saturating_sub(30_000);
        let token = format!("{}:{created}:{}", owner.epoch(), Uuid::new_v4());
        let command = crate::server::commands::lookup("composer_rename").unwrap();
        let body = json!({"runId":run, "title":"not in the receipt"});
        let Begin::New(mut guard) = owner.begin(&token, command, &body, 1, "one") else {
            panic!("first attempt must be admitted");
        };
        let mut state = crate::model::Snapshot {
            run_id: run.clone(),
            ..Default::default()
        };
        guard
            .commit_snapshot(root.path(), &run, &run, |receipt| {
                db.commit_command(
                    &mut state,
                    vec![crate::model::EventKind::ConversationRenamed {
                        title: "changed".into(),
                    }],
                    |_| {},
                    crate::store::CommitOptions {
                        receipt: Some(receipt),
                        ..Default::default()
                    },
                )?;
                Ok(())
            })
            .unwrap();
        assert_eq!(owner.status(&token)["state"], "pending");
        drop(guard);
        let first = owner.status(&token);
        assert_eq!(first["state"], "completed");
        {
            let mut cache = owner.cache();
            let start = now_ms() + 1;
            for n in 0..MAX_RECEIPTS {
                let id = format!("terminal-{n}");
                let tick = start + n as u64;
                cache.reserve(&id, &[1], tick, tick, "write").unwrap();
                cache.finish(&id, 200, &json!({"result":null}), 16, tick);
            }
            assert!(!cache.entries.contains_key(&token));
        }
        assert_eq!(owner.status(&token), first);
        assert!(matches!(
            owner.begin(&token, command, &body, 1, "two"),
            Begin::Reply(409, _)
        ));
        owner.forget_runs(None, || db.clear()).unwrap();
        assert_eq!(owner.status(&token)["state"], "unknown");
    }
}
