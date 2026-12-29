//! Desktop IPC commands and shared save-dialog helpers.
#[cfg(target_os = "macos")]
use crate::macos_window;
#[cfg(desktop)]
use crate::terminal;
use crate::{managed_git::GitBootstrapStatus, BackendState};
#[cfg(target_os = "windows")]
use crate::{platform::shell_execute_open, windows_dialog};
#[cfg(desktop)]
use std::sync::Arc;
use std::{
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
};
use tauri::Manager;

#[tauri::command]
pub(crate) async fn backend_url(
    state: tauri::State<'_, BackendState>,
    restart: Option<bool>,
) -> Result<String, crate::sidecar::BackendError> {
    let backend = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || backend.resolve(restart == Some(true)))
        .await
        .map_err(|e| format!("Backend readiness task failed: {e}"))?
}

#[tauri::command]
pub(crate) fn git_bootstrap_status(backend: tauri::State<'_, BackendState>) -> GitBootstrapStatus {
    backend.git_status(false)
}

#[tauri::command]
pub(crate) fn retry_git_bootstrap(backend: tauri::State<'_, BackendState>) -> GitBootstrapStatus {
    backend.git_status(true)
}

const MAX_EXTERNAL_URL_BYTES: usize = 4096;

/// Validates an external browser URL for the desktop shell.
/// Only `http://` and `https://` URLs with a non-empty authority and no control
/// or whitespace characters are permitted.
pub fn validate_external_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("External URL is empty".to_string());
    }
    if trimmed.len() > MAX_EXTERNAL_URL_BYTES {
        return Err("External URL exceeds maximum allowed length".to_string());
    }
    if trimmed
        .chars()
        .any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return Err("External URL contains invalid whitespace or control characters".to_string());
    }
    if trimmed.contains('\\') {
        return Err("External URL contains invalid backslash characters".to_string());
    }
    let Some((_, rest)) = trimmed.split_once("://") else {
        return Err("External URL must use http:// or https://".to_string());
    };
    if rest.starts_with('/') {
        return Err("External URL is missing a valid host".to_string());
    }
    let parsed = tauri::Url::parse(trimmed)
        .map_err(|_| "External URL must be a valid http:// or https:// URL".to_string())?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(format!(
            "Refusing non-HTTP external URL scheme: {}",
            parsed.scheme()
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("External URL must not contain embedded credentials".to_string());
    }
    let Some(host) = parsed.host_str() else {
        return Err("External URL is missing a valid host".to_string());
    };
    if host.is_empty() || host.starts_with('.') {
        return Err("External URL is missing a valid host".to_string());
    }
    Ok(parsed.into())
}

#[tauri::command]
pub(crate) async fn open_external_url(url: String) -> Result<(), String> {
    let validated = validate_external_url(&url)?;
    // Run external browser launch off the UI thread so cold COM/Shell activation
    // cannot stall WebView rendering, and pass the URL directly without a shell.
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "windows")]
        {
            shell_execute_open(&validated, "Failed to open external URL in system browser")
        }
        #[cfg(not(target_os = "windows"))]
        {
            let mut command = if cfg!(target_os = "macos") {
                let open_bin = if Path::new("/usr/bin/open").is_file() {
                    "/usr/bin/open"
                } else {
                    "open"
                };
                let mut command = std::process::Command::new(open_bin);
                command.arg(&validated);
                command
            } else {
                let mut command = std::process::Command::new("xdg-open");
                command.arg(&validated);
                command
            };
            let mut child = command
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .map_err(|error| {
                    format!("Failed to open external URL in system browser: {error}")
                })?;
            std::thread::Builder::new()
                .name("pi-n-open-external-url".to_string())
                .spawn(move || {
                    let _ = child.wait();
                })
                .map_err(|error| format!("Failed to monitor external browser launch: {error}"))?;
            Ok(())
        }
    })
    .await
    .map_err(|error| format!("External URL launcher task failed: {error}"))?
}

pub(crate) fn write_bytes_atomically(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "Destination path has no parent directory".to_string())?;
    std::fs::create_dir_all(parent)
        .map_err(|error| format!("Cannot create destination directory: {error}"))?;
    let temp_path = parent.join(format!(".pi-n-img-{}.tmp", uuid::Uuid::new_v4()));
    if let Err(error) = std::fs::write(&temp_path, bytes) {
        let _ = std::fs::remove_file(&temp_path);
        return Err(format!("Failed to write image file: {error}"));
    }
    if let Err(error) = std::fs::rename(&temp_path, path) {
        let _ = std::fs::remove_file(&temp_path);
        return Err(format!("Failed to finalize image file: {error}"));
    }
    Ok(())
}

pub(crate) struct AtomicFlagReset(pub(crate) &'static AtomicBool);

impl Drop for AtomicFlagReset {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

#[tauri::command]
pub(crate) async fn pick_desktop_folder(
    window: tauri::WebviewWindow,
    prompt: Option<String>,
) -> Result<Option<String>, String> {
    static FOLDER_PICKER_ACTIVE: AtomicBool = AtomicBool::new(false);
    if FOLDER_PICKER_ACTIVE.swap(true, Ordering::AcqRel) {
        return Ok(None);
    }
    let reset = AtomicFlagReset(&FOLDER_PICKER_ACTIVE);

    #[cfg(target_os = "macos")]
    {
        tauri::async_runtime::spawn_blocking(move || {
            let _reset = reset;
            macos_window::pick_folder(&window, prompt.as_deref())
                .map(|opt| opt.map(|p| p.to_string_lossy().into_owned()))
        })
        .await
        .map_err(|error| format!("macOS folder picker failed: {error}"))?
    }

    #[cfg(target_os = "windows")]
    {
        let owner_hwnd = window.hwnd().map(|h| h.0 as isize).unwrap_or(0);
        tauri::async_runtime::spawn_blocking(move || {
            let _reset = reset;
            windows_dialog::pick_folder(owner_hwnd, prompt)
                .map(|opt| opt.map(|p| p.to_string_lossy().into_owned()))
        })
        .await
        .map_err(|error| format!("Windows folder picker failed: {error}"))?
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (window, prompt, reset);
        Err("Native folder picker is unavailable on this platform".to_string())
    }
}

// Only Downloads and these fixed extensions are exposed to the webview.
#[derive(serde::Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum ConversationExportFormat {
    Markdown,
    Trace,
    PiSession,
}

#[tauri::command]
pub(crate) async fn save_conversation_export(
    app: tauri::AppHandle,
    content: String,
    format: ConversationExportFormat,
) -> Result<String, String> {
    let dir = app
        .path()
        .download_dir()
        .map_err(|error| error.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let ext = match format {
            ConversationExportFormat::Markdown => "md",
            ConversationExportFormat::Trace => "json",
            ConversationExportFormat::PiSession => "jsonl",
        };
        let path = dir.join(format!("pi-n-conversations-{}.{ext}", uuid::Uuid::new_v4()));
        write_bytes_atomically(&path, content.as_bytes())?;
        Ok(path.to_string_lossy().into_owned())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(desktop)]
#[tauri::command]
pub(crate) async fn terminal_create(
    state: tauri::State<'_, Arc<terminal::DesktopTerminals>>,
    output: tauri::ipc::Channel,
    workspace_path: String,
    cols: Option<u16>,
    rows: Option<u16>,
) -> Result<terminal::TerminalSessionInfo, String> {
    let manager = Arc::clone(state.inner());
    let generation = manager.generation();
    tauri::async_runtime::spawn_blocking(move || {
        manager.create(generation, &workspace_path, cols, rows, output)
    })
    .await
    .map_err(|error| format!("Terminal startup task failed: {error}"))?
}

#[cfg(desktop)]
#[tauri::command]
pub(crate) fn terminal_ack(
    state: tauri::State<'_, Arc<terminal::DesktopTerminals>>,
    session_id: String,
    through: u64,
) {
    state.acknowledge(&session_id, through);
}

#[cfg(desktop)]
#[tauri::command]
pub(crate) fn terminal_write(
    state: tauri::State<'_, Arc<terminal::DesktopTerminals>>,
    session_id: String,
    data: String,
) -> Result<(), String> {
    state.write_session(&session_id, &data)
}

#[cfg(desktop)]
#[tauri::command]
pub(crate) async fn terminal_resize(
    state: tauri::State<'_, Arc<terminal::DesktopTerminals>>,
    session_id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let owner = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || owner.resize_session(&session_id, cols, rows))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(desktop)]
#[tauri::command]
pub(crate) async fn terminal_kill(
    state: tauri::State<'_, Arc<terminal::DesktopTerminals>>,
    session_id: String,
) -> Result<(), String> {
    let owner = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || owner.kill_session(&session_id))
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_origin_handles_deeply_nested_blob_urls_without_recursing() {
        // RUSTSEC-2026-0592: url <= 2.5.8 exhausted a worker's stack here.
        let input = format!("{}https://example.com/", "blob:".repeat(10_000));
        let parsed = tauri::Url::parse(&input).unwrap();
        assert_eq!(parsed.origin().ascii_serialization(), "null");
    }

    #[test]
    fn validate_external_url_allows_only_clean_http_and_https_urls() {
        assert_eq!(
            validate_external_url(" https://github.com/zhexusun10/pi-n/releases ").unwrap(),
            "https://github.com/zhexusun10/pi-n/releases"
        );
        assert_eq!(
            validate_external_url("HTTP://example.com/auth?a=1&b=2#top").unwrap(),
            "http://example.com/auth?a=1&b=2#top"
        );
        for rejected in [
            "",
            "   ",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "data:text/html,<h1>x</h1>",
            "mailto:test@example.com",
            "https://",
            "https:///path",
            "https://:80/path",
            "https://user@:80/path",
            "https://user@.example.com/path",
            "https://example.com\\path",
            "https://[invalid/path",
            "https://example.com/a\nb",
            "https://example.com/a b",
            &format!("https://example.com/{}", "a".repeat(MAX_EXTERNAL_URL_BYTES)),
        ] {
            assert!(
                validate_external_url(rejected).is_err(),
                "expected rejection for {rejected:?}"
            );
        }
    }
}
