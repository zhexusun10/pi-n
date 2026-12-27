use crate::{keyed_gates::KeyedGates, process_control, workspace::project_git};
use git2::{ErrorCode, Repository, RepositoryOpenFlags};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "GitBranchStatus")]
pub(super) struct BranchStatus {
    branch: Option<String>,
    commit: Option<String>,
    upstream: Option<String>,
    #[ts(type = "number | null")]
    ahead: Option<u64>,
    #[ts(type = "number | null")]
    behind: Option<u64>,
    default_branch: Option<String>,
}

fn default_branch(path: &Path, branch: &str) -> Option<String> {
    let remote = project_git(path, &["config", "--get", &format!("branch.{branch}.remote")])
        .unwrap_or_else(|_| "origin".into());
    let prefix = format!("refs/remotes/{remote}/");
    if let Ok(target) = project_git(path, &["symbolic-ref", "-q", &format!("{prefix}HEAD")]) {
        if let Some(name) = target.strip_prefix(&prefix) {
            return Some(name.to_owned());
        }
    }
    // Local-only repositories commonly have no remote HEAD. Use a conventional
    // primary branch only when that local ref actually exists.
    let refs = project_git(path, &["for-each-ref", "--format=%(refname)", "refs/heads/main", "refs/heads/master"]).ok()?;
    ["main", "master"].into_iter().find(|name| {
        refs.lines().any(|line| line.strip_prefix("refs/heads/") == Some(*name))
    }).map(str::to_owned)
}

pub(super) fn read(path: &Path) -> Option<BranchStatus> {
    // Plain folders may have an internal shadow repo or be nested inside an
    // unrelated checkout. Only read Git metadata for the selected root.
    if !path.join(".git").exists() {
        return None;
    }
    read_refs(path).or_else(|| read_porcelain(path))
}

fn read_refs(path: &Path) -> Option<BranchStatus> {
    // Read refs directly: no index scan, index lock, or Git process on the
    // common paths (no upstream, matching upstream, or detached HEAD).
    let repo = Repository::open_ext(path, RepositoryOpenFlags::NO_SEARCH, &[] as &[&Path]).ok()?;
    if !repo
        .workdir()
        .is_some_and(|dir| crate::path_identity::same_path(dir, path))
    {
        return None;
    }
    let head = repo.find_reference("HEAD").ok()?;
    let branch = match head.symbolic_target_bytes() {
        Some(target) => Some(
            std::str::from_utf8(target)
                .ok()?
                .strip_prefix("refs/heads/")?
                .to_owned(),
        ),
        None => None,
    };
    let oid = match repo.head() {
        Ok(head) => Some(head.target()?),
        Err(error) if error.code() == ErrorCode::UnbornBranch => None,
        Err(_) => return None,
    };
    let mut status = BranchStatus {
        branch,
        commit: oid.map(|oid| oid.to_string()[..8].to_owned()),
        upstream: None,
        ahead: None,
        behind: None,
        default_branch: None,
    };
    let Some(branch) = status.branch.as_deref() else {
        return Some(status);
    };
    let config = repo.config().ok()?;
    let remote = match config.get_string(&format!("branch.{branch}.remote")) {
        Ok(remote) => remote,
        Err(error) if error.code() == ErrorCode::NotFound => "origin".into(),
        Err(_) => return None,
    };
    let prefix = format!("refs/remotes/{remote}/");
    status.default_branch = repo
        .find_reference(&format!("{prefix}HEAD"))
        .ok()
        .and_then(|head| {
            head.symbolic_target().ok()??.strip_prefix(&prefix).map(str::to_owned)
        })
        .or_else(|| {
            ["main", "master"]
                .into_iter()
                .find(|name| repo.find_reference(&format!("refs/heads/{name}")).is_ok())
                .map(str::to_owned)
        });

    let tracking = match repo.branch_upstream_name(&format!("refs/heads/{branch}")) {
        Ok(name) => name,
        Err(error) if error.code() == ErrorCode::NotFound => return Some(status),
        Err(_) => return None,
    };
    let tracking = tracking.as_str().ok()?;
    // Prefer the short name unless it collides with another branch or tag.
    let short = tracking
        .strip_prefix("refs/heads/")
        .or_else(|| tracking.strip_prefix("refs/remotes/"))?;
    if ["refs/heads/", "refs/tags/", "refs/remotes/", "refs/", ""]
        .into_iter()
        .any(|prefix| {
            let other = format!("{prefix}{short}");
            other != tracking && repo.find_reference(&other).is_ok()
        })
    {
        return None; // let Git apply its own abbreviation rules
    }
    status.upstream = Some(short.to_owned());
    let upstream = match repo.find_reference(tracking) {
        Ok(reference) => reference.resolve().ok()?.target()?,
        Err(error) if error.code() == ErrorCode::NotFound => return Some(status),
        Err(_) => return None,
    };
    if let Some(oid) = oid {
        let (ahead, behind) = if oid == upstream {
            (0, 0)
        } else {
            // Preserve Git's shallow/replacement/graft semantics and use its
            // commit graph. rev-list never touches the worktree or index.
            let range = format!("{oid}...{upstream}");
            let counts = project_git(path, &["rev-list", "--left-right", "--count", &range]).ok()?;
            let (ahead, behind) = counts.split_once('\t')?;
            (ahead.parse().ok()?, behind.parse().ok()?)
        };
        status.ahead = Some(ahead);
        status.behind = Some(behind);
    }
    Some(status)
}

fn read_porcelain(path: &Path) -> Option<BranchStatus> {
    // Compatibility for repository formats or tracking setups libgit2 cannot
    // read. Exclude all paths; project_git disables optional index writes.
    let status = project_git(path, &[
        "-c", "core.fsmonitor=false", "status", "--porcelain=v2", "--branch", "--ahead-behind",
        "--untracked-files=no", "--ignore-submodules=all", "--", ":(top,exclude)**",
    ]).ok()?;
    let field = |key: &str| status.lines().find_map(|line| line.strip_prefix(key));
    let head = field("# branch.head ")?;
    let branch = (head != "(detached)").then(|| head.to_owned());
    let commit = field("# branch.oid ").filter(|oid| *oid != "(initial)")
        .map(|oid| oid.chars().take(8).collect());
    let counts = field("# branch.ab ").and_then(|line| {
        let (ahead, behind) = line.split_once(' ')?;
        Some((ahead.strip_prefix('+')?.parse().ok()?, behind.strip_prefix('-')?.parse().ok()?))
    });
    let default_branch = branch.as_deref().and_then(|branch| default_branch(path, branch));
    Some(BranchStatus {
        branch, commit, default_branch,
        upstream: field("# branch.upstream ").map(str::to_owned),
        ahead: counts.map(|(ahead, _)| ahead),
        behind: counts.map(|(_, behind)| behind),
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum BranchOperation {
    Fetch,
    Pull,
}

// Fetch and Pull share tracking refs, but only Pull writes the worktree.
// Always acquire this gate before the source lock, never the other way round.
static BRANCH_SYNCS: KeyedGates<String> = KeyedGates::new();
const FETCH_DEADLINE: std::time::Duration = std::time::Duration::from_secs(15);

fn tracked_status(repository: &Path, branch: &str, upstream: &str) -> Result<BranchStatus, String> {
    // Recheck both the binding and tracking pair after waiting for the gate.
    crate::workspace::validate_binding(repository)?;
    let status = read(repository).ok_or("无法读取工作区分支状态。")?;
    if status.branch.as_deref() != Some(branch) || status.upstream.as_deref() != Some(upstream) {
        return Err("分支或上游已更改，请重新点击分支查看状态。".into());
    }
    Ok(status)
}

pub(super) fn sync(
    repository: PathBuf,
    branch: String,
    upstream: String,
    operation: BranchOperation,
) -> Result<Option<BranchStatus>, String> {
    crate::workspace::validate_binding(&repository)?;
    let gate = BRANCH_SYNCS.get(crate::path_identity::path_key(&repository))?;
    match operation {
        BranchOperation::Fetch => process_control::within_deadline(FETCH_DEADLINE, move || {
            let _sync = gate.lock().map_err(|e| e.to_string())?;
            process_control::check_current_owner_stop()?;
            tracked_status(&repository, &branch, &upstream)?;
            let remote = project_git(&repository, &["config", "--get", &format!("branch.{branch}.remote")])?;
            if remote != "." {
                let merge_ref = project_git(&repository, &["config", "--get", &format!("branch.{branch}.merge")])?;
                crate::workspace::fetch_project_upstream(&repository, &remote, &merge_ref)?;
            }
            Ok(read(&repository))
        })
        .ok_or("Git fetch timed out")?,
        BranchOperation::Pull => {
            let _sync = gate.lock().map_err(|e| e.to_string())?;
            let source = super::source_lock(&repository)?;
            let _write = source.lock().map_err(|e| e.to_string())?;
            let status = tracked_status(&repository, &branch, &upstream)?;
            if status.behind.unwrap_or(0) == 0 {
                return Ok(Some(status));
            }
            project_git(&repository, &["pull", "--no-edit"])?;
            Ok(read(&repository))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace::git;

    #[test]
    fn branch_footer_fetch_then_pull_updates_only_the_confirmed_branch() {
        let temp = tempfile::tempdir().unwrap();
        let remote = temp.path().join("remote");
        let checkout = temp.path().join("checkout");
        std::fs::create_dir(&remote).unwrap();
        git(&remote, &["init", "-b", "topic"]).unwrap();
        git(&remote, &["commit", "--allow-empty", "-m", "base"]).unwrap();
        git(temp.path(), &["clone", remote.to_str().unwrap(), "checkout"]).unwrap();
        let base = git(&checkout, &["rev-parse", "HEAD"]).unwrap();
        git(&remote, &["commit", "--allow-empty", "-m", "upstream change"]).unwrap();

        let run = |operation| sync(checkout.clone(), "topic".into(), "origin/topic".into(), operation);
        // Simulate a Planner holding the worktree lock. A metadata-only
        // fetch must finish independently, without disturbing FETCH_HEAD.
        let fetch_head = checkout.join(".git/FETCH_HEAD");
        std::fs::write(&fetch_head, b"previous fetch\n").unwrap();
        let source = super::super::source_lock(&checkout).unwrap();
        let guard = source.lock().unwrap();
        let fetched = run(BranchOperation::Fetch);
        drop(guard);
        assert_eq!(fetched.unwrap().unwrap().behind, Some(1));
        assert_eq!(std::fs::read(fetch_head).unwrap(), b"previous fetch\n");
        assert_eq!(git(&checkout, &["rev-parse", "HEAD"]).unwrap(), base);
        assert!(sync(checkout.clone(), "other".into(), "origin/topic".into(), BranchOperation::Pull).is_err());
        assert_eq!(git(&checkout, &["rev-parse", "HEAD"]).unwrap(), base);
        assert_eq!(run(BranchOperation::Pull).unwrap().unwrap().behind, Some(0));
        assert_eq!(git(&checkout, &["rev-parse", "HEAD"]).unwrap(), git(&remote, &["rev-parse", "HEAD"]).unwrap());
    }

    #[test]
    fn branch_footer_reads_linked_worktree_refs_without_a_readable_index() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source");
        let linked = dir.path().join("linked");
        std::fs::create_dir(&source).unwrap();
        git(&source, &["init", "-b", "main"]).unwrap();
        assert_eq!(read(&source).unwrap().branch.as_deref(), Some("main"));
        git(&source, &["commit", "--allow-empty", "-m", "base"]).unwrap();
        let head = git(&source, &["rev-parse", "HEAD"]).unwrap();
        project_git(
            &source,
            &["worktree", "add", "-b", "linked", linked.to_str().unwrap()],
        )
        .unwrap();
        let repo = Repository::open(&linked).unwrap();
        std::fs::write(repo.path().join("index"), "unreadable index contents").unwrap();
        assert!(repo.index().is_err(), "fixture must have a corrupt index");
        let (status, processes) = crate::workspace::GIT_PROCESSES.with(|count| {
            count.set(Some(0));
            let status = read(&linked);
            (status, count.replace(None))
        });
        assert_eq!(processes, Some(0), "the production reader must not fall back to Git");
        let status = status.expect("read linked worktree refs despite the corrupt index");
        assert_eq!(status.branch.as_deref(), Some("linked"));
        assert_eq!(status.default_branch.as_deref(), Some("main"));
        assert_eq!(status.commit.as_deref(), Some(&head[..8]));
        let nested = linked.join("nested");
        std::fs::create_dir(&nested).unwrap();
        assert!(read(&nested).is_none());
    }

    #[test]
    fn branch_footer_tracks_local_refs_without_fetching() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path();
        assert!(read(path).is_none());
        git(path, &["init", "-b", "trunk"]).unwrap();
        let unborn = read(path).unwrap();
        assert_eq!(unborn.branch.as_deref(), Some("trunk"));
        assert!(unborn.commit.is_none() && unborn.ahead.is_none());
        git(path, &["commit", "--allow-empty", "-m", "base"]).unwrap();
        git(path, &["remote", "add", "upstream", "."]).unwrap();
        git(path, &["update-ref", "refs/remotes/upstream/trunk", "HEAD"]).unwrap();
        git(path, &["symbolic-ref", "refs/remotes/upstream/HEAD", "refs/remotes/upstream/trunk"]).unwrap();
        git(path, &["checkout", "-b", "topic", "--track", "upstream/trunk"]).unwrap();
        let (synced, processes) = crate::workspace::GIT_PROCESSES.with(|count| {
            count.set(Some(0));
            let status = read(path);
            (status.unwrap(), count.replace(None))
        });
        assert_eq!(processes, Some(0));
        assert_eq!((synced.ahead, synced.behind), (Some(0), Some(0)));
        assert_eq!(synced.default_branch.as_deref(), Some("trunk"));
        assert_eq!(synced.upstream.as_deref(), Some("upstream/trunk"));
        assert_eq!(synced.commit.unwrap().len(), 8);
        git(path, &["commit", "--allow-empty", "-m", "local"]).unwrap();
        assert_eq!(read(path).unwrap().ahead, Some(1));
        git(path, &["update-ref", "refs/remotes/upstream/trunk", "HEAD"]).unwrap();
        git(path, &["reset", "--soft", "HEAD~1"]).unwrap();
        assert_eq!(read(path).unwrap().behind, Some(1));
        git(path, &["update-ref", "-d", "refs/remotes/upstream/trunk"]).unwrap();
        let gone = read(path).unwrap();
        assert_eq!(gone.upstream.as_deref(), Some("upstream/trunk"));
        assert_eq!((gone.ahead, gone.behind), (None, None));
        git(path, &["checkout", "--detach"]).unwrap();
        assert!(read(path).unwrap().branch.is_none());
    }
}
