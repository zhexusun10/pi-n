//! Resolve children of a trusted filesystem root without following child links.
//! Root aliases (e.g. macOS /var) are allowed; symlinks/junctions beneath it are not.
//! These checks do not claim to defeat hostile concurrent filesystem replacement.
use std::{
    fs,
    path::{Component, Path, PathBuf},
};

/// Lexical preview hint only. Return the original root-sized prefix, never
/// an inner junction that happens to lead back to the trusted directory.
#[cfg(windows)]
pub(crate) fn windows_root_prefix<'a>(root: &Path, path: &'a Path) -> Option<&'a Path> {
    use pi_n_host::paths::ordinary_windows_path;
    let plain = ordinary_windows_path(root.to_str()?)?;
    let extra = path.components().count().checked_sub(root.components().count())?;
    let prefix = path.ancestors().nth(extra)?;
    let other = ordinary_windows_path(prefix.to_str()?)?;
    let key = |text: &str| text.trim_end_matches(['/', '\\']).replace('/', "\\");
    key(&plain).eq_ignore_ascii_case(&key(&other)).then_some(prefix)
}

/// A matching spelling cannot establish authority on a case-sensitive
/// directory. Verify only the root on disk, then walk every child separately.
#[cfg(windows)]
pub(crate) fn windows_root_relative<'a>(root: &Path, path: &'a Path) -> Option<&'a Path> {
    let canonical = root.canonicalize().ok()?;
    let prefix = windows_root_prefix(root, path)
        .or_else(|| windows_root_prefix(&canonical, path))?;
    if prefix.canonicalize().ok()? != canonical {
        return None;
    }
    path.strip_prefix(prefix).ok()
}

pub(crate) fn real_child_path(
    root: &Path,
    path: &Path,
    file: bool,
) -> Result<Option<PathBuf>, String> {
    let relative = path
        .strip_prefix(root)
        .ok()
        .or_else(|| {
            #[cfg(windows)]
            {
                windows_root_relative(root, path)
            }
            #[cfg(target_os = "macos")]
            {
                if path.is_absolute() != root.is_absolute() {
                    return None;
                }
                let insensitive = crate::path_identity::case_insensitive_volume(root);
                path.ancestors()
                    .filter(|ancestor| {
                        crate::path_identity::macos_equivalent_path(ancestor, root, insensitive)
                            || (!ancestor
                                .components()
                                .any(|part| matches!(part, Component::ParentDir | Component::CurDir))
                                && !fs::symlink_metadata(ancestor)
                                    .is_ok_and(|meta| crate::workspace_symlinks::is_link(&meta))
                                && crate::path_identity::same_path(ancestor, root))
                    })
                    .last()
                    .and_then(|ancestor| path.strip_prefix(ancestor).ok())
            }
            #[cfg(not(any(target_os = "macos", windows)))]
            {
                None
            }
        })
        .ok_or("Path is outside its trusted root")?;
    let parts = relative
        .components()
        .map(|part| match part {
            Component::Normal(name) if name != "." && name != ".." => {
                #[cfg(windows)]
                if !name.to_str().is_some_and(pi_n_host::paths::ordinary_windows_component) {
                    return Err("Invalid Windows child component");
                }
                Ok(name)
            }
            _ => Err("Child paths must not contain traversal or absolute prefixes"),
        })
        .collect::<Result<Vec<_>, _>>()?;
    if parts.is_empty() {
        return Err("Refusing to use the trusted root itself".into());
    }
    let mut current = root.canonicalize().map_err(|error| error.to_string())?;
    for (index, name) in parts.iter().enumerate() {
        let parent = current.clone();
        current.push(name);
        let metadata = match fs::symlink_metadata(&current) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.to_string()),
        };
        if crate::workspace_symlinks::is_link(&metadata) {
            return Err(format!(
                "Refusing symlink or redirected child path: {}",
                current.display()
            ));
        }
        let valid_type = if file && index + 1 == parts.len() {
            metadata.is_file()
        } else {
            metadata.is_dir()
        };
        if !valid_type {
            return Err(format!(
                "Child path must use real directories and regular files: {}",
                current.display()
            ));
        }
        current = current.canonicalize().map_err(|error| error.to_string())?;
        // Also catches Windows reparse-point redirection not classified as a symlink.
        if current.parent() != Some(parent.as_path()) {
            return Err(format!(
                "Refusing redirected child path: {}",
                current.display()
            ));
        }
    }
    Ok(Some(current))
}

/// Atomically write a host-owned file without ever following a symlink at the
/// destination path (e.g., when writing into an agent-writable session dir).
pub(crate) fn write_file_no_follow(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let parent = path.parent().ok_or("Missing destination parent directory")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let parent_meta = fs::symlink_metadata(parent).map_err(|e| e.to_string())?;
    if !parent_meta.is_dir() || crate::workspace_symlinks::is_link(&parent_meta) {
        return Err(format!(
            "Destination parent is not a real directory: {}",
            parent.display()
        ));
    }
    if let Ok(meta) = fs::symlink_metadata(path) {
        if meta.is_dir() && !crate::workspace_symlinks::is_link(&meta) {
            return Err(format!(
                "Refusing to overwrite directory with host file: {}",
                path.display()
            ));
        }
    }
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or("Invalid destination filename")?;
    let temp = parent.join(format!(".{name}.tmp-{}", uuid::Uuid::new_v4()));
    let write_res = (|| -> Result<(), String> {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&temp).map_err(|e| e.to_string())?;
        file.write_all(bytes).map_err(|e| e.to_string())?;
        drop(file);
        #[cfg(windows)]
        if let Ok(meta) = fs::symlink_metadata(path) {
            if crate::workspace_symlinks::is_link(&meta) {
                crate::workspace_symlinks::remove(path)?;
            } else {
                crate::workspace_cleanup::clear_readonly_attribute(path, &meta)
                    .map_err(|e| e.to_string())?;
            }
        }
        crate::path_identity::replace_file(&temp, path).map_err(|e| e.to_string())
    })();
    if write_res.is_err() {
        let _ = fs::remove_file(&temp);
    }
    write_res
}

#[cfg(test)]
pub(crate) fn directory_link(target: &Path, link: &Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).unwrap();
    #[cfg(windows)]
    {
        // NTFS junctions work without Developer Mode or symlink privilege.
        let output = std::process::Command::new("node")
            .args([
                "-e",
                "require('node:fs').symlinkSync(process.argv[1],process.argv[2],'junction')",
            ])
            .arg(target)
            .arg(link)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
}

/// Unlink a test directory link without removing its target.
#[cfg(test)]
pub(crate) fn remove_directory_link(link: &Path) {
    // Unix directory symlinks are unlinked as files; Windows junctions as directories.
    #[cfg(unix)]
    fs::remove_file(link).unwrap();
    #[cfg(windows)]
    fs::remove_dir(link).unwrap();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_linked_ancestors_and_leaf_directories_on_each_host() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("root");
        let outside = temp.path().join("outside");
        fs::create_dir(&root).unwrap();
        fs::create_dir_all(outside.join("run")).unwrap();
        fs::write(outside.join("run/marker"), "must survive").unwrap();
        directory_link(&outside, &root.join("linked"));
        // An outside junction whose target is under the root isn't a trusted alias.
        directory_link(&root, &outside.join("back"));
        assert!(real_child_path(&root, &outside.join("back/child"), true).is_err());
        remove_directory_link(&outside.join("back"));
        for (path, file) in [
            (root.join("linked/run"), false),
            (root.join("linked/run/marker"), true),
        ] {
            assert!(real_child_path(&root, &path, file).is_err());
        }
        assert_eq!(
            fs::read_to_string(outside.join("run/marker")).unwrap(),
            "must survive"
        );
    }

    #[test]
    fn removing_directory_links_preserves_their_targets() {
        let temp = tempfile::tempdir().unwrap();
        let target = temp.path().join("target");
        let link = temp.path().join("link");
        fs::create_dir(&target).unwrap();
        fs::write(target.join("marker"), "must survive").unwrap();
        directory_link(&target, &link);

        remove_directory_link(&link);

        assert_eq!(
            fs::symlink_metadata(&link).unwrap_err().kind(),
            std::io::ErrorKind::NotFound
        );
        assert_eq!(
            fs::read_to_string(target.join("marker")).unwrap(),
            "must survive"
        );
    }

    #[test]
    fn allows_trusted_root_aliases_and_real_children_but_not_traversal() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("中文 space # %");
        fs::create_dir_all(root.join("child")).unwrap();
        fs::write(root.join("child/marker"), "ok").unwrap();
        let alias = temp.path().join("alias");
        directory_link(&root, &alias);
        assert_eq!(
            real_child_path(&alias, &alias.join("child/marker"), true).unwrap(),
            Some(root.join("child/marker").canonicalize().unwrap())
        );
        assert!(real_child_path(&root, &root, false).is_err());
        assert!(real_child_path(&root, &root.join("missing/../child"), false).is_err());
        assert!(real_child_path(&root, &root.join("missing"), false)
            .unwrap()
            .is_none());

        // Case-aliased root (including when `root` is itself a directory link) works on
        // case-insensitive volumes while an inner loop symlink back to `root` still fails.
        let mixed = temp.path().join("MixedRoot");
        fs::create_dir_all(mixed.join("sub")).unwrap();
        fs::write(mixed.join("sub/file"), "ok").unwrap();
        directory_link(&mixed, &mixed.join("loop"));
        if crate::path_identity::case_insensitive_volume(&mixed) {
            let lower_mixed = temp.path().join("mixedroot");
            assert_eq!(
                real_child_path(&mixed, &lower_mixed.join("sub/file"), true).unwrap(),
                Some(mixed.join("sub/file").canonicalize().unwrap())
            );
            let link_root = temp.path().join("LinkRoot");
            directory_link(&mixed, &link_root);
            let lower_link_root = temp.path().join("linkroot");
            assert_eq!(
                real_child_path(&link_root, &lower_link_root.join("sub/file"), true).unwrap(),
                Some(mixed.join("sub/file").canonicalize().unwrap())
            );
        }
        assert!(real_child_path(&mixed, &mixed.join("loop/sub/file"), true).is_err());

        // A trusted root that itself contains `..` or leading `.` still admits valid
        // children while rejecting traversal in the child portion or before a root alias.
        let sibling = temp.path().join("sibling");
        fs::create_dir(&sibling).unwrap();
        let dotdot_root = sibling.join("..").join("中文 space # %");
        assert_eq!(
            real_child_path(&dotdot_root, &dotdot_root.join("child/marker"), true).unwrap(),
            Some(root.join("child/marker").canonicalize().unwrap())
        );
        assert!(real_child_path(&dotdot_root, &dotdot_root.join("missing/../child"), false).is_err());
        assert!(real_child_path(
            Path::new("."),
            Path::new("./definitely-missing-child-for-path-safety-test"),
            false
        )
        .unwrap()
        .is_none());
        assert!(real_child_path(
            &mixed,
            &sibling.join("..").join("mixedroot/sub/file"),
            true
        )
        .is_err());
    }
}
