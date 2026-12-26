//! Only a native drop grants a one-shot read of that exact file. A directory
//! can be mentioned, but never grants access to its children.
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
    if !metadata.is_file() {
        return Err("Expected a regular file".into());
    }
    if reference_only {
        return Ok(Response::new(r#""file""#.to_owned()));
    }
    let limit = limit.min(MAX_BYTES);
    if metadata.len() > limit {
        return Err("too-large".into());
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(path).map_err(|e| e.to_string())?;
    if !file.metadata().map_err(|e| e.to_string())?.is_file() {
        return Err("Expected a regular file".into());
    }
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
    fn dropped_junction_is_only_a_folder_reference() {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("目标 folder");
        let link = root.path().join("项目 link");
        fs::create_dir(&target).unwrap();
        fs::write(target.join("child.txt"), b"child").unwrap();
        // Junctions work without Developer Mode or elevated privileges.
        let created = std::process::Command::new("node")
            .args([
                "-e",
                "require('node:fs').symlinkSync(process.argv[1], process.argv[2], 'junction')",
            ])
            .arg(&target)
            .arg(&link)
            .output()
            .unwrap();
        assert!(
            created.status.success(),
            "{}",
            String::from_utf8_lossy(&created.stderr)
        );
        let drops = FileDrops::default();
        drops.register(std::slice::from_ref(&link));
        assert!(drops.claim(&link.join("child.txt")).is_err());
        drops.claim(&link).unwrap();
        assert!(drops.claim(&link).is_err());
        assert!(
            matches!(read_drop(&link, false, 0).unwrap().body().unwrap(), InvokeResponseBody::Json(s) if s == r#""directory""#)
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
