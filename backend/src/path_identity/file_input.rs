//! Lexical conversion of local file references shared by previews and tool history.
//! Callers still validate the resulting path against their own workspace roots.

pub(crate) fn is_windows_drive_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'/' || bytes[2] == b'\\')
}

#[cfg(windows)]
pub(crate) fn windows_shell_path(path: &str) -> Option<String> {
    // Match Pi's normalizeWindowsShellPath for Git Bash, Cygwin and WSL.
    let rest = path.strip_prefix('/')?;
    if rest.contains('\\') {
        return None;
    }
    let rest = match rest.split_once('/') {
        Some((prefix, tail))
            if prefix.eq_ignore_ascii_case("cygdrive") || prefix.eq_ignore_ascii_case("mnt") =>
        {
            tail
        }
        _ => rest,
    };
    let (drive, tail) = rest.split_once('/').unwrap_or((rest, ""));
    let [letter] = drive.as_bytes() else {
        return None;
    };
    letter
        .is_ascii_alphabetic()
        .then(|| format!("{}:/{tail}", char::from(letter.to_ascii_uppercase())))
}

/// Pi normalizes shell paths and uses Node's fileURLToPath for file tools.
/// A URL with encoded separators cannot name a file through that API.
#[cfg(windows)]
pub(crate) fn windows_tool_path(input: &str) -> Option<std::borrow::Cow<'_, str>> {
    use std::borrow::Cow;
    if let Some(path) = decode_file_url(input).ok()? {
        let raw_path = input.split(['?', '#']).next()?;
        if !is_windows_drive_path(&path)
            || path.contains('\0')
            || raw_path
                .as_bytes()
                .windows(3)
                .any(|part| part.eq_ignore_ascii_case(b"%2f") || part.eq_ignore_ascii_case(b"%5c"))
        {
            return None;
        }
        return Some(Cow::Owned(path));
    }
    Some(windows_shell_path(input).map_or(Cow::Borrowed(input), Cow::Owned))
}

fn percent_decode(value: &str) -> Result<String, ()> {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            if index + 2 >= bytes.len() {
                return Err(());
            }
            let hex = |byte: u8| match byte {
                b'0'..=b'9' => Some(byte - b'0'),
                b'a'..=b'f' => Some(byte - b'a' + 10),
                b'A'..=b'F' => Some(byte - b'A' + 10),
                _ => None,
            };
            let (Some(high), Some(low)) = (hex(bytes[index + 1]), hex(bytes[index + 2])) else {
                return Err(());
            };
            out.push((high << 4) | low);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(out).map_err(|_| ())
}

pub(crate) fn decode_file_url(raw: &str) -> Result<Option<String>, ()> {
    if !raw
        .get(..7)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("file://"))
    {
        return Ok(None);
    }
    let rest = &raw[7..];
    let path = if rest
        .get(..10)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("localhost/"))
    {
        &rest[9..]
    } else if rest.starts_with('/')
        || (rest.len() >= 2
            && rest.as_bytes()[0].is_ascii_alphabetic()
            && rest.as_bytes()[1] == b':')
    {
        rest
    } else {
        // Reject remote hosts such as file://evil.test/tmp/a.png.
        return Err(());
    };
    let path = path
        .split(|character| character == '?' || character == '#')
        .next()
        .unwrap_or_default();
    let mut decoded = percent_decode(path)?;
    if decoded.len() >= 3
        && decoded.starts_with('/')
        && decoded.as_bytes()[1].is_ascii_alphabetic()
        && decoded.as_bytes()[2] == b':'
    {
        decoded.remove(0);
    }
    Ok(Some(decoded))
}
