// '*' matches any substring (including dots). All other characters are literal.
// Consume non-overlapping fragments in order without recursive backtracking.
pub(super) fn matches(pattern: &str, kind: &str) -> bool {
    let Some((prefix, rest)) = pattern.split_once('*') else {
        return pattern == kind;
    };
    let Some(mut tail) = kind.strip_prefix(prefix) else {
        return false;
    };
    let mut parts = rest.rsplitn(2, '*');
    let suffix = parts.next().unwrap_or_default();
    let Some(middle) = tail.strip_suffix(suffix) else {
        return false;
    };
    tail = middle;
    if let Some(fragments) = parts.next() {
        for part in fragments.split('*').filter(|s| !s.is_empty()) {
            let Some((_, remaining)) = tail.split_once(part) else {
                return false;
            };
            tail = remaining;
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ambient_wake_patterns_are_anchored() {
        for (pattern, kind, expected) in [
            ("*", "任意.事件", true),
            ("*", "  ", false),
            ("ci.*", "ci.", true),
            ("ci.*", "ciXdone", false),
            ("ci.*", "xci.done", false),
            ("ci.*.failed", "ci.a.b.failed", true),
            ("ci.*.failed", "ci.a.failed.next", false),
            ("*a**b*", "abc", true),
            ("*a*b*", "ba", false),
            ("ab*bc", "abc", false),
            ("条目*完成", "条目甲完成", true),
            ("build", "BUILD", false),
        ] {
            assert_eq!(
                !kind.trim().is_empty() && matches(pattern, kind),
                expected,
                "{pattern} vs {kind}"
            );
        }
    }
}
