use super::{argument, ApiError, ApiResult, Service};
use crate::model::Snapshot;
use std::{
    collections::BTreeSet,
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::Arc,
    thread,
};

const FILE_MISSING: &str = "文件或许已不在当前的工作区或仓库中。";

#[derive(Clone)]
struct OpenFileExecution {
    id: String,
    worktree: PathBuf,
    started_at: u64,
    superseded: bool,
}

/// Display-independent copy of the state needed to resolve a changed file.
/// Snapshot and output payloads are deliberately excluded so the Run mutex can
/// be released before filesystem checks and process launch.
pub(super) struct OpenFileContext {
    repository: PathBuf,
    planning_worktree: Option<PathBuf>,
    published: bool,
    executions: Vec<OpenFileExecution>,
}

pub(super) fn open_file_context(state: &Snapshot) -> OpenFileContext {
    OpenFileContext {
        repository: state
            .config
            .as_ref()
            .map(|config| PathBuf::from(&config.repository))
            .unwrap_or_default(),
        planning_worktree: state
            .planning
            .as_ref()
            .and_then(|planning| planning.worktree.as_ref())
            .map(PathBuf::from),
        published: state
            .publication
            .as_ref()
            .is_some_and(|publication| publication.status == "completed"),
        executions: state
            .executions
            .iter()
            .chain(state.mergers.iter())
            .map(|execution| OpenFileExecution {
                id: execution.id.clone(),
                worktree: PathBuf::from(&execution.worktree),
                started_at: execution.started_at,
                superseded: state.superseded_execution_ids.contains(&execution.id),
            })
            .collect(),
    }
}

/// Roots are tried in priority order. A node view passes its attempt IDs so a
/// file is read from that conversation; the main view uses the newest active
/// workspace and only falls back to the source repository once no retained
/// workspace still has the file. After publication the repository is the final
/// result and therefore wins over stale retained workspaces.
pub(super) fn open_file_roots(
    context: &OpenFileContext,
    execution_ids: Option<&[String]>,
    nodes: &[String],
) -> ApiResult<Vec<PathBuf>> {
    let mut roots = Vec::new();
    let mut seen = BTreeSet::new();
    let mut push = |path: &Path| {
        if path.as_os_str().is_empty() {
            return;
        }
        if seen.insert(crate::path_identity::path_key(path)) {
            roots.push(path.to_path_buf());
        }
    };

    if let Some(ids) = execution_ids {
        let mut found = false;
        // Attempt IDs arrive oldest-first; the newest retained attempt is the
        // best match when several attempts contain the same path.
        for id in ids.iter().rev() {
            if let Some(execution) = context
                .executions
                .iter()
                .find(|execution| &execution.id == id)
            {
                found = true;
                push(&execution.worktree);
            }
        }
        if !found {
            return Err(ApiError::missing("当前 Run 中找不到所选执行。"));
        }
        push(&context.repository);
        return Ok(roots);
    }

    // Planner writes can live in a separate planning workspace. Only
    // prefer it when the Planner is the sole owner of the path; otherwise an
    // execution may already contain a newer inherited version.
    let planner_only = !nodes.is_empty() && nodes.iter().all(|node| node == "planner");
    if context.published {
        push(&context.repository);
    }
    if planner_only {
        if let Some(worktree) = context.planning_worktree.as_deref() {
            push(worktree);
        }
    }
    let mut active: Vec<_> = context
        .executions
        .iter()
        .filter(|execution| !execution.superseded)
        .collect();
    active.sort_by_key(|execution| execution.started_at);
    for execution in active.iter().rev() {
        push(&execution.worktree);
    }
    if !planner_only {
        if let Some(worktree) = context.planning_worktree.as_deref() {
            push(worktree);
        }
    }
    if !context.published {
        push(&context.repository);
    }
    Ok(roots)
}

/// `real_child_path` rejects traversal, absolute child paths and symlinked
/// descendants while tolerating trusted-root aliases.
pub(super) fn resolve_open_file_target(roots: &[PathBuf], path: &str) -> ApiResult<PathBuf> {
    let relative = Path::new(path);
    if relative.as_os_str().is_empty() {
        return Err("必须提供文件路径。".into());
    }
    for root in roots {
        if let Ok(Some(target)) =
            crate::path_safety::real_child_path(root, &root.join(relative), true)
        {
            return Ok(target);
        }
    }
    Err(ApiError::missing(FILE_MISSING))
}

/// Markdown belongs to a particular execution, or to the Planner. Never use
/// the active conversation as a default for a stale or unscoped preview.
pub(super) fn preview_roots(
    service: &Arc<Service>,
    body: &serde_json::Value,
) -> ApiResult<Vec<PathBuf>> {
    let run_id: String = argument(body, "runId")?;
    let execution_id: Option<String> = argument(body, "executionId")?;
    let context = {
        let runtime = service.runtime.lock()?;
        if run_id.is_empty() || runtime.state.run_id != run_id {
            return Err(ApiError::conflict("Run does not match service"));
        }
        open_file_context(&runtime.state)
    };
    let scope = execution_id.map(|id| vec![id]);
    open_file_roots(&context, scope.as_deref(), &["planner".into()])
}

pub(super) fn open_regular_file_limited(
    target: &Path,
    max_bytes: u64,
    limit_error: &str,
) -> Result<fs::File, String> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(target).map_err(|error| error.to_string())?;
    let metadata = file.metadata().map_err(|error| error.to_string())?;
    if !metadata.is_file() {
        return Err("Workspace path must be a regular file".into());
    }
    if metadata.len() > max_bytes {
        return Err(limit_error.into());
    }
    Ok(file)
}

fn preview_name(relative: &Path) -> ApiResult<String> {
    let name = crate::file_changes::file_diff::validate_relative_diff_path(
        relative.to_str().ok_or("Invalid workspace path")?,
    )?;
    if name.contains(':') || name.chars().any(char::is_control) {
        return Err("Invalid workspace path".into());
    }
    Ok(name)
}

// Only the read-only sidebar accepts external paths. Walk from the local
// volume root so a model-supplied parent directory cannot hide a symlink.
fn external_preview_target(path: &Path) -> ApiResult<(String, PathBuf)> {
    #[cfg(windows)]
    if !matches!(path.components().next(), Some(std::path::Component::Prefix(p))
        if matches!(p.kind(), std::path::Prefix::Disk(_)))
    {
        return Err("Invalid workspace path".into());
    }
    #[cfg(target_os = "linux")]
    if path.starts_with("/proc") || path.starts_with("/sys") || path.starts_with("/dev") {
        return Err("Invalid workspace path".into());
    }
    let root = path.ancestors().last().ok_or("Invalid workspace path")?;
    // macOS exposes these system directories as aliases under /private.
    #[cfg(target_os = "macos")]
    let root = ["/tmp", "/var", "/etc"]
        .into_iter()
        .map(Path::new)
        .find(|alias| path.starts_with(alias))
        .unwrap_or(root);
    let relative = path
        .strip_prefix(root)
        .map_err(|_| "Invalid workspace path")?;
    preview_name(relative)?;
    let target = crate::path_safety::real_child_path(root, path, true)
        .ok()
        .flatten()
        .ok_or_else(|| ApiError::missing("文件不存在或无法读取。"))?;
    let display = path.to_str().ok_or("Invalid workspace path")?;
    Ok((display.replace(std::path::MAIN_SEPARATOR, "/"), target))
}

#[cfg(windows)]
fn preview_case_insensitive_relative(path: &Path, root: &Path) -> Option<PathBuf> {
    // Compare components lexically so an external directory link below a root
    // stays in the child path (and is rejected by real_child_path) rather than
    // being resolved away. Windows drive/file-system paths fold ASCII case.
    let path = crate::native::host_path(path);
    let root = crate::native::host_path(root);
    let path_parts: Vec<_> = path.components().collect();
    let root_parts: Vec<_> = root.components().collect();
    if root_parts.is_empty() || path_parts.len() < root_parts.len() {
        return None;
    }
    let matches = root_parts.iter().zip(path_parts.iter()).all(|(left, right)| {
        left.as_os_str()
            .to_string_lossy()
            .eq_ignore_ascii_case(&right.as_os_str().to_string_lossy())
    });
    matches.then(|| path_parts[root_parts.len()..].iter().collect())
}

fn preview_relative_path(path: &Path, root: &Path) -> Option<PathBuf> {
    if let Ok(relative) = path.strip_prefix(root) {
        return Some(relative.to_path_buf());
    }
    if let Ok(canonical_root) = root.canonicalize() {
        if let Ok(relative) = path.strip_prefix(&canonical_root) {
            return Some(relative.to_path_buf());
        }
    }
    #[cfg(windows)]
    if let Some(relative) = preview_case_insensitive_relative(path, root) {
        return Some(relative);
    }
    // Never resolve the path's symlinks here: an external directory link into
    // a root must stay external. Lexical matching above preserves that boundary.
    None
}

fn preview_target(roots: &[PathBuf], raw: &str) -> ApiResult<(String, PathBuf)> {
    if raw.starts_with("//") || raw.starts_with('\\') {
        return Err("Invalid workspace path".into());
    }
    #[cfg(windows)]
    let drive_path = crate::path_identity::file_input::windows_shell_path(raw);
    #[cfg(windows)]
    let raw = drive_path.as_deref().unwrap_or(raw);
    let path = if let Some(rest) = raw.strip_prefix("~/") {
        let home = crate::native::home_dir()
            .filter(|home| home.is_absolute())
            .ok_or("Home directory unavailable")?;
        home.join(preview_name(Path::new(rest))?)
    } else {
        PathBuf::from(raw)
    };
    let relative = if path.is_absolute() {
        // Keep execution precedence for absolute references inside the Run.
        let relative = roots
            .iter()
            .filter_map(|root| preview_relative_path(&path, root))
            .min_by_key(|rel| rel.as_os_str().len());
        let Some(relative) = relative else {
            return external_preview_target(&path);
        };
        relative
    } else {
        path.strip_prefix(".").unwrap_or(&path).to_path_buf()
    };
    let mut name = preview_name(&relative)?;
    let target = match resolve_open_file_target(roots, &name) {
        Ok(target) => target,
        Err(missing) if raw == name && !name.contains('/') => {
            // Prose links often omit the Markdown extension. Prefer the root
            // document to an unrelated nested file, but never shadow an exact hit.
            if matches!(raw, "README" | "CHANGELOG") {
                let markdown = format!("{raw}.md");
                if let Ok(target) = resolve_open_file_target(roots, &markdown) {
                    return Ok((markdown, target));
                }
            }
            // Bare names in prose are useful only when unambiguous. Reuse the
            // project file picker, but never trust its results as read targets.
            let Some(root) = roots.iter().find(|root| root.is_dir()) else {
                return Err(missing);
            };
            let mut matches = super::collect_files_from_dir(root)
                .into_iter()
                .filter(|entry| entry.rsplit('/').next() == Some(raw));
            let Some(found) = matches.next() else {
                return Err(missing);
            };
            if matches.next().is_some() {
                return Err("工作区中有多个同名文件，请使用完整路径。".into());
            }
            name = preview_name(Path::new(&found))?;
            resolve_open_file_target(std::slice::from_ref(root), &name)?
        }
        Err(error) => return Err(error),
    };
    Ok((name, target))
}

pub(super) fn get_workspace_file_preview(
    body: &serde_json::Value,
    service: &Arc<Service>,
) -> ApiResult<serde_json::Value> {
    const MAX_BYTES: u64 = 2 * 1024 * 1024;
    const TOO_LARGE: &str = "文件太大，无法预览。";
    let raw: String = argument(body, "path")?;
    let roots = preview_roots(service, body)?;
    let (path, target) = preview_target(&roots, &raw)?;
    let file = open_regular_file_limited(&target, MAX_BYTES, TOO_LARGE)?;
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX_BYTES || bytes.iter().filter(|&&b| b == b'\n').count() > 50_000 {
        return Err(TOO_LARGE.into());
    }
    let content = std::str::from_utf8(&bytes)
        .ok()
        .filter(|text| !text.contains('\0'));
    Ok(serde_json::json!({ "path": path, "content": content }))
}

fn open_path_with_system(path: &Path) -> Result<(), String> {
    // Strip Windows `\\?\` verbatim prefixes (returned by `canonicalize()`):
    // `explorer.exe` ignores verbatim prefixes and opens Documents instead.
    let target = crate::native::host_path(path);
    // explorer.exe receives the path as one argument, so shell metacharacters
    // and spaces cannot alter a command line. `open` / `xdg-open` use the same
    // argument shape on their platforms.
    let mut command = if cfg!(target_os = "windows") {
        let mut command = std::process::Command::new("explorer.exe");
        command.arg(&target);
        command
    } else if cfg!(target_os = "macos") {
        let open_bin = if Path::new("/usr/bin/open").is_file() {
            "/usr/bin/open"
        } else {
            "open"
        };
        let mut command = std::process::Command::new(open_bin);
        command.arg(&target);
        command
    } else {
        let mut command = std::process::Command::new("xdg-open");
        command.arg(&target);
        command
    };
    let mut child = command
        // Do not inherit the backend's stdin/stdout/stderr pipes (important in
        // `--desktop-sidecar` mode where stdin EOF signals shutdown and stdout
        // carries the readiness handshake).
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|error| format!("无法启动系统文件打开器：{error}"))?;
    // The opener is detached from the HTTP worker, but its child still needs a
    // waiter so Unix does not accumulate zombies.
    thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

pub(super) fn open_workspace_file(
    body: &serde_json::Value,
    service: &Arc<Service>,
) -> ApiResult<serde_json::Value> {
    let requested_run_id = body
        .get("runId")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default()
        .to_string();
    let path: String = argument(body, "path")?;
    let execution_id = body
        .get("executionId")
        .and_then(serde_json::Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_string);
    let execution_ids: Option<Vec<String>> = body
        .get("executionIds")
        .filter(|value| !value.is_null())
        .map(|_| argument(body, "executionIds"))
        .transpose()?;
    if execution_id.is_some() && execution_ids.is_some() {
        return Err("Specify executionId or executionIds, not both".into());
    }
    let scope = execution_ids.or_else(|| execution_id.map(|id| vec![id]));
    let nodes: Vec<String> = body
        .get("nodes")
        .filter(|value| !value.is_null())
        .map(|_| argument(body, "nodes"))
        .transpose()?
        .unwrap_or_default();

    let context = {
        let runtime = service.runtime.lock()?;
        if !requested_run_id.is_empty() && runtime.state.run_id != requested_run_id {
            return Err(ApiError::conflict("Run does not match service"));
        }
        open_file_context(&runtime.state)
    };
    let roots = open_file_roots(&context, scope.as_deref(), &nodes)?;
    launch_file(&resolve_open_file_target(&roots, &path)?)
}

pub(super) fn local_change(body: &serde_json::Value) -> ApiResult<crate::file_changes::local::LocalFile> {
    Ok(crate::file_changes::local::file(
        argument(body, "repository")?,
        argument(body, "path")?,
        argument(body, "oldPath")?,
        argument(body, "staged")?,
    )?)
}

pub(super) fn launch_file(target: &Path) -> ApiResult<serde_json::Value> {
    open_path_with_system(target).map_err(ApiError::internal)?;
    let display = crate::native::host_path(target);
    Ok(serde_json::json!({ "path": display.to_string_lossy() }))
}

#[cfg(test)]
mod tests {
    #[cfg(windows)]
    use super::*;

    #[cfg(windows)]
    #[test]
    fn preview_paths_match_case_insensitive_lexical_roots() {
        let root = Path::new(r"C:\Work\Project");
        let path = Path::new(r"c:\work\project\src\main.rs");
        assert_eq!(
            preview_relative_path(path, root),
            Some(PathBuf::from(r"src\main.rs"))
        );
        assert_eq!(
            preview_case_insensitive_relative(Path::new(r"c:\work\other\x"), root),
            None
        );
        // A symlinked child stays in the relative path and is still rejected by
        // real_child_path; it is not resolved away here.
        assert_eq!(
            preview_case_insensitive_relative(Path::new(r"c:\WORK\project\link\file"), root),
            Some(PathBuf::from(r"link\file"))
        );
    }
}
