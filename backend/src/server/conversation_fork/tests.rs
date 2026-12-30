use super::*;
use serde_json::{json, Value};

fn line(entry: Value) -> String {
    format!("{entry}\n")
}

fn reply(id: &str, parent: &str, time: u64, text: &str) -> String {
    line(
        json!({"id":id, "parentId":parent, "type":"message", "message":{
            "role":"assistant", "timestamp":time, "stopReason":"stop", "content":[{"type":"text", "text":text}]
        }}),
    )
}

fn source() -> (tempfile::TempDir, Runtime, PathBuf) {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("project");
    source_in(temp, repo)
}

fn source_in(temp: tempfile::TempDir, repo: PathBuf) -> (tempfile::TempDir, Runtime, PathBuf) {
    fs::create_dir(&repo).unwrap();
    let mut runtime = Runtime::open(&temp.path().join("data")).unwrap();
    let config = serde_json::from_value(json!({"repository":repo, "model":"test/model"})).unwrap();
    runtime.open_direct_fixture("Opening".into(), config, None).unwrap();
    let execution = runtime.jobs().unwrap().remove(0).execution;
    runtime
        .emit(EventKind::ConversationRenamed {
            title: "My title".into(),
        })
        .unwrap();
    let run = &runtime.state.run_id;
    let dir = runtime.root.join("sessions").join(&execution.id);
    fs::create_dir_all(&dir).unwrap();
    let path = dir.join(format!("pi_n_{}.jsonl", execution.session_id));
    let records = line(
        json!({"type":"session", "id":execution.session_id, "piNRunId":run, "version":3, "piNFormat":1, "cwd":repo}),
    ) + &line(
        json!({"type":"message","id":"u1","parentId":null,"message":{"role":"user","timestamp":5,"content":[
            {"type":"text","text":"Opening"},{"type":"image","mimeType":"image/png","data":"AAAA"}]}}),
    ) + &reply("a1", "u1", 10, "same")
        + &reply("old", "a1", 15, "abandoned")
        + &line(
            json!({"type":"message","id":"u2","parentId":"a1","message":{"role":"user","content":"Follow-up"}}),
        )
        + &reply("a2", "u2", 20, "same");
    fs::write(&path, records).unwrap();
    runtime
        .emit(EventKind::Finished {
            execution_id: execution.id,
            head: String::new(),
            output: String::new(),
            output_bytes: 0,
            metrics: None,
        })
        .unwrap();
    runtime.emit(EventKind::Settled).unwrap();
    (temp, runtime, path)
}

fn service(runtime: Runtime) -> Arc<Service> {
    Arc::new(Service {
        extension: runtime.root.join("unused"),
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
    })
}

#[test]
fn direct_desktop_allows_branches_but_rejects_compile_before_import() {
    // Isolate desktop discovery from other tests and the user's real home.
    const MARKER: &str = "PI_N_TEST_FORK_HOME";
    let Some(home) = std::env::var_os(MARKER) else {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().canonicalize().unwrap();
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "server::conversation_fork::tests::direct_desktop_allows_branches_but_rejects_compile_before_import"])
            .env(MARKER, &home)
            .env("HOME", &home)
            .env("USERPROFILE", &home)
            .status().unwrap();
        assert!(status.success() && home.join("Desktop").is_dir());
        return;
    };
    let desktop = PathBuf::from(home).join("Desktop");
    let (_temp, runtime, _) = source_in(tempfile::tempdir().unwrap(), desktop.clone());
    let expected = crate::workspace::validate_compile_workspace(&desktop).unwrap_err();
    let before = runtime.store.runs().unwrap();
    assert_eq!(import(&runtime, None, "graph").err(), Some(expected));
    assert_eq!(runtime.store.runs().unwrap(), before);
    assert!(!runtime.root.join("planner-sessions").exists());
    assert!(import(&runtime, None, "serial").unwrap().is_direct());
}

#[test]
fn compile_transfer_keeps_the_selected_history_without_importing_a_worker() {
    let (_temp, runtime, path) = source();
    let original = fs::read(&path).unwrap();
    let parent = runtime.state.run_id.clone();
    let config = runtime.state.effective_execution_config().unwrap();
    runtime
        .save_default_config(&Config {
            model: "other/model".into(),
            isolated_workspaces_enabled: true,
            feedback_enabled: true,
            auto_approve: true,
            post_task_review: true,
            role_models: [("planner".into(), RoleModelConfig {
                model: "other/planner".into(), thinking_level: Some("high".into()),
            })].into(),
            repository: config.repository.clone(),
            ..Config::default()
        })
        .unwrap();
    let service = service(runtime);
    let request = json!({"runId":parent, "mode":"graph", "detail":"metadata",
        "checkpoint":{"entryId":"a1","timestamp":10}});
    let owner = api_service(&service, "branch_conversation", &request).unwrap();
    let response = dispatch(&owner, "branch_conversation", request).unwrap();
    let run = response["runId"].as_str().unwrap();
    assert_ne!(run, parent);
    assert_eq!(response["planType"], "graph");
    assert_eq!(response["title"], "(2) My title");
    assert_eq!(response["phase"], "completed");
    assert_eq!(response["approved"], false);
    assert_eq!(response["graph"]["nodes"], json!([]));
    assert_eq!(response["executions"], json!([]));
    assert!(response["planningId"].is_null());
    assert_eq!(response["config"]["model"], config.model);
    assert_eq!(response["config"]["isolatedWorkspacesEnabled"], true);
    assert_eq!(response["config"]["feedbackEnabled"], true);
    assert_eq!(response["config"]["autoApprove"], true);
    assert_eq!(response["config"]["postTaskReview"], true);
    assert_eq!(response["config"]["roleModels"]["planner"]["model"], "other/planner");
    let branch = response["events"].as_array().unwrap().last().unwrap();
    let output = reply("a1", "u1", 10, "same");
    assert_eq!(branch["planner_history_bytes"], output.len());
    assert_eq!(branch["opening_timestamp"], 5);
    let page = dispatch(
        &service,
        "get_execution_output",
        json!({"runId":run,"executionId":branch["execution_id"]}),
    )
    .unwrap();
    assert_eq!(page["content"], output);
    assert!(dispatch(
        &service,
        "get_execution_output",
        json!({"runId":parent,"executionId":branch["execution_id"]})
    )
    .is_err());

    let mut runtime = service.runtime.lock().unwrap();
    assert_eq!(runtime.state.run_id, parent);
    assert_eq!(fs::read(&path).unwrap(), original);
    runtime.delete_run(&parent).unwrap();
    let child = runtime.open_run(run).unwrap();
    let (file, session) = session_export::main_session_file(&child.root, &child.state)
        .unwrap()
        .unwrap();
    assert_eq!(session, run);
    let dir = file.parent().unwrap();
    validate_planner_continuation_history(
        &mut crate::session_branch::session_file(dir, run).unwrap(), planner_opening(&child.state),
    ).unwrap();
    let saved = fs::read_to_string(&file).unwrap();
    assert!(saved.contains("Opening") && saved.contains("AAAA") && saved.contains("same"));
    assert!(!saved.contains("Follow-up") && !saved.contains("abandoned"));
    assert!(crate::session_branch::prepare_planner_user_branch(
        dir,
        run,
        std::path::Path::new(&config.repository),
        "Opening",
        crate::session_branch::OutputUserTurn::planner(Some(5), None),
    )
    .is_err());
    assert!(import(&child, None, "graph").is_err());
    fs::remove_file(&file).unwrap();
    let repo = std::path::Path::new(&config.repository);
    assert!(planner_session_for_workspace(&child.root, repo, &child.state).is_err());
}

#[test]
fn new_branches_sample_global_fast_independently_of_the_source() {
    // Run in a separate process so other tests never see this agent profile.
    const PROFILE: &str = "PI_N_FORK_SPEED_TEST_PROFILE";
    let Some(directory) = std::env::var_os(PROFILE) else {
        let temp = tempfile::tempdir().unwrap();
        fs::write(
            temp.path().join("extensions.json"),
            r#"{"overrides":{"pi-n:fast":true},"fastScope":"global"}"#,
        )
        .unwrap();
        let name = "server::conversation_fork::tests::new_branches_sample_global_fast_independently_of_the_source";
        let result = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", name, "--nocapture"])
            .env(PROFILE, temp.path())
            .env("PI_CODING_AGENT_DIR", temp.path())
            .status()
            .unwrap();
        assert!(result.success());
        return;
    };
    let (_temp, runtime, _) = source();
    let path = |id: &str| {
        PathBuf::from(&directory)
            .join("fast-sessions")
            .join(format!("{id}.json"))
    };
    let original = path(&runtime.state.run_id);
    let manual = r#"{"mode":"off","revision":"manual"}"#;
    fs::write(&original, manual).unwrap();
    for mode in ["graph", "serial"] {
        let fork = import(&runtime, None, mode).unwrap();
        let saved = fs::read(path(&fork.run_id)).expect("new conversation has its own speed");
        assert_eq!(
            serde_json::from_slice::<Value>(&saved).unwrap()["mode"],
            "fast"
        );
    }
    assert_eq!(fs::read_to_string(original).unwrap(), manual);
}

#[test]
fn compile_transfer_keeps_dependency_scheduling_on_first_manual_edit() {
    let (_temp, runtime, _) = source();
    let fork = import(&runtime, None, "graph").unwrap();
    let mut child = runtime.open_run(&fork.run_id).unwrap();
    let mut graph = child.state.mode.compile_view().graph.clone();
    let mut config = child.state.mode.compile_view().config.clone().unwrap();
    config.max_parallel = 4;
    for name in ["a", "b", "c", "d"] {
        graph.nodes.push(Node {
            id: name.into(),
            task: name.into(),
            isolated_workspace: None,
        });
    }
    child.edit_draft_graph(graph, config).unwrap();
    let mut reopened = runtime.open_run(&fork.run_id).unwrap();
    assert_eq!(reopened.state.original_goal, "Opening");
    assert!(reopened.state.is_compile());
    reopened.approve().unwrap();
    let jobs = reopened.jobs().unwrap();
    assert_eq!(jobs.len(), 4);
    assert!(jobs.iter().all(|job| job.in_source()));
}

#[test]
fn compile_transfer_resets_direct_prompts_and_tools_including_compaction_snapshots() {
    let (_temp, runtime, path) = source();
    let policy = json!({"role":"system", "content":"DIRECT_ONLY", "timestamp":1,
        "sections":{"project_context":"PRIVATE_DIRECT_RULES"}, "toolsAdded":[{"name":"direct_only"}]});
    let mut entries: Vec<Value> = fs::read_to_string(&path)
        .unwrap()
        .lines()
        .map(|raw| serde_json::from_str(raw).unwrap())
        .collect();
    entries[1]["parentId"] = json!("sys");
    entries.insert(
        1,
        json!({"type":"message","id":"sys","parentId":null,"message":policy}),
    );
    entries.push(json!({"type":"compaction","id":"compact","parentId":"a2",
        "firstKeptEntryId":"u2","summary":"Retained summary","tokensBefore":5000,"systemMessage":policy}));
    entries.push(json!({"type":"message","id":"delta","parentId":"compact","message":policy}));
    entries.push(json!({"type":"message","id":"u3","parentId":"delta",
        "message":{"role":"user","content":"After compaction"}}));
    let raw =
        entries.into_iter().map(line).collect::<String>() + &reply("a3", "u3", 30, "Last reply");
    fs::write(&path, &raw).unwrap();

    for mode in ["graph", "serial"] {
        let fork = import(&runtime, None, mode).unwrap();
        let (file, _) = session_export::main_session_file(&runtime.root, &fork)
            .unwrap()
            .unwrap();
        let saved = fs::read_to_string(file).unwrap();
        let rows: Vec<Value> = saved
            .lines()
            .map(|raw| serde_json::from_str(raw).unwrap())
            .collect();
        assert_eq!(rows[0]["piNInheritedEntries"], rows.len() - 1);
        assert_eq!(rows[1]["parentId"], Value::Null);
        for pair in rows[1..].windows(2) {
            assert_eq!(pair[1]["parentId"], pair[0]["id"]);
        }
        assert_eq!(rows.last().unwrap()["id"], "a3");
        let compact = rows.iter().find(|row| row["id"] == "compact").unwrap();
        assert_eq!(compact["firstKeptEntryId"], "u2");
        assert_eq!(compact["summary"], "Retained summary");
        let EventKind::ConversationBranched { execution_id, .. } =
            &fork.events.last().unwrap().kind
        else {
            panic!("missing transfer");
        };
        let log = runtime
            .store
            .execution_log_page(&fork.run_id, execution_id, 0, 10000)
            .unwrap();
        for text in [saved.as_str(), log.content.as_str()] {
            assert!(text.contains("After compaction") && text.contains("Last reply"));
            for marker in ["DIRECT_ONLY", "PRIVATE_DIRECT_RULES", "direct_only"] {
                assert_eq!(text.contains(marker), mode == "serial", "{mode}: {marker}");
            }
        }
    }
    assert_eq!(fs::read_to_string(path).unwrap(), raw);
}

#[cfg(feature = "fixture")]
#[test]
fn sidebar_transfer_resumes_the_imported_pi_session_on_the_first_planner_request() {
    let (temp, runtime, _) = source();
    let fork = import(&runtime, None, "graph").unwrap();
    let service = service(runtime.open_run(&fork.run_id).unwrap());
    for (role, query) in [("user", "Follow-up"), ("assistant", "same")] {
        let result = dispatch(
            &service,
            "search_conversations",
            json!({
                "repository":fork.mode.compile_view().config.as_ref().unwrap().repository, "role":role, "query":query
            }),
        )
        .unwrap();
        assert!(
            result["matches"]
                .as_array()
                .unwrap()
                .iter()
                .any(|hit| hit["runId"] == fork.run_id && hit["sourceKind"] == "planner"),
            "{result}"
        );
    }
    let script = temp.path().join("planner.mjs");
    fs::write(&script, r#"
import fs from 'node:fs';
import path from 'node:path';
let input = ''; for await (const chunk of process.stdin) input += chunk;
const arg = name => process.argv[process.argv.indexOf(name) + 1];
const id = arg('--session-id');
const session = path.join(arg('--session-dir'), `pi_n_${id}.jsonl`);
const entries = fs.readFileSync(session, 'utf8').trim().split('\n').map(JSON.parse);
if (id !== process.env.PI_N_ACTIVE_RUN_ID || entries[0].piNRunId !== id ||
    entries.at(-1).id !== 'a2' || entries.at(-2).message.content !== 'Follow-up' ||
    !input.includes('Plan it') || input.includes('Opening')) throw Error('lost transfer');
const graph = JSON.parse(fs.readFileSync(process.env.PI_N_GRAPH_PATH, 'utf8'));
if (graph.nodes.length) throw Error('inherited a Direct task');
graph.nodes.push({id:'next', task:'Implement plan'});
fs.writeFileSync(process.env.PI_N_GRAPH_PATH, JSON.stringify(graph));
console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'Plan ready'}]}}));
"#).unwrap();
    let config = Config {
        engine: "pi".into(),
        pi_command: "node".into(),
        pi_args: vec![script.to_string_lossy().into_owned()],
        auto_approve: false,
        ..fork.mode.compile_view().config.clone().unwrap()
    };
    let next = fixture_graph("Plan it".into(), config)
        .revision(Some(fork.run_id.clone()))
        .run(&service)
        .unwrap();
    assert_eq!(next.run_id, fork.run_id);
    assert_eq!(next.phase, "awaiting_approval");
    assert_eq!(next.mode.compile_view().graph.nodes[0].id, "next");
    assert!(next.executions.is_empty());
}

#[test]
fn compile_rejects_sidebar_and_reply_branches() {
    let (_temp, mut runtime, _) = source();
    runtime.state.entry = crate::model::RunEntry::Compile { approved: runtime.state.approved() };
    let point = Checkpoint {
        execution_id: Some(runtime.state.executions[0].id.clone()),
        timestamp: Some(10),
        entry_id: None,
    };
    for checkpoint in [None, Some(&point)] {
        assert_eq!(
            import(&runtime, checkpoint, "serial").err().as_deref(),
            Some("Only Direct conversations can be branched")
        );
    }
}

#[test]
fn checkpoint_import_replays_only_the_selected_path_and_resumes_independently() {
    let (_temp, runtime, path) = source();
    let original = fs::read(&path).unwrap();
    let selected = Checkpoint {
        execution_id: None,
        timestamp: Some(10),
        entry_id: None,
    };
    let fork = import(&runtime, Some(&selected), "serial").unwrap();
    let mut child = runtime.open_run(&fork.run_id).unwrap();
    assert_eq!(child.state.title.as_deref(), Some("(2) My title"));
    assert_eq!(child.state.original_goal, "Opening");
    assert_eq!(child.state.phase, "completed");
    assert!(child.is_serial() && child.state.execution_admitted() && !child.state.approved());
    assert!(child.state.events.iter().any(|e| matches!(&e.kind,
        EventKind::DirectOpened { origin: crate::model::DirectOrigin::Imported, images: Some(images), .. }
            if images[0].data == "AAAA")));
    assert!(!child.state.events.iter().any(|event| event.kind.compile_only()));
    let execution = child.state.executions[0].clone();
    let page = runtime
        .store
        .execution_log_page(&fork.run_id, &execution.id, 0, 10000)
        .unwrap();
    assert_eq!(page.content, reply("a1", "u1", 10, "same"));
    assert_eq!(execution.output_bytes, page.content.len());
    let (file, session) = session_export::main_session_file(&child.root, &child.state)
        .unwrap()
        .unwrap();
    assert_ne!(file, path);
    assert_ne!(session, runtime.state.run_id);
    let bytes = fs::read_to_string(&file).unwrap();
    assert!(
        bytes.contains("Opening") && !bytes.contains("Follow-up") && !bytes.contains("abandoned")
    );
    crate::session_branch::validate_session(
        file.parent().unwrap(),
        &session,
        std::path::Path::new(&execution.worktree),
    )
    .unwrap();
    child.intervene("task", "New direction").unwrap();
    let job = child.jobs().unwrap().remove(0);
    assert_eq!(job.session_origin(), Some(execution.id.as_str()));
    assert_eq!(job.execution.session_id, session);
    assert_eq!(job.task, "New direction");
    assert_eq!(fs::read(path).unwrap(), original);
}

fn custom_opening_source() -> (tempfile::TempDir, Runtime, PathBuf) {
    let (temp, runtime, path) = source();
    let original = fs::read_to_string(&path).unwrap();
    let records = format!("{}\n", original.lines().next().unwrap())
        + &line(json!({"type":"custom_message","id":"call","parentId":null,"customType":"plugin",
            "display":false,"content":"private opening","piNCustomTurnId":"one"}))
        + &reply("a1", "call", 10, "Initial reply")
        + &line(json!({"type":"message","id":"u2","parentId":"a1","message":{
            "role":"user","timestamp":15,"content":[{"type":"text","text":"Follow-up"},
                {"type":"image","mimeType":"image/png","data":"AAAA"}]}}))
        + &reply("a2", "u2", 20, "Second reply");
    fs::write(&path, records).unwrap();
    (temp, runtime, path)
}

#[test]
fn direct_native_reply_alone_can_anchor_compile_after_reopen() {
    let (_temp, runtime, _) = custom_opening_source();
    let before_typed = Checkpoint { execution_id: None, timestamp: None, entry_id: Some("a1".into()) };
    let fork = import(&runtime, Some(&before_typed), "graph").unwrap();
    let child = runtime.open_run(&fork.run_id).unwrap();
    let dir = child.root.join("planner-sessions").join(&fork.run_id);
    let mut session = crate::session_branch::session_file(&dir, &fork.run_id).unwrap();
    validate_planner_continuation_history(&mut session, planner_opening(&child.state)).unwrap();
}

#[test]
fn direct_custom_opening_keeps_the_first_typed_followup_in_branch_history() {
    let (_temp, runtime, _) = custom_opening_source();
    for mode in ["serial", "graph"] {
        let fork = import(&runtime, None, mode).unwrap();
        let EventKind::ConversationBranched { execution_id, opening_timestamp, .. } =
            &fork.events.last().unwrap().kind else { panic!("missing branch") };
        let log = runtime.store.execution_log_page(&fork.run_id, execution_id, 0, 10000).unwrap();
        assert!(log.content.contains("Follow-up"), "{mode}: {}", log.content);
        assert!(!log.content.contains("private opening"));
        assert!(opening_timestamp.is_none());
        assert!(!fork.events.iter().any(|e| matches!(e.kind,
            EventKind::Routed { images: Some(_), .. } | EventKind::DirectOpened { images: Some(_), .. })));
    }
}

#[test]
fn direct_custom_opening_does_not_let_a_followup_edit_replace_the_task() {
    let (_temp, runtime, path) = custom_opening_source();
    let writer = &runtime.state.executions[0];
    let branch = crate::session_branch::prepare_node_user_branch(
        path.parent().unwrap(), &writer.session_id, std::path::Path::new(&writer.worktree), "Follow-up", 11, 20, None,
    ).unwrap();
    assert!(branch.first_in_execution);
    assert!(!branch.first_user_turn);
}

#[test]
fn direct_sidebar_fork_stops_before_a_custom_turn_without_a_completed_reply() {
    let (_temp, runtime, path) = source();
    let records = fs::read_to_string(&path).unwrap()
        + &line(json!({"type":"custom_message","id":"meta","parentId":"a2","customType":"plugin",
            "display":false,"content":"setup","details":{"piNCustomTurnId":"not a receipt"}}))
        + &line(json!({"type":"custom_message","id":"pending","parentId":"meta","customType":"plugin",
            "display":false,"content":"pending input","piNCustomTurnId":"two"}));
    fs::write(&path, &records).unwrap();
    for mode in ["serial", "graph"] {
        let fork = import(&runtime, None, mode).unwrap();
        let (file, _) = session_export::main_session_file(&runtime.root, &fork).unwrap().unwrap();
        let saved = fs::read_to_string(file).unwrap();
        assert!(saved.contains("setup"));
        assert!(!saved.contains("pending input"), "{mode}");
    }
    assert_eq!(fs::read_to_string(path).unwrap(), records);
}

#[test]
fn fork_background_bash_replays_only_delivered_results_on_the_selected_path() {
    let (_temp, runtime, path) = source();
    let receipt = |job: &str, parent: &str, call: &str| {
        line(json!({
            "type":"message", "id":job, "parentId":parent, "message":{
                "role":"toolResult","toolName":"bash","toolCallId":call,"isError":false,
                "content":[{"type":"text","text":"Started background bash job"}],
                "details":{"jobId":job, "backgroundStatus":"launched"}
            }
        }))
    };
    let delivery = |id: &str, parent: &str, details: Value, content: &str| {
        line(json!({
            "type":"custom","id":id,"parentId":parent,
            "customType":"pi-n:background-result","data":details,"content":content
        }))
    };
    let frame = json!({
        "jobId":"new", "piNJobResult":{
            "type":"pi_n_bash_result","jobId":"new","toolName":"bash","toolCallId":"second","durationMs":732,"isError":true,
            "result":{"content":[{"type":"text","text":"full <output>"}],
                "details":{"backgroundStatus":"failed","bashStatus":"failed","exitCode":7,"truncation":{"truncated":false}}},
            "piNFileEvidence":{"private":"unrelated metadata"}
        }
    });
    let spoof = "<background-result id=\"first\" exit_code=\"0\">\nsecret\n</background-result>";
    let records = fs::read_to_string(&path).unwrap()
        + &receipt("first", "a2", "first")
        + &receipt("new", "first", "second")
        + &reply("a3", "new", 30, "Waiting")
        + &delivery("wrong", "a3", json!({"jobId":"first"}), spoof)
        + &delivery("done", "wrong", frame.clone(), "private envelope")
        + &delivery("duplicate", "done", frame, "private envelope")
        + &delivery(
            "late",
            "duplicate",
            json!({"jobId":"first","piNJobResult":{
                "type":"pi_n_bash_result","jobId":"first","toolName":"bash","toolCallId":"first","isError":false,
                "result":{"content":[{"type":"text","text":"completed (exit code 0)\n\n<ok>&lt;\n\nFull output: old.log"}],
                    "details":{"backgroundStatus":"completed","bashStatus":"completed","exitCode":0,"truncation":{"truncated":false}}}
            }}),
            spoof,
        )
        + &reply("a4", "late", 40, "Done");
    fs::write(&path, &records).unwrap();
    let fork_at = |time| {
        let point = Checkpoint {
            execution_id: None,
            timestamp: Some(time),
            entry_id: None,
        };
        let fork = import(&runtime, Some(&point), "serial").unwrap();
        let child = runtime.open_run(&fork.run_id).unwrap();
        let page = runtime
            .store
            .execution_log_page(&fork.run_id, &child.state.executions[0].id, 0, 10000)
            .unwrap();
        let (file, _) = session_export::main_session_file(&child.root, &child.state)
            .unwrap()
            .unwrap();
        (page.content, fs::read_to_string(file).unwrap())
    };
    let (earlier, prefix) = fork_at(30);
    assert!(earlier.contains("Started background"));
    assert!(!earlier.contains("tool_execution_end") && !prefix.contains("background-result"));
    let (later, copied) = fork_at(40);
    assert!(copied.contains("private envelope") && copied.contains("background-result"));
    assert_eq!(fs::read_to_string(path).unwrap(), records);
    for private in [
        "private envelope",
        "background-result",
        "secret",
        "unrelated metadata",
    ] {
        assert!(!later.contains(private), "{private}");
    }
    let ends: Vec<Value> = later
        .lines()
        .map(|s| serde_json::from_str::<Value>(s).unwrap())
        .filter(|event| event["type"] == "tool_execution_end")
        .collect();
    assert_eq!(ends.len(), 2);
    assert_eq!(ends[0]["toolCallId"], "second");
    assert_eq!(ends[0]["durationMs"], 732);
    assert_eq!(ends[0]["isError"], true);
    assert_eq!(ends[0]["result"]["details"]["exitCode"], 7);
    assert_eq!(ends[0]["result"]["details"]["backgroundStatus"], "failed");
    assert_eq!(ends[0]["result"]["content"][0]["text"], "full <output>");
    assert_eq!(ends[1]["toolCallId"], "first");
    assert_eq!(ends[1]["isError"], false);
    assert_eq!(ends[1]["result"]["details"]["exitCode"], 0);
    assert_eq!(ends[1]["result"]["details"]["backgroundStatus"], "completed");
    assert_eq!(
        ends[1]["result"]["content"][0]["text"],
        "completed (exit code 0)\n\n<ok>&lt;\n\nFull output: old.log"
    );
}

#[test]
fn fork_background_scripts_keep_stops_and_caught_errors_without_private_payloads() {
    let (_temp, runtime, path) = source();
    let receipt = |id: &str, parent: &str| {
        line(json!({
            "type":"message", "id":id, "parentId":parent,
            "message":{"role":"toolResult","toolName":"codemode","toolCallId":id,"isError":false,
                "details":{"backgroundStatus":"launched","jobId":id}}
        }))
    };
    let frame = |call: &str, status: &str| {
        json!({
            "type":"pi_n_bash_result", "jobId":call, "toolName":"codemode", "toolCallId":call, "durationMs":780,
            "isError":status != "completed",
            "result":{"content":[{"type":"text","text":status}],
                "details":{"backgroundStatus":status, "truncation":{"truncated":false}}}
        })
    };
    // Even malformed extra fields on a quiet stop cannot enter the new branch.
    let mut completed = frame("one", "completed");
    completed["result"]["details"]["calls"] = json!([
        {"name":"read","id":"one/1","status":"error","args":"private-args","error":"missing"},
        {"name":"docs","id":"one/?","status":"cancelled","error":"offline"},
        {"name":"write","id":"one/2","status":"ok","args":"private-input","durationMs":91.7}
    ]);
    let mut stopped = frame("two", "stopped");
    stopped["result"]["details"]["calls"] = json!([
        {"name":"read","id":"two/1","status":"ok","args":"private-args"},
        {"name":"bash","id":"two/2","status":"cancelled","durationMs":34,"error":"private-error"}
    ]);
    let records = fs::read_to_string(&path).unwrap()
        + &receipt("one", "a2")
        + &line(
            json!({"type":"custom_message", "customType":"bash-background-result",
            "id":"wrong-tool","parentId":"one","display":false,"details":{
                "jobId":"one", "piNJobResult":frame("one","failed")}}),
        )
        + &line(
            json!({"type":"custom","customType":"pi-n:background-result",
            "id":"wrong-call","parentId":"wrong-tool","data":{
                "jobId":"one","piNJobResult":frame("two","failed")}}),
        )
        + &line(json!({"type":"custom","customType":"pi-n:background-stop",
            "id":"stop","parentId":"wrong-call","data":{
                "jobId":"two", "piNJobResult":stopped}}))
        + &receipt("two", "stop")
        + &reply("a3", "two", 30, "Still waiting")
        + &line(json!({"type":"custom","customType":"pi-n:background-result",
            "id":"recorded","parentId":"a3","data":{"jobId":"one","piNJobResult":completed}}))
        + &line(
            json!({"type":"custom_message","customType":"codemode-background-result",
            "id":"finished", "parentId":"recorded", "display":false,
            "content":[{"type":"image","data":"private-image"}],
            "details":{"jobId":"one","toolCallId":"one"}}),
        )
        + &reply("a4", "finished", 40, "Done");
    fs::write(&path, &records).unwrap();
    let fork = import(&runtime, None, "serial").unwrap();
    let transfer = import(&runtime, None, "graph").unwrap();
    for branch in [&fork, &transfer] {
        let (file, _) = session_export::main_session_file(&runtime.root, branch)
            .unwrap()
            .unwrap();
        let saved = fs::read_to_string(file).unwrap();
        let stop = saved
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .find(|row| row["customType"] == "pi-n:background-stop")
            .unwrap();
        assert_eq!(stop["id"], "stop");
        assert_eq!(stop["data"]["jobId"], "two");
        assert_eq!(
            stop["data"]["piNJobResult"]["result"]["details"]["calls"],
            json!([
                {"name":"read","id":"two/1","status":"ok"},
                {"name":"bash","id":"two/2","status":"cancelled","durationMs":34}
            ])
        );
        assert!(
            saved.contains("private-image"),
            "keep delivered messages intact"
        );
    }
    assert_eq!(fs::read_to_string(path).unwrap(), records);
    let child = runtime.open_run(&fork.run_id).unwrap();
    let page = runtime
        .store
        .execution_log_page(&fork.run_id, &child.state.executions[0].id, 0, 10000)
        .unwrap();
    assert!(!page.content.contains("private-") && !page.content.contains("piNJobResult"));
    let compact = crate::compact_transcript::compact_transcript_chunk(&page.content, 0, false);
    for output in [&page.content, &compact] {
        let ends: Vec<Value> = output
            .lines()
            .map(|s| serde_json::from_str::<Value>(s).unwrap())
            .filter(|event| event["type"] == "tool_execution_end")
            .collect();
        assert_eq!(ends.len(), 2);
        assert_eq!(ends[0]["toolCallId"], "two");
        assert_eq!(ends[0]["result"]["details"]["backgroundStatus"], "stopped");
        assert_eq!(
            ends[0]["result"]["details"]["piNCalls"],
            json!({
                "total":2,"failed":1,
                "issues":[{"index":1,"ordinal":2,"name":"bash","status":"cancelled","durationMs":34}],
                "tools":[{"index":0,"ordinal":1,"name":"read","status":"ok"}]
            })
        );
        assert_eq!(ends[1]["toolCallId"], "one");
        assert_eq!(ends[1]["toolName"], "codemode");
        assert_eq!(ends[1]["isError"], false);
        let details = &ends[1]["result"]["details"];
        assert_eq!(details["backgroundStatus"], "completed");
        assert_eq!(details["piNCalls"]["failed"], 2);
        assert_eq!(details["piNCalls"]["issues"][0]["ordinal"], 1);
        assert_eq!(details["piNCalls"]["issues"][0]["error"], "missing");
        assert_eq!(details["piNCalls"]["issues"][1]["error"], "offline");
        assert_eq!(
            details["piNCalls"]["tools"],
            json!([
                {"index":2,"ordinal":2,"name":"write","status":"ok","durationMs":92}
            ])
        );
    }
}

#[test]
fn fork_reused_tool_ids_keep_background_results_and_children_on_their_own_rows() {
    let (_temp, runtime, path) = source();
    let call = |id: &str, parent: &str, tool: &str| {
        line(
            json!({"type":"message","id":id,"parentId":parent,"message":{
            "role":"assistant","stopReason":"toolUse","piNToolIds":[["same",id]],"content":[
                {"type":"toolCall","name":tool,"id":"same","arguments":{"id":"same"}}
            ]}}),
        )
    };
    let receipt = |id: &str, parent: &str| {
        line(
            json!({"type":"message","id":id,"parentId":parent,"message":{
            "role":"toolResult","toolName":"codemode","toolCallId":"same","isError":false,
            "details":{"backgroundStatus":"launched","jobId":id},
            "nestedCalls":{"complete":true,"calls":[
                {"id":"same/1","name":"read","status":"ok","arguments":{"path":"same/1"}},
                {"id":"same/1/2","name":"bash","status":"ok"}
            ]}}}),
        )
    };
    let frame = |id: &str, status: &str| {
        json!({"jobId":id,"piNJobResult":{
            "type":"pi_n_bash_result","jobId":id,"toolName":"codemode","toolCallId":"same",
            "isError":status != "completed",
            "result":{"content":[{"type":"text","text":id}],
                "details":{"calls":[],"backgroundStatus":status,"truncation":{"truncated":false}}}
        }})
    };
    let mut stale = frame("first", "failed");
    stale["piNJobResult"]["jobId"] = "second".into();
    let added = call("a3", "a2", "codemode")
        + &receipt("first", "a3")
        + &call("a4", "first", "codemode")
        + &line(json!({"type":"custom","customType":"pi-n:background-stop",
            "id":"stop","parentId":"a4","data":frame("second","stopped")}))
        + &receipt("second", "stop")
        + &call("a5", "second", "bash")
        + &line(
            json!({"type":"message","id":"fg","parentId":"a5","message":{
            "role":"toolResult","toolName":"bash","toolCallId":"same","isError":false,"content":[]}}),
        )
        + &line(
            json!({"type":"custom","customType":"pi-n:background-result",
            "id":"stale","parentId":"fg","data":stale}),
        )
        + &line(
            json!({"type":"custom","customType":"pi-n:background-result",
            "id":"done","parentId":"stale","data":frame("first","completed")}),
        )
        + &reply("a6", "done", 30, "Done");
    fs::write(&path, fs::read_to_string(&path).unwrap() + &added).unwrap();
    let fork = import(&runtime, None, "serial").unwrap();
    let child = runtime.open_run(&fork.run_id).unwrap();
    let (session, _) = session_export::main_session_file(&child.root, &child.state)
        .unwrap()
        .unwrap();
    assert!(fs::read_to_string(session).unwrap().ends_with(&added));
    let page = runtime
        .store
        .execution_log_page(&fork.run_id, &child.state.executions[0].id, 0, 10000)
        .unwrap();
    let compact = crate::compact_transcript::compact_transcript_chunk(&page.content, 0, false);
    for output in [&page.content, &compact] {
        let rows: Vec<Value> = output
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .collect();
        let calls: Vec<_> = rows
            .iter()
            .filter_map(|r| r["message"]["content"].get(0)?.get("id")?.as_str())
            .collect();
        assert_eq!(calls.len(), 3, "{output}");
        assert_eq!(calls, ["a3", "a4", "a5"], "reuse the live aliases");
        let results: Vec<_> = rows
            .iter()
            .map(|r| &r["message"])
            .filter(|msg| msg["role"] == "toolResult")
            .collect();
        assert_eq!(results.len(), 3);
        for (i, msg) in results.iter().enumerate() {
            assert_eq!(msg["toolCallId"], calls[i]);
        }
        let nested = &results[1]["nestedCalls"]["calls"];
        assert_eq!(nested[0]["id"], format!("{}/1", calls[1]));
        assert_eq!(nested[0]["arguments"]["path"], "same/1");
        assert_eq!(nested[1]["id"], format!("{}/1/2", calls[1]));
        let ends: Vec<_> = rows
            .iter()
            .filter(|r| r["type"] == "tool_execution_end")
            .collect();
        assert_eq!(ends.len(), 2);
        assert_eq!(ends[0]["toolCallId"], calls[1]);
        assert_eq!(ends[0]["result"]["details"]["backgroundStatus"], "stopped");
        assert_eq!(ends[1]["toolCallId"], calls[0]);
        assert_eq!(ends[1]["isError"], false);
        assert_eq!(
            ends[1]["result"]["details"]["backgroundStatus"],
            "completed"
        );
    }
}

#[test]
fn fork_requires_tool_identity_and_verdict_only_on_the_selected_prefix() {
    let (_temp, runtime, path) = source();
    let initial = fs::read_to_string(&path).unwrap();
    for bad in [
        json!({"role":"toolResult","toolName":"write","toolCallId":"t"}),
        json!({"role":"toolResult","toolName":"write","toolCallId":"t","isError":"false"}),
        json!({"role":"toolResult","toolName":"write","isError":false}),
    ] {
        let original = initial.clone()
            + &line(json!({"type":"message","id":"bad","parentId":"a2","message":bad}))
            + &reply("a3", "bad", 40, "Done");
        fs::write(&path, &original).unwrap();
        let error = import(&runtime, None, "serial").err().expect("invalid tool result");
        assert!(error.contains("Invalid Pi tool identity or verdict in session entry bad"), "{error}");
        let checkpoint = Checkpoint { timestamp: Some(20), entry_id: None, execution_id: None };
        assert!(import(&runtime, Some(&checkpoint), "serial").is_ok());
        assert_eq!(fs::read_to_string(&path).unwrap(), original);
    }
}

#[test]
fn fork_projects_native_tool_metadata_without_changing_the_session() {
    let (_temp, runtime, path) = source();
    let added = line(json!({"type":"message","id":"u3","parentId":"a2","message":{
        "role":"user","content":"literal piNFeedbackId","piNFeedbackId":"private-receipt"
    }})).replace("\"piNFeedbackId\":", "\"piNFeedback\\u0049d\":")
        + &line(json!({"type":"message","id":"a3","parentId":"u3","message":{
            "role":"assistant","stopReason":"toolUse","piNToolIds":[["raw","display"]],
            "usage":{"totalTokens":7,"private":"private-usage"},
            "content":[{"type":"toolCall","id":"raw","name":"codemode",
                "thoughtSignature":"private-signature","arguments":{"code":"raw"}}]}}))
        + &line(json!({"type":"message","id":"result","parentId":"a3","message":{
            "role":"toolResult","toolName":"codemode","toolCallId":"raw","isError":false,
            "content":[{"type":"text","text":"ok","private":"private-block"}],
            "structuredContent":{"internal":"private-result"},
            "nestedCalls":{"complete":true,"calls":[{"id":"raw/1","name":"read","status":"ok",
                "arguments":{"path":"raw/1"},"private":"private-nested"}]},
            "details":{"piNCalls":{"total":999,"failed":0},"fullOutputPath":"private-path",
                "calls":[{"id":"raw/1","name":"read","status":"ok","args":"private-args"},
                    {"id":"raw/?","name":"lookup","status":"error","error":"offline"}]}}}))
        + &reply("a4", "result", 40, "Done");
    let original = fs::read_to_string(&path).unwrap() + &added;
    fs::write(&path, &original).unwrap();
    let fork = import(&runtime, None, "serial").unwrap();
    let child = runtime.open_run(&fork.run_id).unwrap();
    let (session, _) = session_export::main_session_file(&child.root, &child.state).unwrap().unwrap();
    assert!(fs::read_to_string(session).unwrap().ends_with(&added));
    assert_eq!(fs::read_to_string(path).unwrap(), original);
    let page = runtime.store.execution_log_page(
        &fork.run_id, &child.state.executions[0].id, 0, 10000,
    ).unwrap();
    let raw = page.content;
    assert!(raw.contains("literal piNFeedbackId"));
    assert_eq!(crate::model::parse_execution_metrics(&raw, 0, 1).usage.total_tokens, 0);
    let compact = crate::compact_transcript::compact_transcript_chunk(&raw, 0, false);
    let hydrated = crate::compact_transcript::hydrate_raw_slice(&raw, 0);
    assert!(!hydrated.contains("private-"));
    for view in [raw, compact] {
        assert!(!view.contains("private-"), "{view}");
        let rows: Vec<Value> = view.lines().map(|s| serde_json::from_str(s).unwrap()).collect();
        let result = &rows.iter().find(|r| r["message"]["role"] == "toolResult").unwrap()["message"];
        assert_eq!(result["toolCallId"], "display");
        assert_eq!(result["nestedCalls"]["calls"][0]["id"], "display/1");
        assert_eq!(result["nestedCalls"]["calls"][0]["arguments"]["path"], "raw/1");
        assert_eq!(result["details"], json!({"piNCalls":{"total":2,"failed":1,
            "issues":[{"index":1,"name":"lookup","status":"error","error":"offline"}]}}));
    }
}

#[test]
fn fork_read_image_keeps_session_bytes_and_owns_its_display_snapshot() {
    let (_temp, runtime, path) = source();
    let bytes = b"\x89PNG\r\n\x1a\nimage";
    let data = crate::codec::encode_base64_std(bytes);
    let records = fs::read_to_string(&path).unwrap()
        + &line(
            json!({"type":"message","id":"read","parentId":"a2","message":{
            "role":"toolResult","toolName":"read","toolCallId":"shot","isError":false,
            "content":[{"type":"image","mimeType":"image/png","data":data}]}}),
        )
        + &reply("a3", "read", 30, "Done");
    fs::write(path, records).unwrap();
    let fork = import(&runtime, None, "serial").unwrap();
    let child = runtime.open_run(&fork.run_id).unwrap();
    let page = runtime
        .store
        .execution_log_page(&fork.run_id, &child.state.executions[0].id, 0, 10000)
        .unwrap();
    assert!(!page.content.contains(&data));
    let result: Value = serde_json::from_str(
        page.content
            .lines()
            .find(|s| s.contains("toolResult"))
            .unwrap(),
    )
    .unwrap();
    let target = result["message"]["content"][0]["piNReadImageId"]
        .as_str()
        .unwrap();
    let saved =
        crate::attachment_inputs::resolve_read_image(&child.root, &fork.run_id, target).unwrap();
    assert!(crate::attachment_inputs::resolve_read_image(
        &child.root,
        &runtime.state.run_id,
        target
    )
    .is_err());
    assert_eq!(fs::read(saved).unwrap(), bytes);
    let (session, _) = session_export::main_session_file(&child.root, &child.state)
        .unwrap()
        .unwrap();
    assert!(fs::read_to_string(session).unwrap().contains(&data));
}

#[test]
fn image_only_fork_projects_a_single_task_without_storing_a_compile_draft() {
    let (_temp, mut runtime, path) = source();
    runtime.state.original_goal.clear();
    let records = fs::read_to_string(&path).unwrap().replace("Opening", "");
    fs::write(path, records).unwrap();
    let fork = import(&runtime, None, "serial").unwrap();
    let mut child = runtime.open_run(&fork.run_id).unwrap();
    assert!(child.state.original_goal.is_empty());
    assert!(child.state.mode.compile_view().config.is_none() && child.state.direct_config().is_some());
    assert!(child.state.mode.compile_view().graph.nodes.is_empty() && child.state.mode.compile_view().graph.edges.is_empty());
    assert!(child.state.mode.compile_view().plan.is_none());
    assert_eq!(child.state.projected_graph().nodes[0].id, "task");
    assert!(child.state.projected_graph().nodes[0].task.is_empty());
    assert_eq!(
        child.state.projected_plan().as_ref().as_ref().unwrap().execution_batches,
        vec![vec!["task"]]
    );
    child.intervene("task", "Next").unwrap();
    let job = child.jobs().unwrap().remove(0);
    assert_eq!(job.task, "Next");
    assert!(job.images.is_none());
}

#[test]
fn sidebar_repeats_create_siblings_until_the_fork_has_progress() {
    let (_temp, runtime, _) = source();
    let fork = import(&runtime, None, "serial").unwrap();
    let child = runtime.open_run(&fork.run_id).unwrap();
    let (file, _) = session_export::main_session_file(&child.root, &child.state)
        .unwrap()
        .unwrap();
    let full = fs::read_to_string(&file).unwrap();
    let header: Value = serde_json::from_str(full.lines().next().unwrap()).unwrap();
    let original = &runtime.state.executions[0].session_id;
    assert_eq!(header["piNCodexAffinity"], *original);
    assert_ne!(header["id"], *original);
    assert!(full.contains("Follow-up") && !full.contains("abandoned"));
    assert_eq!(
        import(&runtime, None, "serial").unwrap().title.as_deref(),
        Some("(3) My title")
    );
    assert_eq!(
        import(&child, None, "serial").unwrap().title.as_deref(),
        Some("(4) My title")
    );
    fs::write(&file, full + &line(json!({"type":"message","id":"u3","parentId":"a2","message":{"role":"user","content":"More"}}))
        + &reply("a3", "u3", 30, "Progress")).unwrap();
    let nested = import(&child, None, "serial").unwrap();
    assert_eq!(nested.title.as_deref(), Some("(2)(2) My title"));
    let transfer = import(&child, None, "graph").unwrap();
    for (snapshot, expected) in [(&nested, json!(original)), (&transfer, Value::Null)] {
        let (file, _) = session_export::main_session_file(&child.root, snapshot).unwrap().unwrap();
        let saved = fs::read_to_string(file).unwrap();
        let header: Value = serde_json::from_str(saved.lines().next().unwrap()).unwrap();
        assert_eq!(header["piNCodexAffinity"], expected);
        assert_ne!(header["id"], *original);
    }
    let metadata = snapshot_metadata(&nested).unwrap();
    let branch = metadata["events"].as_array().unwrap().last().unwrap();
    assert_eq!(branch["lineage"][0]["entry_id"], "a2");
    assert_eq!(branch["lineage"][1]["entry_id"], "a3");
    assert_eq!(branch["execution_id"], nested.executions[0].id);
    assert_eq!(branch["opening_timestamp"], 5);
    let earlier = Checkpoint {
        execution_id: Some(fork.executions[0].id.clone()),
        timestamp: Some(10),
        entry_id: Some("a1".into()),
    };
    assert_eq!(
        import(&child, Some(&earlier), "serial")
            .unwrap()
            .title
            .as_deref(),
        Some("(5) My title")
    );
}

#[test]
fn api_branch_keeps_followups_searchable_and_attachments_independent() {
    let (_temp, runtime, path) = source();
    let parent = runtime.state.run_id.clone();
    let repo = runtime.state.repository().unwrap().to_owned();
    let root = runtime.root.clone();
    let attach = |name: &str| {
        crate::attachment_inputs::store(
            &root,
            Some(&parent),
            &Uuid::new_v4().to_string(),
            name,
            name.as_bytes(),
        )
        .unwrap()
    };
    let kept = attach("keep me.txt");
    let later = attach("later.txt");
    let prompt = format!(
        "{} Follow-up",
        crate::attachment_inputs::format_mention(&kept)
    );
    let mut records = String::new();
    for row in fs::read_to_string(&path).unwrap().lines() {
        let mut record: Value = serde_json::from_str(row).unwrap();
        if record["message"]["content"] == "Follow-up" {
            record["message"]["content"] = prompt.clone().into();
            record["message"]["piNFeedbackId"] = Uuid::new_v4().to_string().into();
        }
        records.push_str(&line(record));
    }
    fs::write(
        &path,
        records
            + &line(
                json!({"type":"message", "id":"u3", "parentId":"a2", "message":{
        "role":"user", "content":crate::attachment_inputs::format_mention(&later) }}),
            )
            + &reply("a3", "u3", 30, "Later reply"),
    )
    .unwrap();
    let service = service(runtime);
    let body = json!({"runId":parent, "checkpoint":{"timestamp":20}, "detail":"metadata"});
    let owner = api_service(&service, "branch_conversation", &body).unwrap();
    let response = dispatch(&owner, "branch_conversation", body).unwrap();
    let child = response["runId"].as_str().unwrap();
    assert_ne!(child, parent);
    let search = dispatch(
        &service,
        "search_conversations",
        json!({"repository":repo,"role":"user","query":"Follow-up"}),
    )
    .unwrap();
    assert_eq!(search["matches"][0]["runId"], child, "{search}");
    let mut runtime = service.runtime.lock().unwrap();
    runtime.delete_run(&parent).unwrap();
    let child = runtime.open_run(child).unwrap();
    let (file, _) = session_export::main_session_file(&root, &child.state)
        .unwrap()
        .unwrap();
    let saved = fs::read_to_string(file).unwrap();
    let files = root
        .join(crate::attachment_inputs::BUCKET)
        .join(&child.state.run_id);
    let copied = files
        .join(kept.parent().unwrap().file_name().unwrap())
        .join("keep me.txt");
    assert_eq!(fs::read_to_string(&copied).unwrap(), "keep me.txt");
    assert!(saved.contains(&crate::attachment_inputs::display_path(&copied)));
    assert!(!saved.contains("later.txt") && !saved.contains("Later reply"));
    assert_eq!(fs::read_dir(files).unwrap().count(), 1);
    assert!(saved.contains("piNFeedbackId"));
    let execution = &child.state.executions[0];
    let log = child
        .store
        .execution_log_page(&child.state.run_id, &execution.id, 0, 10000)
        .unwrap();
    assert!(log.content.contains("Follow-up") && !log.content.contains("piNFeedbackId"));
    let mut child = child;
    child.intervene("task", "Continue in the branch").unwrap();
    let next = child.jobs().unwrap().remove(0);
    assert_eq!(
        next.session_origin(),
        Some(child.state.executions[0].id.as_str())
    );
}

#[test]
fn direct_session_import_and_export_reject_substituted_history_without_writes() {
    let (temp, runtime, path) = source();
    let state = &runtime.state;
    let original = fs::read_to_string(&path).unwrap();
    let check = || {
        assert!(session_export::export_source(&runtime.root, state).is_err());
        assert!(import(&runtime, None, "serial").is_err());
        assert_eq!(runtime.store.runs().unwrap(), vec![state.run_id.clone()]);
    };
    let duplicate = path.with_file_name(format!("other_{}.jsonl", state.executions[0].session_id));
    fs::copy(&path, &duplicate).unwrap();
    check();
    fs::remove_file(duplicate).unwrap();
    let alias = temp.path().join("other");
    fs::hard_link(&path, &alias).unwrap();
    check();
    fs::remove_file(&alias).unwrap();
    let owner = path.parent().unwrap();
    fs::rename(owner, &alias).unwrap();
    crate::path_safety::directory_link(&alias, owner);
    check();
    crate::path_safety::remove_directory_link(owner);
    fs::rename(&alias, owner).unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), original);

    let (first, body) = original.split_once('\n').unwrap();
    for (key, value) in [
        ("piNRunId", json!(Uuid::new_v4())),
        ("piNCodexAffinity", json!(Uuid::new_v4())),
        ("version", json!(2)),
        ("cwd", json!(temp.path())),
    ] {
        let mut header: Value = serde_json::from_str(first).unwrap();
        header[key] = value;
        let foreign = format!("{header}\n{body}");
        fs::write(&path, &foreign).unwrap();
        check();
        assert_eq!(fs::read_to_string(&path).unwrap(), foreign);
    }
}

#[test]
fn pending_direct_edit_keeps_its_export_origin_but_retires_stale_checkpoints() {
    let (_temp, mut runtime, path) = source();
    let original = runtime.state.executions[0].clone();
    let raw = fs::read_to_string(&path).unwrap().replace(
        r#""timestamp":5"#,
        &format!(r#""timestamp":{}"#, original.started_at),
    );
    fs::write(&path, &raw).unwrap();
    runtime
        .edit_node_message("task", &original.id, "Opening", "Replace", None)
        .unwrap();
    let state = runtime.store.load(&runtime.state.run_id).unwrap();
    assert!(state.latest_attempt("task").is_none());
    assert_eq!(state.node_edit_writer("task").unwrap().id, original.id);
    let before = fs::read(&path).unwrap();
    let (file, id) = session_export::export_source(&runtime.root, &state)
        .unwrap()
        .unwrap();
    assert_eq!(file, path.canonicalize().unwrap());
    assert_eq!(id, original.session_id);
    let checkpoint = Checkpoint {
        execution_id: Some(original.id.clone()),
        entry_id: Some("a1".into()),
        timestamp: Some(10),
    };
    assert!(import(&runtime, Some(&checkpoint), "serial").is_err());
    assert_eq!(fs::read(&path).unwrap(), before);

    // Even a sidebar transfer without a checkpoint must not revive the old
    // leaf if the writer was swapped or the sealed marker was removed.
    let parked = path.with_extension("parked");
    fs::rename(&path, &parked).unwrap();
    for bytes in [&before[..], raw.as_bytes()] {
        fs::write(&path, bytes).unwrap();
        assert!(session_export::export_source(&runtime.root, &state).is_err());
        assert!(import(&runtime, None, "graph").is_err());
        assert_eq!(fs::read(&path).unwrap(), bytes);
    }
    fs::remove_file(&path).unwrap();
    fs::rename(&parked, &path).unwrap();
    fs::write(&path, &raw).unwrap();
    assert!(import(&runtime, None, "graph").is_err());
    assert_eq!(runtime.store.runs().unwrap(), vec![state.run_id]);
}

fn saved_direct_followup_edit() -> (tempfile::TempDir, Runtime, PathBuf, String) {
    let (temp, mut runtime, path) = source();
    let first = &runtime.state.executions[0];
    let original = fs::read_to_string(&path).unwrap().replace(
        r#""timestamp":5"#, &format!(r#""timestamp":{}"#, first.started_at),
    );
    runtime.intervene("task", "Removed turn").unwrap();
    let next = runtime.jobs().unwrap().remove(0).execution;
    let raw = original + &line(json!({
        "type":"message","id":"u3","parentId":"a2",
        "message":{"role":"user","timestamp":next.started_at,"content":"Removed turn"}
    })) + &reply("a3", "u3", next.started_at, "Removed answer");
    fs::write(&path, &raw).unwrap();
    runtime.finish(&next, Ok((String::new(), "done".into()))).unwrap();
    runtime.edit_node_message("task", &next.id, "Removed turn", "Replace", None).unwrap();
    (temp, runtime, path, raw)
}

#[test]
fn pending_direct_edit_recovers_an_interrupted_marker_before_fork_and_export() {
    for fork in [true, false] {
        let (_temp, runtime, path, raw) = saved_direct_followup_edit();
        let complete = fs::read_to_string(&path).unwrap();
        let marker = complete.strip_prefix(&raw).unwrap();
        assert!(marker.contains("pi-n-edit"));
        // Lose the last append, or leave a torn JSON line, then reopen SQLite.
        fs::write(&path, if fork { &raw } else { &complete[..raw.len() + marker.len()/2] }).unwrap();
        let root = runtime.root.clone();
        drop(runtime);
        let recovered = Runtime::open(&root).unwrap();
        if fork {
            let child = import(&recovered, None, "serial").unwrap();
            let (file, _) = session_export::main_session_file(&root, &child).unwrap().unwrap();
            let history = fs::read_to_string(file).unwrap();
            assert!(history.contains("Follow-up") && !history.contains("Removed"));
        }
        for _ in 0..2 {
            let (file, _) = session_export::export_source(&root, &recovered.state).unwrap().unwrap();
            assert_eq!(fs::read_to_string(file).unwrap(), complete);
        }
        assert_eq!(fs::read_to_string(&path).unwrap(), complete);
    }
}

#[test]
fn pending_direct_edit_cannot_repair_foreign_progress_or_an_older_generation() {
    let (_temp, mut runtime, path, raw) = saved_direct_followup_edit();
    let old = runtime.state.clone();
    let complete = fs::read_to_string(&path).unwrap();
    let foreign = raw.clone() + &reply("foreign", "a3", 50, "preserve");
    fs::write(&path, &foreign).unwrap();
    assert!(session_export::export_source(&runtime.root, &old).is_err());
    assert!(import(&runtime, None, "graph").is_err());
    assert_eq!(fs::read_to_string(&path).unwrap(), foreign);
    fs::write(&path, &complete).unwrap();
    let first = old.executions[0].id.clone();
    runtime.edit_node_message("task", &first, "Opening", "New opening", None).unwrap();
    // A slow export still holds the first cut. Even an identical file and
    // prefix cannot authorize replay of a marker superseded in SQLite.
    fs::write(&path, &raw).unwrap();
    assert!(session_export::export_source(&runtime.root, &old).is_err());
    assert!(session_export::export_source(&runtime.root, &runtime.state).is_err());
    assert_eq!(fs::read_to_string(&path).unwrap(), raw);
}

#[test]
fn pending_direct_edit_without_a_marker_is_unsupported_and_leaves_the_session_untouched() {
    let (_temp, runtime, path, _) = saved_direct_followup_edit();
    let before = fs::read(&path).unwrap();
    let edit = runtime.state.pending_node_edit("task").unwrap();
    let mut invalid = json!(edit);
    invalid["session_cut"].as_object_mut().unwrap().remove("marker").unwrap();
    let error = serde_json::from_value::<EventKind>(invalid).unwrap_err();
    assert!(error.to_string().contains("marker"), "{error}");
    assert_eq!(fs::read(&path).unwrap(), before);
}

#[test]
fn checkpoint_cannot_choose_a_superseded_attempt_even_for_a_live_reply() {
    let (_temp, mut runtime, path) = source();
    let original = runtime.state.executions[0].clone();
    runtime.intervene("task", "Continue").unwrap();
    let next = runtime.jobs().unwrap().remove(0);
    assert_eq!(next.execution.session_id, original.session_id);
    runtime
        .state
        .superseded_execution_ids
        .push(original.id.clone());
    let checkpoint = Checkpoint {
        execution_id: Some(original.id),
        entry_id: Some("a1".into()),
        timestamp: Some(10),
    };
    let before = fs::read(&path).unwrap();
    assert!(import(&runtime, Some(&checkpoint), "graph").is_err());
    assert_eq!(fs::read(path).unwrap(), before);
    assert_eq!(
        runtime.store.runs().unwrap(),
        vec![runtime.state.run_id.clone()]
    );
}

#[test]
fn stale_or_ambiguous_checkpoints_do_not_create_runs() {
    let (_temp, runtime, path) = source();
    let original = fs::read_to_string(&path).unwrap();
    let broken = original.replace("\"parentId\":\"u2\",", "");
    assert_ne!(broken, original);
    fs::write(&path, broken).unwrap();
    assert!(
        import(&runtime, None, "serial").is_err(),
        "missing parentId is not an explicit root"
    );
    fs::write(&path, &original).unwrap();
    let point = Checkpoint {
        execution_id: None,
        timestamp: Some(15),
        entry_id: None,
    };
    assert!(import(&runtime, Some(&point), "serial").is_err());
    fs::write(path, original + &reply("collision", "a2", 10, "same")).unwrap();
    let duplicate = Checkpoint {
        timestamp: Some(10),
        ..point
    };
    assert!(import(&runtime, Some(&duplicate), "serial").is_err());
    assert_eq!(
        runtime.store.runs().unwrap(),
        vec![runtime.state.run_id.clone()]
    );
}

#[test]
fn branch_receipt_commits_with_child_and_follows_its_lifetime() {
    for mode in ["graph", "serial"] {
        let (_temp, runtime, _) = source();
        let root = runtime.root.clone();
        let parent = runtime.state.run_id.clone();
        let service = service(runtime);
        let receipts = receipt_owner(&service).unwrap();
        let command = commands::lookup("branch_conversation").unwrap();
        let body = json!({"runId":parent,"mode":mode,"detail":"metadata"});
        let admit = || {
            let token = format!("{}:{}:{}", receipts.epoch(), crate::model::now(), Uuid::new_v4());
            let api_transport::Begin::New(guard) = receipts.begin(&token, command, &body, 1421, "test")
                else { panic!("fresh admission refused") };
            (token, guard)
        };
        let db = rusqlite::Connection::open(root.join("events.sqlite")).unwrap();
        db.execute_batch("CREATE TRIGGER abort_branch BEFORE INSERT ON operation_receipts
            BEGIN SELECT RAISE(ABORT,'branch receipt unavailable'); END;").unwrap();
        let (failed, mut guard) = admit();
        let error = command.dispatch_admitted(&service, body.clone(), Some(&mut guard)).unwrap_err();
        assert!(error.message.contains("branch receipt unavailable"), "{error}");
        drop(guard);
        {
            let runtime = service.runtime.lock().unwrap();
            assert_eq!(runtime.store.runs().unwrap(), vec![parent.clone()]);
            assert!(runtime.store.read_receipt(&failed, crate::model::now()).unwrap().is_none());
        }
        db.execute_batch("DROP TRIGGER abort_branch").unwrap();
        let (token, mut guard) = admit();
        let projected = command.dispatch_admitted(&service, body.clone(), Some(&mut guard)).unwrap();
        let child = projected["runId"].as_str().unwrap().to_owned();
        assert_ne!(child, parent);
        // The child is committed. Removing the source before the HTTP reply
        // cannot retire the child's receipt or release the original token.
        delete_run(parent, &service).unwrap();
        guard.finish(500, &json!({"error":"projection lost"}));
        assert_eq!(receipts.status(&token)["outcome"]["runId"], child);
        drop((db, service, receipts));
        let reopened = service_responsiveness_tests::primary(&root);
        let fresh = receipt_owner(&reopened).unwrap();
        assert_eq!(fresh.status(&token)["outcome"]["runId"], child);
        assert!(matches!(fresh.begin(&token, command, &body, 1421, "again"), api_transport::Begin::Reply(409, _)));
        let branch = service_for_run(&reopened, &child, false).unwrap();
        delete_run(child, &branch).unwrap();
        assert_eq!(fresh.status(&token)["state"], "unknown");
    }
}
