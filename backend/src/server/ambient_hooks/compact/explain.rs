//! Serde's untagged enums omit the failing alternative. On failure, locate
//! the bad item using the same types as the parser. Never echo submitted values.
use super::*;

pub(super) fn at(value: &Value, field: &str, index: usize) -> String {
    if value[field].is_array() {
        format!("$.{field}[{index}]")
    } else {
        format!("$.{field}")
    }
}

pub(super) fn selector(path: impl Into<String>) -> Problem {
    Problem::new("invalid_on", path, "Invalid event selector",
        "Use a nonempty event pattern or an object with an event string and optional payload filters. Arrays must contain at least one selector.")
}

pub(super) fn restart_delay() -> Problem {
    Problem::new(
        "invalid_restart_delay",
        "$.restartDelayMs",
        "Invalid listener restart delay",
        "Use an integer from 100 to 86400000 milliseconds, or omit restartDelayMs for the 2000 ms default.",
    )
}

pub(super) fn program(path: &str, value: &Value) -> Problem {
    if value.get("command").is_some() {
        return Problem::new(
            "invalid_program",
            format!("{path}.command"),
            "Unknown field command",
            "Use program for the executable and args for an array of separate string arguments.",
        );
    }
    if let Some(args) = value.get("args") {
        if !matches!(args.as_array(), Some(items) if items.iter().all(|x| x.as_str().is_some_and(|s| !s.contains('\0'))))
        {
            return Problem::new(
                "invalid_program",
                format!("{path}.args"),
                "Invalid program arguments",
                "Supply an array of strings without NUL characters, or omit args.",
            );
        }
    }
    Problem::new("invalid_program",path,"Invalid program",
        "Use a nonempty script path relative to hook.json or an object with program and optional args. The executable and each argument must be separate strings.")
}

pub(super) fn listener(value: &Value, i: usize) -> Problem {
    let path = at(value, "listen", i);
    let item = value["listen"]
        .as_array()
        .map_or(&value["listen"], |items| &items[i]);
    if let Some(stdout) = item.get("stdout") {
        if item.as_object().is_some_and(|obj| obj.len() == 1) {
            return program(&format!("{path}.stdout"), stdout);
        }
    } else if item.get("command").is_some() || item.get("program").is_some() {
        return program(&path, item);
    }
    Problem::new("invalid_listener",path,"Invalid listener",
        "For stdout events, put the script path or the entire program and args object under stdout, without siblings. A bare script or program must send events over HTTP.")
}

fn bad_item<'a, T: Deserialize<'a>>(value: &'a Value) -> Option<usize> {
    let items = value
        .as_array()
        .map_or(std::slice::from_ref(value), Vec::as_slice);
    items.iter().position(|item| T::deserialize(item).is_err())
}

pub(super) fn manifest(value: &Value, error: serde_json::Error) -> Problem {
    let at_error =
        |what: &str| format!("{what} at line {}, column {}", error.line(), error.column());
    if error.to_string().starts_with("duplicate field") {
        return Problem::new(
            "duplicate_field",
            "$",
            at_error("Duplicate field"),
            "Keep one entry for each field.",
        );
    }
    for (key, field) in value.as_object().unwrap() {
        match key.as_str() {
            "name" | "project" if !field.is_null() && !field.is_string() => {
                return Problem::new(
                    "invalid_field",
                    format!("$.{key}"),
                    "Expected a string",
                    "Supply a string or omit this optional field.",
                );
            }
            "reentrant" if !field.is_boolean() => {
                return Problem::new(
                    "invalid_field",
                    "$.reentrant",
                    "Expected a boolean",
                    "Set reentrant to true or false, or omit it.",
                )
            }
            "restartDelayMs" if !field.is_u64() => return restart_delay(),
            "name" | "project" | "on" | "listen" | "restartDelayMs" | "handler" | "prompt"
            | "target" | "reentrant" => {}
            _ => {
                // Keep arbitrary keys out of the public path. The source position
                // is enough to find an unrecognized or sensitive key.
                let path = match key.as_str() {
                    "version" | "description" | "interval" | "schedule" | "mode" | "model"
                    | "command" | "args" | "program" | "stdout" | "inputs" | "source" | "event"
                    | "wakeEvent" | "triggerScript" | "dynamicPrompt" | "targetRunId"
                    | "projectPath" => format!("$.{key}"),
                    _ => "$".into(),
                };
                return Problem::new("unknown_field",path,at_error("Unknown top-level field"),
                    "Use only name, project, on, reentrant, listen, restartDelayMs, handler, prompt and target at the top level.");
            }
        }
    }
    if let Some(i) = bad_item::<Selector>(&value["on"]) {
        return selector(at(value, "on", i));
    }
    if !value["listen"].is_null() {
        if let Some(i) = bad_item::<Listener>(&value["listen"]) {
            return listener(value, i);
        }
    }
    if Option::<Program>::deserialize(&value["handler"]).is_err() {
        return program("$.handler", &value["handler"]);
    }
    let prompt = &value["prompt"];
    if Option::<Message>::deserialize(prompt).is_err() {
        if prompt
            .get("inputs")
            .is_some_and(|inputs| inputs::Inputs::deserialize(inputs).is_err())
        {
            return Problem::new(
                "invalid_prompt",
                "$.prompt.inputs",
                "Invalid prompt inputs",
                "Map each input name to an object with file, or program and optional string args.",
            );
        }
        return Problem::new("invalid_prompt","$.prompt","Invalid default prompt",
            "Use a string or an object with text and optional inputs. The handler's output uses a different format.");
    }
    if value.get("target").is_some_and(|target| Target::deserialize(target).is_err()) {
        return Problem::new("invalid_target","$.target","Invalid target",
            "Use a conversation ID, current, or settings with run, mode (direct or compile), model, thinking or planner. Omit target for a new Direct.");
    }
    Problem::new(
        "invalid_json",
        "$",
        at_error("Invalid Hook definition"),
        "Check the field type at this location.",
    )
}
