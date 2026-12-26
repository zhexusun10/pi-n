//! A Run owns a branch of Planner logs, not just its latest planning ID.
//! Keep list and diff readers on the same order, workspace and byte cut.
use super::*;
use crate::model::EventKind;
use std::io::Read;

/// A follow-up (even an aborted one) can write after a worker. Retain the
/// first event of each attempt, not its terminal summary or wall clock.
/// Older snapshots can lack start events: keep their original Planner-first
/// fallback and never reorder Direct's append-only execution list.
#[derive(Default)]
pub(crate) struct WriterOrder {
    serial: bool,
    plans: HashMap<String, i64>,
    workers: HashMap<String, i64>,
    publication: Option<i64>,
}

impl WriterOrder {
    pub(crate) fn for_run(state: &Snapshot) -> Self {
        let mut order = Self {
            serial: state.plan_type.as_deref() == Some("serial"),
            ..Default::default()
        };
        if order.serial {
            return order;
        }
        for event in &state.events {
            match &event.kind {
                EventKind::Started { execution, .. } | EventKind::MergerStarted { execution } => {
                    order.workers.insert(execution.id.clone(), event.sequence);
                }
                EventKind::PublicationCompleted { .. } => order.publication = Some(event.sequence),
                _ => {
                    if let Some(id) = event.planner_id() {
                        if !order.plans.contains_key(id) {
                            order.plans.insert(id.to_owned(), event.sequence);
                        }
                    }
                }
            }
        }
        order
    }

    pub(crate) fn planner(&self, log: &PlannerLog) -> (i64, u64) {
        (self.plans.get(&log.id).copied().unwrap_or(i64::MIN), 0)
    }

    pub(crate) fn execution(&self, id: &str, started_at: u64) -> (i64, u64) {
        if self.serial {
            (0, 0)
        } else {
            (self.workers.get(id).copied().unwrap_or(i64::MIN + 1), started_at)
        }
    }

    pub(crate) fn publication(&self) -> (i64, u64) {
        (self.publication.unwrap_or(i64::MAX), 0)
    }
}

pub(crate) struct PlannerLog {
    pub(super) id: String,
    worktree: Option<String>,
    pub(super) end: Option<u64>,
}

impl PlannerLog {
    pub(crate) fn for_run(state: &Snapshot) -> Vec<Self> {
        if state.plan_type.as_deref() == Some("serial") {
            return Vec::new();
        }
        let branch = state.planner_branch();
        let log = |id: &str, end| Self {
            id: id.to_owned(),
            worktree: state
                .planning_turns
                .get(id)
                .or_else(|| {
                    state
                        .planning
                        .as_ref()
                        .filter(|turn| turn.planning_id == id)
                })
                .and_then(|turn| turn.worktree.clone()),
            end,
        };
        let mut logs: Vec<_> = branch
            .logs()
            .map(|(id, _, extent)| log(id, extent.limit()))
            .collect();
        // A partial/legacy snapshot may name a turn without its start event.
        if let Some(id) = state.planning_id.as_deref().filter(|id| !id.is_empty()) {
            if branch.planning_active(id) && !logs.iter().any(|item| item.id == id) {
                logs.push(log(id, branch.end_offset(id)));
            }
        }
        logs
    }

    pub(crate) fn worktree<'a>(&'a self, repository: &'a str) -> &'a str {
        self.worktree
            .as_deref()
            .filter(|path| !path.is_empty())
            .unwrap_or(repository)
    }

    pub(crate) fn read(&self, root: &Path, limit: usize) -> Option<String> {
        if self.id.is_empty()
            || !self
                .id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return None;
        }
        let planning = root.join("planning").canonicalize().ok()?;
        let path = planning.join(&self.id).join("planner.jsonl");
        let log = crate::path_safety::real_child_path(&planning, &path, true)
            .ok()
            .flatten()?;
        let mut options = fs::OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        }
        let file = options.open(log).ok()?;
        let meta = file.metadata().ok()?;
        let end = self.end.unwrap_or(meta.len());
        if !meta.is_file() || end == 0 || end > meta.len() || end > limit as u64 {
            return None;
        }
        let mut text = String::new();
        file.take(end).read_to_string(&mut text).ok()?;
        (text.len() as u64 == end).then_some(text)
    }

    fn summary(&self, root: &Path, repository: &str) -> Option<FileChangeSummary> {
        let text = self.read(root, 4 * 1024 * 1024)?;
        Some(parse_jsonl_file_changes(
            &text,
            "planner",
            &self.id,
            self.worktree(repository),
            repository,
            false,
        ))
    }

    // Only full attempts may populate the per-ID cache. A retained prefix is
    // branch-specific and must never read or overwrite the abandoned suffix.
    pub(super) fn warm(&self, run: &str, token: CacheToken, root: &Path, repo: &str) {
        if self.end.is_some() {
            return;
        }
        let key = (run.to_owned(), self.id.clone());
        let cold = |guard: &FileChangesCache| {
            token == guard.planning_token(&key)
                && !guard.planning_changes.contains_key(&key)
                && !guard.planning_live.contains_key(&key)
        };
        if !cache().lock().ok().is_some_and(|guard| cold(&guard)) {
            return;
        }
        let Some(summary) = self.summary(root, repo) else {
            return;
        };
        if let Ok(mut guard) = cache().lock() {
            if cold(&guard) {
                guard.note_rebuild(run);
                guard.planning_changes.insert(key, summary);
            }
        }
    }

    pub(super) fn prefix_summary(
        &self,
        root: Option<&Path>,
        repo: &str,
    ) -> Option<FileChangeSummary> {
        self.end?;
        self.summary(root?, repo)
    }
}
