//! A Run owns a branch of Planner logs, not just its latest planning ID.
//! Keep list and diff readers on the same order, workspace and byte cut.
use super::*;
use std::io::Read;

pub(crate) struct PlannerLog {
    pub(super) id: String,
    worktree: Option<String>,
    pub(super) end: Option<u64>,
}

#[cfg(test)]
#[test]
fn planner_history_requires_a_recorded_turn_not_a_snapshot_label() {
    let mut state = Snapshot { mode: crate::model::CompileState { planning_id: Some("turn".into()), ..Default::default() }.into(), ..Snapshot::default() };
    assert!(PlannerLog::for_run(&state).is_empty());
    state.events.push(crate::model::Event {
        sequence: 1, timestamp: 1,
        kind: crate::model::EventKind::PlannerWorkspaceSelected {
            planning: crate::model::PlanningSummary { planning_id: "turn".into(), ..Default::default() },
        },
    });
    let logs = PlannerLog::for_run(&state);
    assert_eq!(logs.len(), 1);
    assert_eq!(logs[0].id, "turn");
}

impl PlannerLog {
    pub(crate) fn for_run(state: &Snapshot) -> Vec<Self> {
        if state.is_direct() {
            return Vec::new();
        }
        let branch = state.planner_branch();
        let log = |id: &str, end| Self {
            id: id.to_owned(),
            worktree: state
                .indexes.planning_turns
                .get(id)
                .or_else(|| {
                    state.mode.compile()
                        .and_then(|graph| graph.planning.as_ref())
                        .filter(|turn| turn.planning_id == id)
                })
                .and_then(|turn| turn.worktree.clone()),
            end,
        };
        branch.logs().map(|(id, _, extent)| log(id, extent.limit())).collect()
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

    pub(crate) fn feed_diff(
        &self,
        acc: &mut file_diff::TranscriptDiffAccumulator,
        root: &Path,
        repo: &str,
        limit: usize,
    ) {
        if let Some(jsonl) = self.read(root, limit) {
            acc.feed_jsonl(&jsonl, self.worktree(repo), repo, false);
        }
    }

    fn summary(&self, root: &Path, repository: &str) -> Option<FileChangeSummary> {
        let text = self.read(root, MAX_TRANSCRIPT_SUMMARY_BYTES)?;
        Some(parse_jsonl_file_changes(
            &text,
            Some(&Actor::Planner),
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
        if self.end? == 0 {
            return None;
        }
        let Some(text) = root.and_then(|root| self.read(root, MAX_TRANSCRIPT_SUMMARY_BYTES)) else {
            return Some(FileChangeSummary::default().with_incomplete(true));
        };
        Some(history::retained_summary(&text, Some(&Actor::Planner), &self.id, self.worktree(repo), repo))
    }
}
