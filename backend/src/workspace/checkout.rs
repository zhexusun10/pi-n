//! Materialize a dependency checkout, compose pinned parents and seal the prepared workspace.
use super::*;
mod admission;
mod composition;
mod materialize;
mod source;
use admission::{Admission, Request, View};

pub fn prepare(
    repository: &Path,
    path: &Path,
    base: &str,
    parents: &[String],
) -> Result<String, String> {
    Request::project(repository, path, base, parents).prepare(manual_resolution)
}

fn manual_resolution() -> Result<(), String> {
    Err("Workspace composition blocked; resolve and commit the merge manually".into())
}

/// Materialize a private composition workspace (git base checkout and pinned
/// refs) without preparing its visible project view yet. Publication composes
/// several heads first and prepares/seals the composed view once, so preparing
/// the same tree twice would duplicate the whole evidence pass. The Merger's
/// conflict entry point prepares the view itself before any agent sees it.
pub(crate) fn prepare_composition(
    repository: &Path,
    path: &Path,
    base: &str,
    parents: &[String],
) -> Result<String, String> {
    Request {
        view: View::Composition,
        ..Request::project(repository, path, base, parents)
    }
    .prepare(manual_resolution)
}

pub fn prepare_with_merger(
    repository: &Path,
    path: &Path,
    base: &str,
    parents: &[String],
    resolve: impl FnMut() -> Result<(), String>,
) -> Result<String, String> {
    Request::project(repository, path, base, parents).prepare(resolve)
}

/// Reuse the recorded base of a published graph. A plain directory must
/// retain the expected source head in its shadow repository history.
pub fn prepare_with_merger_expected(
    repository: &Path,
    path: &Path,
    base: &str,
    parents: &[String],
    expected_source_head: &str,
    resolve: impl FnMut() -> Result<(), String>,
) -> Result<String, String> {
    prepare_with_merger_expected_for_run(
        repository,
        path,
        base,
        parents,
        expected_source_head,
        None,
        resolve,
    )
}

pub(crate) fn prepare_with_merger_expected_for_run(
    repository: &Path,
    path: &Path,
    base: &str,
    parents: &[String],
    expected_source_head: &str,
    run_id: Option<&str>,
    resolve: impl FnMut() -> Result<(), String>,
) -> Result<String, String> {
    Request {
        run_id,
        expected_source_head,
        ..Request::project(repository, path, base, parents)
    }
    .prepare(resolve)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn prepare_with_merger_expected_for_run_scoped(
    repository: &Path,
    path: &Path,
    base: &str,
    parents: &[String],
    expected_source_head: &str,
    run_id: Option<&str>,
    exclusions: &[String],
    prepare_view: bool,
    resolve: impl FnMut() -> Result<(), String>,
) -> Result<String, String> {
    Request {
        repository,
        path,
        base,
        parents,
        expected_source_head,
        run_id,
        view: View::from_scope(prepare_view, exclusions),
    }
    .prepare(resolve)
}

/// Select the final space gate explicitly. Only dispatched private jobs have
/// a live reservation. Both paths verify staged clones before Git writes.
#[allow(clippy::too_many_arguments)]
pub(crate) fn prepare_with_checkout_gate(
    repository: &Path,
    path: &Path,
    base: &str,
    parents: &[String],
    expected_source_head: &str,
    run_id: Option<&str>,
    exclusions: &[String],
    prepare_view: bool,
    check_space: impl Fn(&Path, &str, bool) -> Result<(), String>,
    resolve: impl FnMut() -> Result<(), String>,
) -> Result<String, PreparationError> {
    Request {
        repository,
        path,
        base,
        parents,
        expected_source_head,
        run_id,
        view: View::from_scope(prepare_view, exclusions),
    }
    .execute(check_space, resolve)
}

impl Request<'_> {
    fn prepare(self, resolve: impl FnMut() -> Result<(), String>) -> Result<String, String> {
        self.execute(checkout_space::check, resolve)
            .map_err(PreparationError::into_message)
    }

    fn execute(
        self,
        check_space: impl FnOnce(&Path, &str, bool) -> Result<(), String>,
        resolve: impl FnMut() -> Result<(), String>,
    ) -> Result<String, PreparationError> {
        match self.admit()? {
            Admission::InPlace(head) => Ok(head),
            Admission::Separate(plan) => plan.checkout(check_space)?.compose(resolve)?.finish(),
        }
    }
}

/// Keep only commits not contained in another input, preserving input order.
/// Callers supply resolved commit IDs, not movable refs. Use actual Git history
/// rather than graph reachability: an agent may have rewritten its history.
pub(crate) fn independent_heads(
    repository: &Path,
    heads: &[String],
) -> Result<Vec<String>, String> {
    if heads.len() < 2 {
        return Ok(heads.to_vec());
    }
    let mut args = vec!["merge-base", "--independent"];
    args.extend(heads.iter().map(String::as_str));
    let output = repository_git(repository, &args)?;
    let mut remaining: std::collections::BTreeSet<_> = output.lines().collect();
    let result = heads
        .iter()
        .filter(|head| remaining.remove(head.as_str()))
        .cloned()
        .collect();
    if !remaining.is_empty() {
        return Err("Dependency inputs must be resolved full commit IDs".into());
    }
    Ok(result)
}

/// A graph node must retain its prepared commit so dependency paths carry
/// their upstream filesystem history.
pub fn verify_prepared_ancestor(path: &Path, prepared_head: &str) -> Result<(), String> {
    git(path, &["merge-base", "--is-ancestor", prepared_head, "HEAD"])
        .map(|_| ())
        .map_err(|_| "Node rewrote or discarded its prepared Git history; downstream dependencies cannot safely inherit its result".into())
}

#[cfg(test)]
mod tests;
