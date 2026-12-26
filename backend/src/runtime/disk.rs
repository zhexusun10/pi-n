//! Private workspace admission. Estimate once per source capture, but re-probe
//! free space on every dispatch. Reservations cover the gap between Started
//! and Prepared, when sibling workers have not necessarily written any bytes.
use super::*;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Mutex,
};

mod checkout;
mod estimate;
mod reuse;
pub(super) use checkout::Ticket;
pub(super) use estimate::{Estimate, Inputs};
#[cfg(all(test, feature = "fixture"))]
mod integration_tests;

const MIB: u64 = 1024 * 1024;
const HEADROOM: u64 = workspace::DISK_HEADROOM;
const MIN_COPY: u64 = 16 * MIB;

// Shared by all Runs in this backend, including Runs with different cache roots
// on the same filesystem. Never hold this lock across filesystem or Git calls.
static RESERVED: Mutex<BTreeMap<u64, u64>> = Mutex::new(BTreeMap::new());
// A release can mean the bytes have moved from pending to physically used.
// Measurements taken before that handoff must not be paired with the new ledger.
static RELEASES: AtomicU64 = AtomicU64::new(0);

struct Lease {
    volume: u64,
    bytes: u64,
}

impl Lease {
    fn release_locked(&mut self, held: &mut BTreeMap<u64, u64>) {
        if self.bytes == 0 {
            return;
        }
        let bytes = held.get_mut(&self.volume).expect("live disk reservation");
        RELEASES.fetch_add(1, Ordering::Release);
        *bytes -= std::mem::take(&mut self.bytes);
        if *bytes == 0 {
            held.remove(&self.volume);
        }
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        if self.bytes > 0 {
            self.release_locked(&mut RESERVED.lock().unwrap_or_else(|e| e.into_inner()));
        }
    }
}

pub(super) struct Permit {
    checkout: Arc<Mutex<checkout::Checkout>>,
    // The first source snapshot is shared, not one per concurrent checkout.
    snapshot: Option<Arc<Lease>>,
}

impl Permit {
    pub fn source_recorded(&mut self) {
        self.snapshot = None;
    }
}

pub(super) struct Budget {
    remaining: Lease,
    snapshot: Option<Arc<Lease>>,
    costs: BTreeMap<String, u64>,
    pub limited: bool,
    reuse: reuse::Quotes,
    shortage: Shortage,
}

#[derive(Clone, Debug)]
pub(super) struct Shortage {
    path: PathBuf,
    pub required: u64,
    available: Option<u64>,
}

impl Shortage {
    fn unreadable(path: &Path, error: impl std::fmt::Display) -> Self {
        eprintln!(
            "Cannot estimate private workspace storage at {}: {error}",
            path.display()
        );
        Self {
            path: path.to_owned(),
            required: 0,
            available: None,
        }
    }

    pub fn event(self) -> EventKind {
        EventKind::WorkspaceDiskPaused {
            path: workspace::normalize_workspace_display_path(&self.path),
            required_bytes: self.required,
            available_bytes: self.available,
        }
    }
}

struct Destination {
    path: PathBuf,
    volume: u64,
    free: u64,
}

#[cfg(test)]
use workspace::TEST_DISK_SPACE as TEST_SPACE;

impl Destination {
    fn probe(path: PathBuf) -> Result<Self, Shortage> {
        #[cfg(test)]
        if let Some((volume, free)) = TEST_SPACE.get() {
            return Ok(Self { path, volume, free });
        }
        // Do not create any directories before admission. Only walk past
        // missing ancestors, not permission errors or non-directory bindings.
        let mut dir = path.as_path();
        let metadata = loop {
            match fs::metadata(dir) {
                Ok(meta) if meta.is_dir() => break meta,
                Ok(_) => return Err(Shortage::unreadable(dir, "not a directory")),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    dir = dir.parent().ok_or_else(|| Shortage::unreadable(dir, e))?;
                }
                Err(e) => return Err(Shortage::unreadable(dir, e)),
            }
        };
        // file_identity stores the device / volume serial in the upper half.
        let (id, _) = crate::workspace_metadata::file_identity(dir, &metadata)
            .map_err(|e| Shortage::unreadable(dir, e))?;
        let free = workspace::available_bytes(dir).map_err(|e| Shortage::unreadable(dir, e))?;
        Ok(Self {
            path,
            volume: (id >> 64) as u64,
            free,
        })
    }

    fn available(&self, held: &BTreeMap<u64, u64>) -> u64 {
        self.free
            .saturating_sub(held.get(&self.volume).copied().unwrap_or(0))
    }
}

/// Before the first capture there is no immutable Git tree to query. Follow
/// the snapshot collector's exclusions, not .gitignore (installed dependencies
/// count). Managed inputs may also need materialization, so include them here.
fn estimate_source(
    repository: &Path,
    files: &mut Vec<(PathBuf, u64)>,
    include_small: bool,
) -> Result<u64, Shortage> {
    let paths = workspace::project_tracked_paths(repository);
    let tracked = workspace::TrackedPathIndex::new(repository, &paths);
    let mut bytes = 0u64;
    let mut stack = vec![repository.to_owned()];
    while let Some(dir) = stack.pop() {
        // A concurrently removed build directory is no longer part of the
        // estimate. Missing bindings and actual access errors still fail closed.
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(e) if dir != repository && e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(Shortage::unreadable(&dir, e)),
        };
        for entry in entries {
            let entry = entry.map_err(|e| Shortage::unreadable(&dir, e))?;
            let path = entry.path();
            let meta = match entry.metadata() {
                Ok(meta) => meta,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(Shortage::unreadable(&path, e)),
            };
            if crate::workspace_symlinks::is_link(&meta)
                || crate::workspace_view::is_git_entry_name(repository, &entry.file_name())
                || workspace::collection_excluded_with_index_hint(
                    repository,
                    path.strip_prefix(repository).unwrap(),
                    &tracked,
                    &[],
                    Some(meta.is_dir()),
                )
            {
                continue;
            }
            if meta.is_dir() {
                stack.push(path);
            } else if meta.is_file() {
                bytes = bytes.saturating_add(meta.len());
                if meta.len() >= crate::workspace_view::LARGE_FILE_BYTES
                    || (include_small && meta.len() != 0)
                {
                    files.push((path, meta.len()));
                }
            }
        }
    }
    Ok(bytes)
}

impl Estimate {
    pub(super) fn reserve(&self) -> Result<Budget, Shortage> {
        self.reserve_with(Destination::probe)
    }

    fn reserve_with(
        &self,
        mut probe: impl FnMut(PathBuf) -> Result<Destination, Shortage>,
    ) -> Result<Budget, Shortage> {
        let (checkout, snapshot, mut held) = loop {
            let before = RELEASES.load(Ordering::Acquire);
            let checkout = probe(self.worktrees.clone())?;
            let snapshot = self
                .snapshot
                .as_ref()
                .map(|(path, cost)| probe(path.clone()).map(|dest| (dest, *cost)))
                .transpose()?;
            let held = RESERVED.lock().unwrap_or_else(|e| e.into_inner());
            if before == RELEASES.load(Ordering::Relaxed) {
                break (checkout, snapshot, held);
            }
        };
        let mut available = checkout.available(&held);
        let mut base = 0;
        if let Some((source, cost)) = &snapshot {
            let free = source.available(&held);
            if source.volume == checkout.volume {
                available = available.min(free);
                base = *cost;
            } else if free.saturating_sub(HEADROOM) < *cost {
                return Err(Shortage {
                    path: source.path.clone(),
                    required: cost.saturating_add(HEADROOM),
                    available: Some(free),
                });
            }
        }
        let capacity = available.saturating_sub(HEADROOM).saturating_sub(base);
        let minimum = self
            .costs
            .values()
            .chain(self.reuse.values().flat_map(|slots| slots.values()))
            .copied()
            .min()
            .unwrap_or(0);
        let requested = self.requested;
        let shortage = Shortage {
            path: checkout.path,
            required: HEADROOM.saturating_add(base),
            available: Some(available),
        };
        // A held batch can still have in-place continuations that need no
        // new checkout. Resolve those against the actual Job before pausing.
        if available < HEADROOM
            || available - HEADROOM < base
            || (capacity < minimum && (snapshot.is_some() || !self.can_reuse))
        {
            return Err(Shortage {
                required: shortage.required.saturating_add(minimum),
                ..shortage
            });
        }
        let snapshot = snapshot.map(|(source, bytes)| {
            *held.entry(source.volume).or_default() += bytes;
            Arc::new(Lease {
                volume: source.volume,
                bytes,
            })
        });
        let volume = checkout.volume;
        let bytes = if capacity < minimum {
            0
        } else {
            capacity.min(requested)
        };
        if bytes > 0 {
            *held.entry(volume).or_default() += bytes;
        }
        drop(held);
        Ok(Budget {
            remaining: Lease { volume, bytes },
            snapshot,
            costs: self.costs.clone(),
            reuse: self.reuse.clone(),
            limited: requested > capacity,
            shortage,
        })
    }
}

impl Budget {
    // Split a byte lease only when Started can commit. Unused bytes are
    // automatically returned on busy slots, stale preflights or partial errors.
    pub fn claim(&mut self, job: &Job) -> Result<Option<Permit>, Shortage> {
        let bytes = if job.inherit_workspace || job.preserved_workspace.is_some() {
            0
        } else {
            self.reuse
                .get(&job.execution.node)
                .and_then(|quotes| quotes.get(Path::new(&job.execution.worktree)))
                .copied()
                .unwrap_or(self.costs[&job.execution.node])
        };
        if bytes > self.remaining.bytes {
            return Err(Shortage {
                path: self.shortage.path.clone(),
                required: self.shortage.required.saturating_add(bytes),
                available: self.shortage.available,
            });
        }
        self.remaining.bytes -= bytes;
        if job.preserved_workspace.is_some() && !job.materialize_source {
            return Ok(None);
        }
        // Even an expected in-place handoff may need recomposition after
        // validation. Give it a zero-byte ticket, not a bypass of the gate.
        Ok(Some(Permit::new(
            Lease {
                volume: self.remaining.volume,
                bytes,
            },
            if job.materialize_source {
                self.snapshot.clone()
            } else {
                None
            },
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    pub(super) fn volume() -> u64 {
        Uuid::new_v4().as_u128() as u64
    }

    #[test]
    fn separate_drives_and_competing_runs_share_only_their_own_reservations() {
        let work = volume();
        let data = volume();
        let checkout = || Destination {
            path: "work".into(),
            volume: work,
            free: HEADROOM + 2 * MIN_COPY,
        };
        let source = || Destination {
            path: "data".into(),
            volume: data,
            free: HEADROOM + MIN_COPY,
        };
        let probe = |path: PathBuf| {
            Ok(if path == Path::new("data") {
                source()
            } else {
                checkout()
            })
        };
        let mut estimate = Estimate {
            worktrees: "work".into(),
            snapshot: Some(("data".into(), MIN_COPY)),
            reuse: Default::default(),
            can_reuse: false,
            requested: 8 * MIN_COPY,
            costs: (0..8).map(|id| (id.to_string(), MIN_COPY)).collect(),
        };
        let first = estimate.reserve_with(probe).unwrap();
        assert_eq!(first.remaining.bytes, 2 * MIN_COPY);
        assert_eq!(
            estimate.reserve_with(probe).err().unwrap().path,
            Path::new("data")
        );
        estimate.snapshot = None;
        assert!(estimate.reserve_with(probe).is_err());
        drop(first);
        let next = estimate.reserve_with(probe).unwrap();
        assert_eq!(next.remaining.bytes, 2 * MIN_COPY);
        drop(next);
        estimate.snapshot = Some(("data".into(), u64::MAX));
        assert!(estimate.reserve_with(probe).is_err());
    }

    #[test]
    fn releasing_during_a_probe_cannot_spend_the_old_free_space_twice() {
        let volume = volume();
        let estimate = Estimate {
            worktrees: "work".into(),
            snapshot: None,
            reuse: Default::default(),
            can_reuse: false,
            requested: MIN_COPY,
            costs: BTreeMap::from([("a".into(), MIN_COPY)]),
        };
        let mut writing = Some(
            estimate
                .reserve_with(|path| {
                    Ok(Destination {
                        path,
                        volume,
                        free: HEADROOM + MIN_COPY,
                    })
                })
                .unwrap(),
        );
        let next = estimate
            .reserve_with(|path| {
                let free = if writing.is_some() {
                    HEADROOM + MIN_COPY
                } else {
                    HEADROOM
                };
                drop(writing.take()); // Prepared between reading free space and acquiring the ledger
                Ok(Destination { path, volume, free })
            })
            .err()
            .unwrap();
        assert_eq!(next.available, Some(HEADROOM));
    }

    #[test]
    fn private_estimate_excludes_only_snapshot_metadata_and_caches() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        for dir in [".pi-n-worktrees", "node_modules", "node_modules/.cache"] {
            fs::create_dir_all(root.join(dir)).unwrap();
            fs::write(root.join(dir).join("file"), "abc").unwrap();
        }
        assert_eq!(estimate_source(root, &mut Vec::new(), false).unwrap(), 3);
        let dest = Destination::probe(root.join("missing/worker")).unwrap();
        assert_eq!(
            dest.volume,
            Destination::probe(root.to_owned()).unwrap().volume
        );
        assert!(!root.join("missing").exists());
    }

    #[cfg(feature = "fixture")]
    pub(super) fn run(root: &Path, strict: bool, count: usize) -> Runtime {
        graph_run(root, strict, count, &[])
    }

    #[cfg(feature = "fixture")]
    fn graph_run(root: &Path, strict: bool, count: usize, edges: &[(usize, usize)]) -> Runtime {
        let mut rt = Runtime::open(root).unwrap();
        let repository = crate::fixture::repository(root).unwrap();
        let config = serde_json::from_value(serde_json::json!({
            "repository": repository, "engine": crate::fixture::ENGINE, "model": "mock/test",
            "isolateParallelNodes": true, "strictWorkspaceIsolation": strict, "maxParallel": 8,
        }))
        .unwrap();
        let nodes = (0..count)
            .map(|i| Node {
                isolated_workspace: None,
                id: format!("n{i}"),
                task: "work".into(),
            })
            .collect();
        rt.create_with_goal(
            "space".into(),
            Graph {
                nodes,
                edges: edges
                    .iter()
                    .map(|(from, to)| Edge {
                        from: format!("n{from}"),
                        to: format!("n{to}"),
                        feedback: false,
                    })
                    .collect(),
            },
            config,
        )
        .unwrap();
        rt.set_route("graph").unwrap();
        rt.approve().unwrap();
        rt
    }

    #[cfg(feature = "fixture")]
    #[test]
    fn adaptive_batch_keeps_isolation_across_cap_refill_pause_and_resume() {
        let temp = tempfile::tempdir().unwrap();
        let mut rt = run(temp.path(), false, 4);
        let volume = volume();
        let space = |bytes| TEST_SPACE.set(Some((volume, bytes)));
        space(HEADROOM + 3 * MIN_COPY); // one snapshot + two private copies
        let first = rt.jobs().unwrap();
        assert_eq!(first.len(), 2);
        assert!(first.iter().all(|job| !job.source_direct));
        assert_eq!(rt.state.private_batch.len(), 4);
        assert_eq!(rt.disk_permits.len(), 2);
        assert!(
            rt.jobs().unwrap().is_empty(),
            "immediate refill must not spend reserved bytes twice"
        );
        assert!(!rt.state.paused);
        space(HEADROOM - 1);
        for job in &first {
            rt.finish(&job.execution, Ok(("head".into(), "done".into())))
                .unwrap();
        }
        assert!(rt.disk_permits.is_empty());
        assert!(rt.jobs().unwrap().is_empty());
        assert!(rt.state.paused);
        assert_eq!(rt.state.executions.len(), 2);
        assert_eq!(rt.state.private_batch.len(), 4);
        space(HEADROOM + 3 * MIN_COPY);
        rt.pause(false).unwrap();
        let rest = rt.jobs().unwrap();
        assert_eq!(rest.len(), 2);
        assert!(rest
            .iter()
            .all(|job| !job.source_direct && job.execution.attempt == 1));
        assert_eq!(rt.state.config.as_ref().unwrap().max_parallel, 8);
        TEST_SPACE.set(None);
    }

    #[cfg(feature = "fixture")]
    #[test]
    fn prepared_releases_copy_budget_and_refill_uses_the_pinned_tree() {
        let temp = tempfile::tempdir().unwrap();
        let mut rt = run(temp.path(), false, 4);
        let volume = volume();
        TEST_SPACE.set(Some((volume, HEADROOM + 2 * MIN_COPY)));
        let mut first = rt.jobs().unwrap();
        assert_eq!(first.len(), 1);
        let job = &mut first[0];
        let head = rt.attach_job_source(job, &[]).unwrap();
        let source = rt.source_repository().unwrap().unwrap();
        fs::File::create(source.join("new-source-data"))
            .unwrap()
            .set_len(2 * MIN_COPY)
            .unwrap();
        // The new source data isn't part of this batch. A refill before
        // Prepared still competes with the first worker's reservation.
        TEST_SPACE.set(Some((volume, HEADROOM + MIN_COPY)));
        let before = rt.state.events.len();
        assert!(rt.jobs().unwrap().is_empty());
        assert_eq!(
            rt.state.events.len(),
            before,
            "an unaffordable refill is not a new batch"
        );
        rt.emit(EventKind::Prepared {
            execution_id: job.execution.id.clone(),
            head,
        })
        .unwrap();
        assert!(rt.disk_permits.is_empty());
        let second = rt.jobs().unwrap();
        assert_eq!(second.len(), 1);
        assert!(!second[0].source_direct && !second[0].materialize_source);
        assert!(!rt.state.paused);
        TEST_SPACE.set(None);
    }

    #[cfg(feature = "fixture")]
    fn finish_parent(rt: &mut Runtime, size: u64) -> String {
        let mut parent = rt.jobs().unwrap().remove(0);
        rt.attach_job_source(&mut parent, &[]).unwrap();
        let root = rt.root.clone();
        let result = perform(
            &parent,
            &root,
            &[],
            |_| {},
            |head| {
                rt.emit(EventKind::Prepared {
                    execution_id: parent.execution.id.clone(),
                    head,
                })?;
                Err("prepared only".into())
            },
        );
        assert_eq!(result.unwrap_err().as_str(), "prepared only");
        let source = rt.source_repository().unwrap().unwrap();
        let path = Path::new(&parent.execution.worktree);
        // Keep the full-copy test independent of filesystem support for
        // reflinks and sparse files. A single 24 MiB sparse file can be
        // legitimately discounted, allowing both forks to start.
        let chunk = crate::workspace_view::LARGE_FILE_BYTES / 2;
        for i in 0..size.div_ceil(chunk) {
            fs::File::create(path.join(format!("weight-{i}.bin")))
                .unwrap()
                .set_len(chunk.min(size - i * chunk))
                .unwrap();
        }
        let head =
            workspace::snapshot_node_for_run(path, &source, "n0", Some(&rt.state.run_id)).unwrap();
        rt.finish(&parent.execution, Ok((head, "done".into())))
            .unwrap();
        parent.execution.worktree
    }

    #[cfg(feature = "fixture")]
    #[test]
    fn checkout_rechecks_headroom_after_dispatch_and_can_retry() {
        let temp = tempfile::tempdir().unwrap();
        let mut rt = run(temp.path(), true, 1);
        let volume = volume();
        let space = |bytes| TEST_SPACE.set(Some((volume, bytes)));
        space(HEADROOM + 2 * MIN_COPY);
        let mut job = rt.jobs().unwrap().remove(0);
        rt.attach_job_source(&mut job, &[]).unwrap();
        assert_eq!(RESERVED.lock().unwrap()[&volume], MIN_COPY);

        // An external writer consumed the checkout allowance after dispatch.
        // The remaining headroom must not be spent on the worker's files.
        space(HEADROOM);
        let root = rt.root.clone();
        let prepare = |rt: &mut Runtime, job: &Job| {
            perform(
                job,
                &root,
                &[],
                |_| {},
                |head| {
                    rt.emit(EventKind::Prepared {
                        execution_id: job.execution.id.clone(),
                        head,
                    })?;
                    Err("reached Prepared".into())
                },
            )
            .unwrap_err()
        };
        let error = prepare(&mut rt, &job);
        assert!(error.as_str().contains("磁盘空间不足"), "{error}");
        assert!(
            error.as_str().contains("513 MiB") && error.as_str().contains("512 MiB"),
            "{error}"
        );
        assert!(!Path::new(&job.execution.worktree)
            .join("README.md")
            .exists());
        rt.finish(&job.execution, Err(error)).unwrap();
        assert!(rt.disk_permits.is_empty());
        assert!(!RESERVED.lock().unwrap().contains_key(&volume));
        assert!(rt.jobs().unwrap().is_empty());
        assert!(rt.state.can_resume());

        // Resume under low space yields a scheduling pause, not another
        // failed attempt. Restore exactly one copy's allowance and retry.
        rt.pause(false).unwrap();
        assert!(rt.jobs().unwrap().is_empty());
        assert!(rt.state.paused);
        assert_eq!(rt.state.executions.len(), 1);
        space(HEADROOM + MIN_COPY);
        rt.pause(false).unwrap();
        let retry = rt.jobs().unwrap().remove(0);
        assert_eq!(retry.execution.attempt, 2);
        assert!(!retry.source_direct && !retry.materialize_source);
        assert_eq!(prepare(&mut rt, &retry).as_str(), "reached Prepared");
        assert!(rt.disk_permits.is_empty());
        assert!(!RESERVED.lock().unwrap().contains_key(&volume));
        TEST_SPACE.set(None);
    }

    #[cfg(feature = "fixture")]
    #[test]
    fn handoff_needs_no_second_copy_with_only_headroom_left() {
        let temp = tempfile::tempdir().unwrap();
        let mut rt = graph_run(temp.path(), true, 2, &[(0, 1)]);
        let volume = volume();
        TEST_SPACE.set(Some((volume, HEADROOM + 2 * MIN_COPY)));
        let parent = finish_parent(&mut rt, 42);
        TEST_SPACE.set(Some((volume, HEADROOM)));
        let jobs = rt.jobs().unwrap();
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].execution.worktree, parent);
        assert!(jobs[0].inherit_workspace && !jobs[0].source_direct);
        assert!(!rt.state.paused && !RESERVED.lock().unwrap().contains_key(&volume));
        TEST_SPACE.set(None);
    }

    #[cfg(feature = "fixture")]
    #[test]
    fn capped_private_queue_skips_an_unaffordable_fork_for_a_handoff() {
        let temp = tempfile::tempdir().unwrap();
        // The longer branch ranks first, but only the two shorter branches
        // can run without another copy. The cap still allows just one job.
        let mut rt = graph_run(
            temp.path(),
            true,
            8,
            &[(0, 2), (0, 3), (1, 4), (2, 5), (6, 7)],
        );
        rt.state.config.as_mut().unwrap().max_parallel = 1;
        let volume = volume();
        TEST_SPACE.set(Some((volume, HEADROOM + 2 * MIN_COPY)));
        finish_parent(&mut rt, 42);
        let parent = finish_parent(&mut rt, 56);
        finish_parent(&mut rt, 72);
        TEST_SPACE.set(Some((volume, HEADROOM)));
        let jobs = rt.jobs().unwrap();
        assert_eq!(
            jobs.len(),
            1,
            "a waiting fork must not block a free handoff"
        );
        assert_eq!(jobs[0].execution.node, "n4");
        assert_eq!(jobs[0].execution.worktree, parent);
        assert!(jobs[0].inherit_workspace && !rt.state.paused);
        assert_eq!(rt.state.nodes["n2"].status, "waiting");
        assert_eq!(rt.state.nodes["n7"].status, "waiting");
        TEST_SPACE.set(Some((volume, HEADROOM + 2 * MIN_COPY)));
        assert!(rt.jobs().unwrap().is_empty(), "respect the worker cap");
        TEST_SPACE.set(None);
    }

    #[cfg(feature = "fixture")]
    #[test]
    fn cancelled_preflight_returns_all_reservations_without_admitting_work() {
        use crate::scheduler::DispatchMode;
        let temp = tempfile::tempdir().unwrap();
        let mut rt = run(temp.path(), true, 1);
        let volume = volume();
        TEST_SPACE.set(Some((volume, HEADROOM + 2 * MIN_COPY)));
        let mut slot = BatchPreflight::default();
        let mut jobs = vec![];
        rt.collect_dispatch(DispatchMode::Normal, &[], &mut jobs, None, Some(&mut slot))
            .unwrap();
        assert!(slot.run_pending());
        assert_eq!(RESERVED.lock().unwrap()[&volume], 2 * MIN_COPY);
        rt.pause(true).unwrap();
        rt.collect_dispatch(DispatchMode::Normal, &[], &mut jobs, None, Some(&mut slot))
            .unwrap();
        assert!(!slot.run_pending());
        assert!(!RESERVED.lock().unwrap().contains_key(&volume));
        assert!(jobs.is_empty() && rt.state.executions.is_empty());
        rt.pause(false).unwrap();
        assert_eq!(rt.jobs().unwrap().len(), 1);
        TEST_SPACE.set(None);
    }

    #[cfg(feature = "fixture")]
    #[test]
    fn fork_budget_counts_the_larger_unpublished_parent() {
        let temp = tempfile::tempdir().unwrap();
        let mut rt = graph_run(temp.path(), true, 3, &[(0, 1), (0, 2)]);
        let volume = volume();
        TEST_SPACE.set(Some((volume, HEADROOM + 2 * MIN_COPY)));
        finish_parent(&mut rt, 24 * MIB);
        // A 32 MiB allowance can fit one 24 MiB fork, not two.
        let forks = rt.jobs().unwrap();
        assert_eq!(forks.len(), 1);
        assert!(!forks[0].inherit_workspace && !forks[0].source_direct);
        assert!(rt.jobs().unwrap().is_empty());
        assert!(!rt.state.paused);
        TEST_SPACE.set(None);
    }

    #[cfg(feature = "fixture")]
    #[test]
    fn strict_pause_is_durable_precedes_started_and_rechecks_on_continue() {
        let temp = tempfile::tempdir().unwrap();
        let volume = volume();
        TEST_SPACE.set(Some((volume, HEADROOM + MIN_COPY)));
        let mut rt = run(temp.path(), true, 1);
        assert!(rt.jobs().unwrap().is_empty());
        let replay = rt.store.load(&rt.state.run_id).unwrap();
        assert!(replay.paused && replay.executions.is_empty() && replay.private_batch.is_empty());
        assert!(
            matches!(replay.events.last().unwrap().kind, EventKind::WorkspaceDiskPaused {
            required_bytes, available_bytes: Some(free), ..
        } if required_bytes == HEADROOM + MIN_COPY * 2 && free == HEADROOM + MIN_COPY)
        );
        let metadata = crate::snapshot_view::snapshot_metadata(&replay).unwrap();
        assert_eq!(
            metadata["events"].as_array().unwrap().last().unwrap()["type"],
            "workspace_disk_paused"
        );
        drop(rt);
        let mut rt = Runtime::open(temp.path()).unwrap();
        assert_eq!(rt.state.run_id, replay.run_id);
        assert!(rt.state.paused && rt.disk_permits.is_empty());
        rt.pause(false).unwrap();
        assert!(rt.jobs().unwrap().is_empty() && rt.state.paused);
        TEST_SPACE.set(Some((volume, HEADROOM + 2 * MIN_COPY)));
        rt.pause(false).unwrap();
        let jobs = rt.jobs().unwrap();
        assert_eq!(jobs.len(), 1);
        assert!(!jobs[0].source_direct);
        assert_eq!(jobs[0].execution.attempt, 1);
        TEST_SPACE.set(None);
    }

    #[cfg(feature = "fixture")]
    #[test]
    fn shared_source_bypasses_disk_admission() {
        let temp = tempfile::tempdir().unwrap();
        TEST_SPACE.set(Some((volume(), 0)));
        let mut rt = run(temp.path(), false, 3);
        let jobs = rt.jobs().unwrap();
        assert_eq!(jobs.len(), 3);
        assert!(jobs.iter().all(|job| job.source_direct));
        TEST_SPACE.set(None);
    }
}
