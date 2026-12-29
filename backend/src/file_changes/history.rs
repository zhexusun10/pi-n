//! Shared history for the Run list and individual file previews. Capture only
//! writer identities, immutable boundaries and branch cuts under the Run lock.
//! Readers can then resolve one path or all paths without replaying the Run.
use super::{
    bash_verify, cache, FileChangeItem, FileChangeSummary, FileChangesCache,
    PlannerLog,
};
use crate::model::{Actor, EventKind, Execution, Snapshot};
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
};

/// A whole document supersedes older attempts, including a measured delta.
/// Within one attempt the actual snapshot always outranks its tool transcript.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Coverage {
    Snapshot,
    Rewrite,
    Delta,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Merge {
    Keep,
    Replace,
    Append,
}

impl Coverage {
    pub(super) fn of(item: &FileChangeItem) -> Self {
        match item.source.as_deref() {
            Some("git" | bash_verify::VERIFIED_SOURCE) => Self::Snapshot,
            Some("write") => Self::Rewrite,
            _ => Self::Delta,
        }
    }

    pub(crate) fn merge(self, next: Self, same_writer: bool) -> Merge {
        match (self, next) {
            (_, Self::Snapshot) => Merge::Replace,
            (Self::Snapshot, Self::Rewrite) if same_writer => Merge::Keep,
            (_, Self::Rewrite) => Merge::Replace,
            (Self::Snapshot, Self::Delta) => Merge::Keep,
            (_, Self::Delta) => Merge::Append,
        }
    }
}

pub(crate) type Position = (i64, u64);

/// Both the full execution and the output-free preview record implement this.
/// Keep selection, ordering and Planner insertion independent of the payload.
pub(crate) trait Attempt {
    fn key(&self) -> (&str, u64);
}

impl Attempt for Execution {
    fn key(&self) -> (&str, u64) {
        (&self.id, self.started_at)
    }
}

pub(crate) enum Writer<'a, E> {
    Planner(&'a PlannerLog),
    Execution(&'a E),
}

pub(crate) struct PublicationSpan {
    pub repository: PathBuf,
    pub base: String,
    pub head: String,
    pub position: Position,
}

#[derive(Default)]
pub(crate) struct ChangeHistory {
    serial: bool,
    plans: HashMap<String, i64>,
    workers: HashMap<String, i64>,
    last_publication: Option<i64>,
    // A missing key permits the full attempt. Zero never permits a log read.
    limits: HashMap<String, usize>,
    edited: bool,
    pub planner: Vec<PlannerLog>,
    // Oldest first. Exclude a retained receipt once a newer batch is active.
    publications: Vec<PublicationSpan>,
}

impl ChangeHistory {
    pub(crate) fn for_run(state: &Snapshot) -> Self {
        Self::capture(state, None)
    }

    pub(crate) fn capture(state: &Snapshot, scope: Option<&[String]>) -> Self {
        let scoped = scope.is_some();
        let mut history = Self {
            serial: state.is_direct(),
            ..Default::default()
        };
        // Explicit attempt views intentionally retain the original execution.
        // Aggregate readers use the same branch windows as search and replay.
        if !scoped {
            history.edited = state.events.iter().any(|event| {
                matches!(
                    event.kind,
                    EventKind::ConversationEdited { .. }
                        | EventKind::PlannerConversationEdited { .. }
                )
            });
            if history.edited
                || !state.superseded_execution_ids.is_empty()
                || state.mode.compile().is_some_and(|graph| !graph.mergers.is_empty())
            {
                let branch = state.execution_branch();
                let retired = state
                    .superseded_execution_ids
                    .iter()
                    .map(String::as_str)
                    .collect();
                for exec in state.attempts() {
                    if let Some(end) = branch.extent(&retired, &exec.id).limit() {
                        history.limits.insert(exec.id.clone(), end);
                    }
                }
            }
        }
        if history.serial || scope.is_some_and(|ids| ids.len() <= 1) {
            return history;
        }
        if !scoped {
            history.planner = PlannerLog::for_run(state);
        }
        let mut base = "";
        let mut started = None;
        let mut newer_batch = false;
        // Use the first event of each attempt, not the terminal summary or
        // the wall clock. Mergers and workers share the same sequence.
        for event in &state.events {
            match &event.kind {
                EventKind::Started { execution, .. } | EventKind::MergerStarted { execution } => {
                    history.workers.insert(execution.id.clone(), event.sequence);
                }
                _ if scoped => {}
                EventKind::Approved { base: head } | EventKind::SourceSnapshotted { head }
                    if !head.is_empty() =>
                {
                    base = head;
                }
                EventKind::ExecutionBatchStarted { .. } => newer_batch = true,
                EventKind::PublicationStarted { repository, .. } => {
                    started = (!repository.is_empty() && !base.is_empty()).then_some((repository, base));
                }
                // A graph edit retires its old delivery. The sidecar can still
                // contain the last whole publication until a new one commits.
                EventKind::ConversationEdited {
                    source_direct: false,
                    ..
                } => {
                    history.publications.clear();
                    history.last_publication = None;
                    started = None;
                }
                EventKind::PublicationCompleted { head } => {
                    let Some((repository, input)) = started.take() else { continue };
                    if head.is_empty() { continue; }
                    history.last_publication = Some(event.sequence);
                    newer_batch = false;
                    history.publications.push(PublicationSpan {
                        repository: PathBuf::from(repository),
                        base: input.to_owned(),
                        head: head.clone(),
                        position: (event.sequence, 0),
                    });
                }
                kind => {
                    if let EventKind::GraphRevised {
                        source_head: Some(head),
                        ..
                    }
                    | EventKind::ManualGraphRevised {
                        source_head: Some(head),
                        ..
                    } = kind
                    {
                        if !head.is_empty() {
                            base = head;
                        }
                    }
                    if let Some(id) = event.planner_id() {
                        if !history.plans.contains_key(id) {
                            history.plans.insert(id.to_owned(), event.sequence);
                        }
                    }
                }
            }
        }
        // The receipt can retire a published range, but cannot invent one.
        if newer_batch || history.latest().is_some_and(|span| {
            state.mode.compile().and_then(|graph| graph.publication.as_ref())
                .and_then(|p| p.head.as_ref()) != Some(&span.head)
        }) {
            history.publications.clear();
        }
        // A partial snapshot may append its fallback Planner log without a
        // corresponding event. Put that writer first on both read paths.
        let plans = &history.plans;
        history
            .planner
            .sort_by_key(|log| plans.get(&log.id).copied().unwrap_or(i64::MIN));
        history
    }

    fn plan(&self, log: &PlannerLog) -> Position {
        (self.plans.get(&log.id).copied().unwrap_or(i64::MIN), 0)
    }

    pub(crate) fn execution(&self, attempt: &impl Attempt) -> Position {
        let (id, started_at) = attempt.key();
        // Stable sorting preserves Direct's append order, even under clock skew.
        if self.serial {
            (0, 0)
        } else {
            (
                self.workers.get(id).copied().unwrap_or(i64::MIN + 1),
                started_at,
            )
        }
    }

    /// An explicit selection may address an older attempt. The aggregate
    /// keeps only the visible prefix of a retired writer, if any.
    /// ID ordering is never execution order.
    pub(crate) fn select<'a, E: Attempt + 'a>(
        &self,
        attempts: impl Iterator<Item = &'a E>,
        scope: Option<&[String]>,
    ) -> Vec<&'a E> {
        let ids = scope.map(|ids| ids.iter().map(String::as_str).collect::<HashSet<_>>());
        let mut selected: Vec<_> = attempts
            .filter(|&attempt| {
                ids.as_ref().map_or_else(
                    || self.limit(attempt.key().0) != Some(0),
                    |ids| ids.contains(attempt.key().0),
                )
            })
            .collect();
        if !self.serial {
            selected.sort_by_key(|attempt| self.execution(*attempt));
        }
        selected
    }

    pub(crate) fn limit(&self, id: &str) -> Option<usize> {
        self.limits.get(id).copied()
    }

    pub(crate) fn edited(&self) -> bool {
        self.edited || !self.limits.is_empty()
    }

    /// Merge the ordered result of select() (or any subsequence of it) and
    /// the branch's cut logs in linear time. No copying or reading log bodies.
    pub(crate) fn writers<'a, E: Attempt + 'a>(
        &'a self,
        selected: &'a [&'a E],
        include_planner: bool,
    ) -> impl Iterator<Item = (Position, Writer<'a, E>)> + 'a {
        let mut workers = selected
            .iter()
            .map(|&exec| (self.execution(exec), exec))
            .peekable();
        let planner = if include_planner {
            &self.planner[..]
        } else {
            &[]
        };
        let mut plans = planner.iter().map(|log| (self.plan(log), log)).peekable();
        std::iter::from_fn(move || {
            if let Some((at, log)) =
                plans.next_if(|(at, _)| workers.peek().is_none_or(|(worker, _)| at < worker))
            {
                return Some((at, Writer::Planner(log)));
            }
            workers
                .next()
                .map(|(at, exec)| (at, Writer::Execution(exec)))
        })
    }

    pub(crate) fn plans_after(&self, position: Position) -> &[PlannerLog] {
        &self.planner[self
            .planner
            .partition_point(|log| self.plan(log) <= position)..]
    }

    pub(super) fn latest(&self) -> Option<&PublicationSpan> {
        self.publications.last()
    }

    pub(super) fn published_rows<'a>(
        &self,
        guard: &'a FileChangesCache,
        run: &str,
    ) -> Option<(Position, &'a FileChangeSummary)> {
        Some(((self.last_publication?, 0), guard.publication_changes.get(run)?))
    }

    /// A missing Git object and a confirmed lack of changes are different.
    /// The saved rows can prove a path belonged to the latest publication
    /// even when its Git objects have been reclaimed and it has no node ID.
    pub(crate) fn published_path<T>(
        &self,
        run: &str,
        path: &str,
        mut read: impl FnMut(&PublicationSpan) -> Option<T>,
        changed: impl Fn(&T) -> bool,
    ) -> Option<PublishedPath<T>> {
        let latest = self.latest()?;
        let mut missing = None;
        for span in self.publications.iter().rev() {
            match read(span) {
                Some(value) if changed(&value) => {
                    return Some(match missing {
                        Some(at) => PublishedPath::Covered { at, patch: None },
                        None => PublishedPath::Covered {
                            at: span.position,
                            patch: Some(value),
                        },
                    });
                }
                Some(_) => {}
                None => {
                    if span.position == latest.position {
                        let known = cache().lock().ok().and_then(|guard| {
                            let (_, rows) = self.published_rows(&guard, run)?;
                            // Publication summaries use the Git path map's key
                            // order. Only a projection copy is ranked for the UI.
                            (!rows.incomplete).then(|| {
                                rows.files
                                    .binary_search_by(|row| row.path.as_str().cmp(path))
                                    .is_ok()
                            })
                        });
                        match known {
                            Some(true) => {
                                return Some(PublishedPath::Covered {
                                    at: span.position,
                                    patch: None,
                                })
                            }
                            Some(false) => continue,
                            None => {}
                        }
                    }
                    missing.get_or_insert(span.position);
                }
            }
        }
        Some(match missing {
            Some(at) => PublishedPath::Uncertain { at },
            None => PublishedPath::Unchanged { at: latest.position },
        })
    }
}

/// A branch cursor is an exclusive byte end in the original execution log.
/// Check SQLite's exact range, including UTF-8 boundaries. An inline tail
/// cannot stand in for the beginning of an evicted or truncated log.
pub(crate) fn retained_transcript(
    store: Option<&crate::store::Store>,
    run: &str,
    id: &str,
    end: usize,
    inline: &str,
    recorded: usize,
) -> Option<String> {
    if end == 0 || end > super::MAX_TRANSCRIPT_SUMMARY_BYTES {
        return None;
    }
    if let Some(store) = store {
        let page = store.execution_log_page(run, id, 0, end).ok()?;
        return (page.next_offset == end && page.content.len() == end).then_some(page.content);
    }
    if recorded > inline.len() {
        return None;
    }
    Some(inline.get(..end)?.to_owned())
}

/// A Bash lead cannot be verified against the end of a discarded branch.
pub(super) fn retained_summary(
    text: &str,
    owner: Option<&Actor>,
    id: &str,
    worktree: &str,
    repo: &str,
) -> FileChangeSummary {
    let summary = super::parse_jsonl_file_changes(text, owner, id, worktree, repo, false);
    if !summary.files.iter().any(bash_verify::is_unverified) {
        return summary;
    }
    let rows = summary
        .files
        .into_iter()
        .filter(|row| !bash_verify::is_unverified(row))
        .collect();
    FileChangeSummary::from_files(rows, false, None).with_incomplete(true)
}

pub(crate) enum PublishedPath<T> {
    /// The path changed. A reclaimed patch cannot be replaced by older evidence.
    Covered {
        at: Position,
        patch: Option<T>,
    },
    /// Reclamation left no path index. An explicitly owned Direct preview
    /// may still prove the result without relying on that publication.
    Uncertain {
        at: Position,
    },
    Unchanged { at: Position },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_receipt_alone_cannot_establish_a_publication_diff() {
        let mut state = Snapshot {
            mode: crate::model::CompileState {
                base: "not-an-event".into(),
                publication: Some(crate::model::Publication {
                    repository: "repo".into(), heads: Vec::new(), status: "completed".into(),
                    head: Some("published".into()), error: None, started_at: 1, completed_at: Some(2),
                }),
                ..Default::default()
            }.into(),
            ..Default::default()
        };
        assert!(ChangeHistory::for_run(&state).latest().is_none());
        let event = |sequence, kind| crate::model::Event { sequence, timestamp: 1, kind };
        state.events = vec![
            event(1, EventKind::SourceSnapshotted { head: "base".into() }),
            event(3, EventKind::PublicationCompleted { head: "published".into() }),
        ];
        assert!(ChangeHistory::for_run(&state).latest().is_none());
        state.events.insert(1, event(2, EventKind::PublicationStarted {
            repository: "repo".into(), heads: vec!["input".into()],
        }));
        let history = ChangeHistory::for_run(&state);
        let span = history.latest().unwrap();
        assert_eq!(span.base, "base");
        assert_eq!(span.position, (3, 0));
    }

    #[test]
    fn changed_path_precedence_is_the_same_for_counts_and_previews() {
        use Coverage::*;
        use Merge::*;
        for prior in [Snapshot, Rewrite, Delta] {
            assert_eq!(prior.merge(Snapshot, false), Replace);
            assert_eq!(prior.merge(Rewrite, false), Replace);
        }
        assert_eq!(Snapshot.merge(Rewrite, true), Keep);
        assert_eq!(Snapshot.merge(Delta, false), Keep);
        assert_eq!(Delta.merge(Delta, false), Append);
        assert_eq!(Rewrite.merge(Delta, true), Append);
    }
}
