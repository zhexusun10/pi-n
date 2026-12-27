//! User-authored sources for a single wake. Event text never selects a file,
//! executable or arguments. Programs receive the event as data on stdin.
use super::{output, trigger_script};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs,
    path::Path,
    time::{Duration, Instant},
};

pub(super) type Inputs = BTreeMap<String, Input>;

#[derive(Clone, Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub(super) enum Input {
    File {
        file: String,
    },
    Command {
        program: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        args: Vec<String>,
    },
}

pub(super) fn validate(inputs: &Inputs) -> Result<(), String> {
    for (name, source) in inputs {
        if name.is_empty()
            || !name
                .chars()
                .all(|c| c.is_alphanumeric() || matches!(c, '_' | '-'))
        {
            return Err(format!("Invalid Hook input name: {name}"));
        }
        source.validate(&format!("inputs.{name}"))?;
    }
    Ok(())
}

impl Input {
    pub(super) fn validate(&self, label: &str) -> Result<(), String> {
        let location = match self {
            Self::File { file } => file,
            Self::Command { program, .. } => program,
        };
        if location.trim().is_empty() || location.contains('\0') {
            return Err(format!("Missing file or program for {label}"));
        }
        if matches!(self, Self::Command { args, .. } if args.iter().any(|s| s.contains('\0'))) {
            return Err(format!("Invalid argument for {label}"));
        }
        Ok(())
    }

    fn read(
        &self,
        context: &trigger_script::Context<'_>,
        timeout: Duration,
    ) -> Result<String, String> {
        match self {
            Self::File { file } => read_file(context, file),
            Self::Command { program, args } => context.output(program, args, timeout),
        }
    }
}

fn read_file(
    context: &trigger_script::Context<'_>,
    file: &str,
) -> Result<String, String> {
    let path = Path::new(context.project).join(file);
    if !path.is_file() {
        return Err("Expected a regular file".into());
    }
    let reader = fs::File::open(path).map_err(|e| e.to_string())?;
    output::capture(reader, context.directory, output::Kind::Text).map(|r| r.0)
}

/// Bound the combined command time, not just each individual process.
pub(super) fn resolver<'a>(
    sources: &'a Inputs,
    context: &'a trigger_script::Context<'a>,
) -> impl FnMut(&str) -> Result<String, String> + 'a {
    let deadline = Instant::now() + Duration::from_secs(120);
    move |name| {
        let input = sources
            .get(name)
            .ok_or_else(|| format!("Unknown inputs.{name}"))?;
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .ok_or("Hook input deadline exceeded")?;
        input
            .read(context, remaining)
            .map_err(|error| format!("inputs.{name}: {error}"))
    }
}

#[cfg(test)]
mod tests {
    use super::super::{test_definition, HookEvent};
    use super::*;
    use serde_json::json;

    #[test]
    fn ambient_input_files_and_programs_are_lazy_literal_and_per_event() {
        let tmp = tempfile::tempdir().unwrap();
        let project = tmp.path().join("项目 A");
        fs::create_dir(&project).unwrap();
        let absolute = tmp.path().join("report.txt");
        let definition = test_definition(json!({
            "name":"Review", "on":"ready", "prompt":{
            "inputs":{
                "guide":{"file":"review rules.txt"}, "report":{"file":absolute},
                "readout":{"program":"node","args":["-e", "const fs=require('fs'); const e=JSON.parse(fs.readFileSync(0,'utf8')); fs.appendFileSync('calls',e.id); process.stdout.write(e.payload.branch + ' {{inputs.guide}}')"]},
                "unused":{"file":"does not exist"}
            },
            "text":"{{inputs.guide}}|{{inputs.readout}}|{{inputs.report}}|{{inputs.readout}}|{{event.id}}"
        }}));
        definition.validate().unwrap(); // Files may not exist until delivery.
        let event: HookEvent = serde_json::from_value(
            json!({"id":"a", "type":"ready", "payload":{"branch":"{{inputs.unused}}"}}),
        )
        .unwrap();
        let encoded = json!(event).to_string();
        let context = trigger_script::Context {
            project: project.to_str().unwrap(),
            directory: tmp.path(),
            event: &encoded,
            source_log: None,
        };
        fs::write(&absolute, "{{script.stdout}}").unwrap();
        for (guide, calls) in [("first", "a"), ("second", "aa")] {
            let task = definition
                .prepare_wake("id", tmp.path(), &event, None)
                .unwrap()
                .unwrap();
            fs::write(project.join("review rules.txt"), guide).unwrap();
            let rendered = task
                .finish(resolver(&definition.inputs, &context))
                .unwrap();
            let cmd = "{{inputs.unused}} {{inputs.guide}}";
            assert_eq!(
                rendered,
                format!("{guide}|{cmd}|{{{{script.stdout}}}}|{cmd}|a")
            );
            assert_eq!(fs::read_to_string(project.join("calls")).unwrap(), calls);
        }
    }

    #[test]
    fn ambient_input_source_log_is_process_context_not_event_data() {
        let tmp = tempfile::tempdir().unwrap();
        let project = tmp.path().to_str().unwrap();
        let file = tmp.path().join("source.jsonl");
        let first = "报告\n";
        fs::write(&file, format!("{first}later\n")).unwrap();
        let source = (file, first.len() as u64);
        let command = r#"const fs=require('node:fs');
const p=process.env.PI_N_SOURCE_LOG;
process.stdout.write(p ? fs.readFileSync(p).subarray(0,Number(process.env.PI_N_SOURCE_LOG_BYTES)) : 'no source');"#;
        fs::write(tmp.path().join("extract.cjs"), command).unwrap();
        let local = trigger_script::Context {
            project,
            directory: tmp.path(),
            event: r#"{"id":"local","type":"conversation.turn.ended","payload":{}}"#,
            source_log: Some(&source),
        };
        assert_eq!(local.script_output("extract.cjs").unwrap(), first);
        let args = ["-e".to_owned(), command.to_owned()];
        assert_eq!(
            local.output("node", &args, Duration::from_secs(5)).unwrap(),
            first
        );
        let external = trigger_script::Context {
            event: r#"{"id":"untrusted","type":"ready","payload":{"logPath":"arbitrary"}}"#,
            source_log: None,
            ..local
        };
        assert_eq!(
            external
                .output("node", &args, Duration::from_secs(5))
                .unwrap(),
            "no source"
        );
    }

    #[test]
    fn ambient_input_fails_closed_on_invalid_sources_and_spools_large_text() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let context = trigger_script::Context {
            project: dir.to_str().unwrap(),
            directory: dir,
            event: "{}",
            source_log: None,
        };
        let inputs: Inputs = serde_json::from_value(json!({
            "file":{"file":"text"},
            "bad":{"program":"node","args":["-e","process.stdout.write('partial');process.exitCode=3"]},
            "large":{"program":"node","args":["-e","process.stdout.write('z'.repeat(33000))"]}
        })).unwrap();
        assert!(serde_json::from_value::<Input>(json!({"file":"a","program":"node"})).is_err());
        let manifest = json!({"name":"Input","on":"test","prompt":{"inputs":inputs,"text":"{{inputs.unknown}}"}});
        assert!(super::super::compact::parse(manifest.to_string().as_bytes(), None).is_err());
        let mut resolve = resolver(&inputs, &context);
        assert!(resolve("file").is_err());
        fs::write(dir.join("text"), [0xff]).unwrap();
        assert!(resolve("file").is_err());
        fs::write(dir.join("text"), vec![b'a'; 130 * 1024]).unwrap();
        assert!(resolve("file")
            .unwrap()
            .contains("full output (133120 bytes)"));
        assert!(resolve("bad").is_err());
        assert!(resolve("large")
            .unwrap()
            .contains("full output (33000 bytes)"));
    }
}
