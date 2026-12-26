//! Lexical attachment syntax for message replay, search and storage.
//! A match is not a filesystem capability. The storage adapter separately
//! verifies the absolute root, Run, file and path components before use.
use std::borrow::Cow;
use uuid::Uuid;

pub(crate) const BUCKET: &str = "attachment-inputs";

fn valid_mention_name(name: &str) -> bool {
    !name.is_empty()
        && !matches!(name, "." | "..")
        && !name
            .chars()
            .any(|c| c.is_control() || matches!(c, '/' | '\\' | ':'))
}

/// Existing mentions can come from another OS. Only apply host filename
/// restrictions when choosing a name for storage or the Planner checklist.
pub(crate) fn valid_name(name: &str) -> bool {
    if !valid_mention_name(name) {
        return false;
    }
    #[cfg(windows)]
    {
        if name.ends_with(['.', ' '])
            || name.contains(['<', '>', '"', '|', '?', '*'])
            || name.encode_utf16().count() > 255
        {
            return false;
        }
        // A device name remains reserved with an extension, even in AUX .png.
        let stem = name.split('.').next().unwrap_or("").trim_end_matches(' ').to_ascii_lowercase();
        if matches!(stem.as_str(), "con" | "prn" | "aux" | "nul" | "conin$" | "conout$")
            || (stem.starts_with("com") || stem.starts_with("lpt"))
                && stem.chars().count() == 4
                && stem.ends_with(['1', '2', '3', '4', '5', '6', '7', '8', '9', '¹', '²', '³'])
        {
            return false;
        }
    }
    true
}

fn canonical_image_ext(mime_type: &str) -> (&'static str, &'static [&'static str]) {
    match mime_type.trim().to_ascii_lowercase().as_str() {
        "image/jpeg" | "image/jpg" => ("jpg", &["jpg", "jpeg"]),
        "image/gif" => ("gif", &["gif"]),
        "image/webp" => ("webp", &["webp"]),
        _ => ("png", &["png"]),
    }
}

/// Produce a safe filename whose extension matches the actual image MIME type
/// (for example when client-side compression converts a large PNG into JPEG).
pub(crate) fn safe_image_filename(
    name: Option<&str>,
    mime_type: &str,
    index: usize,
) -> String {
    let (default_ext, valid_exts) = canonical_image_ext(mime_type);
    if let Some(raw) = name {
        let base = raw.rsplit(['/', '\\']).next().unwrap_or_default().trim();
        if valid_name(base) {
            if let Some((stem, ext)) = base.rsplit_once('.') {
                let lower = ext.to_ascii_lowercase();
                if valid_exts.contains(&lower.as_str()) {
                    return base.to_string();
                }
                if !stem.is_empty()
                    && matches!(lower.as_str(), "png" | "jpg" | "jpeg" | "gif" | "webp")
                {
                    let aligned = format!("{stem}.{default_ext}");
                    if valid_name(&aligned) {
                        return aligned;
                    }
                }
            }
            let aligned = format!("{base}.{default_ext}");
            if valid_name(&aligned) {
                return aligned;
            }
        }
    }
    format!("image-{}.{default_ext}", index + 1)
}

pub(crate) struct AttachmentPath<'a> {
    pub prefix: &'a str,
    pub scope_run: Option<&'a str>,
    pub id: &'a str,
    pub name: &'a str,
}

/// The app emits forward slashes on every platform. Both scoped and
/// pre-Run paths are valid; no additional component may follow the name.
pub(crate) fn parse_path(path: &str) -> Option<AttachmentPath<'_>> {
    if path.contains(['\0', '\r', '\n']) {
        return None;
    }
    let (prefix, suffix) = path.rsplit_once(&format!("/{BUCKET}/"))?;
    let (first, rest) = suffix.split_once('/')?;
    Uuid::parse_str(first).ok()?;
    let (scope_run, id, name) = if let Some((id, name)) = rest.split_once('/') {
        Uuid::parse_str(id).ok()?;
        (Some(first), id, name)
    } else {
        (None, first, rest)
    };
    valid_mention_name(name).then_some(AttachmentPath {
        prefix,
        scope_run,
        id,
        name,
    })
}

pub(crate) fn managed_mention(text: &str) -> Option<(Cow<'_, str>, &str)> {
    let after_at = text.strip_prefix('@')?;
    let (candidate, rest) = if after_at.starts_with('"') {
        let mut values = serde_json::Deserializer::from_str(after_at).into_iter::<String>();
        (
            Cow::Owned(values.next()?.ok()?),
            &after_at[values.byte_offset()..],
        )
    } else {
        let end = after_at.find(char::is_whitespace).unwrap_or(after_at.len());
        (Cow::Borrowed(&after_at[..end]), &after_at[end..])
    };
    if !candidate.contains(BUCKET) {
        return None;
    }
    // Recognize old Windows display spellings without changing the path
    // handed to the storage verifier or the byte boundary in the input.
    if candidate.contains('\\') {
        parse_path(&candidate.replace('\\', "/"))?;
    } else {
        parse_path(&candidate)?;
    }
    Some((candidate, rest))
}

/// Strip leading `@<path>` / `@"<path>"` mentions that point into Pi^n's
/// external `attachment-inputs/` store, leaving the user's message text intact.
pub(crate) fn strip_leading_managed_mentions(mut text: &str) -> &str {
    loop {
        let trimmed = text.trim_start_matches([' ', '\t']);
        let Some((_, rest)) = managed_mention(trimmed) else {
            return text;
        };
        text = rest.trim_start_matches([' ', '\t']);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scoped_and_unscoped_mentions_preserve_the_exact_suffix() {
        let id = Uuid::new_v4();
        for path in [
            format!("/project/{BUCKET}/{id}/a.txt"),
            format!("C:\\data\\{BUCKET}\\{id}\\a.txt"),
            format!("/data/{BUCKET}/nested/{BUCKET}/{id}/{id}/中文 \"spec\".pdf"),
        ] {
            let prompt = format!("@{}\t  Read this", serde_json::to_string(&path).unwrap());
            let (found, rest) = managed_mention(&prompt).unwrap();
            assert_eq!(found, path);
            assert_eq!(rest, "\t  Read this");
            assert_eq!(strip_leading_managed_mentions(&prompt), "Read this");
        }
    }

    #[test]
    fn ordinary_and_invalid_mentions_remain_literal() {
        let id = Uuid::new_v4();
        for suffix in [
            "",
            "..",
            "name:file",
            "sub/file",
            "a/b/c",
            "x\0y",
            "bad\\name",
        ] {
            let text = format!("@/data/{BUCKET}/{id}/{suffix} keep this");
            assert!(managed_mention(&text).is_none());
            assert_eq!(strip_leading_managed_mentions(&text), text);
        }
        assert!(managed_mention("@src/main.rs").is_none());
        assert!(managed_mention("@\"unterminated").is_none());
    }
}
