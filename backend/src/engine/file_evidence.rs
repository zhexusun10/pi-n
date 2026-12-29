use super::host::BackgroundJobs;
use crate::file_changes::operations::{operation_failed, ToolEvidence, FIELD, INCOMPLETE};
use serde_json::{json, Value};
use std::{path::PathBuf, sync::mpsc::Sender};

use crate::execution_contract::{FileObservation, FILE_EVIDENCE as TITLE};

pub(super) struct EvidenceBridge {
    root: PathBuf,
    evidence: ToolEvidence,
}

impl EvidenceBridge {
    pub(super) fn new(root: PathBuf) -> Self {
        Self {
            root,
            evidence: ToolEvidence::default(),
        }
    }

    pub(super) fn insert_result(&mut self, event: &mut Value) {
        if event["type"] != "tool_execution_end" {
            return;
        }
        if let Some(id) = event["toolCallId"].as_str() {
            // Failed Bash calls can still have completed earlier commands in
            // the same invocation. Failed write/edit calls stay uncommitted.
            if matches!(event["toolName"].as_str(), Some("write" | "edit")) && operation_failed(event) {
                self.evidence.discard(id);
            } else {
                let complete = self.evidence.take_complete(id);
                let observations = self.evidence.take(id);
                if !complete
                    && matches!(event["toolName"].as_str(), Some("bash" | "write" | "edit"))
                {
                    event[INCOMPLETE] = true.into();
                }
                if let Some(observations) = observations {
                    event[FIELD] = observations;
                }
            }
        }
    }

    pub(super) fn promote_background(&mut self, id: &str) {
        self.evidence.promote_background(id);
    }

    pub(super) fn finish_background(&mut self, id: &str) {
        self.evidence.finish(&self.root, id);
    }

    fn sample(&mut self, message: &str, background: &BackgroundJobs) -> Option<bool> {
        match FileObservation::decode(message)? {
            FileObservation::Begin(start) => {
                return Some(self.evidence.begin(&self.root, &start.id, &start.tool, &start.args));
            }
            // A third-party tool_result hook can replace receipt metadata.
            // Only the owner of a deferred command may settle its evidence.
            FileObservation::Finish(target) | FileObservation::Discard(target) if background.owns(&target.id) => {}
            FileObservation::Finish(target) => self.evidence.finish(&self.root, &target.id),
            FileObservation::Discard(target) => self.evidence.discard(&target.id),
        }
        Some(true)
    }
}

pub(super) fn handle_request(
    evidence: Option<&mut EvidenceBridge>,
    background: &BackgroundJobs,
    event: &Value,
    sender: Option<&Sender<String>>,
) -> bool {
    if event["type"] != "extension_ui_request"
        || event["method"] != "confirm"
        || event["title"] != TITLE
    {
        return false;
    }
    let observed = evidence
        .zip(event["message"].as_str())
        .and_then(|(bridge, message)| bridge.sample(message, background))
        .unwrap_or(false);
    if let (Some(sender), Some(id)) = (sender, event["id"].as_str()) {
        let _ = sender.send(
            json!({ "type":"extension_ui_response", "id":id, "confirmed":observed }).to_string(),
        );
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Actor;
    use crate::file_changes::{
        file_diff::{compute_transcript_file_diff, DiffLineKind},
        parse_jsonl_file_changes,
    };
    use std::{fs, sync::mpsc};

    #[test]
    fn background_bash_measures_late_writes_on_exit_failure_and_stop() {
        for (status, exit, early) in [
            ("completed", Some(0), false),
            ("failed", Some(7), false),
            ("cancelled", None, false),
            ("timed_out", None, false),
            ("completed", Some(0), true),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().to_str().unwrap();
            let mut bridge = EvidenceBridge::new(dir.path().to_owned());
            let mut jobs = BackgroundJobs::default();
            jobs.update(&json!({"pending":1, "jobId":"job", "toolName":"bash", "toolCallId":"call"}));
            let args = json!({"command":"sleep 1; echo OK > late.txt", "background":true});
            bridge.evidence.begin(dir.path(), "call", "bash", &args);
            let start = json!({"type":"tool_execution_start","toolName":"bash","toolCallId":"call","args":args});
            let details = json!({"jobId":"job", "backgroundStatus":"launched"});
            let receipt = json!({"type":"tool_execution_end","toolName":"bash","toolCallId":"call",
                "result":{"details":details}});
            let echo = json!({"type":"message_end","message":{"role":"toolResult","toolName":"bash",
                "toolCallId":"call","details":details}});
            let mut done = json!({"type":"tool_execution_end","toolName":"bash","toolCallId":"call",
                "isError":status != "completed", "durationMs":1050,
                "result":{"details":{"bashStatus":status,"exitCode":exit}}});
            let mut log = format!("{start}\n");
            if !early {
                assert!(jobs.is_intermediate(&receipt));
                // A branch contains the launch even when the live log hides it.
                log.push_str(&format!("{receipt}\n{echo}\n"));
            }
            fs::write(dir.path().join("late.txt"), "OK\n").unwrap();
            assert!(jobs.finish("call", "job", "bash"));
            bridge.finish_background("call");
            bridge.insert_result(&mut done);
            log.push_str(&format!("{done}\n"));
            if early {
                assert!(jobs.is_intermediate(&receipt));
                assert!(jobs.is_intermediate(&echo));
                log.push_str(&format!("{echo}\n"));
            }
            fs::write(dir.path().join("late.txt"), "unrelated later edit\n").unwrap();
            let summary = parse_jsonl_file_changes(&log, Some(&Actor::Task("task".into())), "exec", root, root, false);
            assert_eq!((summary.total_files, summary.total_additions), (1, 1), "{log}");
            let diff = compute_transcript_file_diff(&log, "late.txt", root, root, false, 100).unwrap();
            assert!(diff.lines.iter().any(|line| line.kind == DiffLineKind::Added && line.text == "OK"));
        }
    }

    #[test]
    fn only_simple_read_only_bash_can_skip_the_finish_request() {
        let dir = tempfile::tempdir().unwrap();
        let mut bridge = EvidenceBridge::new(dir.path().to_owned());
        for (command, needs_finish) in [
            ("ls *.rs", false),
            ("pwd", false),
            ("echo hi > output", true),
            ("echo hi 2>error", true),
            ("echo $(touch file)", true),
            ("cat notes | tee copy", true),
            ("sh generate.sh", true),
        ] {
            let begin = json!({"phase":"begin","id":"call","tool":"bash",
                "args":{"command":command}});
            assert_eq!(bridge.sample(&begin.to_string(), &Default::default()), Some(needs_finish), "{command}");
            if needs_finish {
                bridge.evidence.finish(dir.path(), "call");
            }
            let mut end = json!({"type":"tool_execution_end","toolName":"bash","toolCallId":"call"});
            bridge.insert_result(&mut end);
            if !needs_finish {
                assert!(end.get(INCOMPLETE).is_none());
                assert!(end.get(FIELD).is_none());
            }
        }
    }

    #[test]
    fn background_bash_keeps_late_writes_and_marks_overlapping_paths_ambiguous() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let mut bridge = EvidenceBridge::new(root.to_owned());
        let args = json!({"command":"sleep 1; echo late >> notes.txt; echo other >> shared.txt","background":true});
        bridge.evidence.begin(root, "job", "bash", &args);
        bridge.evidence.begin(root, "fg", "write", &json!({"path":"shared.txt"}));
        fs::write(root.join("shared.txt"), "concurrent\n").unwrap();
        bridge.evidence.finish(root, "fg");
        fs::write(root.join("notes.txt"), "late\n").unwrap();
        bridge.finish_background("job");
        let mut end = json!({"type":"tool_execution_end","toolName":"bash","toolCallId":"job","isError":true});
        bridge.insert_result(&mut end);
        assert_eq!(end[FIELD]["notes.txt"]["item"]["additions"], 1);
        assert_eq!(end[FIELD].get("shared.txt"), Some(&Value::Null));
        let log = format!("{}\n{}", json!({"type":"tool_execution_start","toolCallId":"job",
            "toolName":"bash","args":args}), end);
        let rows = parse_jsonl_file_changes(&log, Some(&Actor::Task("task".into())), "exec", root.to_str().unwrap(), root.to_str().unwrap(), false);
        assert!(rows.files.iter().all(|item| item.path != "shared.txt"));
        assert_eq!(end[INCOMPLETE], true);
    }

    #[test]
    fn background_codemode_receipts_do_not_hide_interrupted_script_coverage() {
        let log = concat!(
            r#"{"type":"tool_execution_end","toolName":"codemode","toolCallId":"script","result":{"details":{"backgroundStatus":"launched"}}}"#, "\n",
            r#"{"type":"message_end","message":{"role":"toolResult","toolName":"codemode","toolCallId":"script","details":{"backgroundStatus":"launched"}}}"#, "\n",
            r#"{"type":"tool_execution_end","toolName":"write","toolCallId":"script/1","parentToolCallId":"script","args":{"path":"notes","content":"ok"}}"#, "\n",
            r#"{"type":"tool_execution_end","toolName":"codemode","toolCallId":"script","isError":true,"piNFileCoverageIncomplete":true}"#,
        );
        let summary = parse_jsonl_file_changes(log, Some(&Actor::Task("task".into())), "exec", "/repo", "/repo", false);
        assert_eq!(summary.total_files, 1);
        assert!(summary.incomplete);
    }

    #[test]
    fn background_codemode_children_yield_slots_but_settle_independently() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for (tool, background) in [("bash", false), ("write", false), ("edit", true)] {
            let mut bridge = EvidenceBridge::new(root.to_owned());
            let mut jobs = BackgroundJobs::default();
            for i in 1..=8 {
                let path = format!("{tool}-{i}");
                let args = if tool == "bash" {
                    json!({"command":format!("echo child > {path}"),"background":background})
                } else {
                    json!({"path":path,"background":background})
                };
                let begin = json!({"phase":"begin","id":format!("script/{i}"),"tool":tool,"args":args});
                assert_eq!(bridge.sample(&begin.to_string(), &jobs), Some(true));
            }
            let event = json!({"pending":1,"jobId":"job","toolName":"codemode","toolCallId":"script"});
            let (id, _) = jobs.update(&event).unwrap();
            if !background {
                bridge.promote_background(id);
            }
            let path = format!("{tool}-foreground");
            bridge.evidence.begin(root, "fg", "write", &json!({"path":path}));
            fs::write(root.join(&path), "foreground\n").unwrap();
            bridge.evidence.finish(root, "fg");
            let mut end = json!({"type":"tool_execution_end","toolName":"write","toolCallId":"fg"});
            bridge.insert_result(&mut end);
            assert_eq!(end[FIELD][&path]["item"]["additions"], 1);

            // Only the outer script has a deferred result. Even a child
            // whose sample slot was reused still sends its own finish.
            for i in [1, 2] {
                let id = format!("script/{i}");
                let path = format!("{tool}-{i}");
                fs::write(root.join(&path), "child\n").unwrap();
                let finish = json!({"phase":"finish","id":id});
                assert_eq!(bridge.sample(&finish.to_string(), &jobs), Some(true));
                let mut end = json!({"type":"tool_execution_end","toolName":tool,
                    "toolCallId":id,"parentToolCallId":"script"});
                assert!(!jobs.is_intermediate(&end));
                bridge.insert_result(&mut end);
                assert_eq!(end[INCOMPLETE] == true, i == 1);
                assert_eq!(end[FIELD].get(&path).is_some(), i == 2);
            }
        }
    }

    #[test]
    fn promoted_background_bash_yields_its_sample_slot_to_foreground_writes() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let mut bridge = EvidenceBridge::new(root.to_owned());
        for i in 0..8 {
            let args = json!({"command":format!("echo delayed > job-{i}")});
            bridge.evidence.begin(root, &i.to_string(), "bash", &args);
        }
        bridge.promote_background("3");
        bridge.evidence.begin(root, "fg", "write", &json!({"path":"notes.txt"}));
        fs::write(root.join("notes.txt"), "change\n").unwrap();
        bridge.evidence.finish(root, "fg");
        let mut end = json!({"type":"tool_execution_end","toolName":"write","toolCallId":"fg"});
        bridge.insert_result(&mut end);
        assert_eq!(end[FIELD]["notes.txt"]["item"]["additions"], 1);

        bridge.finish_background("3");
        let mut done = json!({"type":"tool_execution_end","toolName":"bash","toolCallId":"3"});
        bridge.insert_result(&mut done);
        assert_eq!(done[INCOMPLETE], true);
        assert!(done.get(FIELD).is_none());
    }

    #[test]
    fn background_bash_samples_leave_room_for_foreground_writes() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let mut bridge = EvidenceBridge::new(root.to_owned());
        for i in 0..12 {
            let args = json!({"command":format!("echo late > job-{i}"),"background":true});
            bridge.evidence.begin(root, &i.to_string(), "bash", &args);
        }
        for path in ["notes.txt", "job-11"] {
            bridge.evidence.begin(root, "fg", "write", &json!({"path":path}));
            fs::write(root.join(path), "change\n").unwrap();
            bridge.evidence.finish(root, "fg");
            let mut end = json!({"type":"tool_execution_end","toolName":"write","toolCallId":"fg"});
            bridge.insert_result(&mut end);
            let observation = end[FIELD].get(path).expect("sample or explicit overlap");
            assert_eq!(observation.is_object(), path == "notes.txt");
            assert_eq!(end[INCOMPLETE] == true, path != "notes.txt");
        }
    }

    #[test]
    fn tool_file_evidence_drives_summary_and_diff_with_delayed_tool_events() {
        let root = tempfile::tempdir().unwrap();
        let root_path = root.path();
        let mut bridge = EvidenceBridge::new(root_path.to_owned());
        let (sender, receiver) = mpsc::channel();
        let mut transcript = String::new();
        let file = root_path.join("notes.txt");
        fs::write(&file, "user edit made after run start\n").unwrap();

        for (id, contents) in [
            ("noop", None),
            ("first", Some("user edit made after run start\nfirst\n")),
            (
                "second",
                Some("user edit made after run start\nfirst\nsecond\n"),
            ),
        ] {
            let args = json!({ "command": "sed -i s/nomatch/replace/ notes.txt" });
            for phase in ["begin", "finish"] {
                if phase == "finish" {
                    if let Some(contents) = contents {
                        fs::write(&file, contents).unwrap();
                    }
                }
                let message = if phase == "begin" {
                    json!({"phase":phase, "id":id, "tool":"bash", "args":args})
                } else {
                    json!({"phase":phase, "id":id})
                };
                let request = json!({ "type":"extension_ui_request", "method":"confirm", "title":TITLE, "id":"transport",
                    "message":message.to_string() });
                assert!(handle_request(Some(&mut bridge), &Default::default(), &request, Some(&sender)));
                let reply: Value = serde_json::from_str(&receiver.recv().unwrap()).unwrap();
                assert_eq!(reply["confirmed"], true);
            }
            let start = json!({"type":"tool_execution_start", "toolCallId":id, "toolName":"bash", "args":args});
            let mut end = json!({"type":"tool_execution_end", "toolCallId":id, "toolName":"bash", "isError": id == "second"});
            bridge.insert_result(&mut end);
            use std::fmt::Write;
            writeln!(transcript, "{start}\n{end}").unwrap();
        }
        fs::write(&file, "later user edit\n").unwrap();
        let root = root_path.to_str().unwrap();
        let summary = parse_jsonl_file_changes(&transcript, Some(&Actor::Task("task".into())), "exec", root, root, false);
        assert_eq!(
            (
                summary.total_files,
                summary.total_additions,
                summary.total_deletions
            ),
            (1, 2, 0)
        );
        let diff =
            compute_transcript_file_diff(&transcript, "notes.txt", root, root, false, 100).unwrap();
        let added: Vec<_> = diff
            .lines
            .iter()
            .filter(|line| line.kind == DiffLineKind::Added)
            .map(|line| line.text.as_str())
            .collect();
        assert_eq!(added, ["first", "second"]);
    }

    #[test]
    fn direct_net_replays_only_the_final_observed_change() {
        use std::fmt::Write;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        let file = dir.path().join("notes.txt");
        let base: String = (1..=1000).map(|n| format!("line {n}\n")).collect();
        fs::write(&file, &base).unwrap();
        let sparse = base
            .replace("line 1\n", "first\n")
            .replace("line 1000\n", "last\n");
        let final_edit = base.replace("line 1000\n", "last\n");
        let mut bridge = EvidenceBridge::new(dir.path().to_owned());
        let mut log = String::new();
        for (id, text, expected) in [
            ("one", sparse.as_str(), 2),
            ("two", final_edit.as_str(), 1),
            ("undo", &base, 0),
        ] {
            let args = json!({"path":"notes.txt"});
            bridge.evidence.begin(dir.path(), id, "write", &args);
            fs::write(&file, text).unwrap();
            bridge.evidence.finish(dir.path(), id);
            let mut end = json!({"type":"tool_execution_end","toolName":"write","toolCallId":id});
            bridge.insert_result(&mut end);
            writeln!(log, "{end}").unwrap();
            let rows = parse_jsonl_file_changes(&log, Some(&Actor::Task("node".into())), "exec", root, root, false);
            assert!(!rows.incomplete);
            assert_eq!(
                (rows.total_files, rows.total_additions),
                (usize::from(expected != 0), expected)
            );
            let diff = compute_transcript_file_diff(&log, "notes.txt", root, root, false, 1500);
            assert_eq!(diff.is_some(), expected != 0);
            if let Some(diff) = diff {
                let count = |kind| diff.lines.iter().filter(|line| line.kind == kind).count();
                assert_eq!(count(DiffLineKind::Added), expected);
                assert_eq!(count(DiffLineKind::Removed), expected);
                assert_eq!(count(DiffLineKind::Removed), rows.total_deletions);
            }
        }
    }

    #[test]
    fn direct_net_removes_temporary_file_and_marks_opaque_script_coverage() {
        use std::fmt::Write;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        let file = dir.path().join("notes.txt");
        let mut bridge = EvidenceBridge::new(dir.path().to_owned());
        let mut log = String::new();
        for (id, tool, args) in [
            ("create", "write", json!({"path":"notes.txt"})),
            ("remove", "bash", json!({"command":"rm notes.txt"})),
            ("script", "bash", json!({"command":"sh generate.sh"})),
        ] {
            bridge.evidence.begin(dir.path(), id, tool, &args);
            match id {
                "create" => fs::write(&file, "temporary").unwrap(),
                "remove" => fs::remove_file(&file).unwrap(),
                _ => fs::write(dir.path().join("generated.txt"), "generated").unwrap(),
            }
            bridge.evidence.finish(dir.path(), id);
            let mut end = json!({"type":"tool_execution_end","toolName":tool,"toolCallId":id});
            bridge.insert_result(&mut end);
            writeln!(log, "{end}").unwrap();
            let rows = parse_jsonl_file_changes(&log, Some(&Actor::Task("node".into())), "exec", root, root, false);
            assert_eq!(rows.incomplete, id == "script");
            assert_eq!(rows.total_files, usize::from(id == "create"));
        }
        assert!(compute_transcript_file_diff(&log, "notes.txt", root, root, false, 100).is_none());
    }

    #[test]
    fn direct_bash_reports_unsampled_write_operands_but_not_read_globs() {
        let dir = tempfile::tempdir().unwrap();
        let mut bridge = EvidenceBridge::new(dir.path().to_owned());
        let root = dir.path().to_str().unwrap();
        for (command, partial) in [
            ("ls *.log", false), ("echo '*' > named.txt", false),
            ("rm named.txt *.log", true), ("black .", true), ("black . > report.txt", true),
        ] {
            let args = json!({"command":command});
            bridge.evidence.begin(dir.path(), "call", "bash", &args);
            if command.starts_with("echo") {
                fs::write(dir.path().join("named.txt"), "*\n").unwrap();
            } else if command.starts_with("rm") {
                fs::remove_file(dir.path().join("named.txt")).unwrap();
            }
            bridge.evidence.finish(dir.path(), "call");
            let mut end = json!({"type":"tool_execution_end", "toolName":"bash", "toolCallId":"call"});
            bridge.insert_result(&mut end);
            let rows = parse_jsonl_file_changes(&end.to_string(), Some(&Actor::Task("node".into())), "exec", root, root, false);
            assert_eq!(rows.incomplete, partial, "{command}");
            if command.starts_with("rm") {
                assert_eq!(rows.files.len(), 1);
                assert_eq!((&*rows.files[0].path, &*rows.files[0].status), ("named.txt", "deleted"));
            }
        }
    }

    #[test]
    fn direct_rm_records_scoped_deletions_and_replays_their_diff() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir(root.join("generated")).unwrap();
        for path in ["generated/old.txt", "old.log", "keep.log", "notes.txt"] {
            fs::write(root.join(path), "before\n").unwrap();
        }
        let root_text = root.to_str().unwrap();
        let args = json!({"command":"rm -r generated *.log"});
        let mut bridge = EvidenceBridge::new(root.to_owned());
        bridge.evidence.begin(root, "call", "bash", &args);
        fs::remove_dir_all(root.join("generated")).unwrap();
        fs::remove_file(root.join("old.log")).unwrap();
        for path in ["keep.log", "notes.txt"] {
            fs::write(root.join(path), "concurrent edit\n").unwrap();
        }
        bridge.evidence.finish(root, "call");
        let start = json!({"type":"tool_execution_start", "toolName":"bash", "toolCallId":"call", "args":args});
        let mut end = json!({"type":"tool_execution_end", "toolName":"bash", "toolCallId":"call"});
        bridge.insert_result(&mut end);
        let log = format!("{start}\n{end}\n");
        let rows = parse_jsonl_file_changes(&log, Some(&Actor::Task("node".into())), "exec", root_text, root_text, false);
        let files: Vec<_> = rows.files.iter().map(|item| (item.path.as_str(), item.status.as_str())).collect();
        assert_eq!(files, [("generated/old.txt", "deleted"), ("old.log", "deleted")]);
        assert!(rows.incomplete);
        let diff = compute_transcript_file_diff(&log, "old.log", root_text, root_text, false, 100).unwrap();
        assert!(diff.lines.iter().any(|line| line.kind == DiffLineKind::Removed && line.text == "before"));
    }

    #[test]
    fn direct_rm_measures_globs_at_the_workspace_root() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("project");
        fs::create_dir(&root).unwrap();
        let work = root.to_str().unwrap();
        let absolute = if cfg!(windows) { work.replace('\\', "/") } else { work.to_owned() };
        let mut scopes = vec!["*.log".to_owned(), "../project/*.log".to_owned()];
        // The absolute form is a single unquoted shell operand.
        if !absolute.contains([' ', '\t', '\n', '\\', '\'', '"', '$', '`', ';', '&', '|', '(', ')', '*', '?', '[', ']', '{', '}']) {
            scopes.push(format!("{absolute}/*.log"));
        }
        for scope in scopes {
            let mut evidence = ToolEvidence::default();
            let path = root.join("old.log");
            fs::write(&path, "before\n").unwrap();
            evidence.begin(&root, "rm", "bash", &json!({"command": format!("rm {scope}")}));
            fs::remove_file(&path).unwrap();
            evidence.finish(&root, "rm");
            let mut end = json!({"type":"tool_execution_end", "toolName":"bash", "toolCallId":"rm"});
            end[FIELD] = evidence.take("rm").unwrap_or_default();
            let summary = parse_jsonl_file_changes(&end.to_string(), Some(&Actor::Task("node".into())), "exec", work, work, false);
            let files: Vec<_> = summary.files.iter().map(|item| (item.path.as_str(), item.status.as_str())).collect();
            assert_eq!(files, [("old.log", "deleted")], "{scope}");
        }
    }

    #[test]
    fn direct_rm_discards_expanded_samples_for_quoted_globs_and_overlapping_tools() {
        for command in ["rm '*.log'", "rm *.log"] {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path();
            fs::write(root.join("outside-rm.log"), "before\n").unwrap();
            let mut bridge = EvidenceBridge::new(root.to_owned());
            bridge.evidence.begin(root, "rm", "bash", &json!({"command":command}));
            if command == "rm *.log" {
                bridge.evidence.begin(root, "other", "bash", &json!({"command":"sh cleanup.sh"}));
            }
            fs::remove_file(root.join("outside-rm.log")).unwrap();
            bridge.evidence.finish(root, "rm");
            let mut end = json!({"type":"tool_execution_end", "toolName":"bash", "toolCallId":"rm"});
            bridge.insert_result(&mut end);
            assert!(end[FIELD].get("outside-rm.log").is_none(), "{command}");
            assert_eq!(end[INCOMPLETE], true, "{command}");
        }
    }

    #[test]
    fn direct_bash_measures_only_the_changed_cd_branch() {
        for (command, expected) in [
            ("cd preferred || cd fallback; printf ok > note.txt", "preferred/note.txt"),
            ("cd missing ||\ncd fallback; printf ok > note.txt", "fallback/note.txt"),
        ] {
            let dir = tempfile::tempdir().unwrap();
            for directory in ["preferred", "fallback"] {
                fs::create_dir(dir.path().join(directory)).unwrap();
            }
            let mut bridge = EvidenceBridge::new(dir.path().to_owned());
            bridge.evidence.begin(dir.path(), "call", "bash", &json!({"command": command}));
            fs::write(dir.path().join(expected), "ok").unwrap();
            bridge.evidence.finish(dir.path(), "call");
            let mut end = json!({"type":"tool_execution_end", "toolName":"bash", "toolCallId":"call"});
            bridge.insert_result(&mut end);
            let root = dir.path().to_str().unwrap();
            let rows = parse_jsonl_file_changes(&end.to_string(), Some(&Actor::Task("node".into())), "exec", root, root, false);
            let paths: Vec<_> = rows.files.iter().map(|item| item.path.as_str()).collect();
            assert_eq!(paths, [expected], "{command}");
            assert!(rows.incomplete);
        }
    }

    #[test]
    fn direct_bash_measures_shell_redirections_and_escaped_operands() {
        let dir = tempfile::tempdir().unwrap();
        for (command, expected) in [
            ("true>report.txt", &["report.txt"][..]),
            ("true>report\u{a0}final.txt", &["report\u{a0}final.txt"]),
            ("printf 'ready'>report.txt", &["report.txt"]),
            ("printf '>' 2>error.txt >output.txt", &["error.txt", "output.txt"]),
            (r"tee file\ name.txt", &["file name.txt"]),
            ("tee 'a;b.txt' # untouched.txt", &["a;b.txt"]),
            ("cp source.txt copied.txt >log.txt", &["copied.txt", "log.txt"]),
            ("mv source.txt moved.txt >move.log", &["move.log", "moved.txt"]),
            ("printf '%s' '>untouched.txt'", &[]),
        ] {
            let mut bridge = EvidenceBridge::new(dir.path().to_owned());
            fs::write(dir.path().join("source.txt"), "one line\n").unwrap();
            bridge.evidence.begin(dir.path(), "call", "bash", &json!({"command":command}));
            for path in expected.iter().copied().chain(["untouched.txt"]) {
                let contents = if command.starts_with("true") { "" } else { command };
                fs::write(dir.path().join(path), contents).unwrap();
            }
            if command.starts_with("mv") {
                fs::remove_file(dir.path().join("source.txt")).unwrap();
            }
            bridge.evidence.finish(dir.path(), "call");
            let mut end = json!({"type":"tool_execution_end", "toolName":"bash", "toolCallId":"call"});
            bridge.insert_result(&mut end);
            let root = dir.path().to_str().unwrap();
            let summary = parse_jsonl_file_changes(&end.to_string(), Some(&Actor::Task("node".into())), "exec", root, root, false);
            let paths: Vec<_> = summary.files.iter().map(|file| file.path.as_str()).collect();
            assert_eq!(paths, expected, "{command}");
            if !command.contains(';') {
                assert!(!summary.incomplete, "{command}");
            }
            if command.starts_with("mv") {
                assert_eq!(summary.files[1].old_path.as_deref(), Some("source.txt"));
            }
        }
    }

    #[cfg(windows)]
    #[test]
    fn direct_bash_measures_git_bash_drive_operands_and_cd() {
        let dir = tempfile::tempdir().unwrap();
        let root = crate::native::host_path(dir.path());
        let slash = root.to_str().unwrap().replace('\\', "/");
        let Some((drive, tail)) = slash.split_once(":/") else { return }; // UNC TEMP has no drive alias
        let drive = drive.to_ascii_lowercase();
        for command in [
            format!("tee '{slash}/file name'"),
            format!("tee '/{drive}/{tail}/file name'"),
            format!("tee '/cygdrive/{drive}/{tail}/file name'"),
            format!("cd /{drive} && tee '{tail}/file name'"),
        ] {
            let mut bridge = EvidenceBridge::new(root.clone());
            let file = root.join("file name");
            fs::write(&file, "old\n").unwrap();
            bridge.evidence.begin(&root, "write", "bash", &json!({"command":command}));
            fs::write(&file, "new\n").unwrap();
            bridge.evidence.finish(&root, "write");
            let mut end = json!({"type":"tool_execution_end", "toolName":"bash", "toolCallId":"write"});
            bridge.insert_result(&mut end);
            let row = &end[FIELD]["file name"]["item"];
            assert_eq!((&row["additions"], &row["deletions"]), (&json!(1), &json!(1)), "{command}");
        }
    }

    #[test]
    fn discarded_write_cannot_bridge_two_successful_changes() {
        use std::fmt::Write;
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("notes.txt");
        let root = dir.path().to_str().unwrap();
        for middle_failed in [true, false] {
            fs::write(&file, "base\n").unwrap();
            let mut bridge = EvidenceBridge::new(dir.path().to_owned());
            let mut log = String::new();
            let args = json!({"path":"notes.txt"});
            for (id, text) in [
                ("first", "base\nfirst\n"),
                ("middle", "base\nfirst\npartial\n"),
                ("last", "base\nfirst\npartial\nlast\n"),
            ] {
                bridge.evidence.begin(dir.path(), id, "write", &args);
                fs::write(&file, text).unwrap();
                bridge.evidence.finish(dir.path(), id);
            }
            // Even if the results arrive after all samples, only accepted
            // writes belong in the net diff. No result may resample the file.
            for id in ["first", "middle", "last"] {
                let mut end = json!({"type":"tool_execution_end", "toolName":"write",
                    "toolCallId":id, "isError":middle_failed && id == "middle"});
                bridge.insert_result(&mut end);
                writeln!(log, "{end}").unwrap();
            }
            let summary = parse_jsonl_file_changes(&log, Some(&Actor::Task("node".into())), "exec", root, root, false);
            let expected: &[&str] = if middle_failed {
                &["first", "last"]
            } else {
                &["first", "partial", "last"]
            };
            assert_eq!(summary.total_additions, expected.len());
            assert_eq!(summary.incomplete, middle_failed);
            let diff =
                compute_transcript_file_diff(&log, "notes.txt", root, root, false, 100).unwrap();
            let added: Vec<_> = diff.lines.iter()
                .filter(|line| line.kind == DiffLineKind::Added)
                .map(|line| line.text.as_str())
                .collect();
            assert_eq!(added, expected);
        }
    }

    #[test]
    fn filtered_write_and_edit_keep_observed_changes_without_claiming_tool_success() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let mut bridge = EvidenceBridge::new(root.to_owned());
        let mut log = String::new();
        for (tool, text) in [("write", "first\n"), ("edit", "first\nsecond\n")] {
            let args = json!({"path":"notes.txt"});
            assert!(bridge.evidence.begin(root, tool, tool, &args));
            fs::write(root.join("notes.txt"), text).unwrap();
            bridge.evidence.finish(root, tool);
            let start = json!({"type":"tool_execution_start","toolName":tool,"toolCallId":tool,"args":args});
            let mut end = json!({"type":"tool_execution_end","toolName":tool,"toolCallId":tool,
                "isError":true,"result":{"isError":true},"piNFileMutationApplied":true});
            bridge.insert_result(&mut end);
            assert_eq!(end["isError"], true);
            assert_eq!(end[FIELD]["notes.txt"]["item"]["additions"], 1);
            log.push_str(&format!("{start}\n{end}\n"));
        }
        fs::write(root.join("notes.txt"), "later edit\n").unwrap();
        let root = root.to_str().unwrap();
        let summary = parse_jsonl_file_changes(&log, Some(&Actor::Task("task".into())), "exec", root, root, false);
        assert_eq!((summary.total_files, summary.total_additions), (1, 2));
        let diff = compute_transcript_file_diff(&log, "notes.txt", root, root, false, 100).unwrap();
        let added: Vec<_> = diff.lines.iter().filter(|line| line.kind == DiffLineKind::Added)
            .map(|line| line.text.as_str()).collect();
        assert_eq!(added, ["first", "second"]);
    }

    #[test]
    fn failed_write_does_not_add_summary_or_diff_rows() {
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("notes.txt");
        fs::write(&file, "before\n").unwrap();
        let mut bridge = EvidenceBridge::new(root.path().to_owned());
        let args = json!({ "path": "notes.txt", "content": "after\n" });
        assert!(bridge
            .sample(
                &json!({ "phase": "begin", "id": "failed", "tool": "write", "args": args })
                    .to_string(),
                &Default::default(),
            )
            .is_some());
        fs::write(&file, "partial\n").unwrap();
        assert!(bridge
            .sample(&json!({ "phase": "finish", "id": "failed" }).to_string(), &Default::default())
            .is_some());

        let start = json!({ "type": "tool_execution_start", "toolCallId": "failed", "toolName": "write", "args": args });
        let mut end = json!({ "type": "tool_execution_end", "toolCallId": "failed", "toolName": "write", "isError": true });
        bridge.insert_result(&mut end);
        let transcript = format!("{start}\n{end}\n");
        let root = root.path().to_str().unwrap();
        assert!(
            parse_jsonl_file_changes(&transcript, Some(&Actor::Task("task".into())), "exec", root, root, false).is_empty()
        );
        assert!(
            compute_transcript_file_diff(&transcript, "notes.txt", root, root, false, 100)
                .is_none()
        );
    }
}
