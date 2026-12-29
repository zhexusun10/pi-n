//! Resolve immutable input sizes outside the Run lock. Forks can check out a
//! parent's tree directly, which may be much larger than the source snapshot.
use super::*;

#[derive(PartialEq, Eq)]
pub(in crate::runtime) struct Inputs {
    heads: BTreeMap<String, BTreeSet<String>>,
    alternatives: BTreeSet<String>,
    idle: Vec<PathBuf>,
    can_reuse: bool,
}

impl Inputs {
    pub(in crate::runtime) fn selected(&self, id: &str) -> bool {
        self.heads.contains_key(id) && !self.alternatives.contains(id)
    }

    pub(in crate::runtime) fn alternative(&self, id: &str) -> bool {
        self.alternatives.contains(id)
    }

    pub fn for_batch(
        runtime: &Runtime,
        ready: &[Node],
        alternatives: &[Node],
        planned_private: &BTreeSet<String>,
    ) -> Self {
        let state = &runtime.state;
        let mut nodes = BTreeMap::new();
        let mut can_reuse = false;
        for node in ready.iter().chain(alternatives) {
            if !planned_private.contains(&node.id) {
                continue;
            }
            let current = &state.nodes[&node.id];
            // Only rule out reuse for new roots. Continuations and handoffs
            // need the scheduler's physical ownership checks first.
            can_reuse |= current.continuation
                || current.human_instruction
                || current.feedback_workspace.is_some()
                || current.head.is_some();
            let heads = nodes.entry(node.id.clone()).or_insert_with(BTreeSet::new);
            if let Some(head) = &current.head {
                heads.insert(head.clone());
            }
            heads.extend(current.feedback_inputs.values().cloned());
            if let Some(feedback) = &current.feedback_workspace {
                heads.extend(feedback.sources().map(|source| source.head));
            }
        }
        for edge in state.graph.edges.iter().filter(|edge| !edge.feedback) {
            if let Some(heads) = nodes.get_mut(&edge.to) {
                if state.nodes[&edge.to].pending_intent() == TurnIntent::Standalone {
                    continue;
                }
                can_reuse = true;
                if let Some(head) = &state.nodes[&edge.from].head {
                    heads.insert(head.clone());
                }
            }
        }
        for heads in nodes.values_mut() {
            heads.retain(|head| state.published.needs_writeback(head));
        }
        let alternatives = alternatives
            .iter()
            .filter(|node| nodes.contains_key(&node.id))
            .map(|node| node.id.clone())
            .collect();
        Self {
            heads: nodes,
            alternatives,
            idle: reuse::candidates(runtime),
            can_reuse,
        }
    }
}

#[cfg(test)]
#[test]
fn tight_budget_probes_cold_and_pinned_inputs_without_discounting_the_snapshot() {
    let temp = tempfile::tempdir().unwrap();
    let source = temp.path().join("src");
    let work = temp.path().join("slots");
    fs::create_dir(&source).unwrap();
    fs::create_dir(&work).unwrap();
    let bytes = 32 * MIB;
    crate::native_copy::sparse::fixture(&source.join("weights"), bytes);
    let inputs = Inputs {
        heads: BTreeMap::from([("a".into(), BTreeSet::new()), ("b".into(), BTreeSet::new())]),
        alternatives: BTreeSet::new(),
        idle: vec![],
        can_reuse: false,
    };
    let volume = Uuid::new_v4().as_u128() as u64;
    TEST_SPACE.set(Some((volume, HEADROOM + copy_cost(bytes) + 2 * MIN_COPY)));
    let estimate = Estimate::measure(&source, work.clone(), "", true, &inputs).unwrap();
    assert_eq!(estimate.snapshot.as_ref().unwrap().1, copy_cost(bytes));
    assert_eq!(estimate.costs["a"], MIN_COPY);
    assert!(!estimate.reserve().unwrap().limited);
    let head = workspace::snapshot_repository(&source).unwrap();
    fs::remove_file(source.join("weights")).unwrap();
    TEST_SPACE.set(Some((volume, HEADROOM + MIN_COPY)));
    let pinned = Estimate::measure(&source, work.clone(), &head, false, &inputs).unwrap();
    assert_eq!(pinned.costs["b"], MIN_COPY);
    assert!(pinned.reserve().unwrap().limited);
    assert_eq!(fs::read_dir(&work).unwrap().count(), 0, "probe leaked");
    let record = workspace::shadow_repo_dir(&source)
        .unwrap()
        .join("agent-views")
        .join(&head);
    let seed = fs::read_dir(record.join("cow"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    use std::io::Write;
    fs::OpenOptions::new()
        .write(true)
        .open(seed)
        .unwrap()
        .write_all(b"other")
        .unwrap();
    let damaged = Estimate::measure(&source, work.clone(), &head, false, &inputs).unwrap();
    assert_eq!(damaged.costs["a"], copy_cost(bytes));
    assert!(damaged.reserve().is_err());
    fs::remove_file(record.join("large-files.json")).unwrap();
    let fallback = Estimate::measure(&source, work, &head, false, &inputs).unwrap();
    assert_eq!(fallback.costs["a"], copy_cost(bytes));
    assert!(fallback.reserve().is_err());
    TEST_SPACE.set(None);
}

fn copy_cost(bytes: u64) -> u64 {
    bytes.saturating_add(bytes / 10).max(MIN_COPY)
}

pub(in crate::runtime) struct Estimate {
    pub(super) worktrees: PathBuf,
    pub(super) snapshot: Option<(PathBuf, u64)>,
    pub(super) can_reuse: bool,
    pub(super) requested: u64,
    pub(super) costs: BTreeMap<String, u64>,
    pub(super) reuse: reuse::Quotes,
}

impl Estimate {
    pub fn measure(
        repository: &Path,
        worktrees: PathBuf,
        head: &str,
        capture: bool,
        inputs: &Inputs,
    ) -> Result<Self, Shortage> {
        let shadow = workspace::shadow_repo_if_exists(repository)
            .map_err(|e| Shortage::unreadable(repository, e))?;
        let mut sizes = BTreeMap::new();
        let mut size = |id: &str| {
            if !matches!(id.len(), 40 | 64) || !id.bytes().all(|c| c.is_ascii_hexdigit()) {
                return None;
            }
            let path = shadow.as_ref()?;
            *sizes
                .entry(id.to_owned())
                .or_insert_with(|| workspace::checkout_bytes(path, id).ok())
        };
        // Missing historical commits are validated by normal preparation: they
        // may already have been delivered. Never substitute a live tree for a
        // readable pinned baseline, even if the source has since changed.
        let mut live = Vec::new();
        let base = match size(head) {
            Some(bytes) => bytes,
            None => estimate_source(repository, &mut live, !inputs.idle.is_empty())?,
        };
        let mut costs = BTreeMap::new();
        for (node, heads) in &inputs.heads {
            // Count the common baseline only once. For joins, budget each
            // distinct parent's positive growth over that baseline.
            let bytes = heads
                .iter()
                .filter_map(|id| size(id))
                .fold(base, |total, bytes| {
                    total.saturating_add(bytes.saturating_sub(base))
                });
            costs.insert(node.clone(), copy_cost(bytes));
        }
        // Plain directories also need materialization after their shadow was
        // reclaimed, even if a previous source head survives in Run history.
        let snapshot = if capture || (shadow.is_none() && !workspace::is_standard_git(repository)) {
            let path = workspace::shadow_repo_dir(repository)
                .map_err(|e| Shortage::unreadable(repository, e))?;
            Some((path, copy_cost(base)))
        } else {
            None
        };
        // Keep the ordinary path probe-free. Only when the full leases would
        // constrain dispatch do we test actual clone/sparse support. A new Git
        // snapshot is still budgeted in full, separately from its checkouts.
        // Backfill candidates compete for the same worker slots. Price them,
        // but never reserve a second set of leases or probe on their behalf.
        let request_bytes = |costs: &BTreeMap<String, u64>| {
            costs
                .iter()
                .filter(|(node, _)| !inputs.alternatives.contains(*node))
                .fold(0u64, |total, (_, bytes)| total.saturating_add(*bytes))
        };
        let requested = request_bytes(&costs);
        let mut reuse = reuse::Quotes::new();
        if !inputs.idle.is_empty() || costs.values().any(|cost| *cost > MIN_COPY) {
            let destination = Destination::probe(worktrees.clone())?;
            let overhead = match snapshot.as_ref() {
                Some((path, bytes))
                    if Destination::probe(path.clone())?.volume == destination.volume =>
                {
                    *bytes
                }
                _ => 0,
            };
            let free = destination.available(&RESERVED.lock().unwrap_or_else(|e| e.into_inner()));
            let capacity = free.saturating_sub(HEADROOM).saturating_sub(overhead);
            // Never hash an entire idle cache when the shared snapshot
            // alone already exceeds the physical budget.
            if free >= HEADROOM
                && free - HEADROOM >= overhead
                && requested > capacity
                && !inputs.idle.is_empty()
            {
                reuse = reuse::ReuseProbe {
                    repository,
                    worktrees: &worktrees,
                    head,
                    base,
                    live: &live,
                }
                .measure(&inputs.idle, &inputs.heads);
            }
            if capacity >= MIN_COPY && requested > capacity {
                live.retain(|(_, len)| *len >= crate::workspace_view::LARGE_FILE_BYTES);
                let mut measured = BTreeMap::new();
                let mut adjusted = |id: &str, bytes: u64| {
                    *measured.entry(id.to_owned()).or_insert_with(|| {
                        let saved = crate::workspace_view::checkout_savings(
                            repository, &worktrees, id, &live,
                        );
                        copy_cost(bytes.saturating_sub(saved))
                    })
                };
                let baseline = adjusted(head, base);
                for (node, heads) in &inputs.heads {
                    // A single-parent fork may use either the recorded base
                    // or its parent. Never extrapolate savings across joins.
                    let cost = match heads.len() {
                        0 => baseline,
                        1 => {
                            let parent = heads.first().unwrap();
                            let Some(bytes) = size(parent) else { continue };
                            baseline.max(adjusted(parent, bytes))
                        }
                        _ => continue,
                    };
                    if cost < costs[node] {
                        // Only a cold slot can prime these files. If no idle
                        // slot was verified, don't fall back to an arbitrary
                        // nonempty directory with the cold-copy discount.
                        reuse.entry(node.clone()).or_default();
                    }
                    costs.insert(node.clone(), cost);
                }
            }
        }
        Ok(Self {
            worktrees,
            snapshot,
            can_reuse: inputs.can_reuse,
            reuse,
            requested: request_bytes(&costs),
            costs,
        })
    }
}
