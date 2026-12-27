//! Resolve event data before admission, IO only in the admitted worker. Never
//! parse inserted values as templates, including text from files or programs.
use super::{internal, Definition};
use serde_json::Value;
use std::collections::BTreeMap;

// Guard pathological template multiplication before producing the 50 KiB preview.
pub(super) const LIMIT: usize = 8 * 1024 * 1024;

fn append(text: &mut String, value: &str) -> Result<(), String> {
    if text.len() + value.len() > LIMIT {
        return Err("Expanded Hook prompt exceeds 8 MiB; reference an output file instead".into());
    }
    text.push_str(value);
    Ok(())
}

fn append_value(text: &mut String, value: &Value) -> Result<(), String> {
    match value.as_str() {
        Some(s) => append(text, s),
        None => append(text, &value.to_string()),
    }
}

pub(super) struct Prompt {
    text: String,
    slots: Vec<(usize, String)>,
}

impl Prompt {
    pub(super) fn literal(text: String) -> Self {
        Self {
            text,
            slots: Vec::new(),
        }
    }

    pub(super) fn finish(
        self,
        mut resolve: impl FnMut(&str) -> Result<String, String>,
    ) -> Result<String, String> {
        if self.slots.is_empty() {
            return Ok(self.text);
        }
        let mut values = BTreeMap::new();
        let mut output = String::new();
        let mut start = 0;
        for (offset, name) in self.slots {
            append(&mut output, &self.text[start..offset])?;
            let value = match values.entry(name) {
                std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
                std::collections::btree_map::Entry::Vacant(entry) => {
                    let text = resolve(entry.key())?;
                    entry.insert(text)
                }
            };
            append(&mut output, value)?;
            start = offset;
        }
        append(&mut output, &self.text[start..])?;
        Ok(output)
    }
}

/// With no inputs, check the manifest syntax without requiring a sample event.
pub(super) fn prepare(
    template: &str,
    definition: &Definition,
    inputs: Option<&Value>,
) -> Result<Prompt, String> {
    let mut rest = template;
    let mut prompt = Prompt {
        text: String::new(),
        slots: Vec::new(),
    };
    while let Some((before, tail)) = rest.split_once("{{") {
        append(&mut prompt.text, before)?;
        let (field, after) = tail.split_once("}}").ok_or("Unclosed Hook placeholder")?;
        rest = after;
        let field = field.trim();
        let (root, path) = field.split_once('.').unwrap_or((field, ""));
        let valid = match root {
            "hook" => matches!(path, "" | "id" | "name" | "dir" | "directory"),
            "event" => matches!(path, "" | "id" | "type" | "payload"),
            "payload" if !definition.accepts_external() => {
                path.is_empty() || internal::PAYLOAD_FIELDS.contains(&path)
            }
            "payload" => true,
            "data" => definition.handler().is_some(),
            "inputs" => definition.inputs.contains_key(path),
            _ => false,
        };
        if !valid || field.split('.').any(|key| key.trim().is_empty()) {
            return Err(format!("Unknown Hook placeholder: {field}"));
        }
        if root == "inputs" {
            prompt.slots.push((prompt.text.len(), path.to_owned()));
        } else if let Some(inputs) = inputs {
            let (mut value, path) = match (root, path) {
                ("payload", path) => (&inputs["event"]["payload"], path),
                ("hook", "dir") => (&inputs["hook"], "directory"),
                _ => (
                    inputs
                        .get(root)
                        .ok_or_else(|| format!("Missing Hook field: {field}"))?,
                    path,
                ),
            };
            if !path.is_empty() {
                for key in path.split('.') {
                    // Interpret a numeric segment as an index only on arrays.
                    // Object keys such as "0" retain their literal meaning.
                    value = match value {
                        Value::Array(items) if key.bytes().all(|b| b.is_ascii_digit()) => {
                            key.parse::<usize>().ok().and_then(|i| items.get(i))
                        }
                        _ => value.get(key),
                    }
                    .ok_or_else(|| format!("Missing Hook field: {field}"))?;
                }
            }
            append_value(&mut prompt.text, value)?;
        }
    }
    append(&mut prompt.text, rest)?;
    Ok(prompt)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn ambient_prompt_indexes_arrays_without_changing_numeric_object_keys() {
        let manifest =
            br#"{"on":"job","handler":"check.js","prompt":"{{payload.items.0.1}}:{{data.0.0}}"}"#;
        let definition = super::super::compact::parse(manifest, None).unwrap();
        let inputs = json!({
            "event":{"payload":{"items":[[0, "{{hook.name}}"]]}},
            "data":[{"0":"zero"}],
        });
        let render =
            |s: &str| prepare(s, &definition, Some(&inputs))?.finish(|_| unreachable!());
        assert_eq!(
            render(definition.dynamic_prompt.as_deref().unwrap()).unwrap(),
            "{{hook.name}}:zero"
        );
        for index in ["1", "-1", "+0", "99999999999999999999999999999999"] {
            assert!(render(&format!("{{{{payload.items.{index}}}}}")).is_err());
        }
    }

    #[test]
    fn prompt_uses_handler_data_and_never_expands_inserted_text() {
        let definition = super::super::test_definition(json!({
            "on":"build", "handler":"check.js", "prompt":"{{data.summary}}"
        }));
        let inputs = json!({"data":{"summary":"{{hook.id}}"}});
        let task = prepare("{{data.summary}}", &definition, Some(&inputs)).unwrap();
        assert_eq!(task.finish(|_| unreachable!()).unwrap(), "{{hook.id}}");
        for template in ["{{script.stdout}}", "{{condition.summary}}"] {
            assert!(prepare(template, &definition, None).is_err());
        }
        let big = json!({"data":{"summary":"x".repeat(LIMIT + 1)}});
        assert!(prepare("{{data.summary}}", &definition, Some(&big)).is_err());
    }
}
