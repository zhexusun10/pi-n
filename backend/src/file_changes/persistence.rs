//! A coherent cache snapshot is captured briefly, then merged and saved without
//! the process-wide cache lock. Online workers use the per-Run save gate, not
//! the projection mutex, for sidecar I/O.
use super::*;
use crate::keyed_gates::KeyedGates;

#[derive(Default)]
pub(super) struct CacheSnapshot {
    executions: BTreeMap<String, Vec<FileChangeSummary>>,
    planning: BTreeMap<String, FileChangeSummary>,
    direct_baselines: BTreeMap<String, Option<DirectBaseline>>,
    direct_previews: BTreeMap<String, Arc<direct_preview::Previews>>,
    direct_snapshots: BTreeMap<String, Arc<direct_snapshot::Report>>,
    publication: Option<FileChangeSummary>,
}

impl CacheSnapshot {
    pub(super) fn capture(cache: &FileChangesCache, run: &str) -> Self {
        let mut captured = Self::default();
        let live = cache.live.for_run(run);
        let frozen = cache.frozen.for_run(run);
        if let Some(reports) = cache.direct_snapshots.for_run(run) {
            captured.direct_snapshots.extend(reports.iter().map(|(id, report)| (id.clone(), Arc::clone(report))));
        }
        for (execution, summary) in cache.log_changes.for_run(run).into_iter().flatten() {
            let snapshot = captured.direct_snapshots.get(execution);
            if snapshot.is_some_and(|report| report.is_complete()) {
                continue;
            }
            let durable = Self::durable_summary(summary, live.and_then(|live| live.get(execution)));
            // Frozen bash rows describe the log part only; they replace its
            // unverified claims so a restart keeps the verified history.
            let durable = match frozen.and_then(|frozen| frozen.get(execution)) {
                Some(frozen) => {
                    super::bash_verify::apply_frozen(&durable, &frozen.rows, frozen.fold)
                }
                None => durable,
            };
            let durable = match snapshot {
                Some(report) => report.keep_uncovered(durable),
                None => durable,
            };
            captured
                .executions
                .insert(execution.clone(), vec![durable]);
        }
        // Preserve log-then-Git order so Git keeps precedence on merge.
        for (execution, summary) in cache.git_changes.for_run(run).into_iter().flatten() {
            captured
                .executions
                .entry(execution.clone())
                .or_default()
                .push(summary.clone());
        }
        let planning_live = cache.planning_live.for_run(run);
        for (id, summary) in cache.planning_changes.for_run(run).into_iter().flatten() {
            captured.planning.insert(
                id.clone(),
                Self::durable_summary(summary, planning_live.and_then(|live| live.get(id))),
            );
        }
        // Keep the starting OID for retries when terminal Git verification
        // failed. Already frozen summaries need only their confirmed rows.
        if let Some(bases) = cache.direct_baselines.for_run(run) {
            for (id, base) in bases {
                let needs_base = !frozen.is_some_and(|rows| rows.contains_key(id));
                captured.direct_baselines.insert(id.clone(), needs_base.then(|| base.clone()));
            }
        }
        if let Some(previews) = cache.direct_previews.for_run(run) {
            captured.direct_previews.extend(previews.iter().map(|(id, previews)| (id.clone(), Arc::clone(previews))));
        }
        captured.publication = cache.publication_changes.get(run).cloned();
        captured
    }

    fn durable_summary(
        summary: &FileChangeSummary,
        live: Option<&LiveEntry>,
    ) -> FileChangeSummary {
        // A sibling can save while this process still has in-flight tools.
        // Persist only confirmed changes; pending overlays are live UI state,
        // not evidence that may become permanent if the backend crashes.
        live.and_then(|entry| entry.settled.as_ref()).unwrap_or(summary).clone()
    }

    pub(super) fn merge_into(self, previous: PersistedRunChanges) -> PersistedRunChanges {
        let mut merged = merge_persisted_executions(previous, self.executions);
        merged.version = PERSISTED_CHANGES_VERSION;
        merged.planning.extend(self.planning);
        for (id, base) in self.direct_baselines {
            if let Some(base) = base {
                merged.direct_baselines.insert(id, base);
            } else {
                merged.direct_baselines.remove(&id);
            }
        }
        for (id, previews) in self.direct_previews {
            merged.direct_previews.entry(id).or_insert_with(|| (*previews).clone());
        }
        for (id, report) in self.direct_snapshots {
            if report.is_complete() {
                merged.executions.remove(&id);
                merged.direct_baselines.remove(&id);
                merged.direct_previews.remove(&id);
            }
            merged.direct_snapshots.entry(id).or_insert_with(|| (*report).clone());
        }
        if self.publication.is_some() {
            merged.publication = self.publication;
        }
        merged
    }
}

impl PersistedRunChanges {
    fn has_entries(&self) -> bool {
        !self.executions.is_empty()
            || !self.planning.is_empty()
            || !self.direct_baselines.is_empty()
            || !self.direct_previews.is_empty()
            || !self.direct_snapshots.is_empty()
            || self.publication.is_some()
    }
}

static WRITES: KeyedGates<String> = KeyedGates::new();

pub(crate) fn write_lock(root: &Path, run: &str) -> Result<Arc<Mutex<()>>, String> {
    // Runtime roots already exist. Canonicalize before keying the gate so two
    // aliases of one data directory cannot race the same sidecar/temp file.
    let root = root.canonicalize().map_err(|e| e.to_string())?;
    // Key only the existing root through filesystem identity. Resolving the
    // not-yet-created sidecar directory can change case normalization on macOS
    // as it appears, allowing simultaneous writers to acquire different gates.
    // Folding Run IDs is conservative on case-sensitive filesystems and also
    // serializes aliases on case-insensitive ones.
    let key = format!(
        "{}\0{}",
        crate::path_identity::path_key(&root),
        run.to_ascii_lowercase()
    );
    WRITES.get(key)
}

/// One worker commit may emit several events. Carry only an invalidation
/// fence across unlock, never an old snapshot that could overwrite a newer
/// save. The cache cannot evict unsaved changes. Snapshot the latest rows
/// under the write gate shared with cleanup, warming and direct saves.
#[derive(Default)]
pub(crate) struct DeferredSidecar(Option<(PathBuf, String, (u64, u64))>);

impl DeferredSidecar {
    pub(super) fn request(&mut self, root: &Path, run: &str) {
        let (epoch, generation, _) = query_revision(run);
        self.0 = Some((root.to_owned(), run.to_owned(), (epoch, generation)));
    }

    pub(crate) fn flush(self) -> Result<(), String> {
        let Some((root, run, generation)) = self.0 else { return Ok(()) };
        let gate = write_lock(&root, &run)?;
        let _writer = gate.lock().map_err(|e| e.to_string())?;
        if cache().lock().map_err(|e| e.to_string())?.run_generation(&run) != generation {
            return Ok(());
        }
        persist_locked(&root, &run, || {})
    }
}

pub(super) fn persist(root: &Path, run: &str) -> Result<(), String> {
    persist_with(root, run, || {})
}

pub(super) fn save_pending_freeze(
    root: &Path,
    run: &str,
    store: &crate::store::Store,
) -> Result<(), String> {
    let pending = || -> Result<bool, String> {
        let guard = cache().lock().map_err(|e| e.to_string())?;
        Ok(guard.pending_frozen_saves.contains(run))
    };
    if !pending()? {
        return Ok(());
    }
    let gate = write_lock(root, run)?;
    let _writer = gate.lock().map_err(|e| e.to_string())?;
    // A terminal writer may already have saved the rows. A deletion owns this
    // same gate during cleanup, so a stale reader cannot recreate its sidecar.
    if !pending()? || store.run_was_deleted(run)? {
        return Ok(());
    }
    persist_locked(root, run, || {})
}

fn persist_with(root: &Path, run: &str, after_capture: impl FnOnce()) -> Result<(), String> {
    let lock = write_lock(root, run)?;
    let _writer = lock.lock().map_err(|e| e.to_string())?;
    persist_locked(root, run, after_capture)
}

fn persist_locked(root: &Path, run: &str, after_capture: impl FnOnce()) -> Result<(), String> {
    let Some(path) = persisted_path(root, run) else {
        return Ok(());
    };
    // Missing, incompatible, or corrupt cache files can be rebuilt. An I/O
    // error could hide valid executions that are no longer in memory.
    let previous = read_persisted(&path)
        .map_err(|e| e.to_string())?
        .unwrap_or_default();
    let previous_had_entries = previous.has_entries();
    let (captured, captured_seq, captured_generation) = {
        let guard = cache().lock().map_err(|e| e.to_string())?;
        let seq = guard.mutation_seq.get(run).copied().unwrap_or(0);
        (
            CacheSnapshot::capture(&guard, run),
            seq,
            guard.run_generation(run),
        )
    };
    after_capture();
    let persisted = captured.merge_into(previous);
    let has_entries = persisted.has_entries();
    if has_entries {
        // Keep the existing sidecar schema and save boundary. Large merges,
        // JSON serialization and I/O do not hold the shared cache mutex.
        let bytes = serde_json::to_vec(&persisted).map_err(|e| e.to_string())?;
        let directory = path.parent().ok_or("Invalid file-change path")?;
        fs::create_dir_all(directory).map_err(|e| e.to_string())?;
        let temporary = path.with_file_name("changes.json.tmp");
        if let Err(error) = fs::write(&temporary, bytes) {
            let _ = fs::remove_file(&temporary);
            return Err(error.to_string());
        }
        if let Err(error) = fs::rename(&temporary, &path) {
            let _ = fs::remove_file(&temporary);
            return Err(error.to_string());
        }
    }
    if let Ok(mut guard) = cache().lock() {
        // A Run with nothing to write can also be evicted, but it did not
        // create a sidecar and must not be marked hydrated.
        guard.mark_persisted_if_unchanged(
            run,
            captured_seq,
            captured_generation,
            has_entries && !previous_had_entries,
        );
    }
    Ok(())
}

#[cfg(test)]
#[path = "persistence_tests.rs"]
mod tests;
