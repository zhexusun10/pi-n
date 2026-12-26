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
    if metadata.is_dir() {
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
