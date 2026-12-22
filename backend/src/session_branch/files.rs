//! A managed directory belongs to one conversation. Check the path before
//! listing it, and count names before opening any candidate. Only the data
//! root itself can be an alias.
use super::*;
use crate::{path_safety::real_child_path, workspace_symlinks::is_link};

// parse_str also recognizes URNs, whose colons aren't safe path components.
fn validate_id(id: &str) -> Result<(), String> {
    if id.contains(':') || Uuid::parse_str(id).is_err() {
        return Err("Invalid Pi session identity".into());
    }
    Ok(())
}

pub(crate) fn node_directory(root: &Path, owner: &str) -> Result<PathBuf, String> {
    validate_id(owner)?;
    Ok(root.join("sessions").join(owner))
}

pub(crate) fn planner_directory(root: &Path, run: &str) -> Result<PathBuf, String> {
    validate_id(run)?;
    Ok(root.join("planner-sessions").join(run))
}

pub(super) fn managed_root(directory: &Path) -> Option<&Path> {
    let bucket = directory.parent()?;
    match bucket.file_name()?.to_str()? {
        "planner-sessions" | "sessions" | "mergers" => bucket.parent(),
        _ => None,
    }
}

pub(crate) fn directory_exists(directory: &Path) -> Result<bool, String> {
    if directory
        .components()
        .any(|part| part == std::path::Component::ParentDir)
    {
        return Err("Invalid Pi session directory".into());
    }
    if let Some(root) = managed_root(directory) {
        let owner = directory
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or("Missing session owner")?;
        validate_id(owner)?;
        // Check reparse points even when the final directory doesn't exist:
        // a Windows junction can target a sibling under the same parent.
        #[cfg(windows)]
        for part in [directory.parent().unwrap(), directory] {
            match fs::symlink_metadata(part) {
                Ok(meta) if is_link(&meta) => return Err("Redirected Pi session directory".into()),
                Ok(_) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => break,
                Err(error) => return Err(error.to_string()),
            }
        }
        return Ok(real_child_path(root, directory, false)?.is_some());
    }
    // Standalone Pi fixtures have neither an execution owner nor a Run DB.
    #[cfg(test)]
    if !directory
        .ancestors()
        .skip(1)
        .any(|dir| managed_root(dir).is_some())
    {
        return match fs::symlink_metadata(directory) {
            Ok(meta) if meta.is_dir() && !is_link(&meta) => Ok(true),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
            _ => Err("Invalid Pi session directory".into()),
        };
    }
    Err("Expected a managed Pi session directory".into())
}

/// Only for files immediately inside a checked directory. Never open a FIFO,
/// reparse point or an alias of another file as history or delivery evidence.
pub(crate) fn find_private_file(path: &Path) -> Result<Option<fs::File>, String> {
    Ok(open_private(path, false)?.map(|(file, _)| file))
}

fn open_private(path: &Path, append: bool) -> Result<Option<(fs::File, u128)>, String> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    if !metadata.is_file() || is_link(&metadata) {
        return Err("Expected a private regular Pi session file".into());
    }
    let (identity, links) = crate::workspace_metadata::file_identity(path, &metadata)?;
    if links != 1 {
        return Err("Expected a private regular Pi session file".into());
    }
    let mut options = OpenOptions::new();
    options.read(true);
    // Windows append-only handles cannot truncate during rollback. Commit
    // reads to EOF on the same handle before writing the marker.
    #[cfg(windows)]
    options.write(append);
    #[cfg(unix)]
    options.append(append);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(path).map_err(|e| e.to_string())?;
    let opened = file.metadata().map_err(|e| e.to_string())?;
    if !opened.is_file() || crate::workspace_metadata::file_identity(path, &opened)? != (identity, 1) {
        return Err("Pi session file changed while opening".into());
    }
    Ok(Some((file, identity)))
}

/// Blank-file cleanup needs the set, not a selected winner.
pub(crate) fn candidates(directory: &Path) -> Result<Vec<PathBuf>, String> {
    if !directory_exists(directory)? {
        return Ok(Vec::new());
    }
    let merger = directory
        .parent()
        .and_then(Path::file_name)
        .is_some_and(|name| name == "mergers");
    let mut paths = Vec::new();
    for entry in fs::read_dir(directory).map_err(|e| e.to_string())? {
        let path = entry.map_err(|e| e.to_string())?.path();
        // A Merger keeps its process log alongside (not in) the Pi history.
        if path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case(std::ffi::OsStr::new("jsonl")))
            && !(merger && path.file_name().is_some_and(|name| name == "output.jsonl"))
        {
            paths.push(path);
        }
    }
    Ok(paths)
}

pub(super) fn locate(
    directory: &Path,
    id: &str,
    append: bool,
) -> Result<Option<(PathBuf, fs::File, u128)>, String> {
    validate_id(id)?;
    if directory
        .parent()
        .and_then(Path::file_name)
        .is_some_and(|name| name == "planner-sessions")
        && directory.file_name().and_then(|name| name.to_str()) != Some(id)
    {
        return Err("Planner session belongs to another Run".into());
    }
    let mut paths = candidates(directory)?;
    let Some(path) = paths.pop() else {
        return Ok(None);
    };
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or("Invalid Pi session filename")?;
    if !paths.is_empty() || !name.ends_with(&format!("_{id}.jsonl")) {
        return Err("Persisted Pi session is unexpected or ambiguous".into());
    }
    // A name disappearing after enumeration isn't a missing preflight.
    let (file, identity) = open_private(&path, append)?.ok_or("Missing Pi session file")?;
    Ok(Some((path, file, identity)))
}

/// Only a genuinely uncreated session has no path. No header or body parsing
/// for callers that only need presence (recovery) or a log path (Hooks).
pub(crate) fn find_session_path(directory: &Path, id: &str) -> Result<Option<PathBuf>, String> {
    Ok(locate(directory, id, false)?.map(|(path, _, _)| path))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn managed_session_only_allows_absence_under_a_checked_owner() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let id = Uuid::new_v4().to_string();
        let owner = Uuid::new_v4().to_string();
        let dir = node_directory(root, &owner).unwrap();
        assert_eq!(find_session_path(&dir, &id).unwrap(), None);
        for bad in ["not-a-uuid", "../other", &format!("urn:uuid:{id}")] {
            assert!(node_directory(root, bad).is_err());
            assert!(find_session_path(&dir, bad).is_err());
        }
        assert!(find_session_path(&root.join("sessions/wrong"), &id).is_err());
        assert!(find_session_path(&root.join("planner-sessions").join(&owner), &id).is_err());
        assert!(find_session_path(&dir.join("../").join(&owner), &id).is_err());
        let outside = root.join("other");
        fs::create_dir(&outside).unwrap();
        let bucket = root.join("sessions");
        crate::path_safety::directory_link(&outside, &bucket);
        assert!(find_session_path(&dir, &id).is_err());
        assert!(!outside.join(&owner).exists());
        crate::path_safety::remove_directory_link(&bucket);

        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(format!("pi_n_{id}.jsonl"));
        fs::create_dir(&path).unwrap();
        assert!(find_session_path(&dir, &id).is_err());
        fs::remove_dir(&path).unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(outside.join("missing"), &path).unwrap();
            assert!(find_session_path(&dir, &id).is_err());
            fs::remove_file(&path).unwrap();
        }
        let alias = root.join("alias");
        crate::path_safety::directory_link(root, &alias);
        fs::write(&path, b"").unwrap();
        let via = node_directory(&alias, &owner).unwrap();
        assert!(find_session_path(&via, &id).unwrap().is_some());
        assert!(find_session_file(&via, &id).is_err());
        crate::path_safety::remove_directory_link(&alias);
    }
}
