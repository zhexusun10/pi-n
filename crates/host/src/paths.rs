//! Host paths passed to native tools by the server and desktop shell.
use std::{
    fs,
    path::{Path, PathBuf},
};

pub fn is_windows_drive_path(path: &str) -> bool {
    matches!(path.as_bytes(), [letter, b':', b'/' | b'\\', ..] if letter.is_ascii_alphabetic())
}

/// Reject names whose meaning changes under Win32 normalization (including
/// alternate streams, DOS devices, traversal and trailing spaces or dots).
pub fn ordinary_windows_component(name: &str) -> bool {
    if name.is_empty()
        || name.ends_with([' ', '.'])
        || name.contains(['<', '>', ':', '"', '/', '\\', '|', '?', '*'])
        || name.chars().any(char::is_control)
    {
        return false;
    }
    let stem = name.split('.').next().unwrap().trim_end_matches(' ');
    if !matches!(stem.len(), 3..=7) {
        return true;
    }
    let upper = stem.to_ascii_uppercase();
    !matches!(
        upper.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) && !matches!(
        upper
            .strip_prefix("COM")
            .or_else(|| upper.strip_prefix("LPT")),
        Some("1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³")
    )
}

/// Pure spelling rules, also used for stored Windows paths on other hosts.
/// None means opaque, not relative. Never use this as an access check.
pub fn ordinary_windows_path(text: &str) -> Option<std::borrow::Cow<'_, str>> {
    use std::borrow::Cow;
    let plain = if let Some(rest) = text
        .strip_prefix(r"\\?\")
        .or_else(|| text.strip_prefix("//?/"))
    {
        // A real verbatim path bypasses Win32 slash translation. Do not
        // repair it by accident. //?/ is the slash-serialized spelling.
        if text.starts_with('\\') && rest.contains('/') {
            return None;
        }
        if is_windows_drive_path(rest) {
            Cow::Owned(rest.replace('/', "\\"))
        } else {
            let (kind, unc) = rest.split_once(['/', '\\'])?;
            if !kind.eq_ignore_ascii_case("UNC") {
                return None;
            }
            Cow::Owned(format!(r"\\{}", unc.replace('/', "\\")))
        }
    } else {
        Cow::Borrowed(text)
    };
    let parts = if is_windows_drive_path(&plain) {
        &plain[3..]
    } else {
        let unc = plain
            .strip_prefix(r"\\")
            .or_else(|| plain.strip_prefix("//"))?;
        let (server, share) = unc.split_once(['/', '\\'])?;
        if server.contains(char::is_whitespace) || share.is_empty() {
            return None;
        }
        unc
    };
    if !parts
        .split_terminator(['/', '\\'])
        .all(ordinary_windows_component)
    {
        return None;
    }
    Some(plain)
}

/// Node, Git Bash and other child tools expect ordinary drive or UNC paths.
pub fn host_path(path: &Path) -> PathBuf {
    #[cfg(windows)]
    if let Some(std::borrow::Cow::Owned(plain)) = path.to_str().and_then(ordinary_windows_path) {
        return PathBuf::from(plain);
    }
    path.to_path_buf()
}

/// cmd silently changes directory for verbatim paths. Only substitute an
/// ordinary cwd when both spellings actually resolve to the same directory.
pub(crate) fn terminal_path(path: PathBuf) -> PathBuf {
    let path = normalize_windows_path(path);
    #[cfg(windows)]
    {
        let plain = host_path(&path);
        if plain != path
            && plain
                .canonicalize()
                .is_ok_and(|actual| path.canonicalize().is_ok_and(|expected| actual == expected))
        {
            return plain;
        }
    }
    path
}

/// Encode an absolute, NUL-terminated path for raw Win32 filesystem calls.
/// Unlike canonicalize, this does not follow the final symlink/junction (which
/// may be dangling). Keep this native boundary separate from Node/Git paths.
#[cfg(windows)]
pub fn windows_api_path(path: &Path) -> Result<Vec<u16>, String> {
    use std::{
        ffi::OsStr,
        os::windows::ffi::OsStrExt,
        path::{Component, Prefix},
    };
    let absolute = std::path::absolute(path)
        .map_err(|e| format!("Cannot prepare native Windows path {}: {e}", path.display()))?;
    let (prefix, skip) = match absolute.components().next() {
        Some(Component::Prefix(prefix)) => match prefix.kind() {
            Prefix::Disk(_) => (r"\\?\", 0),
            Prefix::UNC(..) => (r"\\?\UNC\", 2),
            _ => ("", 0),
        },
        _ => ("", 0),
    };
    Ok(OsStr::new(prefix)
        .encode_wide()
        .chain(absolute.as_os_str().encode_wide().skip(skip))
        .chain([0])
        .collect())
}

/// All reparse tags are redirects for scoped reads, not only symlinks.
pub fn is_link(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0 // FILE_ATTRIBUTE_REPARSE_POINT
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

/// Leaf guard only. Callers must independently authorize the path and
/// check ancestors. Inspect the handle before returning any bytes.
pub fn open_regular_no_follow(path: &Path) -> std::io::Result<(fs::File, fs::Metadata)> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    let file = options.open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || is_link(&metadata) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "Expected a regular file",
        ));
    }
    Ok((file, metadata))
}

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
pub fn msys_drive_path(text: &str) -> Option<PathBuf> {
    if text.contains('\\') {
        return None;
    }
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

#[cfg(test)]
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
            assert_eq!(ordinary_windows_path(raw).as_deref(), Some(expected));
            let native = if cfg!(windows) { expected } else { raw };
            assert_eq!(host_path(Path::new(raw)).as_os_str(), native);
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
    fn opaque_names_are_not_ordinary_paths() {
        for raw in [
            r"\\?\Volume{01234567-89ab-cdef-0123-456789abcdef}\data",
            r"\\?\GLOBALROOT\Device\HarddiskVolume1",
            r"\\.\C:\x",
            r"\\?\C:relative",
            r"\\?\C:\x\..",
            r"\\?\C:\x/file",
            r"\\?\C:\x.",
            r"\\?\C:\x ",
            r"\\?\C:\con.txt",
            r"\\?\C:\LPT².log",
            r"\\?\C:\file:stream",
            r"\\?\UNC\server",
            r"\\?\UNC\\share",
            r"\\?\UNC\server\\share",
            r"\\?\UNC\..\share",
            r"\\?\UNC\server\..\file",
            "//?/UNC/./share",
            "//?/UNC/server/",
        ] {
            assert_eq!(ordinary_windows_path(raw), None, "{raw}");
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
        assert_eq!(msys_drive_path(r"/c/dir\file"), None);
    }
}
