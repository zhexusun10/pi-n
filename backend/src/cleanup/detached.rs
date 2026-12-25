//! Retire a workspace under its Run lock; delete only its unique detached path
//! outside that lock. Receipts survive both Run deletion and path reuse.
use super::{Store, Target};
use crate::{keyed_gates::KeyedGates, path_safety::real_child_path};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Condvar, LazyLock, Mutex},
    time::Duration,
};
use uuid::Uuid;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Record {
    pub id: String,
    pub run_id: String,
    pub target: Target,
    pub detached: bool,
}

impl Record {
    /// Reconstruct, rather than trusting an arbitrary persisted deletion path.
    /// Never inspect the original slot here: a follow-up may already own it.
    fn location(&self, data: &Path) -> Result<(PathBuf, PathBuf), String> {
        if Uuid::parse_str(&self.id).is_err()
            || Uuid::parse_str(&self.run_id).is_err()
            || !matches!(self.target, Target::Workspace { .. })
        {
            return Err("Invalid detached workspace receipt".into());
        }
        let (root, _) = self.target.location(data, &self.run_id)?;
        let Target::Workspace { parent, bucket, .. } = &self.target else {
            return Err("Invalid detached workspace receipt".into());
        };
        let destination = parent
            .join(bucket)
            .join(format!(".pi-n-cleanup-{}", self.id));
        Ok((root, destination))
    }
}

static TICKETS: KeyedGates<(String, String)> = KeyedGates::new();
static WAKE: LazyLock<MaintenanceWake> = LazyLock::new(MaintenanceWake::default);

/// Keep one pending notification even if the worker is still draining receipts.
#[derive(Default)]
struct MaintenanceWake {
    pending: Mutex<bool>,
    ready: Condvar,
}

impl MaintenanceWake {
    fn notify(&self) {
        *self.pending.lock().unwrap_or_else(|e| e.into_inner()) = true;
        self.ready.notify_one();
    }

    fn wait(&self, timeout: Duration) -> bool {
        let pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        let (mut pending, _) = self
            .ready
            .wait_timeout_while(pending, timeout, |pending| !*pending)
            .unwrap_or_else(|e| e.into_inner());
        std::mem::take(&mut *pending)
    }
}

#[test]
fn maintenance_wake_buffers_and_coalesces_notifications_between_passes() {
    let wake = MaintenanceWake::default();
    wake.notify();
    wake.notify();
    assert!(wake.wait(Duration::ZERO));
    assert!(!wake.wait(Duration::ZERO));
    std::thread::scope(|scope| {
        let worker = scope.spawn(|| wake.wait(Duration::from_secs(5)));
        wake.notify();
        assert!(worker.join().unwrap());
    });
}

fn ticket(root: &Path, id: &str) -> Result<Arc<Mutex<()>>, String> {
    TICKETS.get((crate::path_identity::path_key(root), id.to_string()))
}

/// Wake the shared maintenance worker for detached receipts or deleted Runs.
pub(crate) fn wake_worker() {
    WAKE.notify();
}

pub(crate) fn wait_for_work(timeout: Duration) {
    WAKE.wait(timeout);
}

/// Caller already validated ownership, sharing, source protection and event
/// generation under the Run mutex. A receipt is committed before rename; the
/// detached bit is committed before any recursive deletion is permitted.
pub(crate) fn retire(
    root: &Path,
    store: &Store,
    run_id: &str,
    target: &Target,
) -> Result<(), String> {
    let Some(original) = target.resolve(root, run_id)? else {
        return Ok(());
    };
    let mut record = Record {
        id: Uuid::new_v4().to_string(),
        run_id: run_id.into(),
        target: target.clone(),
        detached: false,
    };
    let lock = ticket(root, &record.id)?;
    let guard = lock.lock().map_err(|e| e.to_string())?;
    let (parent, destination) = record.location(root)?;
    if real_child_path(&parent, &destination, false)?.is_some() {
        return Err("Detached workspace destination already exists".into());
    }
    // Use the existing, checked physical bucket directory (`.pi-n-worktrees`).
    // Rename stays on this volume; no project bytes are copied while the Run is
    // locked, and retired slots never live inside the active Run directory.
    let destination_parent = destination
        .parent()
        .ok_or("Missing detached workspace parent")?;
    let physical_parent = real_child_path(&parent, destination_parent, false)?
        .ok_or("Missing physical workspace parent")?;
    let destination = physical_parent.join(
        destination
            .file_name()
            .ok_or("Missing detached workspace name")?,
    );
    store.save_detached_workspace(&record)?;
    let result = (|| {
        crate::path_identity::replace_file(&original, &destination)
            .map_err(|e| format!("Cannot retire owned workspace {}: {e}", original.display()))?;
        record.detached = true;
        store.save_detached_workspace(&record)
    })();
    // Signal only after releasing the ticket. Otherwise the worker could
    // consume the wakeup, skip this still-locked receipt, and wait 30 seconds.
    drop(guard);
    wake_worker();
    result
}

/// Safe with only the receipt's own lease, never the Run lock. A missing
/// destination is complete; it must NEVER cause deletion/rename of the reused
/// original path, including after a crash between deletion and receipt removal.
fn purge(root: &Path, store: &Store, mut record: Record) -> Result<(), String> {
    let (parent, destination) = record.location(root)?;
    let path = if parent.exists() {
        real_child_path(&parent, &destination, false)?
    } else {
        match fs::symlink_metadata(&parent) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            _ => return Err("Detached workspace parent is missing or redirected".into()),
        }
    };
    let Some(path) = path else {
        // If rename never happened, the original generation-scoped cleanup
        // task still owns that work. The background worker never adopts it.
        return store.forget_detached_workspace(&record.id);
    };
    if !record.detached {
        // Recovery after rename but before its completion marker. Persist the
        // marker before deleting: otherwise a second crash could be ambiguous.
        record.detached = true;
        store.save_detached_workspace(&record)?;
    }
    if store
        .cleanup_sources()?
        .iter()
        .any(|source| crate::workspace::scope_contains(source, &path))
    {
        return Err("Detached workspace contains a protected source project".into());
    }
    // Delete only the receipt's unique path; that live parent is not owned
    // by this receipt and may have been adopted or reserved by another actor.
    crate::workspace_cleanup::remove_tree(&path).map_err(|error| {
        format!(
            "Cannot remove detached workspace {}: {error}",
            path.display()
        )
    })?;
    store.forget_detached_workspace(&record.id)
}

/// Runs in the existing background retry worker (and at startup). Per-ticket
/// leases skip an in-progress rename or duplicate purge, without serializing
/// unrelated Runs or holding the database write guard over filesystem I/O.
pub(crate) fn drain(root: &Path, store: &Store) -> Result<(), String> {
    let mut first_error = None;
    for record in store.detached_workspaces()? {
        let lock = ticket(root, &record.id)?;
        let _guard = match lock.try_lock() {
            Ok(guard) => guard,
            Err(std::sync::TryLockError::WouldBlock) => continue,
            Err(error) => return Err(error.to_string()),
        };
        if let Err(error) = purge(root, store, record) {
            if first_error.is_none() {
                first_error = Some(error);
            }
        }
    }
    first_error.map_or(Ok(()), Err)
}

#[cfg(test)]
#[path = "detached_tests.rs"]
mod tests;
