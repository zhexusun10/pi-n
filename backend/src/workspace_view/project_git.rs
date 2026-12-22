//! Inspect, bind, and compose the project's native Git, including nested repositories.

use super::{
    inspect_scoped, is_bound, is_git_entry_name, load_ready_exclusions, mode, name, restore_entry,
    scan, scan_with_stats_and_git_exclusions, Entry, FileStatKey, SourceError, StatCutoff, View,
};
use crate::{native_copy, path_safety::real_child_path, workspace};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

fn path_config(key: &str) -> bool {
    matches!(
        key,
        "include.path" | "core.excludesfile" | "core.attributesfile" | "core.hookspath"
    )
}
fn git_lock(path: &Path) -> bool {
    let value = path.to_string_lossy().replace('\\', "/");
    matches!(
        value.as_str(),
        "index.lock" | "HEAD.lock" | "config.lock" | "packed-refs.lock" | "shallow.lock"
    ) || value.starts_with("refs/") && value.ends_with(".lock")
}

/// Volatile lock files and macOS Finder/AppleDouble host metadata inside `.git`
/// are never part of the portable repository view.
pub(super) fn git_ignored_entry(path: &Path) -> bool {
    git_lock(path) || workspace::is_host_metadata_path(path)
}

pub(super) fn host_canonical(path: &Path) -> Result<PathBuf, String> {
    let resolved = path.canonicalize().map_err(|e| e.to_string())?;
    Ok(crate::path_identity::actual_path(&resolved).unwrap_or(resolved))
}

pub(super) fn git_roots(
    project: &Path,
) -> Result<Option<(PathBuf, PathBuf, bool, bool)>, String> {
    let metadata = match fs::symlink_metadata(project.join(".git")) {
        Ok(metadata) => metadata,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if workspace::project_git(project, &["rev-parse", "--is-inside-work-tree"]).as_deref()
                == Ok("true")
            {
                return Err("Workspace capability gap: implicit ancestor Git requires an independently bound project view".into());
            }
            return Ok(None);
        }
        Err(e) => return Err(e.to_string()),
    };
    let link = crate::workspace_symlinks::is_link(&metadata);
    if link
        && !fs::metadata(project.join(".git")).is_ok_and(|meta| meta.is_dir())
    {
        return Err(
            "Workspace capability gap: symbolic .git must resolve to a repository directory".into(),
        );
    }
    // Both paths come from one repository discovery. Newlines are valid in
    // Unix paths, so ambiguous output must use the original separate queries.
    let combined = workspace::project_git(
        project,
        &[
            "rev-parse",
            "--path-format=absolute",
            "--absolute-git-dir",
            "--git-common-dir",
        ],
    )
    .ok()
    .and_then(|output| {
        let mut lines = output.split('\n');
        let current = lines.next()?.trim_end_matches('\r');
        let common = lines.next()?.trim_end_matches('\r');
        (lines.next().is_none() && !current.is_empty() && !common.is_empty())
            .then(|| (current.to_string(), common.to_string()))
    });
    let (current, common) = match combined {
        Some(paths) => paths,
        None => (
            workspace::project_git(project, &["rev-parse", "--absolute-git-dir"])?,
            workspace::project_git(
                project,
                &["rev-parse", "--path-format=absolute", "--git-common-dir"],
            )?,
        ),
    };
    let current = host_canonical(Path::new(&current))?;
    let common = host_canonical(Path::new(&common))?;
    Ok(Some((common, current, metadata.is_file(), link)))
}
pub(super) type InspectedGit = (
    Option<BTreeMap<String, Entry>>,
    bool,
    bool,
    Vec<(String, String)>,
    BTreeMap<String, (String, bool)>,
    Vec<u8>,
);

/// Return relative paths inside `project`'s common Git directory (such as
/// `modules/pi`) that belong to checked-out nested repositories already
/// recorded under `view.repositories`, preventing double copies of submodule
/// Git databases in both `agent-views/` and private worktrees.
pub(super) fn nested_git_exclusions<'a>(
    project: &Path,
    nested: impl Iterator<Item = &'a str>,
) -> Result<Vec<String>, String> {
    let Some((parent_common, _, _, _)) = git_roots(project)? else {
        return Ok(Vec::new());
    };
    let parent_common = host_canonical(&parent_common)?;
    let mut excluded = Vec::new();
    for relative in nested {
        let child_root = project.join(relative);
        let Some((child_common, _, _, _)) = git_roots(&child_root)? else {
            continue;
        };
        let child_common = host_canonical(&child_common)?;
        if let Ok(inner) = child_common.strip_prefix(&parent_common) {
            if !inner.as_os_str().is_empty() {
                let portable = inner.to_string_lossy().replace('\\', "/");
                if !excluded.contains(&portable) {
                    excluded.push(portable);
                }
            }
        }
    }
    Ok(excluded)
}

pub(super) fn inspect_git(project: &Path) -> Result<InspectedGit, String> {
    inspect_git_with_stats(project, &[], None, None, None).map_err(SourceError::into_message)
}

pub(super) fn inspect_git_with_stats(
    project: &Path,
    excluded_git_dirs: &[String],
    reuse: Option<(&BTreeMap<String, Entry>, &BTreeMap<String, FileStatKey>)>,
    record_cutoff: Option<StatCutoff>,
    out_stats: Option<&mut BTreeMap<String, FileStatKey>>,
) -> Result<InspectedGit, SourceError> {
    let Some((common, current, git_file, git_link)) = git_roots(project)? else {
        return Ok((None, false, false, vec![], BTreeMap::new(), vec![]));
    };
    let mut entries = BTreeMap::new();
    // Only reuse/record `.git` stat signatures for standard single-dir `.git`
    // layouts; linked worktrees overlay `current` onto `common` and are re-scanned directly.
    let single_git_dir = common == current;
    scan_with_stats_and_git_exclusions(
        &common,
        Path::new(""),
        &mut entries,
        true,
        excluded_git_dirs,
        if single_git_dir { reuse } else { None },
        if single_git_dir { record_cutoff } else { None },
        if single_git_dir { out_stats } else { None },
    )?;
    let root = fs::symlink_metadata(&current).map_err(|e| e.to_string())?;
    entries.insert(
        String::new(),
        Entry::Directory {
            mode: mode(&root),
            extra: crate::workspace_metadata::capture(&current, &root)?,
        },
    );
    if !single_git_dir {
        let mut local = BTreeMap::new();
        scan_with_stats_and_git_exclusions(
            &current,
            Path::new(""),
            &mut local,
            true,
            excluded_git_dirs,
            None,
            None,
            None,
        )?;
        entries.extend(local);
    }
    // Conditional includes cannot be rebound by copying alone. Refuse only
    // includes that actually apply in the source context; an unmatched
    // includeIf directive (common in host global config) must not block every
    // project. Relative/HOME-relative unconditional includes also cannot be
    // guaranteed to resolve inside the private copy.
    let effective = workspace::project_git(
        project,
        &[
            "config",
            "--null",
            "--show-scope",
            "--show-origin",
            "--list",
            "--includes",
        ],
    )?;
    let mut records = Vec::new();
    let mut fields = effective.split('\0');
    while let Some(scope) = fields.next() {
        if scope.is_empty() {
            continue;
        }
        let (Some(origin), Some(record)) = (fields.next(), fields.next()) else {
            break;
        };
        let (key, value) = record.split_once('\n').unwrap_or((record, ""));
        records.push((
            scope.to_string(),
            origin.to_string(),
            key.to_string(),
            value.to_string(),
        ));
    }
    let origin_path = |origin: &str| -> Option<PathBuf> {
        let file = origin.strip_prefix("file:")?;
        let path = PathBuf::from(file);
        Some(if path.is_absolute() {
            path
        } else {
            project.join(path)
        })
    };
    let directive = |key: &str| key == "include.path" || key.starts_with("includeif.");
    for (_, origin, key, value) in &records {
        if !directive(key) {
            continue;
        }
        let include = Path::new(value);
        let home_relative = value == "~" || value.starts_with("~/") || value.starts_with("~\\");
        if key == "include.path" {
            if home_relative || include.is_relative() {
                return Err("Workspace capability gap: HOME-relative or relative Git include needs verified private rebinding; refusing to let the private Git silently ignore it".into());
            }
            continue;
        }
        let resolved = if home_relative {
            crate::native::home_dir().map(|home| {
                home.join(
                    value
                        .trim_start_matches('~')
                        .trim_start_matches(['/', '\\']),
                )
            })
        } else if include.is_absolute() {
            Some(include.to_path_buf())
        } else {
            origin_path(origin)
                .and_then(|origin| origin.parent().map(|parent| parent.join(include)))
        };
        let Some(resolved) = resolved else {
            continue;
        };
        let matched = records.iter().any(|(_, input_origin, input_key, _)| {
            !directive(input_key)
                && origin_path(input_origin)
                    .is_some_and(|path| crate::path_identity::same_path(&path, &resolved))
        });
        if matched {
            return Err("Workspace capability gap: matched conditional Git include needs verified private rebinding; host configuration is not copied or silently ignored".into());
        }
    }
    let config = workspace::project_git(
        project,
        &["config", "--local", "--null", "--list", "--no-includes"],
    )?;
    let root = crate::native::host_path(project)
        .to_string_lossy()
        .replace('\\', "/");
    let git_config = config
        .split('\0')
        .filter(|s| !s.is_empty())
        .filter_map(|item| {
            let (key, value) = item.split_once('\n').unwrap_or((item, ""));
            if key == "core.worktree" {
                None
            } else {
                Some((
                    key.into(),
                    if path_config(key) {
                        value.replace(&root, "{workspace}")
                    } else {
                        value.into()
                    },
                ))
            }
        })
        .collect();
    let home = if is_bound(project) {
        crate::workspace_state::process_root(project)?.join(".agent-home")
    } else {
        crate::native::environment_path("HOME")
            .or_else(crate::native::home_dir)
            .ok_or("Missing Git HOME binding")?
    };
    let xdg = if is_bound(project) {
        home.join(".config")
    } else {
        crate::native::environment_path("XDG_CONFIG_HOME").unwrap_or_else(|| home.join(".config"))
    };
    let mut git_files = BTreeMap::new();
    for (name, key, fallback) in [
        ("excludes", "core.excludesfile", "ignore"),
        ("attributes", "core.attributesfile", "attributes"),
    ] {
        let file = workspace::project_git(project, &["config", "--path", "--get", key])
            .map(PathBuf::from)
            .unwrap_or_else(|_| xdg.join("git").join(fallback));
        // Genuine project-relative configuration stays project-relative. Host
        // resources and defaults are frozen/rebound without changing file bytes.
        if !file.is_absolute() {
            continue;
        }
        let actual_file = crate::path_identity::actual_path(&file).ok();
        let actual_project = host_canonical(project).ok();
        let relative_to_project = file.strip_prefix(project).ok().or_else(|| {
            actual_file.as_deref().and_then(|actual| {
                actual.strip_prefix(project).ok().or_else(|| {
                    actual_project
                        .as_deref()
                        .and_then(|root| actual.strip_prefix(root).ok())
                })
            })
        });
        let reference = if let Some(relative) = relative_to_project {
            format!("{{workspace}}/{}", name_of(relative)?)
        } else {
            crate::native::host_path(&file)
                .to_string_lossy()
                .replace('\\', "/")
        };
        // `config --get` uses the last effective value. The includes-aware
        // listing already records its scope, so do not spawn Git again just
        // for local/worktree classification. Keep Git's --path query above:
        // HOME/prefix expansion is Git's job, not a string substitution here.
        let local = records
            .iter()
            .rev()
            .find(|(_, _, input_key, _)| input_key == key)
            .is_some_and(|(scope, _, _, _)| matches!(scope.as_str(), "local" | "worktree"));
        git_files.insert(name.into(), (reference, local));
    }
    let git_global = if is_bound(project) {
        let file = crate::workspace_state::process_root(project)?.join(".git-config/global");
        match fs::read(file) {
            Ok(bytes) => String::from_utf8(bytes)
                .map_err(|_| "Git configuration must be UTF-8")?
                .replace(&root, "{workspace}")
                .into_bytes(),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => vec![],
            Err(e) => return Err(e.to_string().into()),
        }
    } else {
        // Reference host configuration by filename, never serialize its auth
        // values into project Git, launch records or managed HOME snapshots.
        let mut text = String::new();
        for file in [xdg.join("git/config"), home.join(".gitconfig")] {
            let value = crate::native::host_path(&file)
                .to_string_lossy()
                .replace('\\', "/");
            let value = value
                .replace(&root, "{workspace}")
                .replace('\\', "\\\\")
                .replace('"', "\\\"");
            text.push_str(&format!("[include]\n\tpath = \"{value}\"\n"));
        }
        for (name, (reference, local)) in &git_files {
            if !local {
                let key = if name == "excludes" {
                    "excludesfile"
                } else {
                    "attributesfile"
                };
                let value = reference.replace('\\', "\\\\").replace('"', "\\\"");
                text.push_str(&format!("[core]\n\t{key} = \"{value}\"\n"));
            }
        }
        text.into_bytes()
    };
    Ok((
        Some(entries),
        git_file,
        git_link,
        git_config,
        git_files,
        git_global,
    ))
}
fn copy_project_git(
    project: &Path,
    target: &Path,
    git_entries: &BTreeMap<String, Entry>,
    excluded_git_dirs: &[String],
) -> Result<(), SourceError> {
    let (common, current, _, _) = git_roots(project)?.ok_or("Missing project Git")?;
    let is_excluded_git_dir = |base: &Path, relative: &Path| {
        excluded_git_dirs
            .iter()
            .any(|scope| workspace::scope_contains_at(base, relative, Path::new(scope)))
    };
    fs::create_dir(target).map_err(|e| e.to_string())?;
    native_copy::copy_tree(&common, target, |relative| {
        git_ignored_entry(relative)
            || is_excluded_git_dir(&common, relative)
            || relative
                .components()
                .next()
                .is_some_and(|part| part.as_os_str() == "worktrees")
    })?;
    if common != current {
        // Worktree-specific HEAD/index/logs override common metadata. No gitdir
        // or commondir backlink to a source/sibling survives the private copy.
        for item in fs::read_dir(&current).map_err(|e| e.to_string())? {
            let item = item.map_err(|e| e.to_string())?;
            let name = item.file_name();
            if matches!(name.to_str(), Some("gitdir" | "commondir"))
                || git_ignored_entry(Path::new(&name))
                || is_excluded_git_dir(&current, Path::new(&name))
            {
                continue;
            }
            let destination = target.join(&name);
            let item_meta = fs::symlink_metadata(&item.path()).map_err(|e| e.to_string())?;
            if crate::workspace_symlinks::is_link(&item_meta) {
                if let Ok(meta) = fs::symlink_metadata(&destination) {
                    if meta.is_dir() && !crate::workspace_symlinks::is_link(&meta) {
                        crate::workspace_cleanup::remove_tree(&destination)
                            .map_err(|e| e.to_string())?;
                    } else {
                        crate::workspace_symlinks::remove(&destination)?;
                    }
                }
                let link = crate::workspace_symlinks::capture(&current, &item.path(), &item_meta)?;
                crate::workspace_symlinks::materialize(target, &destination, &link)?;
            } else if item_meta.is_dir() {
                // Common logs/refs coexist with worktree-specific logs/HEAD;
                // replacing the entire directory would lose user reflogs.
                if let Ok(meta) = fs::symlink_metadata(&destination) {
                    if crate::workspace_symlinks::is_link(&meta) || !meta.is_dir() {
                        crate::workspace_symlinks::remove(&destination)?;
                    }
                }
                fs::create_dir_all(&destination).map_err(|e| e.to_string())?;
                let prefix = PathBuf::from(&name);
                clear_git_overlays(&item.path(), &destination, &prefix)?;
                native_copy::copy_tree(&item.path(), &destination, |relative| {
                    let joined = prefix.join(relative);
                    git_ignored_entry(&joined) || is_excluded_git_dir(&current, &joined)
                })?;
            } else {
                if let Ok(meta) = fs::symlink_metadata(&destination) {
                    if meta.is_dir() && !crate::workspace_symlinks::is_link(&meta) {
                        crate::workspace_cleanup::remove_tree(&destination)
                            .map_err(|e| e.to_string())?;
                    } else {
                        crate::workspace_symlinks::remove(&destination)?;
                    }
                }
                native_copy::copy(&item.path(), &destination)?;
            }
        }
    }
    if common.join("objects/info/alternates").is_file() {
        // Import only objects reachable from genuine refs/reflogs/index, never
        // every dangling object in a possibly mixed borrowed object store.
        let objects = crate::native::host_path(&common.join("objects"))
            .to_string_lossy()
            .replace('\\', "/");
        fs::write(
            target.join("objects/info/alternates"),
            format!("{objects}\n"),
        )
        .map_err(|e| e.to_string())?;
        let metadata = target.to_str().ok_or("Invalid private project Git")?;
        workspace::project_git(
            target,
            &[
                "--git-dir",
                metadata,
                "--work-tree",
                metadata,
                "-c",
                "core.longpaths=true",
                "repack",
                "-a",
                "--no-write-bitmap-index",
            ],
        )?;
        fs::remove_file(target.join("objects/info/alternates")).map_err(|e| e.to_string())?;
        workspace::project_git(
            target,
            &[
                "--git-dir",
                metadata,
                "--work-tree",
                metadata,
                "fsck",
                "--full",
                "--no-dangling",
            ],
        )?;
    }
    restore_git_metadata(target, git_entries).map_err(Into::into)
}
// Both trees are newly allocated private evidence, never source/user data.
// Remove only leaves that the worktree-specific copy will actually replace.
fn clear_git_overlays(source: &Path, target: &Path, relative_prefix: &Path) -> Result<(), String> {
    for item in fs::read_dir(source).map_err(|e| e.to_string())? {
        let item = item.map_err(|e| e.to_string())?;
        let item_relative = relative_prefix.join(item.file_name());
        if git_ignored_entry(&item_relative) {
            continue;
        }
        let destination = target.join(item.file_name());
        let existing = match fs::symlink_metadata(&destination) {
            Ok(metadata) => metadata,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e.to_string()),
        };
        if item.file_type().map_err(|e| e.to_string())?.is_dir()
            && existing.is_dir()
            && !crate::workspace_symlinks::is_link(&existing)
        {
            clear_git_overlays(&item.path(), &destination, &item_relative)?;
        } else if existing.is_dir() && !crate::workspace_symlinks::is_link(&existing) {
            crate::workspace_cleanup::remove_tree(&destination).map_err(|e| e.to_string())?;
        } else {
            crate::workspace_symlinks::remove(&destination)?;
        }
    }
    Ok(())
}
pub(super) fn nested_record(record: &Path, relative: &str) -> Result<PathBuf, String> {
    if relative.is_empty()
        || !Path::new(relative)
            .components()
            .all(|part| matches!(part, std::path::Component::Normal(_)))
    {
        return Err("Unsafe nested repository path".into());
    }
    Ok(record.join("repositories").join(
        git2::Oid::hash_object(git2::ObjectType::Blob, relative.as_bytes())
            .map_err(|e| e.to_string())?
            .to_string(),
    ))
}
pub(super) fn copy_project_repositories(
    project: &Path,
    record: &Path,
    view: &View,
) -> Result<(), SourceError> {
    if let Some(git_entries) = &view.git_entries {
        let excluded_git_dirs =
            nested_git_exclusions(project, view.repositories.keys().map(String::as_str))?;
        copy_project_git(
            project,
            &record.join("git"),
            git_entries,
            &excluded_git_dirs,
        )?;
    }
    for (relative, child) in &view.repositories {
        let destination = nested_record(record, relative)?;
        fs::create_dir_all(&destination).map_err(|e| e.to_string())?;
        copy_project_repositories(&project.join(relative), &destination, child)?;
    }
    Ok(())
}
pub(super) fn copy_recorded_repositories(
    source: &Path,
    destination: &Path,
    view: &View,
) -> Result<(), String> {
    if let Some(git_entries) = &view.git_entries {
        copy_git(
            &source.join("git"),
            &destination.join("git"),
            Some(git_entries),
        )?;
    }
    for (relative, child) in &view.repositories {
        let target = nested_record(destination, relative)?;
        fs::create_dir_all(&target).map_err(|e| e.to_string())?;
        copy_recorded_repositories(&nested_record(source, relative)?, &target, child)?;
    }
    Ok(())
}
pub(super) fn set_source_keys(view: &mut View, source: &Path) {
    view.source = crate::path_identity::path_key(source);
    for (relative, child) in &mut view.repositories {
        set_source_keys(child, &source.join(relative));
    }
}
pub(super) fn prepare_repositories(
    owner: &Path,
    project: &Path,
    base_record: &Path,
    base: &View,
    inputs: &[(PathBuf, View)],
) -> Result<(), String> {
    let names = base
        .repositories
        .keys()
        .chain(inputs.iter().flat_map(|(_, view)| view.repositories.keys()))
        .cloned()
        .collect::<std::collections::BTreeSet<_>>();
    for relative in names {
        let target = project.join(&relative);
        let baseline = base.repositories.get(&relative);
        let children = inputs
            .iter()
            .filter_map(|(record, view)| {
                view.repositories.get(&relative).map(|child| {
                    nested_record(record, &relative).map(|record| (record, child.clone()))
                })
            })
            .collect::<Result<Vec<_>, _>>()?;
        let removed = baseline.is_some()
            && inputs
                .iter()
                .any(|(_, view)| !view.repositories.contains_key(&relative));
        if removed {
            if children.iter().any(|(_, child)| {
                baseline.is_some_and(|base| child.git_entries != base.git_entries)
            }) {
                return Err(format!(
                    "Nested Git deletion conflicts with task history at {relative}"
                ));
            }
            if target.join(".git").exists() {
                let retained = crate::workspace_state::root(owner)?
                    .join(format!("retained-git-{}", uuid::Uuid::new_v4()));
                fs::rename(target.join(".git"), retained).map_err(|e| e.to_string())?;
            }
            continue;
        }
        let baseline_record = nested_record(base_record, &relative)?;
        let (record, selected) = children
            .last()
            .map(|(record, child)| (record.clone(), child))
            .or_else(|| baseline.map(|child| (baseline_record.clone(), child)))
            .ok_or("Missing nested Git input")?;
        real_child_path(owner, &target, false)?;
        fs::create_dir_all(&target).map_err(|e| e.to_string())?;
        ensure_project_git(owner, &target, &record, selected)?;
        compose_project_history(&target, &children)?;
        let indices = children
            .iter()
            .map(|(record, _)| record.join("git"))
            .collect::<Vec<_>>();
        let index_base = if baseline.is_some() {
            baseline_record.join("git")
        } else {
            record.join("git")
        };
        crate::workspace_git_index::compose(&target, &index_base, &indices, &record.join("git"))?;
        let (common, current, _, _) =
            git_roots(&target)?.ok_or("Nested repository lost its Git view")?;
        let native = host_canonical(&target.join(".git"))?;
        let state = host_canonical(&crate::workspace_state::process_root(owner)?)?;
        if common != current || !(common == native || common.starts_with(state)) {
            return Err("Nested project Git points outside its private binding".into());
        }
        if !crate::path_identity::same_path(
            Path::new(&workspace::project_git(
                &target,
                &["rev-parse", "--show-toplevel"],
            )?),
            &target,
        ) {
            return Err("Nested Git worktree was redirected".into());
        }
        prepare_repositories(
            owner,
            &target,
            &baseline_record,
            baseline.unwrap_or(selected),
            &children,
        )?;
    }
    Ok(())
}

fn restore_git_metadata(target: &Path, entries: &BTreeMap<String, Entry>) -> Result<(), String> {
    for (name, entry) in entries.iter().rev() {
        if (name == "objects/info/alternates" || workspace::is_host_metadata_path(Path::new(name)))
            && !target.join(name).exists()
        {
            continue;
        }
        restore_entry(&target.join(name), entry)?;
    }
    Ok(())
}
pub(super) fn copy_git(
    source: &Path,
    target: &Path,
    recorded: Option<&BTreeMap<String, Entry>>,
) -> Result<(), String> {
    fs::create_dir(target).map_err(|e| e.to_string())?;
    native_copy::copy_tree(source, target, git_ignored_entry).map_err(SourceError::into_message)?;
    if let Some(entries) =
        recorded.filter(|entries| !entries.contains_key("objects/info/alternates"))
    {
        return restore_git_metadata(target, entries);
    }
    let mut entries = BTreeMap::new();
    scan(source, Path::new(""), &mut entries, true)?;
    let metadata = fs::symlink_metadata(source).map_err(|e| e.to_string())?;
    entries.insert(
        String::new(),
        Entry::Directory {
            mode: mode(&metadata),
            extra: crate::workspace_metadata::capture(source, &metadata)?,
        },
    );
    restore_git_metadata(target, &entries)
}

/// The private copy of the project Git for `path`. Nested repositories and
/// gitfile/link layouts keep it beside the slot's external state instead of in
/// the worktree.
fn private_project_git(owner: &Path, path: &Path, view: &View) -> Result<Option<PathBuf>, String> {
    if view.git_entries.is_none() {
        return Ok(None);
    }
    let state = crate::workspace_state::process_root(owner)?;
    Ok(Some(if view.git_file || view.git_link {
        if owner == path {
            state.join(".project-git")
        } else {
            state.join(format!(
                ".project-git-{}",
                git2::Oid::hash_object(
                    git2::ObjectType::Blob,
                    name(path.strip_prefix(owner).map_err(|e| e.to_string())?)?.as_bytes()
                )
                .map_err(|e| e.to_string())?
            ))
        }
    } else {
        path.join(".git")
    }))
}
/// True when the slot's native project Git already sits on the recorded code
/// reference. A slot reused from another execution keeps the previous base in
/// its native history, while graph `checkout -f` already moved the working
/// files to this one; preparation is deterministic, so the native repository
/// must follow the record exactly as a fresh slot would.
fn project_git_follows_record(owner: &Path, path: &Path, record: &Path) -> Result<bool, String> {
    if !crate::workspace_state::process_root(owner)?
        .join(".git-config/global")
        .is_file()
    {
        return Ok(false);
    }
    if !workspace::project_git(path, &["rev-parse", "--show-toplevel"])
        .is_ok_and(|top| crate::path_identity::same_path(Path::new(&top), path))
    {
        return Ok(false);
    }
    let git = record.join("git");
    let dir = git.to_str().ok_or("Invalid recorded project Git path")?;
    let Ok(recorded) = workspace::project_git(
        &git,
        &[
            "--git-dir",
            dir,
            "--work-tree",
            dir,
            "rev-parse",
            "--verify",
            "HEAD",
        ],
    ) else {
        // An unborn recorded project has no reference to follow.
        return Ok(true);
    };
    let current = workspace::project_git(path, &["rev-parse", "--verify", "HEAD"]).ok();
    Ok(current == Some(recorded))
}
/// Materialize the recorded project Git into a slot that already carries one.
fn rebind_git_scoped(owner: &Path, path: &Path, record: &Path, view: &View) -> Result<(), String> {
    let git_dir =
        private_project_git(owner, path, view)?.ok_or("Missing recorded project Git view")?;
    let binding = path.join(".git");
    if let Ok(existing) = fs::symlink_metadata(&binding) {
        if existing.is_dir() && !crate::workspace_symlinks::is_link(&existing) {
            crate::path_safety::real_child_path(path, &binding, false)?
                .ok_or("Project Git binding disappeared during preparation")?;
            crate::workspace_cleanup::remove_tree(&binding).map_err(|e| e.to_string())?;
        } else {
            crate::workspace_symlinks::remove(&binding)?;
        }
    }
    if git_dir != binding {
        let state = crate::workspace_state::process_root(owner)?;
        if state.is_dir() {
            if let Some(external) = crate::path_safety::real_child_path(&state, &git_dir, false)? {
                crate::workspace_cleanup::remove_tree(&external).map_err(|e| e.to_string())?;
            }
        }
    }
    install_git_scoped(owner, path, record, view)
}
fn ensure_writable_target(path: &Path) -> Result<(), String> {
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return Ok(());
    };
    #[cfg(target_os = "macos")]
    crate::workspace_cleanup::clear_macos_immutable_flags(path, &metadata)
        .map_err(|e| e.to_string())?;
    #[cfg(windows)]
    crate::workspace_cleanup::clear_readonly_attribute(path, &metadata)
        .map_err(|e| e.to_string())?;
    #[cfg(unix)]
    if !crate::workspace_symlinks::is_link(&metadata) {
        use std::os::unix::fs::PermissionsExt;
        let mode = metadata.permissions().mode();
        if mode & 0o200 == 0 {
            fs::set_permissions(path, fs::Permissions::from_mode(mode | 0o600))
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}
/// Install or, for a reused slot, reinstall the recorded project Git so native
/// HEAD, index and objects follow the composed project view. Without this the
/// native history keeps the previous occupant's base, and staging composition
/// cannot even read the new reference.
pub(super) fn ensure_project_git(
    owner: &Path,
    path: &Path,
    record: &Path,
    view: &View,
) -> Result<(), String> {
    if view.git_entries.is_none() {
        return Ok(());
    }
    if path.join(".git").exists() && project_git_follows_record(owner, path, record)? {
        return Ok(());
    }
    rebind_git_scoped(owner, path, record, view)
}
fn install_git_scoped(owner: &Path, path: &Path, record: &Path, view: &View) -> Result<(), String> {
    if path.join(".git").exists() {
        return Err("Refusing to replace an existing project Git view".into());
    }
    if view.git_entries.is_some() {
        let git_dir =
            private_project_git(owner, path, view)?.ok_or("Missing recorded project Git view")?;
        if git_dir != path.join(".git") {
            // Gitfile/link layouts keep their metadata beside the slot state.
            crate::workspace_state::prepare(owner)?;
        }
        copy_git(&record.join("git"), &git_dir, view.git_entries.as_ref())?;
        if view.git_link {
            // Recreate the source's own .git link kind, bound only to the
            // private copy; never leave it pointing at source metadata.
            crate::workspace_symlinks::materialize(
                owner,
                &path.join(".git"),
                &crate::workspace_symlinks::Link {
                    value: crate::native::host_path(&git_dir)
                        .to_string_lossy()
                        .replace('\\', "/"),
                    project_absolute: false,
                    kind: crate::workspace_symlinks::Kind::Junction,
                },
            )?;
        }
        if view.git_file {
            fs::write(
                path.join(".git"),
                format!(
                    "gitdir: {}\n",
                    crate::native::host_path(&git_dir)
                        .to_string_lossy()
                        .replace('\\', "/")
                ),
            )
            .map_err(|e| e.to_string())?;
        }
        // Only repository-local settings belong in the project .git. Global
        // settings remain external references, without copying host secrets.
        let state = crate::workspace_state::prepare(owner)?;
        let config_root = state.join(".git-config");
        crate::path_safety::real_child_path(&state, &config_root, false)?;
        fs::create_dir_all(&config_root).map_err(|e| e.to_string())?;
        crate::path_safety::real_child_path(&state, &config_root, false)?;
        let global_path = config_root.join("global");
        if global_path.exists() {
            crate::path_safety::real_child_path(&config_root, &global_path, true)?;
        }
        let root = crate::native::host_path(path)
            .to_string_lossy()
            .replace('\\', "/");
        let global = String::from_utf8(view.git_global.clone())
            .map_err(|_| "Git configuration must be UTF-8")?
            .replace("{workspace}", &root);
        if owner == path || !global_path.exists() {
            fs::write(&global_path, global).map_err(|e| e.to_string())?;
        }
        // Deep slot paths can exceed Git's Windows config-lock path handling.
        // Build the file under the short system temp path, then copy the
        // finished bytes with Rust (which handles long destination paths).
        for name in view.git_files.keys() {
            if !matches!(name.as_str(), "excludes" | "attributes") {
                return Err("Unsafe captured Git resource".into());
            }
        }
        // Create the temporary config with owner-only permissions (0o600 on Unix)
        // and Drop-guaranteed cleanup so credentials/tokens never leak on error.
        let short = std::env::temp_dir();
        let pending_guard = tempfile::NamedTempFile::new()
            .map_err(|e| e.to_string())?
            .into_temp_path();
        let pending = pending_guard.to_path_buf();
        let worktree_str = crate::native::host_path(path)
            .to_string_lossy()
            .replace('\\', "/");
        let write_fast = || -> Result<(), String> {
            let mut cfg = git2::Config::open(&pending).map_err(|e| e.to_string())?;
            for (key, value) in &view.git_config {
                let value = if path_config(key) {
                    value.replace("{workspace}", &root)
                } else {
                    value.clone()
                };
                // Use `a^` (valid POSIX ERE that never matches any value,
                // including `""`) so empty reset entries like
                // `credential.helper = ""` followed by a real helper are
                // appended like `git config --add`, not overwritten.
                cfg.set_multivar(key, "a^", &value)
                    .map_err(|e| e.to_string())?;
            }
            let replace = |cfg: &mut git2::Config, key: &str, value: &str| -> Result<(), String> {
                let mut count = 0usize;
                let mut single_matches = false;
                if let Ok(mut entries) = cfg.multivar(key, None) {
                    while let Some(entry) = entries.next() {
                        if let Ok(entry) = entry {
                            count += 1;
                            single_matches = count == 1 && entry.value().ok() == Some(value);
                        }
                    }
                }
                if single_matches {
                    return Ok(());
                }
                if count <= 1 {
                    return cfg.set_str(key, value).map_err(|e| e.to_string());
                }
                match cfg.remove_multivar(key, ".*") {
                    Ok(()) => {}
                    Err(e) if e.code() == git2::ErrorCode::NotFound => {}
                    Err(e) => return Err(e.to_string()),
                }
                cfg.set_str(key, value).map_err(|e| e.to_string())
            };
            replace(&mut cfg, "core.bare", "false")?;
            if view.git_file {
                replace(&mut cfg, "core.worktree", &worktree_str)?;
            }
            for (name, (reference, local)) in &view.git_files {
                if !local {
                    continue;
                }
                let key = match name.as_str() {
                    "excludes" => "core.excludesfile",
                    "attributes" => "core.attributesfile",
                    _ => return Err("Unsafe captured Git resource".into()),
                };
                replace(&mut cfg, key, &reference.replace("{workspace}", &root))?;
            }
            Ok(())
        };
        let config = |args: &[&str]| workspace::project_git(&short, args);
        if write_fast().is_err() {
            fs::write(&pending, b"").map_err(|e| e.to_string())?;
            let pending_text = crate::native::host_path(&pending)
                .to_str()
                .ok_or("Invalid Git configuration path")?
                .to_string();
            for (key, value) in &view.git_config {
                config(&[
                    "config",
                    "--file",
                    &pending_text,
                    "--add",
                    key,
                    &if path_config(key) {
                        value.replace("{workspace}", &root)
                    } else {
                        value.clone()
                    },
                ])?;
            }
            config(&[
                "config",
                "--file",
                &pending_text,
                "--replace-all",
                "core.bare",
                "false",
            ])?;
            if view.git_file {
                config(&[
                    "config",
                    "--file",
                    &pending_text,
                    "--replace-all",
                    "core.worktree",
                    &worktree_str,
                ])?;
            }
            for (name, (reference, local)) in &view.git_files {
                if !local {
                    continue;
                }
                let key = match name.as_str() {
                    "excludes" => "core.excludesfile",
                    "attributes" => "core.attributesfile",
                    _ => return Err("Unsafe captured Git resource".into()),
                };
                config(&[
                    "config",
                    "--file",
                    &pending_text,
                    "--replace-all",
                    key,
                    &reference.replace("{workspace}", &root),
                ])?;
            }
        }
        let config_destination = git_dir.join("config");
        ensure_writable_target(&config_destination)?;
        fs::copy(&pending, &config_destination).map_err(|e| e.to_string())?;
        drop(pending_guard);
        let worktree_config = git_dir.join("config.worktree");
        if worktree_config.is_file() {
            let scratch_guard = tempfile::NamedTempFile::new()
                .map_err(|e| e.to_string())?
                .into_temp_path();
            let scratch = scratch_guard.to_path_buf();
            fs::copy(&worktree_config, &scratch).map_err(|e| e.to_string())?;
            let updated_fast = (|| -> Result<bool, String> {
                let mut cfg = git2::Config::open(&scratch).map_err(|e| e.to_string())?;
                if cfg.get_string("core.worktree").is_err() {
                    return Ok(false);
                }
                let _ = cfg.remove_multivar("core.worktree", ".*");
                cfg.set_str("core.worktree", &worktree_str)
                    .map_err(|e| e.to_string())?;
                Ok(true)
            })();
            match updated_fast {
                Ok(true) => {
                    ensure_writable_target(&worktree_config)?;
                    fs::copy(&scratch, &worktree_config).map_err(|e| e.to_string())?;
                }
                Ok(false) => {}
                Err(_) => {
                    fs::copy(&worktree_config, &scratch).map_err(|e| e.to_string())?;
                    let scratch_text = crate::native::host_path(&scratch)
                        .to_str()
                        .ok_or("Invalid worktree Git configuration path")?
                        .to_string();
                    if config(&["config", "--file", &scratch_text, "--get", "core.worktree"])
                        .is_ok()
                    {
                        config(&[
                            "config",
                            "--file",
                            &scratch_text,
                            "--replace-all",
                            "core.worktree",
                            &worktree_str,
                        ])?;
                        ensure_writable_target(&worktree_config)?;
                        fs::copy(&scratch, &worktree_config).map_err(|e| e.to_string())?;
                    }
                }
            }
            drop(scratch_guard);
        }
        if let Some((mode, extra)) = &view.git_file_metadata {
            crate::workspace_metadata::restore_with_mode(&path.join(".git"), extra, *mode)?;
        }
        if view.git_link {
            if let Some((_mode, extra)) = &view.git_link_metadata {
                crate::workspace_metadata::restore(&path.join(".git"), extra)?;
            }
        }
        for name in ["config", "config.worktree"] {
            if let Some(config) = view
                .git_entries
                .as_ref()
                .and_then(|entries| entries.get(name))
            {
                restore_entry(&git_dir.join(name), config)?;
            }
        }
    }
    Ok(())
}

pub(super) fn validate_git_bindings(path: &Path) -> Result<(), String> {
    if let Some((common, current, _, _)) = git_roots(path)? {
        let project = host_canonical(path)?;
        let state = crate::workspace_state::process_root(path)?;
        let state_root = host_canonical(&state)?;
        let external_path = state.join(".project-git");
        if external_path.exists() {
            crate::path_safety::real_child_path(&state, &external_path, false)?;
        }
        let local = host_canonical(&project.join(".git"))?;
        if !local.starts_with(&project) && !local.starts_with(&state_root) {
            return Err("Project Git metadata left its private binding".into());
        }
        let external = host_canonical(&external_path).ok();
        if common != current || !(common == local || external.as_ref() == Some(&common)) {
            return Err("Project Git was redirected outside its private binding".into());
        }
        let worktree = workspace::project_git(path, &["rev-parse", "--show-toplevel"])?;
        if !crate::path_identity::same_path(Path::new(&worktree), path) {
            return Err(
                "Project Git worktree was redirected outside the selected workspace".into(),
            );
        }
    }
    let exclusions = load_ready_exclusions(path);
    validate_nested_bindings(path, path, &exclusions)
}

fn validate_nested_bindings(
    owner: &Path,
    project: &Path,
    exclusions: &[String],
) -> Result<(), String> {
    for item in fs::read_dir(project).map_err(|e| e.to_string())? {
        let item = item.map_err(|e| e.to_string())?;
        if is_git_entry_name(project, &item.file_name())
            || workspace::is_reserved_pi_n_runtime_path(Path::new(&item.file_name()))
        {
            continue;
        }
        let path = item.path();
        if !exclusions.is_empty() {
            if let Ok(rel) = path.strip_prefix(owner) {
                if exclusions
                    .iter()
                    .any(|scope| workspace::scope_contains_at(owner, rel, Path::new(scope)))
                {
                    continue;
                }
            }
        }
        let metadata = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        if !metadata.is_dir() || crate::workspace_symlinks::is_link(&metadata) {
            continue;
        }
        if fs::symlink_metadata(path.join(".git")).is_ok() {
            let (common, current, _, _) =
                git_roots(&path)?.ok_or("Nested project lost its Git binding")?;
            let project = host_canonical(&path)?;
            let state = crate::workspace_state::process_root(owner)?;
            let state_root = host_canonical(&state)?;
            let local = host_canonical(&project.join(".git"))?;
            if !local.starts_with(&project) && !local.starts_with(&state_root) {
                return Err("Nested Git metadata left its private binding".into());
            }
            let relative = name(path.strip_prefix(owner).map_err(|e| e.to_string())?)?;
            let key = git2::Oid::hash_object(git2::ObjectType::Blob, relative.as_bytes())
                .map_err(|e| e.to_string())?;
            let external_path = state.join(format!(".project-git-{key}"));
            if external_path.exists() {
                crate::path_safety::real_child_path(&state, &external_path, false)?;
            }
            let external = host_canonical(&external_path).ok();
            if common != current || !(common == local || external.as_ref() == Some(&common)) {
                return Err("Nested Git was redirected outside its private binding".into());
            }
            if !crate::path_identity::same_path(
                Path::new(&workspace::project_git(
                    &path,
                    &["rev-parse", "--show-toplevel"],
                )?),
                &path,
            ) {
                return Err("Nested Git worktree was redirected".into());
            }
        }
        validate_nested_bindings(owner, &path, exclusions)?;
    }
    Ok(())
}

pub(super) fn name_of(path: &Path) -> Result<String, String> {
    name(path)
}
pub(super) fn compose_project_history(
    path: &Path,
    inputs: &[(PathBuf, View)],
) -> Result<(), String> {
    if !path.join(".git").exists() {
        return Ok(());
    }
    for (record, view) in inputs {
        if view.git_entries.is_none() {
            continue;
        }
        let git = record.join("git");
        let args = [
            "--git-dir",
            git.to_str().ok_or("Invalid project Git record")?,
            "--work-tree",
            git.to_str().ok_or("Invalid project Git record")?,
            "rev-parse",
            "--verify",
            "HEAD",
        ];
        let incoming = match workspace::project_git(&git, &args) {
            Ok(head) => head,
            Err(_) => continue,
        };
        if workspace::project_git(path, &["cat-file", "-e", &incoming]).is_err() {
            let url = workspace::git_file_url(&git)?;
            workspace::project_git(
                path,
                &[
                    "fetch",
                    "--no-tags",
                    "--no-write-fetch-head",
                    "--no-auto-gc",
                    &url,
                    &incoming,
                ],
            )?;
        }
        if workspace::project_git(path, &["merge-base", "--is-ancestor", &incoming, "HEAD"]).is_ok()
        {
            continue;
        }
        let ours = workspace::project_git(path, &["rev-parse", "--verify", "HEAD"])
            .map_err(|_| "Cannot merge an unborn project index with committed task inputs without choosing away staged work")?;
        let next = if workspace::project_git(
            path,
            &["merge-base", "--is-ancestor", &ours, &incoming],
        )
        .is_ok()
        {
            incoming.clone()
        } else {
            // These are actual project commits, never graph snapshots. A clean
            // native merge tree can be represented as an ordinary task merge;
            // conflicting history cannot be replaced with internal ancestry.
            let tree = workspace::project_git(path, &["merge-tree", "--write-tree", "--no-messages", &ours, &incoming])
                .map_err(|error| format!("Project task-commit merge needs explicit resolution; project history was not replaced with graph snapshots: {error}"))?;
            if !matches!(tree.len(), 40 | 64) || !tree.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err("Invalid native project merge tree".into());
            }
            let name = workspace::project_git(path, &["show", "-s", "--format=%cn", &ours])?;
            let email = workspace::project_git(path, &["show", "-s", "--format=%ce", &ours])?;
            workspace::project_git(
                path,
                &[
                    "-c",
                    &format!("user.name={name}"),
                    "-c",
                    &format!("user.email={email}"),
                    "-c",
                    "commit.gpgsign=false",
                    "commit-tree",
                    &tree,
                    "-p",
                    &ours,
                    "-p",
                    &incoming,
                    "-m",
                    "Merge task changes",
                ],
            )?
        };
        // No -u: the graph-composed working files stay intact. read-tree's
        // two-way index merge refuses to discard unrelated staged user work.
        workspace::project_git(path, &["read-tree", "-m", &ours, &next])?;
        workspace::project_git(
            path,
            &[
                "update-ref",
                "-m",
                "merge task changes",
                "HEAD",
                &next,
                &ours,
            ],
        )?;
    }
    Ok(())
}

pub(super) fn nested_repository_views(project: &Path) -> Result<BTreeMap<String, View>, String> {
    fn visit(
        project: &Path,
        relative: &Path,
        views: &mut BTreeMap<String, View>,
    ) -> Result<(), String> {
        for item in fs::read_dir(project.join(relative)).map_err(|e| e.to_string())? {
            let item = item.map_err(|e| e.to_string())?;
            if is_git_entry_name(project, &item.file_name())
                || workspace::is_reserved_pi_n_runtime_path(Path::new(&item.file_name()))
            {
                continue;
            }
            let path = relative.join(item.file_name());
            let absolute = project.join(&path);
            let metadata = fs::symlink_metadata(&absolute).map_err(|e| e.to_string())?;
            if crate::workspace_symlinks::is_link(&metadata) || !metadata.is_dir() {
                continue;
            }
            if fs::symlink_metadata(absolute.join(".git")).is_ok() {
                views.insert(name(&path)?, inspect_scoped(&absolute, project, &[])?);
            } else {
                visit(project, &path, views)?;
            }
        }
        Ok(())
    }
    let mut views = BTreeMap::new();
    visit(project, Path::new(""), &mut views)?;
    Ok(views)
}
