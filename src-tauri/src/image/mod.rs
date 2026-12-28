//! Image validation, safe destination names and OS preview/save commands.
#[cfg(target_os = "macos")]
use crate::commands::write_bytes_atomically;
#[cfg(target_os = "windows")]
use crate::platform::shell_execute_open;
#[cfg(target_os = "macos")]
use crate::{commands::AtomicFlagReset, macos_window};
use sha2::{Digest, Sha256};
#[cfg(target_os = "macos")]
use std::sync::atomic::{AtomicBool, Ordering};
use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Instant,
};
use tauri::Manager;

const MAX_DESKTOP_IMAGE_BYTES: usize = 32 * 1024 * 1024;
const PREVIEW_IMAGE_DIR_NAME: &str = "pi-n-image-preview";

#[derive(Clone)]
struct Grant {
    path: PathBuf,
    digest: [u8; 32],
    created: Instant,
}

#[derive(Default, Clone)]
pub(crate) struct ImageReferences(Arc<Mutex<VecDeque<(String, Grant)>>>);

#[derive(serde::Serialize)]
#[serde(untagged)]
pub(crate) enum ImageResult {
    Missing {
        missing: bool,
    },
    Done {
        path: Option<String>,
        reference: Option<String>,
    },
}

impl ImageReferences {
    // Only destinations written by this process can be referenced. A moved,
    // replaced or edited file must never substitute for the original Blob.
    fn remember(&self, path: &Path, bytes: &[u8]) -> ImageResult {
        let token = uuid::Uuid::new_v4().to_string();
        let grant = Grant {
            path: path.to_owned(),
            digest: Sha256::digest(bytes).into(),
            created: Instant::now(),
        };
        let mut grants = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if grants.len() >= 16 {
            grants.pop_front();
        }
        grants.push_back((token.clone(), grant));
        ImageResult::Done {
            path: Some(path.to_string_lossy().into_owned()),
            reference: Some(token),
        }
    }

    fn resolve(&self, id: &str) -> Option<Vec<u8>> {
        use std::io::Read;
        let grant = self
            .0
            .lock()
            .ok()?
            .iter()
            .find(|(key, _)| key == id)?
            .1
            .clone();
        if grant.created.elapsed().as_secs() >= 600 {
            return None;
        }
        let (file, meta) = pi_n_host::paths::open_regular_no_follow(&grant.path).ok()?;
        if meta.len() > MAX_DESKTOP_IMAGE_BYTES as u64 {
            return None;
        }
        let mut bytes = Vec::new();
        file.take(MAX_DESKTOP_IMAGE_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
            .ok()?;
        (bytes.len() <= MAX_DESKTOP_IMAGE_BYTES
            && <[u8; 32]>::from(Sha256::digest(&bytes)) == grant.digest)
            .then_some(bytes)
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Reference {
    reference: String,
    filename: String,
    prompt: bool,
}

enum ImageInput {
    Bytes(Vec<u8>),
    Reference(Reference),
}

impl ImageInput {
    fn from_body(body: &tauri::ipc::InvokeBody) -> Result<Self, String> {
        use tauri::ipc::InvokeBody;
        const LIMIT: usize = MAX_DESKTOP_IMAGE_BYTES + 515;
        match body {
            InvokeBody::Raw(bytes) if bytes.len() <= LIMIT => Ok(Self::Bytes(bytes.clone())),
            // Tauri's postMessage transport represents the same packet as bytes.
            InvokeBody::Json(serde_json::Value::Array(bytes)) if bytes.len() <= LIMIT => {
                let bytes = bytes
                    .iter()
                    .map(|v| v.as_u64().and_then(|n| u8::try_from(n).ok()))
                    .collect::<Option<Vec<_>>>()
                    .ok_or("Invalid image byte")?;
                Ok(Self::Bytes(bytes))
            }
            InvokeBody::Json(value) if value.is_object() => serde_json::from_value(value.clone())
                .map(Self::Reference)
                .map_err(|e| e.to_string()),
            _ => Err("Invalid desktop image packet".into()),
        }
    }

    fn resolve(self, grants: &ImageReferences) -> Result<Option<(Vec<u8>, String, bool)>, String> {
        let (bytes, filename, prompt) = match self {
            Self::Reference(r) => {
                if r.filename.len() > 512 {
                    return Err("Invalid image filename".into());
                }
                let Some(bytes) = grants.resolve(&r.reference) else {
                    return Ok(None);
                };
                (bytes, r.filename, r.prompt)
            }
            Self::Bytes(mut packet) => {
                let [flag @ 0..=1, lo, hi, ..] = packet.as_slice() else {
                    return Err("Invalid image header".into());
                };
                let len = u16::from_le_bytes([*lo, *hi]) as usize;
                let prompt = *flag == 1;
                if len > 512
                    || packet.len() <= len + 3
                    || packet.len() - len - 3 > MAX_DESKTOP_IMAGE_BYTES
                {
                    return Err("Invalid image size (maximum 32 MiB)".into());
                }
                let name = std::str::from_utf8(&packet[3..3 + len])
                    .map_err(|e| e.to_string())?
                    .to_owned();
                packet.drain(..3 + len);
                (packet, name, prompt)
            }
        };
        let ext = detect_desktop_image_extension(&bytes)?;
        Ok(Some((
            bytes,
            sanitize_desktop_image_filename(Some(&filename), ext),
            prompt,
        )))
    }
}

fn is_avif_bytes(bytes: &[u8]) -> bool {
    if bytes.len() < 12 || &bytes[4..8] != b"ftyp" {
        return false;
    }
    let major = &bytes[8..12];
    if major == b"avif" || major == b"avis" {
        return true;
    }
    let declared = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;
    let end = if declared == 0 {
        bytes.len()
    } else {
        declared.min(bytes.len())
    };
    end >= 20
        && bytes[16..end]
            .chunks_exact(4)
            .any(|brand| brand == b"avif" || brand == b"avis")
}

fn is_ico_bytes(bytes: &[u8]) -> bool {
    bytes.len() >= 6
        && bytes[0..4] == [0x00, 0x00, 0x01, 0x00]
        && u16::from_le_bytes([bytes[4], bytes[5]]) > 0
}

fn is_svg_bytes(bytes: &[u8]) -> bool {
    let Ok(text) = std::str::from_utf8(bytes) else {
        return false;
    };
    let mut rest = text.trim_start_matches('\u{feff}').trim_start();
    loop {
        if let Some(after) = rest.strip_prefix("<?") {
            let Some(end) = after.find("?>") else {
                return false;
            };
            rest = after[end + 2..].trim_start();
        } else if let Some(after) = rest.strip_prefix("<!--") {
            let Some(end) = after.find("-->") else {
                return false;
            };
            rest = after[end + 3..].trim_start();
        } else if rest
            .get(..9)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("<!doctype"))
        {
            let Some(end) = rest.find('>') else {
                return false;
            };
            rest = rest[end + 1..].trim_start();
        } else {
            break;
        }
    }
    rest.get(..4)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("<svg"))
        && rest
            .as_bytes()
            .get(4)
            .is_some_and(|b| b.is_ascii_whitespace() || *b == b'>' || *b == b'/')
}

pub fn detect_desktop_image_extension(bytes: &[u8]) -> Result<&'static str, String> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Ok("png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Ok("jpg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Ok("gif")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Ok("webp")
    } else if bytes.starts_with(b"BM") {
        Ok("bmp")
    } else if is_avif_bytes(bytes) {
        Ok("avif")
    } else if is_ico_bytes(bytes) {
        Ok("ico")
    } else if is_svg_bytes(bytes) {
        Ok("svg")
    } else {
        Err("Unsupported or invalid image payload".to_string())
    }
}

fn is_windows_reserved_filename_stem(stem: &str) -> bool {
    let base = stem.split('.').next().unwrap_or(stem);
    matches!(
        base.to_ascii_uppercase().as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

fn finalize_desktop_image_stem(raw_stem: &str) -> String {
    let truncated: String = raw_stem.chars().take(110).collect();
    let trimmed = truncated.trim_matches(|c: char| c.is_whitespace() || c == '.');
    if trimmed.is_empty() {
        "image".to_string()
    } else if is_windows_reserved_filename_stem(trimmed) {
        format!("image-{trimmed}")
    } else {
        trimmed.to_string()
    }
}

pub fn sanitize_desktop_image_filename(raw: Option<&str>, ext: &str) -> String {
    let base = raw
        .unwrap_or_default()
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .trim();
    let cleaned: String = base
        .chars()
        .filter(|c| {
            !c.is_control() && !matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
        })
        .collect();
    let cleaned = cleaned.trim_matches(|c: char| c.is_whitespace() || c == '.');
    let valid_exts: &[&str] = match ext {
        "jpg" => &["jpg", "jpeg"],
        "png" => &["png"],
        "gif" => &["gif"],
        "webp" => &["webp"],
        "bmp" => &["bmp"],
        "avif" => &["avif"],
        "ico" => &["ico"],
        "svg" => &["svg"],
        _ => &[ext],
    };
    if cleaned.is_empty() {
        return format!("image.{ext}");
    }
    if let Some((stem, existing_ext)) = cleaned.rsplit_once('.') {
        let lower = existing_ext.to_ascii_lowercase();
        let trimmed_stem = stem.trim_matches(|c: char| c.is_whitespace() || c == '.');
        if !trimmed_stem.is_empty() && valid_exts.contains(&lower.as_str()) {
            let safe_stem = finalize_desktop_image_stem(trimmed_stem);
            return format!("{safe_stem}.{existing_ext}");
        }
        if !trimmed_stem.is_empty()
            && matches!(
                lower.as_str(),
                "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "avif" | "ico" | "svg"
            )
        {
            let safe_stem = finalize_desktop_image_stem(trimmed_stem);
            return format!("{safe_stem}.{ext}");
        }
    }
    let safe_stem = finalize_desktop_image_stem(cleaned);
    format!("{safe_stem}.{ext}")
}

// Only an explicit Save As may replace an existing file. Stage once in
// the same directory and let the filesystem arbitrate concurrent names.
fn save_new_image(dir: &Path, filename: &str, bytes: &[u8]) -> Result<PathBuf, String> {
    use std::io::{ErrorKind, Write};
    let mut file =
        tempfile::NamedTempFile::new_in(dir).map_err(|e| format!("Cannot stage image: {e}"))?;
    file.write_all(bytes)
        .map_err(|e| format!("Cannot write image: {e}"))?;
    let mut staged = file.into_temp_path();
    let (stem, ext) = filename.rsplit_once('.').ok_or("Missing image extension")?;
    for index in 0..=10_001 {
        let path = match index {
            0 => dir.join(filename),
            10_001 => dir.join(format!("{stem}-{}.{ext}", uuid::Uuid::new_v4())),
            _ => dir.join(format!("{stem} ({index}).{ext}")),
        };
        // Skip directories and dangling symlinks as well as existing files.
        if path.symlink_metadata().is_ok() {
            continue;
        }
        match staged.persist_noclobber(&path) {
            Ok(()) => return Ok(path),
            Err(error) if error.error.kind() == ErrorKind::AlreadyExists => staged = error.path,
            Err(error) => return Err(format!("Cannot finalize image: {}", error.error)),
        }
    }
    Err("Cannot select an unused image name".into())
}

fn prune_stale_preview_images(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let cutoff = std::time::Duration::from_secs(24 * 60 * 60);
    let now = std::time::SystemTime::now();
    for entry in entries.flatten() {
        let path = entry.path();
        if let Ok(meta) = entry.metadata() {
            if meta.is_file() {
                if let Ok(modified) = meta.modified() {
                    if now.duration_since(modified).is_ok_and(|age| age > cutoff) {
                        let _ = std::fs::remove_file(&path);
                    }
                }
            }
        }
    }
}

fn launch_local_file_with_system_app(path: &Path) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        shell_execute_open(
            &path.to_string_lossy(),
            "Failed to open image in system viewer",
        )
    }
    #[cfg(target_os = "macos")]
    {
        let open_bin = if Path::new("/usr/bin/open").is_file() {
            "/usr/bin/open"
        } else {
            "open"
        };
        let is_svg = path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("svg"));
        if !is_svg {
            if let Ok(output) = std::process::Command::new(open_bin)
                .args(["-a", "Preview"])
                .arg(path)
                .stdin(std::process::Stdio::null())
                .output()
            {
                if output.status.success() {
                    return Ok(());
                }
            }
        }
        let output = std::process::Command::new(open_bin)
            .arg(path)
            .stdin(std::process::Stdio::null())
            .output()
            .map_err(|error| format!("Failed to open image in system viewer: {error}"))?;
        if !output.status.success() {
            let detail = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(if detail.is_empty() {
                format!(
                    "Failed to open image in system viewer (exit {})",
                    output.status
                )
            } else {
                format!("Failed to open image in system viewer: {detail}")
            });
        }
        Ok(())
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        let mut command = std::process::Command::new("xdg-open");
        command.arg(path);
        let mut child = command
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map_err(|error| format!("Failed to open image in system viewer: {error}"))?;
        std::thread::Builder::new()
            .name("pi-n-open-desktop-image".to_string())
            .spawn(move || {
                let _ = child.wait();
            })
            .map_err(|error| format!("Failed to monitor image viewer launch: {error}"))?;
        Ok(())
    }
}

#[tauri::command]
pub(crate) async fn save_desktop_image(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    request: tauri::ipc::Request<'_>,
    grants: tauri::State<'_, ImageReferences>,
) -> Result<ImageResult, String> {
    let input = ImageInput::from_body(request.body())?;
    let grants = grants.inner().clone();
    let download_dir = app.path().download_dir().ok().or_else(|| {
        app.path()
            .home_dir()
            .ok()
            .map(|home| home.join("Downloads"))
    });
    tauri::async_runtime::spawn_blocking(move || {
        let Some((bytes, safe_name, prompt)) = input.resolve(&grants)? else {
            return Ok(ImageResult::Missing { missing: true });
        };

        #[cfg(target_os = "macos")]
        if prompt {
            static SAVE_IMAGE_PANEL_ACTIVE: AtomicBool = AtomicBool::new(false);
            if SAVE_IMAGE_PANEL_ACTIVE.swap(true, Ordering::AcqRel) {
                return Ok(ImageResult::Done {
                    path: None,
                    reference: None,
                });
            }
            let _reset = AtomicFlagReset(&SAVE_IMAGE_PANEL_ACTIVE);
            let Some(chosen) =
                macos_window::choose_save_image_path(&window, &safe_name, download_dir.as_deref())
            else {
                return Ok(ImageResult::Done {
                    path: None,
                    reference: None,
                });
            };
            write_bytes_atomically(&chosen, &bytes)?;
            return Ok(grants.remember(&chosen, &bytes));
        }

        let _ = (&window, prompt);
        let dir = download_dir.ok_or_else(|| "Downloads directory is unavailable".to_string())?;
        std::fs::create_dir_all(&dir)
            .map_err(|error| format!("Cannot create Downloads directory: {error}"))?;
        let destination = save_new_image(&dir, &safe_name, &bytes)?;
        Ok(grants.remember(&destination, &bytes))
    })
    .await
    .map_err(|error| format!("Image save task failed: {error}"))?
}

#[tauri::command]
pub(crate) async fn open_desktop_image(
    request: tauri::ipc::Request<'_>,
    grants: tauri::State<'_, ImageReferences>,
) -> Result<ImageResult, String> {
    let input = ImageInput::from_body(request.body())?;
    let grants = grants.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let Some((bytes, safe_name, _)) = input.resolve(&grants)? else {
            return Ok(ImageResult::Missing { missing: true });
        };
        let preview_dir = std::env::temp_dir().join(PREVIEW_IMAGE_DIR_NAME);
        std::fs::create_dir_all(&preview_dir)
            .map_err(|error| format!("Cannot create image preview directory: {error}"))?;
        prune_stale_preview_images(&preview_dir);
        let unique_prefix = &uuid::Uuid::new_v4().to_string()[..8];
        let preview_path = save_new_image(
            &preview_dir,
            &format!("{unique_prefix}-{safe_name}"),
            &bytes,
        )?;
        launch_local_file_with_system_app(&preview_path)?;
        Ok(grants.remember(&preview_path, &bytes))
    })
    .await
    .map_err(|error| format!("Image viewer task failed: {error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn desktop_image_helpers_validate_decode_and_sanitize() {
        let png = b"\x89PNG\r\n\x1a\n\nhello";
        let grants = ImageReferences::default();
        let packet = [b"\x01\x04\x00test".as_slice(), png].concat();
        let raw = tauri::ipc::InvokeBody::Raw(packet.clone());
        let post_message = tauri::ipc::InvokeBody::Json(serde_json::json!(packet));
        let (decoded, name, prompt) = ImageInput::from_body(&raw)
            .unwrap()
            .resolve(&grants)
            .unwrap()
            .unwrap();
        assert_eq!(
            ImageInput::from_body(&post_message)
                .unwrap()
                .resolve(&grants)
                .unwrap()
                .unwrap()
                .0,
            png
        );
        assert!(
            ImageInput::from_body(&tauri::ipc::InvokeBody::Json(serde_json::json!([256]))).is_err()
        );
        assert!(
            ImageInput::from_body(&tauri::ipc::InvokeBody::Json(serde_json::json!({
                "filename":"a.png", "path":"C:/untrusted", "prompt":false, "reference":"x"
            })))
            .is_err()
        );
        assert_eq!(decoded, png);
        assert_eq!(name, "test.png");
        assert!(prompt);
        assert_eq!(detect_desktop_image_extension(&decoded).unwrap(), "png");
        assert!(detect_desktop_image_extension(b"plain text not image").is_err());
        // Multi-byte UTF-8 straddling byte indices 4 and 9 must not panic in SVG detection.
        assert!(detect_desktop_image_extension("<své>".as_bytes()).is_err());
        assert!(detect_desktop_image_extension("<!doctypé>".as_bytes()).is_err());
        assert_eq!(
            detect_desktop_image_extension(b"<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>")
                .unwrap(),
            "svg"
        );

        assert_eq!(
            sanitize_desktop_image_filename(Some("artifacts/01-main-menu.png"), "png"),
            "01-main-menu.png"
        );
        assert_eq!(
            sanitize_desktop_image_filename(Some("../../../etc/passwd"), "png"),
            "passwd.png"
        );
        assert_eq!(
            sanitize_desktop_image_filename(Some("photo.png"), "jpg"),
            "photo.jpg"
        );
        assert_eq!(sanitize_desktop_image_filename(None, "webp"), "image.webp");
        assert_eq!(
            sanitize_desktop_image_filename(Some("foo   .png"), "png"),
            "foo.png"
        );
        assert_eq!(
            sanitize_desktop_image_filename(Some("CON.png"), "png"),
            "image-CON.png"
        );
        assert_eq!(
            sanitize_desktop_image_filename(Some("nul"), "webp"),
            "image-nul.webp"
        );
        assert_eq!(
            sanitize_desktop_image_filename(Some("COM1.preview.png"), "png"),
            "image-COM1.preview.png"
        );
        let long_name = format!("{}.png", "a".repeat(140));
        let sanitized_long = sanitize_desktop_image_filename(Some(&long_name), "png");
        assert!(sanitized_long.ends_with(".png"));
        assert!(sanitized_long.chars().count() <= 114);
        for packet in [
            vec![],
            vec![0, 1, 0],
            vec![2, 0, 0, 1],
            vec![0, 1, 0, 255, 1],
        ] {
            assert!(ImageInput::Bytes(packet).resolve(&grants).is_err());
        }

        let temp = tempfile::tempdir().unwrap();
        let first = save_new_image(temp.path(), "shot.png", png).unwrap();
        assert_eq!(first, temp.path().join("shot.png"));
        let ImageResult::Done {
            reference: Some(id),
            ..
        } = grants.remember(&first, png)
        else {
            panic!()
        };
        assert_eq!(grants.resolve(&id).unwrap(), png);
        fs::write(&first, b"changed").unwrap();
        assert!(grants.resolve(&id).is_none());
        assert!(grants.resolve("unknown").is_none());
        let second = save_new_image(temp.path(), "shot.png", png).unwrap();
        assert_eq!(second, temp.path().join("shot (1).png"));
        assert_eq!(fs::read(&first).unwrap(), b"changed");
    }

    #[test]
    fn concurrent_downloads_never_overwrite_another_images_grant() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        let grants = ImageReferences::default();
        let start = std::sync::Barrier::new(8);
        let results = std::thread::scope(|scope| {
            let (start, grants) = (&start, &grants);
            let writers: Vec<_> = (0..8u8)
                .map(|n| {
                    scope.spawn(move || {
                        let mut bytes = b"\x89PNG\r\n\x1a\n".to_vec();
                        bytes.push(n);
                        start.wait();
                        let path = save_new_image(dir, "并发.png", &bytes).unwrap();
                        let ImageResult::Done {
                            reference: Some(token),
                            ..
                        } = grants.remember(&path, &bytes)
                        else {
                            panic!()
                        };
                        (path, token, bytes)
                    })
                })
                .collect();
            writers
                .into_iter()
                .map(|task| task.join().unwrap())
                .collect::<Vec<_>>()
        });
        for (path, token, bytes) in results {
            assert_eq!(fs::read(path).unwrap(), bytes);
            assert_eq!(grants.resolve(&token).unwrap(), bytes);
        }
        assert_eq!(fs::read_dir(dir).unwrap().count(), 8);
    }
}
