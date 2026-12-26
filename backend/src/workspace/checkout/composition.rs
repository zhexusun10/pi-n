//! Combine independent Git parents, then project and seal their visible
//! project records. Publication can request only the Git composition.
use super::admission::{Slot, View};
use super::materialize::{CheckedOut, Parents};
use super::*;

pub(super) struct Composed<'a> {
    tree: CheckedOut<'a>,
    head: String,
    merger_views: Vec<String>,
}

impl<'a> CheckedOut<'a> {
    pub fn compose(
        self,
        mut resolve: impl FnMut() -> Result<(), String>,
    ) -> Result<Composed<'a>, PreparationError> {
        let path = self.plan.path;
        if self.plan.private {
            crate::workspace_view::clear_merge_patch_evidence(path)?;
        }
        let mut merger_views = Vec::new();
        for incoming in independent_heads(path, self.parents.heads())? {
            if git(path, &["merge-base", "--is-ancestor", &incoming, "HEAD"]).is_ok() {
                continue;
            }
            if let Err(error) = merge_graph_head(path, &incoming) {
                resolve_conflict(path, &incoming, &error, &mut resolve)?;
                if let Ok(merged) = git(path, &["rev-parse", "HEAD"]) {
                    if crate::workspace_view::has_record(&self.plan.source, &merged) {
                        merger_views.push(merged);
                    }
                }
            }
        }
        let head = git(path, &["rev-parse", "HEAD"])?;
        Ok(Composed {
            tree: self,
            head,
            merger_views,
        })
    }
}

/// A Merger is authorized only for the exact unresolved incoming commit.
/// Ordinary Git and filesystem failures retain their original error category.
fn resolve_conflict(
    path: &Path,
    incoming: &str,
    error: &str,
    resolve: &mut impl FnMut() -> Result<(), String>,
) -> Result<(), PreparationError> {
    let pending = git(path, &["rev-parse", "--verify", "MERGE_HEAD"]).ok();
    let unmerged = || git(path, &["diff", "--name-only", "--diff-filter=U"]);
    if pending.as_deref() != Some(incoming) || unmerged()?.is_empty() {
        return Err(PreparationError::Conflict(format!(
            "Workspace composition blocked at {}: {error}",
            path.display()
        )));
    }
    if let Err(merger_error) = resolve() {
        return Err(PreparationError::Conflict(format!("Workspace composition blocked at {}. The conflicted worktree is preserved; retry the node to re-attempt composition.\nMerger: {merger_error}", path.display())));
    }
    // Managed environment scopes remain untracked. Only tracked changes
    // after resolution indicate an unfinished merge.
    if git(path, &["rev-parse", "--verify", "MERGE_HEAD"]).is_ok()
        || !unmerged()?.is_empty()
        || git(path, &["merge-base", "--is-ancestor", incoming, "HEAD"]).is_err()
        || !git(path, &["status", "--porcelain", "--untracked-files=no"])?.is_empty()
    {
        return Err(PreparationError::Conflict(format!("Workspace composition blocked at {}. Merger did not finish a clean merge preserving the incoming parent; the worktree is preserved and retrying the node re-attempts composition.", path.display())));
    }
    Ok(())
}

struct ProjectView {
    base: String,
    inputs: Vec<String>,
    fresh: bool,
}

impl Composed<'_> {
    fn project_view(&self) -> Result<ProjectView, String> {
        let plan = &self.tree.plan;
        let base = &self.tree.base;
        let has_record = |id: &str| crate::workspace_view::has_record(&plan.source, id);
        let fresh = plan.slot == Slot::Fresh && plan.base == *base;
        if let Parents::Direct(head) = &self.tree.parents {
            if fresh && has_record(head) {
                return Ok(ProjectView {
                    base: head.clone(),
                    inputs: vec![],
                    fresh: true,
                });
            }
        }
        let mut views: Vec<String> = self
            .tree
            .parents
            .heads()
            .iter()
            .filter(|parent| has_record(parent))
            .cloned()
            .collect();
        for merged in &self.merger_views {
            if !views.contains(merged) {
                views.push(merged.clone());
            }
        }
        for candidate in [base, &self.head] {
            if has_record(candidate) && !views.contains(candidate) {
                views.push(candidate.clone());
            }
        }
        let mut inputs = independent_heads(plan.path, &views)?;
        if inputs.len() == 1 && inputs[0] == *base {
            inputs.clear();
        }
        let view_base = if inputs.len() > 1 {
            crate::workspace_view::composition_base(&plan.source, base, &inputs)
                .unwrap_or_else(|_| base.clone())
        } else {
            base.clone()
        };
        Ok(ProjectView {
            base: view_base,
            inputs,
            fresh: fresh && plan.parents.is_empty(),
        })
    }

    pub fn finish(self) -> Result<String, PreparationError> {
        let plan = &self.tree.plan;
        let (true, View::Project(exclusions)) = (plan.private, plan.view) else {
            return Ok(self.head);
        };
        let view = self.project_view()?;
        let observed = crate::workspace_view::prepare(
            &plan.source,
            plan.path,
            &view.base,
            &view.inputs,
            exclusions,
            view.fresh,
        )
        .map_err(|error| format!("Cannot prepare Graph project view: {error}"))?;
        crate::workspace_view::seal_prepared_scoped(plan.path, &plan.source, exclusions, observed)
            .map_err(|error| format!("Cannot seal prepared Graph project view: {error}").into())
    }
}
