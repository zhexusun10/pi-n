//! A check describes the receiver's actual decision. Never put manifest values,
//! process arguments, provider output or an unfiltered serde error in a reply.
use super::*;

#[derive(Clone, Debug, PartialEq)]
pub(super) struct Problem {
    code: &'static str,
    path: String,
    error: String,
    hint: &'static str,
}

impl Problem {
    pub fn new(
        code: &'static str,
        path: impl Into<String>,
        error: impl Into<String>,
        hint: &'static str,
    ) -> Self {
        Self {
            code,
            path: path.into(),
            error: error.into(),
            hint,
        }
    }

    pub fn report(&self, status: &str) -> Value {
        json!({"status":status, "error":self.error, "code":self.code, "path":self.path,
               "hint":self.hint, "retryable":false})
    }

    // The UI and the public fallback file have just one text field.
    pub fn summary(&self) -> String {
        format!("{} at {}. {}", self.error, self.path, self.hint)
    }

    pub fn missing_on(listener: bool, action: bool) -> Self {
        let hint = match (listener, action) {
            (true, false) => "Keep listen as the event source. Set on to match an external event type it emits. Add handler or prompt (or both). A handler can finish locally without a default prompt.",
            (true, true) => "Keep listen as the event source. Set on to match an external event type it emits.",
            (false, false) => "Set on to an event name, filter or nonempty list. Add handler or prompt (or both).",
            (false, true) => "Set on to an event name, filter or nonempty list of selectors.",
        };
        Self::new(
            "missing_on",
            "$.on",
            "Missing required event selector on",
            hint,
        )
    }

    pub fn target(reason: &str) -> Self {
        let hint = match reason {
            "An existing conversation keeps its mode; omit target.mode" =>
                "An existing conversation keeps its mode. Omit target.mode when using target.run.",
            "Target conversation belongs to a different project" =>
                "Use a conversation in the configured project. If the intended target is unclear, ask for its ID.",
            "Planner model settings require a Compile conversation" =>
                "Only Compile supports target.planner. Check the selected conversation's mode.",
            _ if reason.starts_with("No conversation was selected") =>
                "This draft has no current conversation. Use the intended same-project conversation ID.",
            _ => "Use current only for a bound draft, or specify the intended conversation ID in this project. Ask if it is ambiguous.",
        };
        Self::new(
            "invalid_target",
            "$.target",
            "Cannot resolve the requested target",
            hint,
        )
    }

    pub fn definition(reason: String) -> Self {
        match reason.as_str() {
            "Hook name is required" => Self::new("invalid_name","$.name","Blank Hook name","Supply a nonempty name or omit it to use the first event pattern."),
            "Hook definition exceeds 32 KiB" => Self::new("definition_too_large","$",reason,"Reduce the definition and keep program logic in scripts."),
            "Unclosed Hook placeholder" => Self::new("invalid_prompt","$.prompt",reason,"Close each {{...}} placeholder."),
            s if s.starts_with("Unknown Hook placeholder") =>
                Self::new("invalid_prompt","$.prompt","Unknown or unavailable Hook placeholder",
                    "Check the placeholder and its source. inputs requires a declared input, data requires a handler, and internal payloads provide runId and status."),
            s if s.starts_with("Invalid Hook input") || s.contains("inputs.") =>
                Self::new("invalid_prompt","$.prompt.inputs","Invalid prompt input",
                    "Use a nonempty input name with letters, digits, _ or -. Provide a file or a program with optional string args."),
            _ => Self::new("invalid_prompt","$.prompt","Invalid default prompt","Supply nonblank text or omit prompt when using only a handler."),
        }
    }

    pub fn activation(reason: String) -> Self {
        match reason.as_str() {
            s if s.starts_with("hook.json saved, listener failed to start") =>
                Self::new("listener_start", "$.listen", "A listener could not start",
                    "Check that its executable is installed and available to Pi-n. Listener commands start in the Hook directory."),
            "Target conversation belongs to a different project" | "Target conversation has no execution mode"
            | "Target conversation unavailable" | "Planner model settings require a Compile conversation" => Self::target(&reason),
            s if s.starts_with("Thinking level ") || s.starts_with("Model unavailable") || s.contains("overridden by the environment") || s.contains("catalog") =>
                Self::new("invalid_model","$.target","Model or thinking setting unavailable",
                    "Check the role, provider/model and supported thinking levels in this draft's model catalog and any environment overrides."),
            _ => reason.into(),
        }
    }
}

// Unexpected storage and receiver errors can include absolute paths or private
// data. Keep the public projection independent of OS-specific error strings.
impl From<String> for Problem {
    fn from(_: String) -> Self {
        Self::new("receiver_error", "$", "Cannot load the Hook",
            "Check access to the draft directory and receiver diagnostics, then recheck this draft.")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn diagnostic(body: Value) -> Value {
        let issue = compact::parse(&serde_json::to_vec(&body).unwrap(), None)
            .err()
            .unwrap();
        let report = issue.report("invalid");
        for text in [report.to_string(), issue.summary()] {
            assert!(
                !text.contains("DO_NOT_ECHO") && !text.contains("untagged enum"),
                "{text}"
            );
        }
        assert_eq!(report["retryable"], false);
        assert!(report["hint"].as_str().is_some_and(|s| !s.is_empty()));
        report
    }

    #[test]
    fn ambient_check_diagnostics_repair_the_draft_without_suggesting_legacy_fields() {
        let mut body = json!({"name":"demo", "listen":{"stdout":"scripts/watch.cjs"}});
        let r = diagnostic(body.clone());
        assert_eq!(r["code"], "missing_on");
        assert_eq!(r["path"], "$.on");
        assert!(r["hint"].as_str().unwrap().contains("handler"));
        assert!(!r.to_string().contains("wakeEvent"));
        body["on"] = json!("change");
        assert_eq!(diagnostic(body.clone())["code"], "missing_action");
        body["handler"] = json!("scripts/apply.cjs");
        assert!(compact::parse(body.to_string().as_bytes(), None).is_ok());
        body["on"] = json!("pi:*");
        assert_eq!(diagnostic(body)["code"], "invalid_on");
    }

    #[test]
    fn ambient_unknown_signal_points_to_custom_observation_without_echoing_the_request() {
        let unknown = diagnostic(json!({"on":"pi:DO_NOT_ECHO", "prompt":"x"}));
        assert_eq!(unknown["code"], "invalid_on");
        let hint = unknown["hint"].as_str().unwrap();
        assert!(hint.contains("listen") && hint.contains("history.md"));
        let filter = diagnostic(json!({"on":{"event":"pi:*", "text":"DO_NOT_ECHO"}, "prompt":"x"}));
        assert!(filter["hint"].as_str().unwrap().contains("handler"));
        for body in [
            json!({"on":"pi:*", "prompt":"x", "reentrant":"true"}),
            json!({"on":"custom", "prompt":"x", "reentrant":true}),
        ] {
            assert_eq!(diagnostic(body)["path"], "$.reentrant");
        }
    }

    #[test]
    fn ambient_check_diagnostics_locate_bad_fields_without_returning_values() {
        for (body, path) in [
            (
                json!({"on":"x","listen":[{"stdout":"ok.js"},{"stdout":{"command":"DO_NOT_ECHO"}}]}),
                "$.listen[1].stdout.command",
            ),
            (
                json!({"on":"x","listen":{"stdout":"ok.js","args":["DO_NOT_ECHO"]}}),
                "$.listen",
            ),
            (
                json!({"on":"x","handler":{"program":"node","args":"DO_NOT_ECHO"}}),
                "$.handler.args",
            ),
            (
                json!({"on":["x",{"type":"DO_NOT_ECHO"}],"prompt":"a"}),
                "$.on[1]",
            ),
            (
                json!({"on":"x","prompt":{"text":"DO_NOT_ECHO","inputs":{"a":{"command":"x"}}}}),
                "$.prompt.inputs",
            ),
            (
                json!({"on":"x","target":{"mode":"DO_NOT_ECHO"},"prompt":"a"}),
                "$.target",
            ),
            (json!({"on":"x","prompt":"{{DO_NOT_ECHO}}"}), "$.prompt"),
            (
                json!({"on":"x","version":"DO_NOT_ECHO","prompt":"a"}),
                "$.version",
            ),
            (json!({"on":"x","DO_NOT_ECHO":true,"prompt":"a"}), "$"),
            (
                json!({"on":"x","prompt":"a","target":"DO_NOT_ECHO"}),
                "$.target",
            ),
        ] {
            assert_eq!(diagnostic(body)["path"], path);
        }
        for (text, code) in [
            (r#"{"on":"x","on":"y","prompt":"a"}"#, "duplicate_field"),
            ("{", "invalid_json"),
        ] {
            let problem = compact::parse(text.as_bytes(), None).err().unwrap();
            assert_eq!(problem.code, code);
        }
    }
}
