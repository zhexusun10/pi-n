//! Only a native drop grants a one-shot read of that exact file. A directory
//! can be mentioned, but never grants access to its children.
use pi_n_host::paths::{is_link, open_regular_no_follow};
use std::{
    collections::HashMap,
    ffi::OsString,
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::ipc::Response;

// Walk in order, before inspecting the leaf. Canonicalizing the candidate
// first would hide junctions, including a link back into the same tree.
fn check_parent_chain(path: &Path) -> Result<(), String> {
    if !path.is_absolute()
        || path
            .components()
            .any(|part| matches!(part, std::path::Component::ParentDir))
    {
        return Err("Invalid native drop path".into());
    }
    #[cfg(windows)]
    if path
        .to_str()
        .and_then(pi_n_host::paths::ordinary_windows_path)
        .is_none()
    {
        return Err("Unsupported Windows drop path".into());
    }
    let parents: Vec<_> = path.ancestors().skip(1).collect();
    for parent in parents.into_iter().rev() {
        #[cfg(target_os = "macos")]
        if matches!(parent.to_str(), Some("/tmp" | "/var" | "/etc")) {
            // Standard system aliases under /private, not user-created links.
            continue;
        }
        let meta = fs::symlink_metadata(parent).map_err(|e| e.to_string())?;
        if !meta.is_dir() || is_link(&meta) {
            return Err("Redirected drop ancestor".into());
        }
    }
    Ok(())
}

const LIFETIME: Duration = Duration::from_secs(60);
const MAX_BYTES: u64 = 100 * 1024 * 1024;

#[derive(Default)]
pub(crate) struct FileDrops(Mutex<HashMap<OsString, Instant>>);

impl FileDrops {
    pub fn register(&self, paths: &[PathBuf]) {
        let mut pending = self.0.lock().unwrap();
        pending.retain(|_, time| time.elapsed() < LIFETIME);
        if pending.len() > 100 {
            pending.clear();
        }
        for path in paths.iter().take(10) {
            pending.insert(path.as_os_str().to_owned(), Instant::now());
        }
    }

    fn claim(&self, path: &Path) -> Result<(), String> {
        if self
            .0
            .lock()
            .unwrap()
            .remove(path.as_os_str())
            .is_some_and(|time| time.elapsed() < LIFETIME)
        {
            Ok(())
        } else {
            Err("Unknown or expired file drop".into())
        }
    }
}

fn read_drop(path: &Path, reference_only: bool, limit: u64) -> Result<Response, String> {
    check_parent_chain(path)?;
    let metadata = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    let is_directory = metadata.is_dir();
    // Windows records the directory bit on junctions and directory symlinks.
    // Return only a mention without opening or resolving the linked target.
    #[cfg(windows)]
    let is_directory = {
        use std::os::windows::fs::FileTypeExt;
        is_directory || metadata.file_type().is_symlink_dir()
    };
    if is_directory {
        return Ok(Response::new(r#""directory""#.to_owned()));
    }
    if !metadata.is_file() || is_link(&metadata) {
        return Err("Expected a regular file".into());
    }
    if reference_only {
        return Ok(Response::new(r#""file""#.to_owned()));
    }
    let limit = limit.min(MAX_BYTES);
    if metadata.len() > limit {
        return Err("too-large".into());
    }
    let (file, _) = open_regular_no_follow(path).map_err(|e| e.to_string())?;
    let mut bytes = Vec::new();
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > limit {
        return Err("too-large".into());
    }
    Ok(Response::new(bytes))
}

#[tauri::command]
pub(crate) async fn read_desktop_drop(
    state: tauri::State<'_, FileDrops>,
    path: PathBuf,
    reference_only: bool,
    limit: u64,
) -> Result<Response, String> {
    state.claim(&path)?;
    tauri::async_runtime::spawn_blocking(move || read_drop(&path, reference_only, limit))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::ipc::{InvokeResponseBody, IpcResponse};

    #[test]
    fn shared_drop_grants_are_exact_even_for_aliases_and_redirects() {
        let root = tempfile::tempdir().unwrap();
        let folder = root.path().join("项目 [A]");
        let junction = root.path().join("link");
        let file = folder.join("Read Me.txt");
        fs::create_dir(&folder).unwrap();
        fs::write(&file, b"ok").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&folder, &junction).unwrap();
        #[cfg(windows)]
        create_junction(&folder, &junction);

        let path = |name| match name {
            "folder" => folder.clone(),
            "file" => file.clone(),
            "case" => folder.join("READ ME.txt"),
            "dot" => folder.join(".").join("Read Me.txt"),
            "sibling" => root.path().join("项目 [A]-copy/Read Me.txt"),
            "junction" => junction.clone(),
            "child" => junction.join("Read Me.txt"),
            _ => panic!("unknown fixture: {name}"),
        };
        let cases: serde_json::Value =
            serde_json::from_str(include_str!("../../scripts/fixtures/path-semantics.json"))
                .unwrap();
        for row in cases["drops"].as_array().unwrap() {
            let drops = FileDrops::default();
            if row["drop"] != "unregistered" {
                drops.register(&[path(row["drop"].as_str().unwrap())]);
            }
            let claim = path(row["claim"].as_str().unwrap());
            let response = drops
                .claim(&claim)
                .and_then(|()| read_drop(&claim, false, 2));
            match row["result"].as_str().unwrap() {
                "bytes" => assert!(matches!(response.unwrap().body().unwrap(),
                    InvokeResponseBody::Raw(b) if b == b"ok")),
                // Unix cannot identify a directory symlink without following it.
                "directory" if cfg!(windows) || row["drop"] == "folder" => {
                    assert!(matches!(response.unwrap().body().unwrap(),
                        InvokeResponseBody::Json(s) if s == r#""directory""#))
                }
                "directory" | "deny" => assert!(response.is_err(), "{row}"),
                _ => panic!("unknown fixture: {row}"),
            }
            assert!(drops.claim(&claim).is_err());
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_drop_round_trips_long_unicode_paths_through_ipc() {
        let root = tempfile::tempdir().unwrap();
        let dir = root
            .path()
            .join("目录 ".repeat(60) + "a")
            .join("path".repeat(32));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("文档 📝.txt");
        fs::write(&file, b"contents").unwrap();
        let drops = FileDrops::default();
        for path in [file.clone(), file.canonicalize().unwrap()] {
            drops.register(std::slice::from_ref(&path));
            let alias = if path == file {
                file.canonicalize().unwrap()
            } else {
                file.clone()
            };
            assert!(drops.claim(&alias).is_err());
            let echoed: PathBuf =
                serde_json::from_value(serde_json::to_value(&path).unwrap()).unwrap();
            drops.claim(&echoed).unwrap();
            assert!(
                matches!(read_drop(&echoed, false, 8).unwrap().body().unwrap(), InvokeResponseBody::Raw(bytes) if bytes == b"contents")
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_refused_open_spends_the_grant_and_cannot_follow_a_replaced_parent() {
        use std::os::windows::fs::OpenOptionsExt;
        let root = tempfile::tempdir().unwrap();
        let parent = root.path().join("drop");
        let other = root.path().join("other");
        fs::create_dir(&parent).unwrap();
        fs::create_dir(&other).unwrap();
        let file = parent.join("file.txt");
        fs::write(&file, b"ok").unwrap();
        fs::write(other.join("file.txt"), b"not granted").unwrap();
        let drops = FileDrops::default();
        drops.register(std::slice::from_ref(&file));
        let lock = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&file)
            .unwrap();
        drops.claim(&file).unwrap();
        assert!(read_drop(&file, false, MAX_BYTES).is_err());
        drop(lock);
        assert!(drops.claim(&file).is_err());

        drops.register(std::slice::from_ref(&file));
        fs::rename(&parent, root.path().join("moved")).unwrap();
        create_junction(&other, &parent);
        drops.claim(&file).unwrap();
        assert!(read_drop(&file, false, MAX_BYTES).is_err());
        assert!(read_drop(&file, true, 0).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn dropped_junction_is_only_a_folder_reference() {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("目标 folder");
        let link = root.path().join("项目 link");
        fs::create_dir(&target).unwrap();
        fs::write(target.join("child.txt"), b"child").unwrap();
        create_junction(&target, &link);
        let drops = FileDrops::default();
        drops.register(std::slice::from_ref(&link));
        assert!(drops.claim(&link.join("child.txt")).is_err());
        drops.claim(&link).unwrap();
        assert!(drops.claim(&link).is_err());
        assert!(
            matches!(read_drop(&link, false, 0).unwrap().body().unwrap(), InvokeResponseBody::Json(s) if s == r#""directory""#)
        );
    }

    #[cfg(windows)]
    fn create_junction(target: &Path, link: &Path) {
        // Junctions work without Developer Mode or elevated privileges.
        let created = std::process::Command::new("node")
            .args([
                "-e",
                "require('node:fs').symlinkSync(process.argv[1], process.argv[2], 'junction')",
            ])
            .arg(target)
            .arg(link)
            .output()
            .unwrap();
        assert!(
            created.status.success(),
            "{}",
            String::from_utf8_lossy(&created.stderr)
        );
    }

    #[test]
    fn only_explicit_native_paths_can_be_claimed_once() {
        let drops = FileDrops::default();
        let folder = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let file = folder.join("Cargo.toml");
        drops.register(std::slice::from_ref(&folder));
        assert!(drops.claim(&file).is_err());
        drops.claim(&folder).unwrap();
        assert!(drops.claim(&folder).is_err());
        assert!(
            matches!(read_drop(&folder, false, 0).unwrap().body().unwrap(), InvokeResponseBody::Json(s) if s == r#""directory""#)
        );
        assert!(read_drop(&file, false, 1).is_err());
        assert!(
            matches!(read_drop(&file, true, 0).unwrap().body().unwrap(), InvokeResponseBody::Json(s) if s == r#""file""#)
        );
        assert!(
            matches!(read_drop(&file, false, MAX_BYTES).unwrap().body().unwrap(), InvokeResponseBody::Raw(b) if b == include_bytes!("../Cargo.toml"))
        );
    }
}
