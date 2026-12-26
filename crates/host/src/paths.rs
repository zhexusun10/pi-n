//! Host paths passed to native tools by the server and desktop shell.
use std::path::{Path, PathBuf};

pub fn is_windows_drive_path(path: &str) -> bool {
    matches!(path.as_bytes(), [letter, b':', b'/' | b'\\', ..] if letter.is_ascii_alphabetic())
}

/// Only drive and UNC paths have ordinary equivalents. Stripping other
/// verbatim prefixes (e.g. Volume{GUID}) would create a relative path.
#[cfg(windows)]
pub(crate) fn ordinary_windows_path(path: &Path) -> Option<PathBuf> {
    let text = path.to_str()?;
    let rest = text
        .strip_prefix(r"\\?\")
        .or_else(|| text.strip_prefix("//?/"))?;
    if is_windows_drive_path(rest) {
        return Some(PathBuf::from(rest.replace('/', "\\")));
    }
    let (prefix, unc) = rest.split_once(['/', '\\'])?;
    if !prefix.eq_ignore_ascii_case("UNC") || unc.starts_with(['/', '\\']) {
        return None;
    }
    let (server, share) = unc.split_once(['/', '\\'])?;
    if matches!(server, "." | "?") || share.is_empty() || share.starts_with(['/', '\\']) {
        return None;
    }
    Some(PathBuf::from(format!(r"\\{}", unc.replace('/', "\\"))))
}

/// Node, Git Bash and other child tools expect ordinary drive or UNC paths.
pub fn host_path(path: &Path) -> PathBuf {
    #[cfg(windows)]
    if let Some(plain) = ordinary_windows_path(path) {
        return plain;
    }
    path.to_path_buf()
}

#[cfg(windows)]
fn drive_mount(rest: &str) -> Option<String> {
    let (drive, tail) = rest.split_once('/').unwrap_or((rest, ""));
    let [letter] = drive.as_bytes() else {
        return None;
    };
    letter
        .is_ascii_alphabetic()
        .then(|| format!("{}:/{tail}", char::from(letter.to_ascii_uppercase())))
}

/// Native Git Bash paths and environment overrides do not use WSL mounts.
#[cfg(windows)]
pub fn msys_drive_path(text: &str) -> Option<PathBuf> {
    let rest = text.strip_prefix('/')?;
    drive_mount(rest.strip_prefix("cygdrive/").unwrap_or(rest)).map(PathBuf::from)
}

pub fn normalize_windows_path(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    if let Some(drive) = path.to_str().and_then(msys_drive_path) {
        return drive;
    }
    path
}

/// Pi's normalizeWindowsShellPath also accepts WSL and case-insensitive
/// mount prefixes, and leaves inputs containing backslashes untouched.
#[cfg(windows)]
pub fn windows_shell_path(path: &str) -> Option<String> {
    let rest = path.strip_prefix('/')?;
    if rest.contains('\\') {
        return None;
    }
    match rest.split_once('/') {
        Some((prefix, tail))
            if prefix.eq_ignore_ascii_case("cygdrive") || prefix.eq_ignore_ascii_case("mnt") =>
        {
            drive_mount(tail)
        }
        _ => drive_mount(rest),
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn host_paths_only_shorten_drive_and_unc_prefixes() {
        for (raw, expected) in [
            (r"\\?\C:\项目 files", r"C:\项目 files"),
            ("//?/D:/data/file", r"D:\data\file"),
            (r"\\?\UNC\server\share\目录", r"\\server\share\目录"),
            ("//?/unc/server/share", r"\\server\share"),
        ] {
            assert_eq!(host_path(Path::new(raw)).as_os_str(), expected);
        }
        for raw in [
            r"\\?\Volume{01234567-89ab-cdef-0123-456789abcdef}\data",
            r"\\?\GLOBALROOT\Device\HarddiskVolume1",
            r"\\?\C:relative",
            r"\\server\share\file",
            "C:/ordinary/dir",
        ] {
            assert_eq!(host_path(Path::new(raw)).as_os_str(), raw);
        }
    }

    #[test]
    fn pi_accepts_wsl_mounts_without_changing_native_shell_paths() {
        for (input, expected) in [("/c", "C:/"), ("/cygdrive/d/资料", "D:/资料")] {
            assert_eq!(windows_shell_path(input).as_deref(), Some(expected));
            assert_eq!(msys_drive_path(input).as_deref(), Some(Path::new(expected)));
        }
        for input in ["/mnt/c/home", "/MNT/C/home"] {
            assert_eq!(windows_shell_path(input).as_deref(), Some("C:/home"));
            assert_eq!(normalize_windows_path(input.into()), Path::new(input));
        }
        for input in ["/tmp/path", "//server/share", "C:/path", "relative"] {
            assert_eq!(windows_shell_path(input), None);
            assert_eq!(msys_drive_path(input), None);
        }
        assert_eq!(windows_shell_path(r"/c/dir\file"), None);
    }
}
