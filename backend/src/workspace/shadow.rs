//! Lifecycle of the private shadow repository, from validation through capture and removal.
use super::*;

fn shadow_repo_path_for(resolved: &Path) -> PathBuf {
    let mut hasher = DefaultHasher::new();
    // Keep the historical hash input stable: changing it would orphan
    // existing shadow repositories and their snapshots.
    resolved.to_string_lossy().hash(&mut hasher);
    let hash = hasher.finish();
    let name = resolved
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "project".into());
    let safe_name: String = name
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    data_root()
        .join("shadow_repos")
        .join(format!("{}_{:016x}.git", safe_name, hash))
}

pub fn shadow_repo_dir(target: &Path) -> Result<PathBuf, String> {
    let canonical = canonical_workspace_path(target)?;
    #[cfg(target_os = "macos")]
    {
        let actual =
            crate::path_identity::actual_path(&canonical).unwrap_or_else(|_| canonical.clone());
        let preferred = shadow_repo_path_for(&actual);
        if actual != canonical && !checked_shadow_directory(&preferred)? {
            let legacy = shadow_repo_path_for(&canonical);
            if checked_shadow_directory(&legacy)? {
                return Ok(legacy);
            }
        }
        return Ok(preferred);
    }
    #[cfg(not(target_os = "macos"))]
    Ok(shadow_repo_path_for(&canonical))
}

fn checked_shadow_directory(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() => Err(format!(
            "Refusing shadow repository symlink {}",
            path.display()
        )),
        Ok(metadata) if !metadata.is_dir() => Err(format!(
            "Shadow repository path is not a directory: {}",
            path.display()
        )),
        Ok(_) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.to_string()),
    }
}

#[cfg(test)]
mod shadow_safety_tests {
    use super::*;

    #[test]
    fn shadow_directory_validation_rejects_links_and_non_directories() {
        let temp = tempfile::tempdir().unwrap();
        let outside = temp.path().join("outside");
        let linked = temp.path().join("linked-shadow.git");
        fs::create_dir(&outside).unwrap();
        crate::path_safety::directory_link(&outside, &linked);
        assert!(checked_shadow_directory(&linked)
            .unwrap_err()
            .contains("symlink"));
        let file = temp.path().join("file");
        fs::write(&file, "not a directory").unwrap();
        assert!(checked_shadow_directory(&file)
            .unwrap_err()
            .contains("not a directory"));
        let real = temp.path().join("real-shadow.git");
        fs::create_dir(&real).unwrap();
        assert!(checked_shadow_directory(&real).unwrap());
    }
}

pub(super) const MISSING_SHADOW_ERROR: &str =
    "临时 Git 快照不存在或已回收：快照在首次派发节点时建立，发布成功后删除。请开启新对话后重试。";

pub(super) const STALE_SHADOW_ERROR: &str = "临时 Git 快照不存在：Compile 运行的快照在首次派发节点时建立，并在发布成功后回收。请开启新对话后重试。";

/// Return the existing host-only source database (Git or plain-directory binding).
/// Never creates, initializes, follows a symlink, or invokes Git.
pub fn shadow_repo_if_exists(target: &Path) -> Result<Option<PathBuf>, String> {
    let shadow = shadow_repo_dir(target)?;
    match checked_shadow_directory(&shadow)? {
        true => Ok(Some(shadow)),
        false => Ok(None),
    }
}

pub(super) fn missing_shadow_error(target: &Path) -> String {
    format!("{STALE_SHADOW_ERROR}（工作区：{}）", target.display())
}

fn copy_shadow_git_settings(source: &Path, shadow: &Path) -> Result<(), String> {
    let shadow_text = shadow.to_str().ok_or("Invalid shadow path")?;
    for key in [
        "core.autocrlf",
        "core.eol",
        "core.filemode",
        "core.symlinks",
        "core.ignorecase",
        "core.safecrlf",
    ] {
        if let Ok(value) = git(source, &["config", "--local", "--get", key]) {
            git(source, &["--git-dir", shadow_text, "config", key, &value])?;
        }
    }
    // Local filter drivers are needed when .gitattributes refers to a filter
    // that is not defined in the global/system config. Only filter.* keys are
    // copied; remotes, credentials and other local settings stay out.
    if let Ok(entries) = git(
        source,
        &["config", "--local", "--null", "--get-regexp", "^filter\\."],
    ) {
        for entry in entries.split('\0').filter(|entry| !entry.is_empty()) {
            let Some((key, value)) = entry.split_once('\n') else {
                continue;
            };
            if !key.starts_with("filter.") {
                continue;
            }
            git(
                source,
                &["--git-dir", shadow_text, "config", "--add", key, value],
            )?;
        }
    }
    // .git/info/attributes is local (not a project file) and can alter text
    // conversion or filters. Mirror it into the private repository.
    if let Ok(info) = git(
        source,
        &[
            "rev-parse",
            "--path-format=absolute",
            "--git-path",
            "info/attributes",
        ],
    ) {
        let info = PathBuf::from(info);
        if info.is_file() {
            let destination = shadow.join("info");
            fs::create_dir_all(&destination).map_err(|error| error.to_string())?;
            fs::copy(&info, destination.join("attributes")).map_err(|error| error.to_string())?;
        }
    }
    Ok(())
}

pub(super) fn ensure_shadow_metadata(target: &Path) -> Result<PathBuf, String> {
    let canonical_target = canonical_workspace_path(target)?;
    validate_compile_workspace(&canonical_target)?;
    let shadow_dir = shadow_repo_dir(&canonical_target)?;
    let shadow_parent = data_root().join("shadow_repos");
    if !checked_shadow_directory(&shadow_parent)? {
        fs::create_dir_all(&shadow_parent).map_err(|e| e.to_string())?;
        checked_shadow_directory(&shadow_parent)?;
    }
    if !checked_shadow_directory(&shadow_dir)? || !shadow_dir.join("HEAD").is_file() {
        fs::create_dir_all(&shadow_dir).map_err(|e| e.to_string())?;
        checked_shadow_directory(&shadow_dir)?;
        let git_dir_str = shadow_dir.to_str().ok_or("Invalid shadow path")?;
        let work_tree_str = canonical_target.to_str().ok_or("Invalid target path")?;
        let format = if is_standard_git(&canonical_target) {
            git(
                &canonical_target,
                &["rev-parse", "--show-object-format=storage"],
            )?
        } else {
            "sha1".into()
        };
        git(
            &canonical_target,
            &[
                "--git-dir",
                git_dir_str,
                "--work-tree",
                work_tree_str,
                "init",
                &format!("--object-format={format}"),
            ],
        )?;
        if is_standard_git(&canonical_target) {
            copy_shadow_git_settings(&canonical_target, &shadow_dir)?;
        }
        #[cfg(target_os = "macos")]
        git(
            &canonical_target,
            &[
                "--git-dir",
                git_dir_str,
                "config",
                "core.precomposeunicode",
                "false",
            ],
        )?;
    }
    if !checked_shadow_directory(&shadow_dir)? {
        return Err(format!(
            "Shadow repository is missing: {}",
            shadow_dir.display()
        ));
    }
    Ok(shadow_dir)
}

/// Initialize the host-only source database without collecting live files.
/// The source is read-only; even the first node import must never write a ref
/// or an internal commit into the user's .git.
/// Callers must hold `shadow_use_lock` (before `host_ref_lock`) per the strict
/// lock hierarchy.
pub(super) fn ensure_graph_metadata(target: &Path) -> Result<PathBuf, String> {
    let shadow = ensure_shadow_metadata(target)?;
    if is_standard_git(target) {
        if let Ok(head) = git(target, &["rev-parse", "HEAD"]) {
            if repository_git(target, &["cat-file", "-e", &format!("{head}^{{commit}}")]).is_err() {
                let url = git_file_url(target)?;
                repository_git(
                    target,
                    &[
                        "fetch",
                        "-q",
                        "--no-tags",
                        "--no-write-fetch-head",
                        "--no-auto-gc",
                        &url,
                        &head,
                    ],
                )?;
            }
        }
    }
    Ok(shadow)
}

pub(super) fn bridge_plain_snapshot(target: &Path) -> Result<String, String> {
    let head = repository_git(target, &["rev-parse", "HEAD"])?;
    if let (Ok(published), Ok(composed)) = (
        repository_git(
            target,
            &["rev-parse", "--verify", "refs/pi-n/published/source"],
        ),
        repository_git(
            target,
            &["rev-parse", "--verify", "refs/pi-n/published/composed"],
        ),
    ) {
        if repository_git(target, &["merge-base", "--is-ancestor", &published, &head]).is_ok()
            && repository_git(target, &["merge-base", "--is-ancestor", &composed, &head]).is_err()
        {
            let tree = repository_git(target, &["rev-parse", &format!("{head}^{{tree}}")])?;
            let bridge = repository_git(
                target,
                &[
                    "commit-tree",
                    &tree,
                    "-p",
                    &head,
                    "-p",
                    &composed,
                    "-m",
                    SNAPSHOT_COMMIT_MESSAGE,
                ],
            )?;
            repository_git(target, &["update-ref", "HEAD", &bridge])?;
            return Ok(bridge);
        }
    }
    Ok(head)
}

pub(super) fn rollback_shadow_head(canonical: &Path, prior_head: Option<&str>) {
    if let Some(prev) = prior_head {
        let _ = repository_git(canonical, &["update-ref", "HEAD", prev]);
    } else if let Ok(sym) = repository_git(canonical, &["symbolic-ref", "HEAD"]) {
        let _ = repository_git(canonical, &["update-ref", "-d", &sym]);
    }
}

/// Materialize the external shadow repository for a plain directory: create
/// the metadata when needed, then force-collect the current source files into
/// one commit so a usable `HEAD` exists. This is the only lazy creation point.
pub fn materialize_shadow_repo(target: &Path, exclusions: &[String]) -> Result<String, String> {
    capture_shadow_repo(target, exclusions).map_err(SourceError::into_message)
}

pub(super) fn capture_shadow_repo(
    target: &Path,
    exclusions: &[String],
) -> Result<String, SourceError> {
    let canonical = canonical_workspace_path(target)?;
    let shadow_path = shadow_repo_dir(&canonical)?;
    let shadow_lock = shadow_use_lock(&shadow_path)?;
    let _shadow_guard = shadow_lock.read().map_err(|e| e.to_string())?;
    let index_lock = host_index_lock(&canonical)?;
    let _index_guard = index_lock.lock().map_err(|e| e.to_string())?;
    let shadow = {
        let lock = host_ref_lock(&canonical)?;
        let _guard = lock.lock().map_err(|e| e.to_string())?;
        let shadow = ensure_shadow_metadata(&canonical)?;
        let git_dir = shadow.to_str().ok_or("Invalid shadow path")?;
        let head_exists = git(
            &canonical,
            &["--git-dir", git_dir, "rev-parse", "-q", "--verify", "HEAD"],
        )
        .is_ok();
        if !head_exists {
            // A crashed first collection can leave a stale lock behind. Only a
            // missing `HEAD` justifies removing it; a valid repository keeps its lock.
            let lock = shadow.join("index.lock");
            if lock.exists() {
                fs::remove_file(&lock).map_err(|error| error.to_string())?;
            }
        }
        shadow
    };
    let git_dir = shadow.to_str().ok_or("Invalid shadow path")?;
    let work_tree = canonical.to_str().ok_or("Invalid target path")?;
    let inspected =
        crate::workspace_view::inspect_source_scoped_with_stats(&canonical, exclusions)?;
    let identity = crate::workspace_view::view_identity(&inspected.view)?;
    crate::workspace_view::stage_project_with_view(&canonical, &shadow, &inspected.view)?;
    let lock = host_ref_lock(&canonical)?;
    let _guard = lock.lock().map_err(|e| e.to_string())?;
    let prior_head = git(
        &canonical,
        &["--git-dir", git_dir, "rev-parse", "-q", "--verify", "HEAD"],
    )
    .ok();
    let head_exists = prior_head.is_some();
    let mut commit = vec![
        "--git-dir",
        git_dir,
        "--work-tree",
        work_tree,
        "commit",
        "-q",
    ];
    let mut head_moved = false;
    if !head_exists {
        // First collection of an empty or populated directory needs a HEAD.
        commit.push("--allow-empty");
    } else {
        let staged = git(
            &canonical,
            &[
                "--git-dir",
                git_dir,
                "--work-tree",
                work_tree,
                "diff",
                "--cached",
                "--name-only",
            ],
        )?;
        if staged.trim().is_empty() {
            // Git omits empty directories and most filesystem metadata. Reuse
            // HEAD only when its recorded project view is still equivalent.
            let head = bridge_plain_snapshot(&canonical)?;
            head_moved = prior_head.as_deref() != Some(head.as_str());
            let changed = match crate::workspace_view::source_record_changed(
                &canonical,
                &head,
                &inspected.view,
            ) {
                Ok(changed) => changed,
                Err(error) => {
                    if head_moved {
                        rollback_shadow_head(&canonical, prior_head.as_deref());
                    }
                    return Err(error.into());
                }
            };
            if !changed {
                if !crate::workspace_view::has_record(&canonical, &head) {
                    if let Err(error) = crate::workspace_view::capture_source_with_inspection(
                        &canonical, &head, &identity, exclusions, inspected,
                    ) {
                        if head_moved {
                            rollback_shadow_head(&canonical, prior_head.as_deref());
                        }
                        return Err(error);
                    }
                }
                return Ok(head);
            }
            commit.push("--allow-empty");
        }
    }
    commit.extend(["-m", "Pi^n source snapshot"]);
    if let Err(error) = git(&canonical, &commit) {
        if head_moved {
            rollback_shadow_head(&canonical, prior_head.as_deref());
        }
        return Err(error.into());
    }
    let head = match bridge_plain_snapshot(&canonical) {
        Ok(head) => head,
        Err(error) => {
            rollback_shadow_head(&canonical, prior_head.as_deref());
            return Err(error.into());
        }
    };
    if !crate::workspace_view::has_record(&canonical, &head) {
        if let Err(error) = crate::workspace_view::capture_source_with_inspection(
            &canonical, &head, &identity, exclusions, inspected,
        ) {
            rollback_shadow_head(&canonical, prior_head.as_deref());
            return Err(error);
        }
    }
    Ok(head)
}

pub fn remove_shadow_repo(target: &Path) -> Result<(), String> {
    remove_shadow_repo_if(target, |_| Ok(true))
}

pub(crate) fn remove_shadow_repo_if(
    target: &Path,
    reclaimable: impl FnOnce(&Path) -> Result<bool, String>,
) -> Result<(), String> {
    let canonical = canonical_workspace_path(target)?;
    let shadow = shadow_repo_dir(&canonical)?;
    // Acquire locks in the strict hierarchy: shadow_use_lock (write) ->
    // host_index_lock -> host_ref_lock so removal can never race a reader or
    // concurrent snapshot materialization.
    let shadow_lock = shadow_use_lock(&shadow)?;
    let _shadow_guard = shadow_lock.write().map_err(|e| e.to_string())?;
    let index_lock = host_index_lock(&canonical)?;
    let _index_guard = index_lock.lock().map_err(|e| e.to_string())?;
    let ref_lock = host_ref_lock(&canonical)?;
    let _ref_guard = ref_lock.lock().map_err(|e| e.to_string())?;
    if !checked_shadow_directory(&data_root().join("shadow_repos"))?
        || !checked_shadow_directory(&shadow)?
        || !reclaimable(&shadow)?
    {
        return Ok(());
    }
    crate::workspace_cleanup::remove_tree(&shadow).map_err(|error| error.to_string())
}
