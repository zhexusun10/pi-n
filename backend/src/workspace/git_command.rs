//! Git command adaptation for private graph metadata and native project repositories.

use super::{is_host_metadata, private_git_dir, SlotGitGuard};
#[cfg(unix)]
use std::os::unix::process::ExitStatusExt;
use std::{
    path::{Path, PathBuf},
    process::Command,
};

// Read-only hot paths use libgit2 rather than spawning Git for every node
// state check. Leave mutations and uncommon porcelain states to Git CLI.
pub(super) fn git_read(cwd: &Path, args: &[&str]) -> Option<Result<String, String>> {
    // Source/parent queries explicitly select the host-only shadow database.
    // Recognize only these simple absolute bindings; relative paths, extra
    // options and mutations keep their exact CLI behavior. Never discover the
    // source's visible .git in place of the explicitly requested database.
    let (explicit, args) = match args {
        ["--git-dir", dir, "--work-tree", _, rest @ ..] if Path::new(dir).is_absolute() => {
            (Some(*dir), rest)
        }
        ["--git-dir", dir, rest @ ..] if Path::new(dir).is_absolute() => (Some(*dir), rest),
        _ => (None, args),
    };
    let supported = matches!(
        args,
        ["rev-parse", "HEAD"]
            | ["rev-parse", "--verify", "HEAD"]
            | ["status", "--porcelain"]
            | ["diff", "--name-only", "--diff-filter=U"]
            | ["merge-base", "--is-ancestor", _, _]
    ) || matches!(args, ["rev-parse", spec] if spec.starts_with("refs/pi-n/"))
        || matches!(args, ["rev-parse", "--verify", spec]
            if explicit.is_some() && spec.starts_with("refs/pi-n/"));
    if !supported {
        return None;
    }
    let private = explicit.map(PathBuf::from).or_else(|| private_git_dir(cwd));
    if private.is_some() {
        // libgit2 does not implement Git's replacement/graft semantics. Only
        // direct HEAD/ref reads are equivalent here, not ancestry or revision
        // expressions. A slot's empty conflict index is also safe to inspect;
        // arbitrary explicit repositories keep CLI's worktree/index checks.
        let direct_ref = match args {
            ["rev-parse", spec] | ["rev-parse", "--verify", spec] => {
                *spec == "HEAD" || git2::Reference::is_valid_name(spec)
            }
            _ => false,
        };
        let slot_conflicts =
            explicit.is_none() && args == ["diff", "--name-only", "--diff-filter=U"];
        if !direct_ref && !slot_conflicts {
            return None;
        }
    }
    let repo = match &private {
        Some(metadata) => git2::Repository::open_ext(
            metadata,
            // --git-dir must identify this database, never a nested .git or
            // an ancestor checkout discovered from a malformed metadata path.
            git2::RepositoryOpenFlags::NO_SEARCH | git2::RepositoryOpenFlags::NO_DOTGIT,
            &[] as &[&std::ffi::OsStr],
        ),
        None => git2::Repository::open(cwd),
    }
    .ok()?;
    // Git status/diff invoked from a subdirectory are scoped to that path;
    // libgit2 reports repository-wide results unless a pathspec is supplied.
    if matches!(
        args,
        ["status", "--porcelain"] | ["diff", "--name-only", "--diff-filter=U"]
    ) && private.is_none()
        && !repo
            .workdir()
            .and_then(|dir| dir.canonicalize().ok())
            .is_some_and(|workdir| crate::path_identity::same_path(&workdir, cwd))
    {
        return None;
    }
    if args[0] == "rev-parse" {
        let (verify, spec) = match args {
            ["rev-parse", "HEAD"] | ["rev-parse", "--verify", "HEAD"] => (true, "HEAD"),
            ["rev-parse", spec] | ["rev-parse", "--verify", spec]
                if spec.starts_with("refs/pi-n/") =>
            {
                (true, *spec)
            }
            _ => (false, ""),
        };
        if verify {
            let result = repo
                .revparse_single(spec)
                .map(|object| object.id().to_string())
                .map_err(|e| e.to_string());
            // Preserve CLI diagnostics and unsupported repository states.
            if private.is_some() && result.is_err() {
                return None;
            }
            return Some(result);
        }
    }
    if let ["merge-base", "--is-ancestor", ancestor, descendant] = args {
        let result = (|| -> Result<String, String> {
            let ancestor = repo
                .revparse_single(ancestor)
                .map_err(|e| e.to_string())?
                .id();
            let descendant = repo
                .revparse_single(descendant)
                .map_err(|e| e.to_string())?
                .id();
            let contained = ancestor == descendant
                || repo
                    .graph_descendant_of(descendant, ancestor)
                    .map_err(|e| e.to_string())?;
            if contained {
                Ok(String::new())
            } else {
                Err("Not an ancestor".into())
            }
        })();
        return Some(result);
    }
    if args == ["status", "--porcelain"] {
        let result = (|| -> Result<String, String> {
            let mut options = git2::StatusOptions::new();
            options.include_untracked(true);
            let statuses = repo
                .statuses(Some(&mut options))
                .map_err(|e| e.to_string())?;
            let mut lines = Vec::new();
            for entry in statuses.iter() {
                let status = entry.status();
                // Preserve Git's exact output for rename/copy/conflict and
                // other uncommon cases rather than approximating them.
                if status.intersects(
                    git2::Status::CONFLICTED
                        | git2::Status::INDEX_RENAMED
                        | git2::Status::WT_RENAMED
                        | git2::Status::INDEX_TYPECHANGE
                        | git2::Status::WT_TYPECHANGE,
                ) {
                    return Err("unsupported porcelain status".into());
                }
                let index = if status.contains(git2::Status::INDEX_NEW) {
                    'A'
                } else if status.contains(git2::Status::INDEX_DELETED) {
                    'D'
                } else if status.contains(git2::Status::INDEX_MODIFIED) {
                    'M'
                } else {
                    ' '
                };
                let worktree = if status.contains(git2::Status::WT_DELETED) {
                    'D'
                } else if status.contains(git2::Status::WT_MODIFIED) {
                    'M'
                } else {
                    ' '
                };
                let path = entry.path().map_err(|_| "Invalid Git path")?;
                if path
                    .chars()
                    .any(|ch| ch.is_control() || ch == '"' || ch == '\\')
                {
                    return Err("Git must quote this path".into());
                }
                if status.contains(git2::Status::WT_NEW) {
                    // Untracked Finder/AppleDouble files are not project output.
                    if is_host_metadata(path) {
                        continue;
                    }
                    lines.push(format!("?? {path}"));
                } else if index != ' ' || worktree != ' ' {
                    lines.push(format!("{index}{worktree} {path}"));
                }
            }
            Ok(lines.join("\n"))
        })();
        if result.is_ok() {
            return Some(result);
        }
        // Use CLI on unsupported states or libgit2 errors.
    }
    if args == ["diff", "--name-only", "--diff-filter=U"] {
        let result = (|| -> Result<String, String> {
            let index = repo.index().map_err(|e| e.to_string())?;
            let mut paths = Vec::new();
            for conflict in index.conflicts().map_err(|e| e.to_string())? {
                let conflict = conflict.map_err(|e| e.to_string())?;
                if let Some(entry) = conflict.our.or(conflict.their).or(conflict.ancestor) {
                    paths.push(String::from_utf8_lossy(&entry.path).into_owned());
                }
            }
            Ok(paths.join("\n"))
        })();
        // Nonempty conflicts need Git's path quoting and ordering. The common
        // empty case is index-only, even with an independent visible .git.
        if private.is_some() && !matches!(&result, Ok(paths) if paths.is_empty()) {
            return None;
        }
        return Some(result);
    }
    None
}

#[cfg(windows)]
fn git_cli_path(value: &str) -> String {
    pi_n_host::paths::ordinary_windows_path(value)
        .map_or_else(|| value.to_owned(), |path| path.into_owned())
}

#[cfg(all(test, windows))]
#[test]
fn long_windows_project_git_directory_can_read_its_own_index() {
    let temp = tempfile::tempdir().unwrap();
    // A deep ACP project view can exceed Git's byte limit well before MAX_PATH.
    let git_dir = temp.path().join("项目".repeat(38)).join("git");
    std::fs::create_dir_all(&git_dir).unwrap();
    let git_dir = git_dir.canonicalize().unwrap();
    git(&git_dir, &["init", "--bare", "-q"]).unwrap();
    let dir = git_dir.to_str().unwrap();
    let index = project_git(
        &git_dir,
        &["--git-dir", dir, "--work-tree", dir, "ls-files", "--stage", "--debug", "-z"],
    )
    .unwrap();
    assert!(index.is_empty());
}

#[cfg(all(test, windows))]
#[test]
fn long_windows_private_slot_uses_its_own_hidden_git_directory() {
    let temp = tempfile::tempdir().unwrap();
    let slot = temp.path().join("项目".repeat(24)).join(".pi-n-worktrees/run/node");
    std::fs::create_dir_all(&slot).unwrap();
    super::allocate_private_git(&slot).unwrap();
    let metadata = private_git_dir(&slot).unwrap();
    assert!(metadata.to_str().unwrap().len() > 220);
    git(&slot, &["init", "-q"]).unwrap();
    git(&slot, &["config", "core.longpaths", "true"]).unwrap();
    std::fs::write(slot.join("result.txt"), "private").unwrap();
    git(&slot, &["add", "result.txt"]).unwrap();
    assert_eq!(git(&slot, &["ls-files"]).unwrap(), "result.txt");
    let dir = metadata.to_str().unwrap();
    assert_eq!(git(&slot, &["--git-dir", dir, "ls-files"]).unwrap(), "result.txt");
    assert!(metadata.join("index").is_file());
    assert!(!slot.join(".git").exists());
}

#[cfg(all(test, windows))]
#[test]
fn git_cli_path_handles_windows_extended_paths() {
    assert_eq!(
        git_cli_path(r"\\?\D:\project\shadow.git"),
        r"D:\project\shadow.git"
    );
    assert_eq!(
        git_cli_path(r"\\?\UNC\server\share\repo"),
        r"\\server\share\repo"
    );
}

pub(crate) fn git_file_url(path: &Path) -> Result<String, String> {
    let value = path.to_str().ok_or("Invalid Git repository path")?;
    #[cfg(windows)]
    let local = pi_n_host::paths::ordinary_windows_path(value)
        .ok_or_else(|| format!("Unsupported Windows Git repository path: {value}"))?
        .replace('\\', "/");
    #[cfg(windows)]
    let value = {
        if !Path::new(&local).is_absolute() {
            return Err(format!("Unsupported Windows Git repository path: {value}"));
        }
        // Git for Windows accepts file://C:/... and passes C:/... directly to
        // upload-pack. With file:///C:/..., MSYS can leave a leading slash
        // even with conversion enabled (e.g. for apostrophes or brackets).
        local.strip_prefix("//").unwrap_or(&local)
    };
    // Git decodes file URLs once. Literal names like a%2Fb must stay one component.
    Ok(format!("file://{}", value.replace('%', "%25")))
}

#[cfg(all(test, windows))]
#[test]
fn git_file_url_handles_windows_extended_paths() {
    assert_eq!(
        git_file_url(Path::new(r"\\?\C:\Users\Test User\source")).unwrap(),
        "file://C:/Users/Test User/source"
    );
    assert_eq!(
        git_file_url(Path::new(r"\\?\UNC\server\share\repo%20")).unwrap(),
        "file://server/share/repo%2520"
    );
    for opaque in [r"C:relative", r"\\?\Volume{abc}\repo", r"\\?\UNC\host", r"\\.\C:\repo"] {
        assert_eq!(git_cli_path(opaque), opaque);
        assert!(git_file_url(Path::new(opaque)).is_err());
    }
}

fn git_failure_cause(output: &std::process::Output) -> Option<&'static str> {
    #[cfg(windows)]
    if output.status.code().map(|code| code as u32) == Some(0xC000_013A) {
        return Some("Git was interrupted by a console control event (Ctrl+C/Ctrl+Break) or another process termination request");
    }
    #[cfg(unix)]
    if output.status.signal() == Some(libc::SIGINT) {
        return Some("Git was interrupted by SIGINT (Ctrl+C)");
    }
    None
}

pub(super) fn git_command_failure(
    cwd: &Path,
    args: &[&str],
    output: &std::process::Output,
) -> String {
    let status = output.status.to_string();
    #[cfg(windows)]
    let status = match output.status.code() {
        Some(code) => format!("{status}, Windows status 0x{:08X}", code as u32),
        None => status,
    };
    // A terminated/crashed Git process can leave only warnings on stderr.
    // Always retain its exit status and both streams, not just the warnings.
    let mut message = format!("git {args:?} failed in {} ({status})", cwd.display());
    if let Some(cause) = git_failure_cause(output) {
        message.push_str(&format!("\n{cause}."));
    }
    for (label, bytes) in [("stderr", &output.stderr), ("stdout", &output.stdout)] {
        let text = String::from_utf8_lossy(bytes);
        let text = text.trim();
        if !text.is_empty() {
            message.push_str(&format!("\n{label}:\n{text}"));
        }
    }
    message
}

/// Host Git is a background utility, never an interactive console program.
/// Keep it out of the backend's console so Ctrl+C/Ctrl+Break aimed at the
/// service cannot abort a snapshot commit that is still writing Git metadata.
pub(super) fn configure_host_git(command: &mut Command) {
    command.stdin(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW
        command.creation_flags(0x0800_0000);
        // Configured remotes can still use file:///C:/... and need MSYS path
        // conversion. Ignore launcher overrides only for host Git, not agents.
        command
            .env_remove("MSYS2_ARG_CONV_EXCL")
            .env_remove("MSYS_NO_PATHCONV");
        // Internal evidence/pack paths can exceed MAX_PATH even for a short
        // project. This is a host-plumbing option, never a project config edit.
        command.args(["-c", "core.longpaths=true"]);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
}

#[cfg(test)]
#[test]
fn patch_checks_bound_path_arguments_for_windows_command_lines() {
    let temp = tempfile::tempdir().unwrap();
    let repository = temp.path();
    git(repository, &["init", "-q"]).unwrap();
    git(repository, &["commit", "--allow-empty", "-qm", "base"]).unwrap();
    let base = git(repository, &["rev-parse", "HEAD"]).unwrap();
    let paths: Vec<String> = (0..300)
        .map(|index| format!("path-{index:04}-{}", "x".repeat(60)))
        .collect();
    assert_eq!(check_staged_patch(repository, &paths).unwrap(), None);
    let borrowed: Vec<_> = paths.iter().map(String::as_str).collect();
    assert_eq!(
        check_staged_patch_against(repository, &base, &borrowed).unwrap(),
        None
    );
    assert_eq!(
        check_committed_patch(repository, &base, "HEAD", &paths).unwrap(),
        None
    );
}

#[cfg(all(test, windows))]
#[test]
fn host_git_restores_msys_path_conversion() {
    let mut command = Command::new("git");
    command
        .env("MSYS2_ARG_CONV_EXCL", "*")
        .env("MSYS_NO_PATHCONV", "1");
    configure_host_git(&mut command);
    for key in ["MSYS2_ARG_CONV_EXCL", "MSYS_NO_PATHCONV"] {
        assert!(command.get_envs().any(|(k, v)| k == key && v.is_none()));
    }
}

#[cfg(test)]
#[test]
fn tracking_fetch_does_not_require_a_source_snapshot_lease() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().to_owned();
    git(&root, &["init", "-q", "-b", "topic"]).unwrap();
    git(&root, &["commit", "--allow-empty", "-qm", "base"]).unwrap();
    git(&root, &["remote", "add", "origin", "."]).unwrap();
    let lease = SlotGitGuard::acquire(&root).unwrap();
    let fetched = crate::process_control::within_deadline(std::time::Duration::from_secs(5), move || {
        fetch_project_upstream(&root, "origin", "refs/heads/topic")
    });
    drop(lease);
    fetched.expect("fetch waited for the snapshot lease").unwrap();
    assert_eq!(
        git(temp.path(), &["rev-parse", "refs/remotes/origin/topic"]).unwrap(),
        git(temp.path(), &["rev-parse", "HEAD"]).unwrap()
    );
}

#[cfg(test)]
#[test]
fn git_file_url_fetches_literal_snapshot_paths() {
    let node = tempfile::Builder::new()
        .prefix("node [测试] O'Brien %20%2F ")
        .tempdir()
        .unwrap();
    let host = tempfile::tempdir().unwrap();
    git(node.path(), &["init", "-q", "-b", "pi-n-node"]).unwrap();
    git(node.path(), &["commit", "--allow-empty", "-qm", "snapshot"]).unwrap();
    git(host.path(), &["init", "-q"]).unwrap();
    let url = git_file_url(&node.path().join(".git").canonicalize().unwrap()).unwrap();

    git(
        host.path(),
        &["fetch", &url, "+refs/heads/pi-n-node:refs/pi-n/imported"],
    )
    .unwrap();
    assert_eq!(
        git(host.path(), &["rev-parse", "refs/pi-n/imported"]).unwrap(),
        git(node.path(), &["rev-parse", "HEAD"]).unwrap()
    );
}

pub fn git(cwd: &Path, args: &[&str]) -> Result<String, String> {
    let _lease = SlotGitGuard::acquire(cwd)?;
    if private_git_dir(cwd).is_some()
        && cwd.join(".git").exists()
        && !crate::workspace_view::is_bound(cwd)
    {
        return Err("Graph node created unexpected Git metadata".into());
    }
    if let Some(result) = git_read(cwd, args) {
        return result;
    }
    let bytes = git_bytes(cwd, args, None, None)?;
    if args.contains(&"-z") {
        String::from_utf8(bytes).map_err(|_| "Non-UTF-8 Git paths are unsupported".into())
    } else {
        Ok(String::from_utf8_lossy(&bytes).trim().into())
    }
}

/// Merge in a materialized Graph workspace, not in the user's repository.
pub(crate) fn merge_graph_head(cwd: &Path, head: &str) -> Result<String, String> {
    // On Git for Windows, cached and parallel stat checks can disagree about
    // a clean worktree. Merge's internal `stash create` then exits 1 even
    // though its refreshed index found nothing to save (`fatal: stash failed`).
    // Use one consistent stat path for this merge and its Git subprocesses.
    let mut args = Vec::new();
    #[cfg(windows)]
    args.extend(["-c", "core.fscache=false", "-c", "core.preloadIndex=false"]);
    args.extend(["merge", "--no-edit", "--no-ff", head]);
    git(cwd, &args)
}

pub(crate) fn project_git(cwd: &Path, args: &[&str]) -> Result<String, String> {
    let bytes = project_git_bytes(cwd, args, None)?;
    let text = String::from_utf8(bytes).map_err(|_| "Non-UTF-8 project Git output")?;
    Ok(if args.contains(&"-z") || args.contains(&"--null") {
        text
    } else {
        text.trim_end_matches(['\r', '\n']).into()
    })
}

/// Branch previews update remote-tracking refs, not the working tree,
/// index or FETCH_HEAD. A network wait must not hold the per-path Git
/// lease needed by source snapshots. Private slots still require that lease
/// because their Git metadata can be relocated during preparation or cleanup.
pub(crate) fn fetch_project_upstream(cwd: &Path, remote: &str, merge_ref: &str) -> Result<(), String> {
    let args = [
        "--git-dir=.git", "--work-tree=.", "fetch", "--no-write-fetch-head",
        "--no-auto-maintenance", "--no-prune", "--no-tags", "--no-recurse-submodules",
        "--", remote, merge_ref,
    ];
    let root = cwd.canonicalize().map_err(|e| e.to_string())?;
    if super::private_slot_layout(&root) || crate::workspace_view::owner(&root).is_some() {
        project_git_bytes(cwd, &args, None)?;
    } else {
        run_git_process(cwd, &args, None, None, true, &[])?;
    }
    Ok(())
}

pub(crate) fn project_git_bytes(
    cwd: &Path,
    args: &[&str],
    input: Option<&[u8]>,
) -> Result<Vec<u8>, String> {
    run_git_bytes(cwd, args, None, input, true)
}

pub(crate) fn git_bytes(
    cwd: &Path,
    args: &[&str],
    index: Option<&Path>,
    input: Option<&[u8]>,
) -> Result<Vec<u8>, String> {
    run_git_bytes(cwd, args, index, input, false)
}

/// Git reports patch-check diagnostics with exit 2; all other failures remain
/// infrastructure errors, rather than instructions for an agent to bypass Git.
fn run_patch_check(cwd: &Path, args: &[&str]) -> Result<Option<String>, String> {
    let (output, code) = run_git_bytes_allowing(cwd, args, None, None, false, &[2])?;
    if code == Some(2) {
        let diagnostic = String::from_utf8_lossy(&output).trim().to_string();
        if diagnostic.is_empty() {
            return Err("Git patch check failed without diagnostics".into());
        }
        // A per-path .gitattributes whitespace rule overrides core.whitespace.
        // Ignore its style diagnostics, never conflict markers or unknown errors.
        let mut lines = diagnostic.lines().peekable();
        while let Some(line) = lines.next() {
            let issue = line.rsplit_once(": ").map(|(_, issue)| issue);
            if issue == Some("new blank line at EOF.") {
                continue;
            }
            let style_only = issue
                .and_then(|issue| issue.strip_suffix('.'))
                .is_some_and(|issue| {
                    issue.split(", ").all(|kind| {
                        matches!(
                            kind,
                            "trailing whitespace"
                                | "space before tab in indent"
                                | "indent with spaces"
                                | "tab in indent"
                        )
                    })
                });
            if !style_only || lines.next_if(|detail| detail.starts_with('+')).is_none() {
                return Ok(Some(diagnostic));
            }
        }
        Ok(None)
    } else {
        Ok(None)
    }
}

// Disable whitespace heuristics so `--check` validates conflict markers without
// falsely rejecting Markdown two-space line breaks, EOF blank lines, or CRLF.
const CONFLICT_MARKER_ONLY_WHITESPACE: &str =
    "core.whitespace=-blank-at-eol,-blank-at-eof,-space-before-tab,-indent-with-non-tab,-tab-in-indent,-cr-at-eol";

/// Bound pathspec arguments so a large merge or repair does not exceed the
/// Windows CreateProcess command-line limit. Count conservatively for Windows
/// quoting and leave space for the Git prefix; empty paths keep the whole-index
/// or whole-range behavior by running once.
fn check_patch_paths(
    cwd: &Path,
    prefix: &[&str],
    paths: &[&str],
) -> Result<Option<String>, String> {
    if paths.is_empty() {
        return run_patch_check(cwd, prefix);
    }
    let mut args = prefix.to_vec();
    let base = args.len();
    let mut bytes = 0;
    for &path in paths {
        let len = 2 * path.len() + 3;
        if bytes != 0 && bytes + len > 16 * 1024 {
            if let Some(diagnostic) = run_patch_check(cwd, &args)? {
                return Ok(Some(diagnostic));
            }
            args.truncate(base);
            bytes = 0;
        }
        args.push(path);
        bytes += len;
    }
    run_patch_check(cwd, &args)
}

pub(crate) fn check_staged_patch(cwd: &Path, paths: &[String]) -> Result<Option<String>, String> {
    let prefix = [
        "-c",
        CONFLICT_MARKER_ONLY_WHITESPACE,
        "--literal-pathspecs",
        "diff",
        "--cached",
        "--check",
        "--no-ext-diff",
        "--no-textconv",
        "--",
    ];
    let paths: Vec<_> = paths.iter().map(String::as_str).collect();
    check_patch_paths(cwd, &prefix, &paths)
}

pub(crate) fn check_staged_patch_against(
    cwd: &Path,
    base: &str,
    paths: &[&str],
) -> Result<Option<String>, String> {
    let prefix = [
        "-c",
        CONFLICT_MARKER_ONLY_WHITESPACE,
        "--literal-pathspecs",
        "diff",
        "--cached",
        "--check",
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
        base,
        "--",
    ];
    check_patch_paths(cwd, &prefix, paths)
}

pub(crate) fn check_committed_patch(
    cwd: &Path,
    base: &str,
    head: &str,
    paths: &[String],
) -> Result<Option<String>, String> {
    let prefix = [
        "-c",
        CONFLICT_MARKER_ONLY_WHITESPACE,
        "--literal-pathspecs",
        "diff",
        "--check",
        "--no-ext-diff",
        "--no-textconv",
        base,
        head,
        "--",
    ];
    let paths: Vec<_> = paths.iter().map(String::as_str).collect();
    check_patch_paths(cwd, &prefix, &paths)
}

#[cfg(test)]
thread_local! {
    pub(crate) static GIT_PROCESSES: std::cell::Cell<Option<usize>> = const { std::cell::Cell::new(None) };
}

fn run_git_bytes(
    cwd: &Path,
    args: &[&str],
    index: Option<&Path>,
    input: Option<&[u8]>,
    project_view: bool,
) -> Result<Vec<u8>, String> {
    run_git_bytes_allowing(cwd, args, index, input, project_view, &[]).map(|(bytes, _)| bytes)
}

/// A wedged Git (antivirus scan, indexer, SMB share) must not hold the slot
/// guard forever. Generous enough for snapshot imports (auto-maintenance is
/// disabled); interactive readers impose their own shorter deadline.
const GIT_COMMAND_DEADLINE: std::time::Duration = std::time::Duration::from_secs(180);
/// Bound retained Git output so a pathological repository cannot exhaust memory.
const GIT_OUTPUT_LIMIT: usize = 64 * 1024 * 1024;

/// Drain a pipe fully (so Git never blocks on backpressure) but retain at most
/// `limit` bytes; report overflow rather than silently truncating parsed data.
fn receive_git_channel<T>(
    receiver: &std::sync::mpsc::Receiver<T>,
    label: &str,
) -> Result<T, String> {
    match receiver.recv_timeout(std::time::Duration::from_secs(2)) {
        Ok(value) => Ok(value),
        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
            Err(format!("Git {label} pipe stayed open after the command exited"))
        }
        Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
            Err(format!("Git {label} thread panicked"))
        }
    }
}

fn read_git_pipe(mut pipe: impl std::io::Read, limit: usize) -> Result<Vec<u8>, String> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 64 * 1024];
    let mut overflow = false;
    loop {
        let read = pipe.read(&mut chunk).map_err(|e| e.to_string())?;
        if read == 0 {
            break;
        }
        if buf.len() < limit {
            let take = (limit - buf.len()).min(read);
            buf.extend_from_slice(&chunk[..take]);
            overflow |= take < read;
        } else {
            overflow = true;
        }
    }
    if overflow {
        return Err("Git output exceeded the safety limit".into());
    }
    Ok(buf)
}

pub(super) fn run_git_bytes_allowing(
    cwd: &Path,
    args: &[&str],
    index: Option<&Path>,
    input: Option<&[u8]>,
    project_view: bool,
    allowed_failures: &[i32],
) -> Result<(Vec<u8>, Option<i32>), String> {
    let _lease = SlotGitGuard::acquire(cwd)?;
    let metadata = if project_view {
        None
    } else {
        private_git_dir(cwd)
    };
    let mut command_args = Vec::new();
    let explicit_git_dir = args
        .first()
        .is_some_and(|arg| *arg == "--git-dir" || arg.starts_with("--git-dir="));
    if !explicit_git_dir {
        if let Some(metadata) = &metadata {
            if cwd.join(".git").exists() && !crate::workspace_view::is_bound(cwd) {
                return Err("Graph node created unexpected Git metadata".into());
            }
            command_args.extend([
                "--git-dir",
                metadata.to_str().ok_or("Invalid private Git path")?,
                "--work-tree",
                cwd.to_str().ok_or("Invalid workspace path")?,
            ]);
        }
    }
    command_args.extend_from_slice(args);
    // Git for Windows caps GIT_DIR even with core.longpaths. Both the
    // implicit checkout and explicit snapshot commands use this same
    // sibling database. Do not relativize unrelated or project paths.
    #[cfg(windows)]
    let relative_metadata;
    #[cfg(windows)]
    if let (Some(dir), ["--git-dir", arg, ..]) = (&metadata, command_args.as_slice()) {
        if Path::new(arg) == dir {
            super::check_private_slot(cwd)?;
            let run = cwd.parent().ok_or("Missing private slot owner")?;
            let suffix = dir.strip_prefix(run).map_err(|_| "Invalid private Git path")?;
            relative_metadata = Path::new("..").join(suffix);
            command_args[1] = relative_metadata.to_str().ok_or("Invalid private Git path")?;
        }
    }
    run_git_process(cwd, &command_args, index, input, project_view, allowed_failures)
}

fn run_git_process(
    cwd: &Path,
    args: &[&str],
    index: Option<&Path>,
    input: Option<&[u8]>,
    project_view: bool,
    allowed_failures: &[i32],
) -> Result<(Vec<u8>, Option<i32>), String> {
    use std::io::Write;
    use std::process::Stdio;
    #[cfg(windows)]
    let cli_args: Vec<String> = args
        .iter()
        .enumerate()
        .map(|(i, arg)| {
            // Git for Windows caps the UTF-8 length of an explicit GIT_DIR even
            // with core.longpaths. Recorded project views run inside that same
            // directory, so name it directly without enabling Git discovery.
            if i == 1 && args[0] == "--git-dir" && cwd.is_absolute() && Path::new(arg) == cwd {
                ".".to_string()
            } else if i > 0 && matches!(args[i - 1], "--git-dir" | "--work-tree") {
                git_cli_path(arg)
            } else {
                (*arg).to_string()
            }
        })
        .collect();
    #[cfg(not(windows))]
    let cli_args = args;
    let hooks_path = if cfg!(windows) { "NUL" } else { "/dev/null" };
    let hooks_config = format!("core.hooksPath={hooks_path}");
    let mut command = Command::new(crate::native::trusted_git()?);
    configure_host_git(&mut command);
    crate::native::clear_git_environment(&mut command);
    if let Some(owner) = project_view
        .then(|| crate::workspace_view::owner(cwd))
        .flatten()
    {
        let state = crate::workspace_state::process_root(owner)?;
        command
            .env("HOME", crate::native::host_path(&state.join(".agent-home")))
            .env(
                "USERPROFILE",
                crate::native::host_path(&state.join(".agent-home")),
            )
            .env(
                "XDG_CONFIG_HOME",
                crate::native::host_path(&state.join(".agent-home/.config")),
            )
            .env(
                "GIT_CONFIG_GLOBAL",
                crate::native::host_path(&state.join(".git-config/global")),
            )
            .env(
                "GIT_CEILING_DIRECTORIES",
                crate::native::host_path(owner.parent().ok_or("Missing project parent")?),
            );
    }
    #[cfg(windows)]
    if !project_view {
        command.args(["-c", "core.longpaths=true"]);
    }
    #[cfg(target_os = "macos")]
    if !project_view {
        command.args(["-c", "core.precomposeunicode=false"]);
    }
    if !project_view {
        if args.contains(&"--check") {
            // run_patch_check classifies Git's diagnostic headers and excerpts.
            command.env("LC_ALL", "C").args(["-c", "color.diff=false"]);
        }
        command.args([
            "-c",
            hooks_config.as_str(),
            "-c",
            "commit.gpgsign=false",
            "-c",
            "user.name=Pi^n",
            "-c",
            "user.email=runtime@pi-n.local",
            // Completion must not wait for an opportunistic repack. Importing
            // a node ref otherwise triggers fetch's automatic maintenance and
            // can hold the node in Running for minutes on a large repository.
            // Maintenance remains an explicit operation, never a side effect.
            "-c",
            "gc.auto=0",
            "-c",
            "maintenance.auto=false",
        ]);
    }
    command
        .args(cli_args)
        .current_dir(cwd)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0");
    if let Some(index) = index {
        command.env("GIT_INDEX_FILE", crate::native::host_path(index));
    }
    command.stdout(Stdio::piped()).stderr(Stdio::piped());
    if input.is_some() {
        command.stdin(Stdio::piped());
    }
    // Track the child so an owner deadline (bash verification, local review)
    // can actually terminate it and release the slot guard. Keep
    // CREATE_NO_WINDOW while the suspended child is assigned to its Job before
    // it can run or start descendants.
    crate::process_control::configure_command(&mut command);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000 | 0x0000_0200 | 0x0000_0004);
    }
    let (mut child, tree) = crate::process_control::spawn_tracked(&mut command, None)
        .map_err(|error| format!("Cannot run git {args:?} in {}: {error}", cwd.display()))?;
    #[cfg(test)]
    GIT_PROCESSES.with(|count| {
        if let Some(value) = count.get() {
            count.set(Some(value + 1));
        }
    });
    let mut stdin_pipe = child.stdin.take();
    let stdout_pipe = child.stdout.take().expect("piped Git stdout");
    let stderr_pipe = child.stderr.take().expect("piped Git stderr");
    let (out_tx, out_rx) = std::sync::mpsc::channel();
    let (err_tx, err_rx) = std::sync::mpsc::channel();
    let (wait_tx, wait_rx) = std::sync::mpsc::channel();
    // Drain pipes concurrently with the wait: a descendant must not hold
    // them open after Git exits, and a huge output must not exhaust memory.
    std::thread::Builder::new()
        .name("git-stdout".into())
        .spawn(move || {
            let _ = out_tx.send(read_git_pipe(stdout_pipe, GIT_OUTPUT_LIMIT));
        })
        .map_err(|error| format!("Cannot start Git stdout reader: {error}"))?;
    std::thread::Builder::new()
        .name("git-stderr".into())
        .spawn(move || {
            let _ = err_tx.send(read_git_pipe(stderr_pipe, GIT_OUTPUT_LIMIT));
        })
        .map_err(|error| format!("Cannot start Git stderr reader: {error}"))?;
    let input_result = if let Some(bytes) = input {
        let (input_tx, input_rx) = std::sync::mpsc::channel();
        let mut stdin = stdin_pipe.take().expect("piped Git stdin");
        let payload = bytes.to_vec();
        std::thread::Builder::new()
            .name("git-stdin".into())
            .spawn(move || {
                let result = stdin
                    .write_all(&payload)
                    .map_err(|error| error.to_string());
                let _ = input_tx.send(result);
            })
            .map_err(|error| format!("Cannot start Git input writer: {error}"))?;
        Some(input_rx)
    } else {
        None
    };
    std::thread::Builder::new()
        .name("git-wait".into())
        .spawn(move || {
            let _ = wait_tx.send(child.wait());
        })
        .map_err(|error| format!("Cannot start Git waiter: {error}"))?;
    let wait_result = match wait_rx.recv_timeout(GIT_COMMAND_DEADLINE) {
        Ok(result) => result,
        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
            tree.terminate();
            return Err(format!(
                "Git command timed out after {}s in {}: {args:?}",
                GIT_COMMAND_DEADLINE.as_secs(),
                cwd.display()
            ));
        }
        Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
            tree.terminate();
            return Err("Git waiter panicked".into());
        }
    };
    let status = match wait_result {
        Ok(status) => status,
        Err(error) => {
            tree.terminate();
            return Err(error.to_string());
        }
    };
    // Reclaim any descendant still holding a pipe after Git exited. Confirm
    // emptiness first so an already-retired POSIX process group is never
    // signalled again if its numeric PGID was recycled.
    if tree.has_live_members() {
        tree.terminate();
    }
    let stdout = receive_git_channel(&out_rx, "stdout")??;
    let stderr = receive_git_channel(&err_rx, "stderr")??;
    let input_result = match input_result {
        Some(rx) => match receive_git_channel(&rx, "stdin") {
            Ok(result) => result,
            Err(error) => Err(error),
        },
        None => Ok(()),
    };
    let output = std::process::Output {
        status,
        stdout,
        stderr,
    };
    if !output.status.success()
        && !output
            .status
            .code()
            .is_some_and(|code| allowed_failures.contains(&code))
    {
        return Err(git_command_failure(cwd, args, &output));
    }
    input_result.map_err(|e| format!("Cannot write Git input: {e}"))?;
    Ok((output.stdout, output.status.code()))
}
