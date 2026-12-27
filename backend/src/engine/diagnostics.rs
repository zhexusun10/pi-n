//! Per-operation stderr and unstructured stdout. Keep the cause of an
//! exception, not just the stack and runtime version that follow it.
use std::collections::VecDeque;

const PROCESS_FAILURE_TAIL_BYTES: usize = 8 * 1024;
const PROCESS_FAILURE_TAIL_LINES: usize = 64;

#[derive(Default)]
pub(super) struct DiagnosticTail {
    lines: VecDeque<String>,
    // Each line is charged a newline, including the last.
    bytes: usize,
}

impl DiagnosticTail {
    pub(super) fn push(&mut self, line: &str) {
        let line = line.trim();
        if line.is_empty() {
            return;
        }
        let start = line.ceil_char_boundary(line.len().saturating_sub(PROCESS_FAILURE_TAIL_BYTES));
        let line = &line[start..];
        self.bytes += line.len() + 1;
        self.lines.push_back(line.to_owned());
        while self.lines.len() > PROCESS_FAILURE_TAIL_LINES
            || self.bytes > PROCESS_FAILURE_TAIL_BYTES + 1
        {
            let first = self.lines.pop_front().unwrap();
            self.bytes -= first.len() + 1;
            // Keep the part of the oldest line that still fits before the newer lines.
            if self.lines.len() < PROCESS_FAILURE_TAIL_LINES
                && self.bytes < PROCESS_FAILURE_TAIL_BYTES
            {
                let available = PROCESS_FAILURE_TAIL_BYTES - self.bytes;
                let cut = first.ceil_char_boundary(first.len() - available);
                if cut < first.len() {
                    self.bytes += first.len() - cut + 1;
                    self.lines.push_front(first[cut..].to_owned());
                }
            }
        }
    }

    // A parked RPC error can reach a client or Run history. Only return
    // fixed hints, never extension stderr, paths or exception arguments.
    #[cfg(not(feature = "fixture"))]
    pub(super) fn startup_hint(&self) -> Option<&'static str> {
        for line in self.lines.iter().rev() {
            let hint = match line.as_str() {
                "Error: Unsupported Piⁿ execution contract" => {
                    "Unsupported Piⁿ execution contract. Restart the backend with the matching engine."
                }
                _ if line.starts_with("Execution Instance Engine unavailable:") => {
                    "Execution Instance Engine unavailable. Check the runtime installation."
                }
                _ if line.starts_with("Error [ERR_MODULE_NOT_FOUND]:") => {
                    "Node.js could not load a required module."
                }
                _ if line.starts_with("SyntaxError:") => "Node.js reported a syntax error.",
                _ => continue,
            };
            return Some(hint);
        }
        None
    }

    pub(super) fn into_text(mut self) -> String {
        self.lines.make_contiguous().join("\n")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn process_failure_tail(lines: &[String]) -> String {
        let mut tail = DiagnosticTail::default();
        for line in lines {
            tail.push(line);
            assert!(tail.lines.len() <= PROCESS_FAILURE_TAIL_LINES);
            assert!(tail.bytes <= PROCESS_FAILURE_TAIL_BYTES + 1);
        }
        tail.into_text()
    }

    #[test]
    fn process_failure_tail_keeps_exception_cause_before_runtime_trailers() {
        let lines: Vec<_> = [
            "file:///private/agent.mjs:7",
            "throw new Error('startup failed')",
            "",
            "Error: startup failed",
            "    at file:///private/agent.mjs:7:1",
            "",
            "Node.js v24.16.0",
            "",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        let detail = process_failure_tail(&lines);
        assert!(detail.contains("Error: startup failed"));
        assert!(detail.ends_with("Node.js v24.16.0"));
        assert!(detail.find("Error: startup failed") < detail.find("Node.js v24.16.0"));
        assert!(process_failure_tail(&[]).is_empty());
        assert!(process_failure_tail(&["  \n".into()]).is_empty());
    }

    #[test]
    fn process_failure_tail_is_bounded_and_preserves_utf8() {
        let lines = vec![
            "old noise".repeat(4096),
            "中文🚀".repeat(4096),
            "Error: managed startup failed".into(),
            "Node.js v24.16.0".into(),
        ];
        let detail = process_failure_tail(&lines);
        assert!(detail.len() <= PROCESS_FAILURE_TAIL_BYTES);
        assert!(detail.contains("Error: managed startup failed"));
        assert!(detail.ends_with("Node.js v24.16.0"));
        assert!(!detail.contains("old noise"));
        let lines: Vec<_> = (0..100)
            .map(|index| format!("diagnostic {index}"))
            .collect();
        let detail = process_failure_tail(&lines);
        assert_eq!(detail.lines().count(), PROCESS_FAILURE_TAIL_LINES);
        assert!(detail.starts_with("diagnostic 36\n"));
        assert!(detail.ends_with("diagnostic 99"));
    }
}
