//! Read one level of the host filesystem. Browsing does not bind a workspace,
//! probe Git, or enumerate files recursively. Selection still uses inspect_directory.
use super::{discovery::resolved_directory_path, normalize_workspace_display_path};
use serde::Serialize;
use std::{collections::BTreeSet, fs, path::PathBuf};

#[derive(Serialize, ts_rs::TS)]
pub(crate) struct HostFolder {
    name: String,
    path: String,
}

#[derive(Serialize, ts_rs::TS)]
pub(crate) struct FolderPage {
    path: String,
    parent: Option<String>,
    folders: Vec<HostFolder>,
    more: bool,
}

const PAGE_SIZE: usize = 100;

pub(crate) fn browse_folders(
    path: Option<String>,
    after: Option<String>,
) -> Result<FolderPage, String> {
    let target = match path {
        Some(path) => crate::native::expand_home_path(PathBuf::from(path)),
        None => crate::native::home_dir().ok_or("Home directory unavailable")?,
    };
    if !target.is_absolute() {
        return Err("Expected an absolute folder path".into());
    }
    let root = resolved_directory_path(&target)?;
    let entries = fs::read_dir(&root).map_err(|e| e.to_string())?;
    // Bound retained names and the response even for very large directories.
    // Use the original name to break case-folding ties across pages.
    let key = |name: String| (name.to_lowercase(), name);
    let cursor = after.map(key);
    let mut names = BTreeSet::new();
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if !(kind.is_dir() || (kind.is_symlink() && entry.path().is_dir())) {
            continue;
        }
        let item = key(name);
        if cursor.as_ref().is_some_and(|last| &item <= last) {
            continue;
        }
        names.insert(item);
        if names.len() > PAGE_SIZE + 1 {
            names.pop_last();
        }
    }
    let more = names.len() > PAGE_SIZE;
    let folders = names
        .into_iter()
        .take(PAGE_SIZE)
        .map(|(_, name)| HostFolder {
            path: normalize_workspace_display_path(&root.join(&name)),
            name,
        })
        .collect();
    Ok(FolderPage {
        path: normalize_workspace_display_path(&root),
        parent: root.parent().map(normalize_workspace_display_path),
        folders,
        more,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browse_folders_lists_only_immediate_directories_and_returns_host_paths() {
        let tmp = tempfile::tempdir().unwrap();
        let path = normalize_workspace_display_path(&tmp.path().canonicalize().unwrap());
        fs::create_dir_all(tmp.path().join("a project").join("nested")).unwrap();
        fs::create_dir(tmp.path().join("Beta")).unwrap();
        fs::create_dir(tmp.path().join(".hidden")).unwrap();
        fs::write(tmp.path().join("file"), "").unwrap();
        let page = browse_folders(Some(path.clone()), None).unwrap();
        assert_eq!(
            page.folders
                .iter()
                .map(|f| f.name.as_str())
                .collect::<Vec<_>>(),
            [".hidden", "a project", "Beta"]
        );
        let child = browse_folders(Some(page.folders[1].path.clone()), None).unwrap();
        assert_eq!(child.parent.as_ref(), Some(&path));
        assert_eq!(child.folders[0].name, "nested");
        assert!(browse_folders(Some("relative".into()), None).is_err());
        assert!(browse_folders(Some(tmp.path().join("file").display().to_string()), None).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn browsing_and_binding_resolve_the_same_folder_until_a_link_changes() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let project = tmp.path().join("Project");
        let other = tmp.path().join("Other");
        fs::create_dir(&project).unwrap();
        fs::create_dir(&other).unwrap();
        let link = tmp.path().join("link");
        symlink(&project, &link).unwrap();
        let page = browse_folders(Some(link.display().to_string()), None).unwrap();
        let inspect = || {
            crate::workspace::inspect_directory(Some(std::path::Path::new(&page.path)))
                .unwrap()
                .unwrap()
                .path
        };
        assert_eq!(inspect(), page.path);
        fs::remove_dir(&project).unwrap();
        symlink(&other, &project).unwrap();
        assert_ne!(inspect(), page.path);
    }

    #[test]
    fn browse_folders_pages_in_name_order_without_repeating_entries() {
        let tmp = tempfile::tempdir().unwrap();
        let path = Some(tmp.path().display().to_string());
        for i in (0..=PAGE_SIZE).rev() {
            fs::create_dir(tmp.path().join(format!("dir-{i:03}"))).unwrap();
        }
        let first = browse_folders(path.clone(), None).unwrap();
        assert_eq!(first.folders.len(), PAGE_SIZE);
        assert!(first.more);
        let last = browse_folders(path, Some(first.folders.last().unwrap().name.clone())).unwrap();
        assert!(!last.more);
        assert_eq!(last.folders.len(), 1);
        assert_eq!(last.folders[0].name, format!("dir-{PAGE_SIZE:03}"));
    }
}
