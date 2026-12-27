//! Model guidance. The wording carries no command, identity or replay semantics.
/// Follow-ups and post-task reviews consume the same one-shot marker. Runtime
/// enforces the rule in `revision_affected` regardless of prompt presentation.
pub(crate) const PLANNER_REWORK_NOTE: &str = "Modifying the task of a node marked completed or awaiting_integration re-runs that node in a fresh session and invalidates all its downstream dependents (they re-run their previous tasks with the updated dependencies' workspace states); unrelated branches keep their work.";
pub(crate) const SHARED_REWORK_NOTE: &str = "Modifying the task of a node marked completed re-runs that node in a fresh session and invalidates all its downstream dependents (they re-run their previous tasks); unrelated branches keep their work.";
