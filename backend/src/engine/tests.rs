use super::*;
use crate::model::Config;
use std::sync::Mutex;

static ENV_LOCK: Mutex<()> = Mutex::new(());

pub(super) fn lock_env() -> std::sync::MutexGuard<'static, ()> {
    ENV_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[test]
fn empty_feedback_verdict_is_rejected_and_uses_rule_prompt() {
    assert_eq!(
        feedback("<FEEDBACK>").unwrap_err(),
        "Feedback cannot be empty."
    );
    assert_eq!(
        feedback_body("   \n  <FEEDBACK>  \n").unwrap_err(),
        "Feedback cannot be empty."
    );
    assert!(!feedback("<ACCEPT>").unwrap());
    assert!(feedback("Fix auth.rs.\n<FEEDBACK>").unwrap());
    assert_eq!(feedback_body("  Fix auth.rs.\r\n  <FEEDBACK>  ").unwrap(), "  Fix auth.rs.");
    assert!(EMPTY_FEEDBACK_REPAIR_PROMPT.starts_with("Feedback cannot be empty.\n"));
    assert!(EMPTY_FEEDBACK_REPAIR_PROMPT.contains(
            "End your response with exactly one standalone final line:\n<ACCEPT>\nor\n<FEEDBACK>\nIf sending <FEEDBACK>, clearly describe the additional instruction for the target before the marker."
        ));
}

#[test]
fn cold_and_resumed_hosts_drop_parent_state_before_binding_a_task() {
    let mut command = std::process::Command::new("pi");
    command
        .env("PI_N_EXECUTION_CONTRACT", "outer-contract")
        .env("PI_N_ACTIVE_RUN_ID", "outer")
        .env("PI_N_PLANNER_RPC_TOKEN", "outer-token")
        .env("PI_N_COMMAND_PROJECT", "1")
        .env("PI_N_CONTINUE_INTERRUPTED", "true")
        .env("PI_N_AGENT_KIND", "serial");
    bind_session_environment(&mut command, &[]);
    assert!(command.get_envs().all(|(key, value)| if key == "PI_N_EXECUTION_CONTRACT" {
        value.and_then(|v| v.to_str()) == Some(crate::execution_contract::binding())
    } else {
        value.is_none()
    }));
    bind_session_environment(
        &mut command,
        &[
            ("PI_N_ACTIVE_RUN_ID", "current".into()),
            ("PI_N_AGENT_KIND", "node".into()),
            ("PI_N_COMMAND_RUN_ID", "stale".into()),
            ("PI_N_TIMEOUT_RUN_ID", "stale".into()),
        ],
    );
    let active: HashMap<_, _> = command
        .get_envs()
        .filter_map(|(key, value)| Some((key.to_str()?, value?.to_str()?)))
        .collect();
    assert_eq!(
        active,
        HashMap::from([("PI_N_ACTIVE_RUN_ID", "current"), ("PI_N_AGENT_KIND", "node"),
            ("PI_N_EXECUTION_CONTRACT", crate::execution_contract::binding())])
    );
}

#[test]
fn compile_tool_args_only_apply_role_restrictions() {
    for requested in [None, Some("+codemode")] {
        assert!(PiRole::Planner.tool_args(requested).is_empty());
        assert_eq!(
            PiRole::Merger.tool_args(requested),
            ["--tools", "read,write,bash,edit"]
        );
    }
    assert!(PiRole::NodeAgent.tool_args(None).is_empty());
    assert_eq!(
        PiRole::NodeAgent.tool_args(Some("+codemode")),
        ["--tools", "+codemode"]
    );
    for role in [PiRole::Planner, PiRole::NodeAgent, PiRole::Merger] {
        assert_eq!(role.tool_args(Some("")), ["--no-tools"]);
    }
}

#[cfg(feature = "fixture")]
fn test_python() -> String {
    #[cfg(windows)]
    {
        // Windows' python3.exe on PATH may be the Microsoft Store alias.
        for (program, launcher_args) in [
            ("py", &["-3"][..]),
            ("python", &[][..]),
            ("python3", &[][..]),
        ] {
            if let Ok(output) = std::process::Command::new(program)
                .args(launcher_args)
                .args(["-c", "import sys; print(sys.executable)"])
                .env("PYTHONIOENCODING", "utf-8")
                .output()
            {
                if output.status.success() {
                    return String::from_utf8_lossy(&output.stdout).trim().into();
                }
            }
        }
        panic!("Python 3 is required to run Pi fixture tests on Windows");
    }
    #[cfg(not(windows))]
    {
        "python3".into()
    }
}

#[cfg(feature = "fixture")]
#[test]
fn node_settings_reach_the_agent_without_modifying_the_user_message() {
    let _guard = lock_env();
    let temp = tempfile::tempdir().unwrap();
    let script = temp.path().join("capture_task.py");
    fs::write(&script, r#"import json, os, sys
assert 'PI_N_NODE_NAME' not in os.environ, 'node identity must not reach the agent process'
text = sys.stdin.read()
print(json.dumps({'type':'message_end','message':{'role':'assistant','content':[{'type':'text','text':json.dumps({'task':text,'feedback':os.environ.get('PI_N_FEEDBACK_SOURCE'),'isolation':os.environ.get('PI_N_ISOLATED_WORKSPACES_ENABLED')})}]}}), flush=True)
"#).unwrap();
    let mut config = Config {
        feedback_enabled: false,
        environment: None,
        engine: "pi".into(),
        pi_command: test_python(),
        pi_args: vec!["-u".into(), script.to_string_lossy().into_owned()],
        repository: temp.path().to_string_lossy().into(),
        model: "mock/model".into(),
        thinking_level: "medium".into(),
        post_task_review: false,
        isolated_workspaces_enabled: false,
        max_parallel: 1,
        max_feedback: 3,
        auto_approve: false,
        role_models: Default::default(),
    };
    let execution = Execution {
        merger_target: None,
        id: uuid::Uuid::new_v4().to_string(),
        node: "review".into(),
        revision: 1,
        attempt: 1,
        session_id: uuid::Uuid::new_v4().to_string(),
        worktree: temp.path().to_string_lossy().into(),
        before: String::new(),
        workspace_lineage: vec![],
        after: None,
        status: "running".into(),
        input: None,
        result: None,
        output: String::new(),
        output_bytes: 0,
        pid: None,
        started_at: 0,
        completed_at: None,
        metrics: None,
    };
    let task = "/inspect the result";
    for (feedback_source, isolate) in [(false, true), (true, false)] {
        config.isolated_workspaces_enabled = isolate;
        let captured = execute(
            "",
            &config,
            &execution,
            ExecutionInput::Text { text: task, literal_slash: true },
            feedback_source,
            AgentKind::Node,
            None,
            false,
            None,
            temp.path(),
            |_| {},
        )
        .unwrap();
        let captured: serde_json::Value = serde_json::from_str(&captured).unwrap();
        assert_eq!(captured["task"], task);
        assert_eq!(captured["feedback"], feedback_source.to_string());
        assert_eq!(captured["isolation"], isolate.to_string());
    }
}

#[cfg(not(feature = "fixture"))]
#[test]
fn prewarm_never_follows_a_redirect_or_substitutes_another_workspace() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let id = uuid::Uuid::new_v4().to_string();
    let dir = root.join("planner-sessions").join(&id);
    let redirect = root.join("sessions").join(&id);
    fs::create_dir_all(&dir).unwrap();
    fs::create_dir_all(redirect.parent().unwrap()).unwrap();
    let path = dir.join(format!("pi_n_{id}.jsonl"));
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository":root, "model":"test/model"
    })).unwrap();
    let write = |cwd: &Path| fs::write(&path, format!("{}\n", serde_json::json!({
        "type":"session","version":3,"piNFormat":1,"piNRunId":id,"id":id,"cwd":cwd
    }))).unwrap();
    write(&root);
    crate::path_safety::directory_link(&dir, &redirect);
    assert!(node_key(&config, &root, &redirect, &id).is_err());
    crate::path_safety::remove_directory_link(&redirect);
    write(&root.join("wrong"));
    assert!(node_key(&config, &root, &dir, &id).is_err());
}

#[cfg(not(feature = "fixture"))]
fn warm_session() -> (tempfile::TempDir, PathBuf, NodeKey, SessionStamp) {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let id = uuid::Uuid::new_v4().to_string();
    let path = root.join(format!("pi_n_{id}.jsonl"));
    fs::write(&path, format!("{}\n{{}}\n", serde_json::json!({
        "type":"session","version":3,"piNFormat":1,"piNRunId":id,"id":id,"cwd":root
    }))).unwrap();
    let (before, _) = session_stamp(&root, &id, &root, None).unwrap();
    let key = NodeKey {
        cwd: root.clone(), session_dir: root, session_id: id, model: "p/m".into(),
        thinking: "high".into(), source_alias: String::new(),
    };
    (temp, path, key, before)
}

#[cfg(not(feature = "fixture"))]
#[test]
fn prewarm_session_hash_allows_one_background_preference() {
    let (_temp, path, key, stamp) = warm_session();
    let before = fs::read_to_string(&path).unwrap();
    let policy = r#"{"type":"custom","customType":"pi-timeout:background","data":false}"#;
    let check = |suffix: &str| {
        fs::write(&path, format!("{before}{suffix}\n")).unwrap();
        startup_session_hash(&key, stamp)
    };
    fs::write(&path, format!("{before}{policy}\n")).unwrap();
    let (expected, _) = session_stamp(&key.session_dir, &key.session_id, &key.cwd, None).unwrap();
    assert_eq!(check(policy), Ok(expected));
    assert!(check(&policy.replace("false", "true")).is_ok());
    assert!(check(&policy.replace("false", "null")).is_err());
    assert!(check(&policy.replace("pi-timeout:background", "other")).is_err());
    assert!(check(&format!("{policy}\n{policy}")).is_err());
    assert!(check(&format!("{{\"type\":\"message\"}}\n{policy}")).is_err());
    fs::write(&path, before.replace("{}", "[]")).unwrap();
    assert!(startup_session_hash(&key, stamp).is_err());
    fs::rename(&path, path.with_extension("old")).unwrap();
    fs::write(&path, &before).unwrap();
    assert!(startup_session_hash(&key, stamp).is_err());
}

#[cfg(not(feature = "fixture"))]
#[test]
fn prewarm_session_hash_accepts_provider_ids_with_slashes() {
    let provider = "http://127.0.0.1:8080/v1";
    let model = format!("{provider}/local");
    let (_temp, path, mut key, stamp) = warm_session();
    let appended = format!(
        "{}\n{}\n",
        serde_json::json!({
            "type": "model_change", "provider": provider, "modelId": "local"
        }),
        serde_json::json!({
            "type": "thinking_level_change", "thinkingLevel": "high"
        })
    );
    fs::OpenOptions::new().append(true).open(path).unwrap().write_all(appended.as_bytes()).unwrap();
    key.model = model;
    assert!(startup_session_hash(&key, stamp).is_ok());
    key.model = format!("{provider}/other");
    assert!(startup_session_hash(&key, stamp).is_err());
}

#[cfg(not(feature = "fixture"))]
#[test]
#[ignore = "requires an isolated real Pi process and warm-node slot"]
fn serial_node_prewarm_reuses_session_and_rejects_modified_history() {
    use std::io::Read;
    let _guard = lock_env();
    let temp = tempfile::tempdir().unwrap();
    invalidate_warm_node();
    let repository = temp.path().join("repository");
    fs::create_dir(&repository).unwrap();
    // The warm Pi process does not receive the subsequent request's env.
    // Observe what an actual extension sees when the backend inherited a
    // feedback-source flag from its parent.
    let extensions = repository.join(".pi").join("extensions");
    fs::create_dir_all(&extensions).unwrap();
    let marker = temp.path().join("feedback-env.txt");
    fs::write(
            extensions.join("feedback-env.ts"),
            format!(
                "import {{ writeFileSync }} from 'node:fs';\nexport default function() {{ writeFileSync({}, process.env.PI_N_FEEDBACK_SOURCE ?? 'cleared'); }}\n",
                serde_json::to_string(&marker.to_string_lossy()).unwrap()
            ),
        ).unwrap();
    let session_dir = temp.path().join("sessions");
    fs::create_dir(&session_dir).unwrap();
    let session_id = uuid::Uuid::new_v4().to_string();
    let run_id = uuid::Uuid::new_v4().to_string();
    let session_file = session_dir.join(format!("2026-01-01T00-00-00-000Z_{session_id}.jsonl"));
    fs::write(&session_file, format!("{}\n{}\n{}\n",
            serde_json::json!({
                "type": "session", "version": 3, "id": session_id,
                "piNFormat": 1, "piNRunId": run_id,
                "timestamp": "2026-01-01T00:00:00.000Z", "cwd": repository,
            }),
            serde_json::json!({"type":"model_change", "id":"model-1", "parentId":null,
                "timestamp":"2026-01-01T00:00:01.000Z", "provider":"openai-codex", "modelId":"gpt-6-sol"}),
            serde_json::json!({"type":"thinking_level_change", "id":"thinking-1", "parentId":"model-1",
                "timestamp":"2026-01-01T00:00:02.000Z", "thinkingLevel":"high"}),
        )).unwrap();
    let config = Config {
        feedback_enabled: false,
        environment: None,
        repository: repository.to_string_lossy().into(),
        model: "openai-codex/gpt-6-sol".into(),
        post_task_review: false,
        isolated_workspaces_enabled: false,
        thinking_level: "high".into(),
        max_parallel: 1,
        max_feedback: 0,
        auto_approve: false,
        role_models: Default::default(),
    };
    let inherited_feedback = std::env::var_os("PI_N_FEEDBACK_SOURCE");
    std::env::set_var("PI_N_FEEDBACK_SOURCE", "true");
    warm_node(
        ExecutionConfig::from(&config),
        repository.clone(),
        session_dir.clone(),
        session_id.clone(),
    );
    assert!(WARM_NODE.get().unwrap().wait_idle(Duration::from_secs(30)));
    if let Some(value) = inherited_feedback {
        std::env::set_var("PI_N_FEEDBACK_SOURCE", value);
    } else {
        std::env::remove_var("PI_N_FEEDBACK_SOURCE");
    }
    assert_eq!(fs::read_to_string(&marker).unwrap(), "cleared");
    let mut other = config.clone();
    other.model = "other/model".into();
    assert!(claim_warm_node(&other, &repository, &session_dir, &session_id).is_none());
    let mut worker = process_control::with_owner("warm-node-test", || {
        claim_warm_node(&config, &repository, &session_dir, &session_id)
    })
    .unwrap();
    let mut stdin = worker.child.stdin.take().unwrap();
    writeln!(
        stdin,
        "{}",
        serde_json::json!({"id":"probe", "type":"get_state"})
    )
    .unwrap();
    stdin.flush().unwrap();
    let mut stdout = worker.stdout;
    let response = (&mut stdout)
        .lines()
        .map(|line| serde_json::from_str::<Value>(&line.unwrap()).unwrap())
        .find(|event| event["id"] == "probe")
        .unwrap();
    assert_eq!(response["success"], true);
    drop(stdin);
    stdout.read_to_string(&mut String::new()).unwrap();
    let status = worker.child.wait().unwrap();
    let stderr = worker
        .stderr
        .as_mut()
        .map(prewarm::StderrForwarder::diagnostics_after_exit)
        .unwrap_or_default();
    assert!(status.success(), "{status}: {stderr}");

    warm_node(
        ExecutionConfig::from(&config),
        repository.clone(),
        session_dir.clone(),
        session_id.clone(),
    );
    assert!(WARM_NODE.get().unwrap().wait_idle(Duration::from_secs(30)));
    fs::write(
        &session_file,
        format!(
            "{}\n",
            serde_json::json!({
                "type": "session", "version": 3, "id": session_id,
                "piNFormat": 1, "piNRunId": run_id,
                "timestamp": "2026-01-02T00:00:00.000Z", "cwd": repository,
            })
        ),
    )
    .unwrap();
    assert!(claim_warm_node(&config, &repository, &session_dir, &session_id).is_none());
    invalidate_warm_node();
}

#[cfg(feature = "fixture")]
#[test]
fn tool_file_evidence_uses_the_rpc_stream_without_forwarding_internal_requests() {
    let temp = tempfile::tempdir().unwrap();
    let script = temp.path().join("file-evidence-rpc.py");
    fs::write(&script, r#"import json, sys
from pathlib import Path

def emit(**event): print(json.dumps(event), flush=True)

def observe(phase, call='tool'):
    emit(type='extension_ui_request', method='confirm', title='pi-n:tool-file-evidence:v1',
         id=phase, message=json.dumps({'phase':phase,'id':call,**({'tool':'bash','args':args} if phase=='begin' else {})}))
    assert json.loads(sys.stdin.readline()) == {'type':'extension_ui_response','confirmed':True,'id':phase}

prompt = json.loads(sys.stdin.readline())
emit(type='response', id=prompt['id'], success=True)
args = {'command':'echo new >> file.txt'}
observe('begin')
Path('file.txt').write_bytes(b'old\nnew\n')
observe('finish')
emit(type='tool_execution_end', toolCallId='tool', toolName='bash', isError=False)
args = {'command':'cat input > late.txt', 'background':False}
emit(type='tool_execution_start', toolCallId='later', toolName='bash', args=args)
observe('begin', 'later')
Path('late.txt').write_bytes(b'first\n')
for _ in range(2): emit(type='pi_n_bash_jobs', pending=1, waking=False, toolCallId='later', toolName='bash', jobId='job')
# A third-party hook can replace the receipt and request an early finish.
observe('finish', 'later')
receipt = {'details':{}, 'content':[{'type':'text','text':'receipt-only'}]}
emit(type='tool_execution_end', toolCallId='later', toolName='bash', result=receipt, isError=False)
emit(type='message_end', message=dict(role='toolResult', toolName='bash', toolCallId='later', isError=False, **receipt))
emit(type='agent_settled')
# Force the host to process the receipt before the late write.
observe('discard', 'barrier')
Path('late.txt').write_bytes(b'first\nsecond\n')
if prompt['message'] == 'crash': sys.exit(1)
emit(type='pi_n_bash_result', toolCallId='later', toolName='bash', jobId='job', isError=True, durationMs=900,
     result={'content':[{'type':'text','text':'failed'}],
             'details':{'exitCode':7,'bashStatus':'failed','backgroundStatus':'failed','truncation':{'truncated':False}}})
emit(type='pi_n_bash_jobs', pending=0, waking=False)
emit(type='message_end', message={'role':'assistant','content':[{'type':'text','text':'Done'}]})
emit(type='agent_settled')
sys.stdin.read()
"#).unwrap();
    fs::write(temp.path().join("file.txt"), "old\n").unwrap();
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": temp.path(), "model": "mock/model", "piCommand": test_python(),
        "piArgs": ["-u", script.to_str().unwrap()],
    }))
    .unwrap();
    let launch = |task: &str, output: &mut String| run_pi(
        PiRequest {
            role: PiRole::NodeAgent,
            config: &config,
            cwd: temp.path(),
            task: task.into(),
            // Without an execution ID, node RPC uses only the directory basename.
            session_dir: &temp.path().join("tool-file-evidence"),
            extension: None,
            tools: None,
            session_id: None,
            thinking: None,
            system_prompt: None,
            images: None,
            binding: ExecutionBinding {
                agent_kind: Some(AgentKind::Serial),
                test_environment: vec![("PI_N_TEST_NODE_RPC", "1".into())],
                ..Default::default()
            },
        },
        |line| output.push_str(&line),
    );
    let mut output = String::new();
    launch("test", &mut output).unwrap();
    assert!(!output.contains("extension_ui_request"));
    let root = temp.path().to_str().unwrap();
    let summary =
        crate::file_changes::parse_jsonl_file_changes(&output, Some(&crate::model::Actor::Task("worker".into())), "exec", root, root, false);
    assert_eq!((summary.total_files, summary.total_additions), (2, 3));
    assert!(!output.contains("receipt-only") && !output.contains("pi_n_bash_result"));
    let compact = crate::compact_transcript::compact_transcript_chunk(&output, 0, false);
    for log in [&output, &compact] {
        let calls: Vec<_> = log.lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .filter(|e| e["toolCallId"] == "later")
            .collect();
        assert_eq!(calls.len(), 3);
        assert_eq!(calls[0]["args"]["background"], false);
        assert_eq!(calls[1]["type"], "pi_n_bash_backgrounded");
        assert_eq!(calls[2]["type"], "tool_execution_end");
        // A paged history can start after the backgrounded marker.
        assert_eq!(calls[2]["result"]["details"]["backgroundStatus"], "failed");
    }
    let ends: Vec<_> = output.lines().filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|e| e["type"] == "tool_execution_end" && e["toolCallId"] == "later").collect();
    assert_eq!(ends.len(), 1);
    assert_eq!(ends[0]["result"]["details"]["exitCode"], 7);
    assert_eq!(ends[0]["piNFileEvidence"]["late.txt"]["item"]["additions"], 2);

    fs::remove_file(temp.path().join("late.txt")).unwrap();
    output.clear();
    assert!(launch("crash", &mut output).is_err());
    let interrupted = output.lines().filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .find(|e| e["type"] == "tool_execution_end" && e["toolCallId"] == "later").unwrap();
    assert_eq!(interrupted["isError"], true);
    assert_eq!(interrupted["result"]["details"]["backgroundStatus"], "stopped");
    assert_eq!(interrupted["piNFileCoverageIncomplete"], true);
    assert_eq!(interrupted["piNFileEvidence"]["late.txt"]["item"]["additions"], 2);
}

#[cfg(feature = "fixture")]
#[test]
fn tool_output_projection_in_real_rpc_reader_bounds_only_the_display_log() {
    let temp = tempfile::tempdir().unwrap();
    let script = temp.path().join("large_tool_rpc.py");
    fs::write(&script, r#"import json, sys
request = json.loads(sys.stdin.readline())
print(json.dumps({'type':'response','id':request['id'],'success':True}), flush=True)
for i in range(2000):
    print(json.dumps({'type':'message_update','usage':{'totalTokens':42},'assistantMessageEvent':{'type':'thinking_delta','contentIndex':0,'delta':'中🚀'}}), flush=True)
    print(json.dumps({'type':'message_update','assistantMessageEvent':{'type':'toolcall_delta','contentIndex':1,'delta':'unused JSON fragment'}}), flush=True)
text = 'head ' + 'x' * 1200000 + ' original tail'
with open('original-tool-result.txt', 'w', encoding='utf-8') as f: f.write(text)
print(json.dumps({'type':'tool_execution_start','toolCallId':'one','toolName':'bash','args':{'command':'long job'}}), flush=True)
for i in range(200):
    print(json.dumps({'type':'tool_execution_update','toolCallId':'one','toolName':'bash','partialResult':{'content':[{'type':'text','text':text[:32000]}]}}), flush=True)
result = {'content':[{'type':'text','text':text}],'details':{'exitCode':0}}
print(json.dumps({'type':'tool_execution_end','toolCallId':'one','toolName':'bash','durationMs':42,'result':result,'isError':False}), flush=True)
message = {'role':'toolResult','toolCallId':'one','isError':False,'content':result['content']}
print(json.dumps({'type':'message_end','message':message}), flush=True)
print(json.dumps({'type':'agent_end','messages':[message]}), flush=True)
print(json.dumps({'type':'message_end','message':{'role':'assistant','content':[{'type':'text','text':'FINAL_UNCHANGED'}],'usage':{'totalTokens':42},'model':'mock/model'}}), flush=True)
print(json.dumps({'type':'agent_settled'}), flush=True)
sys.stdin.read()
"#).unwrap();
    let config = Config {
        feedback_enabled: false,
        environment: None,
        engine: "pi".into(),
        pi_command: test_python(),
        pi_args: vec!["-u".into(), script.to_string_lossy().into_owned()],
        repository: temp.path().to_string_lossy().into(),
        model: "mock/model".into(),
        thinking_level: "medium".into(),
        max_parallel: 1,
        max_feedback: 0,
        auto_approve: false,
        role_models: Default::default(),
        post_task_review: false,
        isolated_workspaces_enabled: false,
    };
    let mut output = String::new();
    let result = run_pi(
        PiRequest {
            role: PiRole::Planner,
            config: &config,
            cwd: temp.path(),
            task: "test".into(),
            session_dir: &temp.path().join("session"),
            extension: None,
            tools: Some(""),
            session_id: None,
            thinking: None,
            binding: ExecutionBinding {
                test_environment: vec![("PI_N_TEST_NODE_RPC", "1".into())],
                ..Default::default()
            },
            system_prompt: None,
            images: None,
        },
        |line| output.push_str(&line),
    )
    .unwrap();
    assert_eq!(result, "FINAL_UNCHANGED");
    assert!(
        fs::read_to_string(temp.path().join("original-tool-result.txt"))
            .unwrap()
            .ends_with("original tail")
    );
    assert!(
        fs::metadata(temp.path().join("original-tool-result.txt"))
            .unwrap()
            .len()
            > 1_000_000
    );
    let events: Vec<Value> = output
        .lines()
        .filter_map(|line| serde_json::from_str(line).ok())
        .collect();
    let deltas: Vec<_> = events
        .iter()
        .filter(|event| event["type"] == "message_update")
        .collect();
    assert!(
        deltas.len() < 100,
        "tiny deltas must be coalesced by the actual reader"
    );
    assert!(deltas.iter().all(|event| event.get("usage").is_none()));
    let thinking: String = deltas
        .iter()
        .map(|event| event["assistantMessageEvent"]["delta"].as_str().unwrap())
        .collect();
    assert_eq!(thinking, "中🚀".repeat(2000));
    let updates: Vec<_> = events
        .iter()
        .filter(|event| event["type"] == "tool_execution_update")
        .collect();
    assert_eq!(updates.len(), 1);
    assert!(updates[0].get("partialResult").is_none());
    let tool = events
        .iter()
        .find(|event| event["type"] == "tool_execution_end")
        .unwrap();
    let preview = tool["result"]["content"][0]["text"].as_str().unwrap();
    assert!(preview.len() <= 100 * 1024);
    assert!(preview.ends_with("\n..."));
    assert_eq!(tool["result"]["details"]["displayTruncated"], true);
    assert_eq!(tool["result"]["details"]["exitCode"], 0);
    assert_eq!(tool["durationMs"], 42);
    assert!(
        output.len() < 400 * 1024,
        "repeated progress and aggregate copies must not restore giant output"
    );
    let metrics = crate::model::parse_execution_metrics(&output, 0, 0);
    assert_eq!(metrics.usage.total_tokens, 42);
    assert_eq!(metrics.assistant_messages, 1);
    assert_eq!(metrics.tools, 1);
    assert_eq!(metrics.model.as_deref(), Some("mock/model"));
}

#[cfg(not(feature = "fixture"))]
#[test]
fn dropping_the_guard_does_not_kill_a_held_boundary() {
    let temp = tempfile::tempdir().unwrap();
    let bg = temp.path().join("bg.js");
    let pidfile = temp.path().join("pid");
    fs::write(
            &bg,
            "require('node:fs').writeFileSync(process.argv[2], String(process.pid)); setTimeout(()=>{}, 60000);",
        )
        .unwrap();
    let launcher = r#"const fs=require('node:fs'),{spawn}=require('node:child_process');
const [bg,pidfile]=process.argv.slice(1);
const child=spawn(process.execPath,[bg,pidfile],{stdio:'ignore',detached:process.platform==='win32'});
child.once('error',()=>process.exit(1));
child.unref();
const deadline=setTimeout(()=>process.exit(2),5000);
const ready=setInterval(()=>{if(fs.existsSync(pidfile)){clearInterval(ready);clearTimeout(deadline);}},10);"#;
    let mut command = std::process::Command::new(crate::native::trusted_node().unwrap());
    command.args(["-e", launcher]).arg(&bg).arg(&pidfile);
    process_control::configure_command(&mut command);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut child = command.spawn().unwrap();
    let tree = process_control::track(&child).unwrap();
    assert!(child.wait().unwrap().success());
    assert!(
        pidfile.is_file(),
        "the background child must start before its parent exits"
    );
    // A held boundary keeps a clone, exactly as the registry does.
    let held = tree.clone();
    drop(ProcessGuard(tree.clone()));
    assert!(
        held.has_live_members(),
        "the guard must not kill a boundary held elsewhere"
    );
    held.terminate();
}

#[cfg(not(feature = "fixture"))]
#[test]
fn finish_turn_parks_a_settled_serial_shell() {
    let temp = tempfile::tempdir().unwrap();
    let mut command = if cfg!(windows) {
        let mut command = std::process::Command::new("cmd");
        command.args(["/C", "ping 127.0.0.1 -n 30 > NUL"]);
        command
    } else {
        let mut command = std::process::Command::new("sh");
        command.args(["-c", "sleep 30"]);
        command
    };
    process_control::configure_command(&mut command);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let child = command.spawn().unwrap();
    let tree =
        process_control::with_owner("linger-run", || process_control::track(&child).unwrap());
    let (line_tx, receiver) = host::pipe();
    let (_input_tx, input_receiver) = mpsc::channel::<Result<(), std::io::Error>>();
    let (rpc_tx, rpc_rx) = mpsc::channel::<String>();
    let parked = thread::spawn(move || {
        let frame: Value = serde_json::from_str(&rpc_rx.recv().unwrap()).unwrap();
        assert_eq!(frame["message"], crate::execution_contract::Command::Park {}.encode());
        let reply = serde_json::json!({"type":"response","command":"prompt","id":frame["id"],
            "success":true,"data":{"disposition":"handled"}});
        line_tx.send((false, reply.to_string())).unwrap();
    });
    let channels = SessionChannels {
        receiver,
        input_receiver,
        rpc_sender: Some(rpc_tx),
        rpc_pending: Some(Arc::new(Mutex::new(HashMap::new()))),
        rpc_ui: Arc::new(Mutex::new(composer::CommandUi::default())),
        display: Default::default(),
        #[cfg(not(feature = "fixture"))]
        opening: Default::default(),
        parked: Arc::new(AtomicBool::new(true)),
    };
    let session_dir = temp.path().join("session");
    let config = Config {
        feedback_enabled: false,
        repository: temp.path().to_string_lossy().into(),
        model: "mock/model".into(),
        thinking_level: "medium".into(),
        role_models: Default::default(),
        max_parallel: 1,
        max_feedback: 0,
        auto_approve: false,
        post_task_review: false,
        isolated_workspaces_enabled: false,
        environment: None,
    };
    let mut request = PiRequest {
        role: PiRole::NodeAgent,
        config: &config,
        cwd: temp.path(),
        task: "task".into(),
        session_dir: &session_dir,
        extension: None,
        tools: None,
        session_id: Some("linger-session"),
        thinking: Some("medium"),
        binding: ExecutionBinding { agent_kind: Some(AgentKind::Serial), ..Default::default() },
        system_prompt: None,
        images: None,
    };
    assert!(
        is_source_native_agent(&request),
        "Serial source execution keeps host Bash environment setup"
    );
    request.binding.agent_kind = Some(AgentKind::Node);
    assert!(
        is_source_native_agent(&request),
        "source-direct Graph Node Agents also retain host temp bindings"
    );
    assert!(
        serial_linger_key(&request).is_none(),
        "source-bound Node Agents are not Serial"
    );
    request.binding.agent_kind = Some(AgentKind::Serial);
    let outcome = TurnOutcome {
        final_text: "done".into(),
        agent_error: None,
        input_error: None,
        timed_out: false,
        settled: true,
        allow_lru: true,
        stderr: Default::default(),
        raw_stdout: Default::default(),
        first_output_ms: None,
    };
    let mut output = String::new();
    let result = process_control::with_owner("linger-run", || {
        let source = resident::SourceTurn::begin(&request, &tree);
        finish_turn(
            &request,
            &mut |line| output.push_str(&line),
            None,
            Instant::now(),
            child,
            tree,
            channels,
            None,
            outcome,
            false,
            source,
            current_resource_generation(),
            None,
        )
    })
    .unwrap();
    assert_eq!(result, "done");
    assert!(output.contains("pi_n_session_parked"));
    let key = serial_linger_key(&request).expect("a parked Serial shell has a session key");
    assert!(lingering_pool().has_live(&key), "a settled Serial shell must be parked");
    let claimed =
        claim_matching_serial(&request).unwrap().expect("the same selection must reuse the parked shell");
    request.thinking = Some("high");
    assert_ne!(
        claimed.host().selection,
        serial_selection(&request),
        "thinking-only changes must be detected by selection comparison"
    );
    request.thinking = Some("medium");
    claimed.restore();
    let mut replacement = config.clone();
    replacement.model = "replacement/model".into();
    let changed = PiRequest {
        config: &replacement,
        ..request
    };
    parked.join().unwrap();
    assert!(
        claim_matching_serial(&changed).is_err(),
        "a lost pipe cannot prove that the old writer retired"
    );
    assert!(lingering_pool().has_live(&key));
    let reverted = PiRequest { config: &config, ..changed };
    assert!(claim_matching_serial(&reverted).is_err(), "an unconfirmed writer cannot be reused");
    stop_lingering_for_run("linger-run");
    assert!(!lingering_pool().has_live(&key));
}

#[cfg(not(feature = "fixture"))]
#[test]
fn parked_serial_switches_model_and_thinking_in_place_via_rpc() {
    let temp = tempfile::tempdir().unwrap();
    let run_id = format!("linger-rpc-switch-{}", uuid::Uuid::new_v4());
    let session_id = format!("linger-rpc-session-{}", uuid::Uuid::new_v4());
    let session_dir = temp.path().join("session");

    let mut command = if cfg!(windows) {
        let mut command = std::process::Command::new("cmd");
        command.args(["/C", "ping 127.0.0.1 -n 30 > NUL"]);
        command
    } else {
        let mut command = std::process::Command::new("sh");
        command.args(["-c", "sleep 30"]);
        command
    };
    process_control::configure_command(&mut command);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let child = command.spawn().unwrap();
    let pid = child.id();
    let tree = process_control::with_owner(&run_id, || process_control::track(&child).unwrap());

    let (out_tx, out_rx) = host::pipe();
    let (_in_tx, in_rx) = mpsc::channel::<Result<(), std::io::Error>>();
    let (rpc_tx, rpc_rx) = mpsc::channel::<String>();
    let seen_commands = Arc::new(Mutex::new(Vec::<serde_json::Value>::new()));
    let seen_clone = Arc::clone(&seen_commands);
    let responder = thread::spawn(move || {
        for raw in rpc_rx {
            let cmd: serde_json::Value = serde_json::from_str(&raw).unwrap();
            seen_clone.lock().unwrap().push(cmd.clone());
            let id = cmd["id"].as_str().unwrap_or_default();
            let kind = cmd["type"].as_str().unwrap_or_default();
            let reply = match kind {
                "prompt" if cmd["message"].as_str().is_some_and(|s| s.contains("retireWriter")) =>
                    serde_json::json!({"id":id, "type":"response", "command":"prompt",
                        "success":true, "data":{"disposition":"handled"}}),
                "get_available_models" => serde_json::json!({
                    "id": id,
                    "type": "response",
                    "command": "get_available_models",
                    "success": true,
                    "data": {
                        "models": [
                            { "provider": "anthropic", "id": "claude-sonnet-4-5" },
                            { "provider": "http://127.0.0.1:8080/v1", "id": "local-model" }
                        ]
                    }
                }),
                "set_model" => {
                    let provider = cmd["provider"].as_str().unwrap_or_default();
                    let model_id = cmd["modelId"].as_str().unwrap_or_default();
                    if provider == "missing" {
                        serde_json::json!({
                            "id": id,
                            "type": "response",
                            "command": "set_model",
                            "success": false,
                            "error": format!("No API key for {provider}/{model_id}")
                        })
                    } else {
                        serde_json::json!({
                            "id": id,
                            "type": "response",
                            "command": "set_model",
                            "success": true,
                            "data": { "provider": provider, "id": model_id }
                        })
                    }
                }
                "set_thinking_level" => serde_json::json!({
                    "id": id,
                    "type": "response",
                    "command": "set_thinking_level",
                    "success": true
                }),
                _ => serde_json::json!({
                    "id": id,
                    "type": "response",
                    "command": kind,
                    "success": false,
                    "error": "unexpected"
                }),
            };
            if out_tx.send((false, reply.to_string())).is_err() {
                break;
            }
        }
    });

    let config = Config {
        feedback_enabled: false,
        repository: temp.path().to_string_lossy().into(),
        model: "openai/gpt-5".into(),
        thinking_level: "medium".into(),
        role_models: Default::default(),
        max_parallel: 1,
        max_feedback: 0,
        auto_approve: false,
        post_task_review: false,
        isolated_workspaces_enabled: false,
        environment: None,
    };
    fn build_request<'a>(
        cfg: &'a Config,
        cwd: &'a Path,
        session_dir: &'a Path,
        session_id: &'a str,
        thinking: &'a str,
    ) -> PiRequest<'a> {
        PiRequest {
            role: PiRole::NodeAgent,
            config: cfg,
            cwd,
            task: "task".into(),
            session_dir,
            extension: None,
            tools: None,
            session_id: Some(session_id),
            thinking: Some(thinking),
            binding: ExecutionBinding { agent_kind: Some(AgentKind::Serial), ..Default::default() },
            system_prompt: None,
            images: None,
        }
    }
    let key = serial_linger_key(&build_request(
        &config,
        temp.path(),
        &session_dir,
        &session_id,
        "medium",
    ))
    .unwrap();
    lingering_pool().park(
        key.clone(),
        run_id.clone(),
        ParkedHost {
            commands: Default::default(),
            process: ChildReaper::new(child, tree),
            channels: SessionChannels {
                receiver: out_rx,
                input_receiver: in_rx,
                rpc_sender: Some(rpc_tx),
                rpc_pending: Some(Arc::new(Mutex::new(HashMap::new()))),
                rpc_ui: Arc::new(Mutex::new(composer::CommandUi::default())),
                display: Default::default(),
                #[cfg(not(feature = "fixture"))]
                opening: Default::default(),
                parked: Arc::new(AtomicBool::new(true)),
            },
            selection: ("openai/gpt-5".into(), Some("medium".into())),
            resource_generation: current_resource_generation(),
            allow_lru: true,
            run_id: run_id.clone(),
        },
    );

    // 1. Thinking-only change: reuses the exact same PID via `set_thinking_level`.
    let writer = claim_matching_serial(&build_request(
        &config,
        temp.path(),
        &session_dir,
        &session_id,
        "high",
    ))
    .unwrap().expect("thinking change must switch in-place without killing the parked process");
    assert_eq!(writer.host().pid(), pid);
    assert_eq!(writer.host().selection, ("openai/gpt-5".into(), Some("high".into())));
    {
        let cmds = seen_commands.lock().unwrap();
        assert_eq!(cmds.len(), 1);
        assert_eq!(cmds[0]["type"], "set_thinking_level");
        assert_eq!(cmds[0]["level"], "high");
    }
    writer.restore();

    // 2. Standard `provider/model` change: sends `set_model` then `set_thinking_level`.
    let mut next_config = config.clone();
    next_config.model = "anthropic/claude-sonnet-4-5".into();
    let writer = claim_matching_serial(&build_request(
        &next_config,
        temp.path(),
        &session_dir,
        &session_id,
        "low",
    ))
    .unwrap().expect("model change must switch in-place without killing the parked process");
    assert_eq!(writer.host().pid(), pid);
    assert_eq!(
        writer.host().selection,
        ("anthropic/claude-sonnet-4-5".into(), Some("low".into()))
    );
    {
        let cmds = seen_commands.lock().unwrap();
        assert_eq!(cmds.len(), 3);
        assert_eq!(cmds[1]["type"], "set_model");
        assert_eq!(cmds[1]["provider"], "anthropic");
        assert_eq!(cmds[1]["modelId"], "claude-sonnet-4-5");
        assert_eq!(cmds[2]["type"], "set_thinking_level");
        assert_eq!(cmds[2]["level"], "low");
    }
    writer.restore();

    // 3. Provider ID containing slashes: queries `get_available_models` then `set_model`.
    let mut slash_config = config.clone();
    slash_config.model = "http://127.0.0.1:8080/v1/local-model".into();
    let writer = claim_matching_serial(&build_request(
        &slash_config,
        temp.path(),
        &session_dir,
        &session_id,
        "off",
    ))
    .unwrap().expect("slash-containing provider ID must resolve via get_available_models");
    assert_eq!(writer.host().pid(), pid);
    assert_eq!(
        writer.host().selection,
        (
            "http://127.0.0.1:8080/v1/local-model".into(),
            Some("off".into())
        )
    );
    {
        let cmds = seen_commands.lock().unwrap();
        assert_eq!(cmds.len(), 6);
        assert_eq!(cmds[3]["type"], "get_available_models");
        assert_eq!(cmds[4]["type"], "set_model");
        assert_eq!(cmds[4]["provider"], "http://127.0.0.1:8080/v1");
        assert_eq!(cmds[4]["modelId"], "local-model");
        assert_eq!(cmds[5]["type"], "set_thinking_level");
        assert_eq!(cmds[5]["level"], "off");
    }
    writer.restore();

    // 4. Failed `set_model` cleanly retires the parked shell and falls back to cold launch.
    let mut bad_config = config.clone();
    bad_config.model = "missing/model".into();
    assert!(
        claim_matching_serial(&build_request(
            &bad_config,
            temp.path(),
            &session_dir,
            &session_id,
            "medium",
        ))
        .unwrap().is_none(),
        "a confirmed writer handoff permits a cold launch after a rejected model switch"
    );
    assert_eq!(planner_service_count_for_run(&run_id), 1);
    stop_planner_services_for_run(&run_id);
    stop_lingering_for_run(&run_id);
    responder.join().unwrap();
}

#[cfg(all(not(feature = "fixture"), any(windows, target_os = "macos", target_os = "linux")))]
#[test]
fn direct_lru_keeps_a_dependent_localhost_server_and_its_in_memory_state() {
    use std::net::TcpStream;
    let temp = tempfile::tempdir().unwrap();
    let pool = lingering::Lingering::new();
    let run_id = uuid::Uuid::new_v4().to_string();
    struct Cleanup(String);
    impl Drop for Cleanup {
        fn drop(&mut self) { stop_planner_services_for_run(&self.0); }
    }
    let _cleanup = Cleanup(run_id.clone());
    let key = |i| lingering::SessionKey {
        repository: temp.path().to_owned(),
        session_id: format!("{run_id}-{i}"),
    };
    let launch = |i| {
        let script = if i == 0 {
            // This service deliberately depends on the parent: stdin EOF alone
            // would lose its in-memory counter even without killing the Job.
            r#"const child = require('node:child_process').spawn(process.execPath, ['-e', `
                let requests = 0;
                const server = require('node:http').createServer((req, res) => res.end(String(++requests)));
                server.listen(0, '127.0.0.1', () => require('node:fs').writeFileSync('port', String(server.address().port)));
                setTimeout(() => process.exit(1), 60000);
            `], {stdio:'ignore', detached:process.platform === 'win32'});
            process.stdin.on('end', () => child.kill()).resume();"#
        } else {
            r#"require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
                const { id, message } = JSON.parse(line);
                if (message.includes('checkEviction')) console.log(JSON.stringify({
                    type:'response', command:'prompt', id, success:true, data:{ disposition:'handled' }
                }));
            });"#
        };
        let mut command = std::process::Command::new(crate::native::trusted_node().unwrap());
        command.args(["-e", script]).current_dir(temp.path())
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        process_control::configure_command(&mut command);
        let mut host = idle::spawn(command, Default::default(), None, &run_id, None, &run_id,
            Some(&key(i).session_id)).unwrap();
        host.channels.parked.store(true, Ordering::Release);
        host.allow_lru = true;
        pool.park(key(i), run_id.clone(), host);
    };
    launch(0);
    let deadline = Instant::now() + Duration::from_secs(10);
    let port = loop {
        if let Some(port) = fs::read_to_string(temp.path().join("port")).ok()
            .and_then(|s| s.parse::<u16>().ok()) {
            break port;
        }
        assert!(Instant::now() < deadline, "server did not listen");
        thread::sleep(Duration::from_millis(20));
    };
    let read_counter = || {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        stream.write_all(b"GET / HTTP/1.0\r\nHost: localhost\r\nConnection: close\r\n\r\n").unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).unwrap();
        response.split_once("\r\n\r\n").unwrap().1.parse::<u32>().unwrap()
    };
    assert_eq!(read_counter(), 1);
    for i in 1..=8 { launch(i); }
    assert_eq!(pool.len(), 8);
    assert!(!pool.has_live(&key(1)), "oldest unprotected agent should be released");
    assert!(pool.has_live(&key(0)));
    assert_eq!(read_counter(), 2);
    assert_eq!(pool.evict_where(|run| run == run_id), 7);
    assert!(pool.has_live(&key(0)), "agents-only release must keep a server's parent");
    assert_eq!(read_counter(), 3);
    // Even an unexpected parent exit must not drop the last Job/group owner.
    let mut host = pool.claim(&key(0)).unwrap().unwrap();
    host.process.as_mut().kill().unwrap();
    host.process.as_mut().wait().unwrap();
    pool.park(key(0), run_id.clone(), host);
    pool.reap_idle();
    assert_eq!(planner_service_count_for_run(&run_id), 1);
    assert_eq!(read_counter(), 4);
    pool.shutdown();
}

#[cfg(not(feature = "fixture"))]
#[test]
fn source_planner_releases_its_worker_but_holds_background_services() {
    assert_settled_service_handoff(PiRole::Planner);
}

#[cfg(not(feature = "fixture"))]
#[test]
fn direct_exiting_before_parking_keeps_background_services() {
    assert_settled_service_handoff(PiRole::NodeAgent);
}

#[cfg(not(feature = "fixture"))]
fn assert_settled_service_handoff(role: PiRole) {
    struct Cleanup(String);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            stop_planner_services_for_run(&self.0);
        }
    }

    let temp = tempfile::tempdir().unwrap();
    let run_id = format!("planner-service-test-{}", uuid::Uuid::new_v4());
    let _cleanup = Cleanup(run_id.clone());
    let marker = temp.path().join("service-live");
    let release = temp.path().join("release-planner");
    let service_script = temp.path().join("planner-service.js");
    fs::write(
            &service_script,
            format!(
                "const fs=require('node:fs');const marker={};process.stdout.on('error',()=>process.exit(41));process.stderr.on('error',()=>process.exit(42));fs.writeFileSync(marker,'x');setInterval(()=>{{fs.appendFileSync(marker,'x');process.stdout.write('service stdout\\n');process.stderr.write('service stderr\\n');}},25);",
                serde_json::to_string(&marker.to_string_lossy()).unwrap()
            ),
        )
        .unwrap();
    let parent_code = format!(
            "const {{spawn}}=require('node:child_process');const fs=require('node:fs');const child=spawn(process.execPath,[{}],{{stdio:'inherit',detached:process.platform==='win32'}});child.on('error',error=>console.error(error));const timer=setInterval(()=>{{if(fs.existsSync({})){{clearInterval(timer);process.exit(0)}}}},10);",
            serde_json::to_string(&service_script.to_string_lossy()).unwrap(),
            serde_json::to_string(&release.to_string_lossy()).unwrap()
        );
    let mut command = std::process::Command::new("node");
    command.args(["-e", parent_code.as_str()]);
    process_control::configure_command(&mut command);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command.spawn().unwrap();
    let owner = if role == PiRole::Planner {
        process_control::planning_owner(&run_id)
    } else {
        process_control::execution_owner(&run_id, "task", "direct-test")
    };
    let tree = process_control::with_owner(&owner, || process_control::track(&child).unwrap());
    let started = std::time::Instant::now();
    while !marker.exists() && started.elapsed() < Duration::from_secs(3) {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(
        marker.exists(),
        "the test service must start before handoff"
    );
    fs::write(&release, "done").unwrap();
    if role == PiRole::NodeAgent {
        assert!(child.wait().unwrap().success());
    }
    let guard = ProcessGuard(tree.clone());
    let parked = Arc::new(AtomicBool::new(false));
    let receiver = process_output_channels(
        child.stdout.take().unwrap(),
        child.stderr.take().unwrap(),
        Arc::clone(&parked),
        true,
        None,
        Default::default(),
    );
    let (_input_tx, input_receiver) = mpsc::channel::<Result<(), std::io::Error>>();
    let (rpc_tx, _rpc_rx) = mpsc::channel::<String>();
    let channels = SessionChannels {
        receiver,
        input_receiver,
        rpc_sender: Some(rpc_tx),
        rpc_pending: Some(Arc::new(Mutex::new(HashMap::new()))),
        rpc_ui: Arc::new(Mutex::new(composer::CommandUi::default())),
        display: Default::default(),
        #[cfg(not(feature = "fixture"))]
        opening: Default::default(),
        parked,
    };
    let session_dir = temp.path().join("planner-session");
    let config = Config {
        feedback_enabled: false,
        repository: temp.path().to_string_lossy().into(),
        model: "mock/model".into(),
        thinking_level: "medium".into(),
        role_models: Default::default(),
        max_parallel: 1,
        max_feedback: 0,
        auto_approve: false,
        post_task_review: false,
        isolated_workspaces_enabled: false,
        environment: None,
    };
    let request = PiRequest {
        role,
        config: &config,
        cwd: temp.path(),
        task: "task".into(),
        session_dir: &session_dir,
        extension: None,
        tools: None,
        session_id: Some("service-session"),
        thinking: None,
        binding: ExecutionBinding {
            run_id: Some(run_id.clone()),
            agent_kind: (role == PiRole::NodeAgent).then_some(AgentKind::Serial),
            ..Default::default()
        },
        system_prompt: None,
        images: None,
    };
    let outcome = TurnOutcome {
        final_text: "done".into(),
        agent_error: None,
        input_error: None,
        timed_out: false,
        settled: true,
        allow_lru: false,
        stderr: Default::default(),
        raw_stdout: Default::default(),
        first_output_ms: None,
    };
    let mut output = String::new();
    let result = process_control::with_owner(&owner, || {
        let source = resident::SourceTurn::begin(&request, &tree);
        finish_turn(
            &request,
            &mut |line| output.push_str(&line),
            None,
            Instant::now(),
            child,
            tree,
            channels,
            None,
            outcome,
            false,
            source,
            current_resource_generation(),
            None,
        )
    })
    .unwrap();
    assert_eq!(result, "done");
    assert!(output.contains("pi_n_process_exited"));
    assert!(!output.contains("pi_n_session_parked"));
    assert_eq!(planner_service_count_for_run(&run_id), 1);
    drop(guard);

    let started = std::time::Instant::now();
    while !marker.exists() && started.elapsed() < Duration::from_secs(3) {
        std::thread::sleep(Duration::from_millis(20));
    }
    std::thread::sleep(Duration::from_millis(200));
    let first_size = fs::metadata(&marker).unwrap().len();
    std::thread::sleep(Duration::from_millis(200));
    let second_size = fs::metadata(&marker).unwrap().len();
    assert!(
        second_size > first_size,
        "the logging service must survive after its output receiver closes"
    );

    stop_planner_services_for_run(&run_id);
    let mut previous_size = fs::metadata(&marker).unwrap().len();
    let mut stable_samples = 0;
    let deadline = std::time::Instant::now() + Duration::from_secs(3);
    while stable_samples < 3 && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(100));
        let size = fs::metadata(&marker).unwrap().len();
        if size == previous_size {
            stable_samples += 1;
        } else {
            stable_samples = 0;
            previous_size = size;
        }
    }
    assert_eq!(stable_samples, 3, "Run cleanup must stop the held service");
    assert_eq!(planner_service_count_for_run(&run_id), 0);
}

#[cfg(not(feature = "fixture"))]
#[test]
fn stale_resource_generation_rotates_parked_serial_agent_while_preserving_background_services() {
    struct Cleanup(String);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            stop_lingering_for_run(&self.0);
            stop_planner_services_for_run(&self.0);
        }
    }

    let temp = tempfile::tempdir().unwrap();
    let run_id = format!("serial-resource-gen-{}", uuid::Uuid::new_v4());
    let _cleanup = Cleanup(run_id.clone());
    let session_dir = temp.path().join("session");
    fs::create_dir_all(&session_dir).unwrap();
    let session_id = format!("session-{}", uuid::Uuid::new_v4());

    let marker = temp.path().join("serial-service.log");
    // Spawn a parent agent shell that starts a continuously logging
    // background child sharing stdout/stderr, then blocks on stdin EOF like
    // a parked Pi RPC host.
    let mut command = std::process::Command::new(crate::native::trusted_node().unwrap());
    command.args(["-e", r#"
        const { spawn } = require('node:child_process');
        const child = spawn(process.execPath, ['-e', `
            setInterval(() => {
                process.stdout.write('tick\\n');
                require('node:fs').appendFileSync('serial-service.log', 'tick');
            }, 25);
        `], { stdio: ['ignore', 'inherit', 'inherit'], detached: process.platform === 'win32' });
        child.unref();
        require('node:readline').createInterface({input:process.stdin}).on('line', raw => {
            const {id, message} = JSON.parse(raw);
            if (message.includes('retireWriter')) console.log(JSON.stringify({
                type:'response', command:'prompt', id, success:true, data:{disposition:'handled'}
            }));
        });
    "#]);
    process_control::configure_command(&mut command);
    command
        .current_dir(temp.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut host = idle::spawn(command, ("openai/gpt-5".into(), None), None,
        &run_id, None, &run_id, Some(&session_id)).unwrap();
    host.channels.parked.store(true, Ordering::Release);
    host.allow_lru = true;
    let tree = host.tree().clone();

    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": temp.path().to_string_lossy(),
        "model": "openai/gpt-5",
    }))
    .unwrap();
    let request = PiRequest {
        role: PiRole::NodeAgent,
        config: &config,
        cwd: temp.path(),
        session_dir: &session_dir,
        session_id: Some(&session_id),
        task: "follow up".into(),
        thinking: None,
        extension: None,
        tools: None,
        binding: ExecutionBinding { agent_kind: Some(AgentKind::Serial), ..Default::default() },
        system_prompt: None,
        images: None,
    };
    let key = serial_linger_key(&request).unwrap();
    let initial_gen = host.resource_generation;
    lingering_pool().park(key, run_id.clone(), host);

    let before = resident_process_status();
    assert!(
        before
            .parked_agents
            .iter()
            .any(|agent| agent.run_id == run_id),
        "parked agent must be visible in resident status"
    );

    let wait_start = std::time::Instant::now();
    while !marker.exists() && wait_start.elapsed() < Duration::from_secs(3) {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(marker.exists(), "background logging child must start");

    // Toggling an extension bumps the unified runtime resource generation.
    let next_gen = invalidate_runtime_resources();
    assert!(next_gen > initial_gen);

    // Claiming the parked Serial session must reject the stale generation
    // (returning None to trigger cold launch with updated extensions) while
    // preserving the surviving logging background service tree.
    assert!(
        claim_matching_serial(&request).unwrap().is_none(),
        "stale resource generation must not reuse the parked Serial agent"
    );
    assert_eq!(
        planner_service_count_for_run(&run_id),
        1,
        "background service must survive agent rotation"
    );
    assert!(tree.has_live_members());
    let size_after_rotate = fs::metadata(&marker).unwrap().len();
    std::thread::sleep(Duration::from_millis(200));
    let size_later = fs::metadata(&marker).unwrap().len();
    assert!(
        size_later > size_after_rotate,
        "logging background service must keep running without SIGPIPE after agent rotation"
    );

    // Explicit release of services stops the retained background service.
    let released = release_resident_processes(Some(&run_id), ResidentReleaseScope::Services);
    assert_eq!(released.released_services, 1);
    assert_eq!(planner_service_count_for_run(&run_id), 0);
}

#[cfg(feature = "fixture")]
#[test]
fn output_buffer_rpc_reader_flushes_idle_and_failed_eof_tails() {
    let temp = tempfile::tempdir().unwrap();
    let script = temp.path().join("idle_stream_rpc.py");
    fs::write(&script, r#"import json, sys, time, os
request = json.loads(sys.stdin.readline())
print(json.dumps({'type':'response','id':request['id'],'success':True}), flush=True)
def delta(text):
    print(json.dumps({'type':'message_update','assistantMessageEvent':{'type':'text_delta','contentIndex':0,'delta':text}}), flush=True)
delta('IDLE_VISIBLE')
deadline = time.monotonic() + 3
while not os.path.exists('idle-observed'):
    if time.monotonic() >= deadline: sys.exit(3)
    time.sleep(0.01)
delta('BEFORE_RAW')
print('raw output barrier', flush=True)
print('stderr diagnostic', file=sys.stderr, flush=True)
delta('FAILED_SUFFIX')
sys.exit(2) # No message_end/agent_settled: the partial text must still survive.
"#).unwrap();
    let config = Config {
        feedback_enabled: false,
        environment: None,
        engine: "pi".into(),
        pi_command: test_python(),
        pi_args: vec!["-u".into(), script.to_string_lossy().into_owned()],
        repository: temp.path().to_string_lossy().into(),
        model: "mock/model".into(),
        thinking_level: "medium".into(),
        max_parallel: 1,
        max_feedback: 0,
        auto_approve: false,
        role_models: Default::default(),
        post_task_review: false,
        isolated_workspaces_enabled: false,
    };
    let mut output = String::new();
    let result = run_pi_with_timeout(
        PiRequest {
            role: PiRole::Planner,
            config: &config,
            cwd: temp.path(),
            task: "test".into(),
            session_dir: &temp.path().join("session"),
            extension: None,
            tools: Some(""),
            session_id: None,
            thinking: None,
            binding: ExecutionBinding {
                test_environment: vec![("PI_N_TEST_NODE_RPC", "1".into())],
                ..Default::default()
            },
            system_prompt: None,
            images: None,
        },
        |line| {
            if line.contains("IDLE_VISIBLE") {
                fs::write(temp.path().join("idle-observed"), "ok").unwrap();
            }
            output.push_str(&line);
        },
        Some(Duration::from_secs(5)),
    );
    let error = result.expect_err("failed children must not become successful completions");
    assert!(error.contains("stderr diagnostic"), "{error}");
    assert!(!error.contains("raw output barrier"), "{error}");
    assert!(
        temp.path().join("idle-observed").exists(),
        "idle delta was not delivered before EOF"
    );
    assert!(output.contains("[stderr] stderr diagnostic"));
    let idle = output.find("IDLE_VISIBLE").unwrap();
    let before = output.find("BEFORE_RAW").unwrap();
    let raw = output.find("raw output barrier").unwrap();
    let suffix = output.find("FAILED_SUFFIX").unwrap();
    let exited = output.find("pi_n_process_exited").unwrap();
    assert!(idle < before && before < raw && raw < suffix && suffix < exited);
}

#[cfg(feature = "fixture")]
#[test]
fn output_buffer_rpc_reader_preserves_partial_text_on_timeout() {
    let temp = tempfile::tempdir().unwrap();
    let script = temp.path().join("timed_stream_rpc.py");
    fs::write(&script, r#"import json, sys, time
request = json.loads(sys.stdin.readline())
print(json.dumps({'type':'response','id':request['id'],'success':True}), flush=True)
print(json.dumps({'type':'message_update','assistantMessageEvent':{'type':'text_delta','contentIndex':0,'delta':'TIMED_OUT_SUFFIX'}}), flush=True)
time.sleep(10)
"#).unwrap();
    let config = Config {
        feedback_enabled: false,
        environment: None,
        engine: "pi".into(),
        pi_command: test_python(),
        pi_args: vec!["-u".into(), script.to_string_lossy().into_owned()],
        repository: temp.path().to_string_lossy().into(),
        model: "mock/model".into(),
        thinking_level: "medium".into(),
        max_parallel: 1,
        max_feedback: 0,
        auto_approve: false,
        role_models: Default::default(),
        post_task_review: false,
        isolated_workspaces_enabled: false,
    };
    let mut output = String::new();
    let result = run_pi_with_timeout(
        PiRequest {
            role: PiRole::Planner,
            config: &config,
            cwd: temp.path(),
            task: "test".into(),
            session_dir: &temp.path().join("session"),
            extension: None,
            tools: Some(""),
            session_id: None,
            thinking: None,
            binding: ExecutionBinding {
                test_environment: vec![("PI_N_TEST_NODE_RPC", "1".into())],
                ..Default::default()
            },
            system_prompt: None,
            images: None,
        },
        |line| output.push_str(&line),
        Some(Duration::from_secs(1)),
    );
    assert!(result.unwrap_err().contains("Planner timed out"));
    let suffix = output.find("TIMED_OUT_SUFFIX").unwrap();
    let exited = output.find("pi_n_process_exited").unwrap();
    assert!(suffix < exited);
    let exited: Value = serde_json::from_str(output.lines().last().unwrap()).unwrap();
    assert_eq!(exited["timedOut"], true);
    assert_eq!(exited["success"], false);
}

#[cfg(feature = "fixture")]
#[test]
fn planner_rpc_closes_after_final_turn_without_waiting_for_print_mode() {
    let temp = tempfile::tempdir().unwrap();
    let script = temp.path().join("planner_close_rpc.py");
    fs::write(&script, r#"import json, sys
assert '--mode' in sys.argv and sys.argv[sys.argv.index('--mode')+1] == 'rpc'
request = json.loads(sys.stdin.readline())
assert request['type'] == 'prompt'
print(json.dumps({'type':'response','id':request['id'],'success':True}), flush=True)
print(json.dumps({'type':'message_end','message':{'role':'assistant','content':[{'type':'text','text':'planned'}]}}), flush=True)
print(json.dumps({'type':'agent_settled'}), flush=True)
sys.stdin.read() # RPC shutdown is requested by closing stdin.
"#).unwrap();
    let config = Config {
        feedback_enabled: false,
        environment: None,
        engine: "pi".into(),
        pi_command: test_python(),
        pi_args: vec!["-u".into(), script.to_string_lossy().into_owned()],
        repository: temp.path().to_string_lossy().into(),
        model: "mock/model".into(),
        thinking_level: "medium".into(),
        max_parallel: 1,
        max_feedback: 0,
        auto_approve: false,
        role_models: Default::default(),
        post_task_review: false,
        isolated_workspaces_enabled: false,
    };
    let mut events = String::new();
    let result = run_pi(
        PiRequest {
            role: PiRole::Planner,
            config: &config,
            cwd: temp.path(),
            task: "test".into(),
            session_dir: &temp.path().join("planner-session"),
            extension: None,
            tools: Some(""),
            session_id: None,
            thinking: None,
            binding: ExecutionBinding {
                test_environment: vec![("PI_N_TEST_NODE_RPC", "1".into())],
                ..Default::default()
            },
            system_prompt: None,
            images: None,
        },
        |line| events.push_str(&line),
    );
    assert_eq!(result.unwrap(), "planned");
    assert!(events.contains("pi_n_process_exited"));
}

#[cfg(feature = "fixture")]
#[test]
fn settled_planner_keeps_its_output_when_the_runtime_crashes_during_shutdown() {
    let temp = tempfile::tempdir().unwrap();
    let script = temp.path().join("planner_crash.py");
    fs::write(&script, r#"import json, sys
request = json.loads(sys.stdin.readline())
assert request['type'] == 'prompt'
print(json.dumps({'type':'response','id':request['id'],'success':True}), flush=True)
print(json.dumps({'type':'message_end','message':{'role':'assistant','content':[{'type':'text','text':'planned'}]}}), flush=True)
print(json.dumps({'type':'agent_settled'}), flush=True)
sys.exit(3)  # Windows fail-fast teardown cannot be represented portably; any nonzero code must be tolerated after settle.
"#).unwrap();
    let config = Config {
        feedback_enabled: false,
        environment: None,
        engine: "pi".into(),
        pi_command: test_python(),
        pi_args: vec!["-u".into(), script.to_string_lossy().into_owned()],
        repository: temp.path().to_string_lossy().into(),
        model: "mock/model".into(),
        thinking_level: "medium".into(),
        max_parallel: 1,
        max_feedback: 0,
        auto_approve: false,
        role_models: Default::default(),
        post_task_review: false,
        isolated_workspaces_enabled: false,
    };
    let mut events = String::new();
    let result = run_pi(
        PiRequest {
            role: PiRole::Planner,
            config: &config,
            cwd: temp.path(),
            task: "test".into(),
            session_dir: &temp.path().join("planner-session"),
            extension: None,
            tools: Some(""),
            session_id: None,
            thinking: None,
            binding: ExecutionBinding {
                test_environment: vec![("PI_N_TEST_NODE_RPC", "1".into())],
                ..Default::default()
            },
            system_prompt: None,
            images: None,
        },
        |line| events.push_str(&line),
    );
    assert_eq!(result.unwrap(), "planned");
    assert!(
        events.contains("after the turn settled"),
        "the abnormal exit stays visible in the log"
    );
    assert!(events.contains("\"success\":false"));
}

#[test]
fn background_jobs_match_execution_and_job_before_settling() {
    use serde_json::json;
    let mut jobs = host::BackgroundJobs::default();
    for (call, job, tool) in [("same", "a", "bash"), ("second", "b", "codemode")] {
        let launch = json!({"pending": 2, "toolCallId":call, "toolName":tool, "jobId":job});
        assert_eq!(jobs.update(&launch), Some((call, tool)));
    }
    assert!(!jobs.finish("same", "b", "bash"));
    assert!(!jobs.finish("second", "", "codemode"));
    assert!(!jobs.finish("second", "b", "bash"));
    assert!(jobs.finish("second", "b", "codemode"));
    assert!(!jobs.finish("second", "b", "codemode"));
    assert_eq!(
        jobs.interrupted().collect::<Vec<_>>(),
        vec![("same", "bash")]
    );
    assert!(jobs.finish("same", "a", "bash"));
}

#[test]
fn background_codemode_owns_only_the_script_and_ignores_late_receipts() {
    use serde_json::json;
    let mut jobs = host::BackgroundJobs::default();
    let launch = json!({"pending":1, "jobId":"one", "toolCallId":"outer", "toolName":"codemode"});
    assert_eq!(jobs.update(&launch), Some(("outer", "codemode")));
    assert!(jobs.update(&json!({"pending":1, "toolCallId":"outer"})).is_none());
    assert!(jobs.is_intermediate(&json!({"type":"entry_appended","entry":{
        "type":"custom","customType":"pi-n:background-stop"}})));
    assert!(jobs.is_intermediate(&json!({"type":"entry_appended","entry":{
        "type":"custom","customType":"pi-n:background-result"}})));
    let receipt = json!({"type":"tool_execution_end","toolName":"codemode","toolCallId":"outer",
        "result":{"details":{"backgroundStatus":"launched"}}});
    assert_eq!(jobs.interrupted().collect::<Vec<_>>(), vec![("outer", "codemode")]);
    assert!(!jobs.is_intermediate(&receipt));
    assert!(!jobs.is_intermediate(&json!({"type":"tool_execution_end","toolName":"bash",
        "toolCallId":"inner","parentToolCallId":"outer"})));
    assert!(jobs.is_intermediate(&json!({"type":"message_end","message":{
        "role":"custom","customType":"codemode-background-result","display":false}})));
    assert!(jobs.finish("outer", "one", "codemode"));
    assert!(jobs.is_intermediate(&receipt));
    assert!(!jobs.finish("outer", "one", "codemode"));
}

#[test]
fn codemode_usage_is_the_only_visible_part_of_a_hidden_receipt() {
    use serde_json::json;
    let mut jobs = host::BackgroundJobs::default();
    jobs.update(&json!({"pending":1, "jobId":"one", "toolCallId":"bg", "toolName":"codemode"}));
    let receipt = json!({"role":"toolResult", "toolCallId":"bg", "toolName":"codemode",
        "usage":{"input":7, "output":3, "totalTokens":10}, "content":"private receipt"});
    let mut start = json!({"type":"message_start", "message":receipt});
    assert!(!jobs.project(&mut start));
    // A fast completion can precede the delayed message_end.
    assert!(jobs.finish("bg", "one", "codemode"));
    let mut end = json!({"type":"message_end", "message":receipt});
    assert!(jobs.project(&mut end));
    assert_eq!(
        end,
        json!({"type":"entry_appended","entry":{"type":"usage","kind":"codemode",
            "usage":{"input":7,"output":3,"totalTokens":10}}})
    );
}

#[test]
fn background_bash_ignores_duplicate_completions_and_late_receipts() {
    let mut jobs = host::BackgroundJobs::default();
    let launch = serde_json::json!({"pending":1, "jobId":"one", "toolName":"bash", "toolCallId":"slow"});
    let receipt = serde_json::json!({"type":"tool_execution_end","toolName":"bash","toolCallId":"slow"});
    assert_eq!(jobs.update(&launch), Some(("slow", "bash")));
    assert_eq!(jobs.interrupted().collect::<Vec<_>>(), vec![("slow", "bash")]);
    assert!(!jobs.finish("unrelated", "one", "bash"));
    assert!(jobs.finish("slow", "one", "bash"));
    assert_eq!(jobs.update(&launch), None);
    assert!(!jobs.finish("slow", "one", "bash"));
    assert!(jobs.is_intermediate(&receipt));
    assert!(jobs.interrupted().next().is_none());
    assert!(!jobs.is_intermediate(&serde_json::json!({"type":"tool_execution_start","toolCallId":"slow"})));
    assert!(!jobs.is_intermediate(&receipt));
}

#[cfg(feature = "fixture")]
#[test]
fn background_bash_keeps_rpc_until_stop_or_wake_and_rejects_lost_work() {
    let _guard = lock_env();
    let temp = tempfile::tempdir().unwrap();
    let script = temp.path().join("background.py");
    fs::write(&script, r#"import json, sys, time

def emit(**event): print(json.dumps(event), flush=True)
def answer(text):
    emit(type='message_end', message={'role':'assistant','content':[{'type':'text','text':text}]})
    emit(type='agent_settled')

message = json.loads(sys.stdin.readline())['message']
if message in ('graph', 'merger'):
    scenario = message
else:
    frame = json.loads(message.removeprefix('\0pi-n-v1:'))
    assert frame['kind'] == 'plannerTurn' and frame['turnId']
    scenario = frame['text']
emit(type='pi_n_bash_jobs', pending=2, waking=False)
emit(type='pi_n_bash_jobs', pending=1, waking=False)
answer('initial')
if scenario == 'crash': sys.exit(1)
if scenario == 'merger':
    sys.stdin.read() # stale job frames must not keep a worker alive
    sys.exit(0)
if scenario == 'graph':
    # A Graph node stays running while its background jobs are active.
    time.sleep(0.8) # longer than the idle handoff window
    emit(type='pi_n_bash_jobs', pending=0, waking=True)
    emit(type='agent_start')
    answer('resumed')
    emit(type='pi_n_bash_jobs', pending=0, waking=False)
    sys.stdin.read()
    sys.exit(0)
if scenario == 'wake':
    command = json.loads(sys.stdin.readline())
    assert command['message'] == '/bg'
    emit(type='extension_ui_request', method='notify', message='running job')
    emit(type='response', id=command['id'], command='prompt', success=True, data={'disposition':'handled'})
emit(type='pi_n_bash_jobs', pending=0, waking=scenario != 'stop')
if scenario == 'wake':
    # A different extension's send failure must not cancel the Bash wake.
    emit(type='extension_error', event='send_message', error='unrelated error')
    time.sleep(0.8) # a preflight longer than the idle handoff window
    emit(type='agent_start')
    answer('resumed')
    emit(type='pi_n_bash_jobs', pending=0, waking=False)
if scenario == 'lost':
    emit(type='agent_start')
    sys.exit(0) # clean exit with no new assistant message
if scenario == 'error': emit(type='pi_n_bash_jobs', pending=0, waking=False, failed=True)
if scenario == 'storage':
    emit(type='pi_n_bash_jobs', pending=0, waking=True, storageFailed=True)
    emit(type='agent_start')
    answer('delivered')
    emit(type='pi_n_bash_jobs', pending=0, waking=False)
if scenario in ('partial_delivery', 'retry'):
    # One wake is still in progress after another job's delivery resolves.
    emit(type='pi_n_bash_jobs', pending=0, waking=True, failed=scenario == 'partial_delivery')
    emit(type='agent_start')
    emit(type='message_end', message={'role':'assistant','stopReason':'error','errorMessage':'transient'})
    answer('recovered')
    emit(type='pi_n_bash_jobs', pending=0, waking=False, failed=False)
sys.stdin.read()
"#).unwrap();
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": temp.path(), "model": "mock/model", "piCommand": test_python(),
        "piArgs": ["-u", script.to_str().unwrap()],
    })).unwrap();
    let run = uuid::Uuid::new_v4().to_string();
    let id = format!("planner:{run}");
    let launch = |scenario: &str| {
        let mut output = String::new();
        let role = match scenario {
            "graph" => PiRole::NodeAgent,
            "merger" => PiRole::Merger,
            _ => PiRole::Planner,
        };
        let turn_id = uuid::Uuid::new_v4().to_string();
        let task = if role == PiRole::Planner {
            ExecutionInput::PlannerTurn { text: scenario, literal_slash: false, note: None, turn_id: &turn_id }
        } else {
            scenario.into()
        };
        let result = run_pi_inner(PiRequest {
            role,
            config: &config, cwd: temp.path(), task,
            session_dir: &temp.path().join(&run), extension: None, tools: None,
            session_id: None, thinking: None, system_prompt: None, images: None,
            binding: ExecutionBinding {
                run_id: Some(run.clone()),
                agent_kind: (scenario == "graph").then_some(AgentKind::Node),
                test_environment: vec![("PI_N_TEST_NODE_RPC", "1".into())],
                ..Default::default()
            },
        }, |line| output.push_str(&line), Some(Duration::from_secs(8)), None,
            (role == PiRole::Planner).then_some(PlannerLaunch { id: scenario, review: false, dispatched: &mut false }),
        ).map_err(ExecutionFailure::into_message);
        assert!(!output.contains("pi_n_bash_jobs"));
        assert!(crate::activity::run_activity(&run).is_empty());
        result
    };
    thread::scope(|scope| {
        let handle = scope.spawn(|| launch("wake"));
        let deadline = Instant::now() + Duration::from_secs(4);
        while crate::activity::run_activity(&run).is_empty() {
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(10));
        }
        thread::sleep(Duration::from_millis(800));
        let instance = composer::session(&id).unwrap();
        let command = uuid::Uuid::new_v4().to_string();
        composer::execute_owned(&id, &instance, &command, serde_json::json!({
            "type":"prompt", "message":"/bg", "streamingBehavior":"steer"
        })).unwrap();
        assert_eq!(composer::poll(&id, &instance, &command, 0).unwrap()[0]["message"], "running job");
        assert_eq!(handle.join().unwrap().unwrap(), "resumed");
    });
    assert!(composer::session(&id).is_err());
    for scenario in ["stop", "merger"] {
        assert_eq!(launch(scenario).unwrap(), "initial");
    }
    assert_eq!(launch("graph").unwrap(), "resumed");
    assert!(launch("crash").unwrap_err().contains("background jobs"));
    assert!(launch("lost").unwrap_err().contains("background jobs"));
    assert!(launch("error").unwrap_err().contains("deliver"));
    assert!(launch("storage").unwrap_err().contains("save"));
    assert!(launch("partial_delivery").unwrap_err().contains("deliver"));
    assert_eq!(launch("retry").unwrap(), "recovered");
}

#[cfg(feature = "fixture")]
#[test]
fn planner_rpc_steer_keeps_session_and_delivers_follow_up() {
    let _guard = lock_env();
    let temp = tempfile::tempdir().unwrap();
    let script = temp.path().join("planner_rpc.py");
    fs::write(&script, r#"import json, sys
first = json.loads(sys.stdin.readline())
frame = json.loads(first['message'].removeprefix('\0pi-n-v1:'))
assert first['type'] == 'prompt' and frame['kind'] == 'plannerTurn' and frame['text'] == 'original'
print(json.dumps({'type':'tool_execution_start'}), flush=True)
print(json.dumps({'type':'agent_settled'}), flush=True)
second = json.loads(sys.stdin.readline())
assert second['type'] == 'prompt' and second['streamingBehavior'] == 'steer'
assert second['message'] == 'additional requirement'
print(json.dumps({'type':'response','id':second['id'],'success':True}), flush=True)
import time; time.sleep(0.7)
print(json.dumps({'type':'message_end','message':{'role':'assistant','content':[{'type':'text','text':'revised'}]}}), flush=True)
print(json.dumps({'type':'agent_settled'}), flush=True)
sys.stdin.read()
"#).unwrap();
    let config = Config {
        feedback_enabled: false,
        environment: None,
        engine: "pi".into(),
        pi_command: test_python(),
        pi_args: vec!["-u".into(), script.to_string_lossy().into_owned()],
        repository: temp.path().to_string_lossy().into(),
        model: "mock/model".into(),
        thinking_level: "medium".into(),
        max_parallel: 1,
        max_feedback: 0,
        auto_approve: false,
        role_models: Default::default(),
        post_task_review: false,
        isolated_workspaces_enabled: false,
    };
    let session = temp.path().join("planning-1").join("planner-session");
    let (ready_tx, ready_rx) = mpsc::channel();
    let worker = thread::spawn({
        let root = temp.path().to_path_buf();
        move || {
            run_planner_turn(
                PiRequest {
                    role: PiRole::Planner,
                    config: &config,
                    cwd: &root,
                    task: ExecutionInput::PlannerTurn { text: "original", literal_slash: false, note: None,
                        turn_id: &uuid::Uuid::new_v4().to_string() },
                    session_dir: &session,
                    extension: None,
                    tools: None,
                    session_id: None,
                    thinking: None,
                    binding: ExecutionBinding {
                        planner: Some(PlannerBinding { revision_run_id: Some("run-test".into()), ..Default::default() }),
                        run_id: Some("run-test".into()),
                        test_environment: vec![("PI_N_TEST_NODE_RPC", "1".into())],
                        ..Default::default()
                    },
                    system_prompt: None,
                    images: None,
                },
                PlannerLaunch { id: "follow-up-probe", review: false, dispatched: &mut false },
                |line| {
                    if line.contains("tool_execution_start") {
                        let _ = ready_tx.send(());
                    }
                },
            )
        }
    });
    ready_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(
        planner_revision_run_id_for_run("run-test")
            .unwrap()
            .as_deref(),
        Some("run-test")
    );
    steer_planner_for_run("run-test", "follow-up-probe", "additional requirement", None).unwrap();
    assert_eq!(worker.join().unwrap().unwrap(), "revised");
    assert!(planner_revision_run_id_for_run("run-test").is_err());
}

#[cfg(feature = "fixture")]
#[test]
fn concurrent_planners_steer_only_their_own_run() {
    let _guard = lock_env();
    let temp = tempfile::tempdir().unwrap();
    let script = temp.path().join("concurrent_planners.py");
    fs::write(&script, r#"import json, os, sys
first = json.loads(sys.stdin.readline())
assert first['type'] == 'prompt'
print(json.dumps({'type':'tool_execution_start'}), flush=True)
second = json.loads(sys.stdin.readline())
assert second['type'] == 'prompt' and second['streamingBehavior'] == 'steer'
assert second['message'] == os.environ['PI_N_ACTIVE_RUN_ID']
print(json.dumps({'type':'response','id':second['id'],'success':True}), flush=True)
print(json.dumps({'type':'message_end','message':{'role':'assistant','content':[{'type':'text','text':second['message']}]}}), flush=True)
print(json.dumps({'type':'agent_settled'}), flush=True)
sys.stdin.read()
"#).unwrap();
    let config = Config {
        feedback_enabled: false,
        environment: None,
        engine: "pi".into(),
        pi_command: test_python(),
        pi_args: vec!["-u".into(), script.to_string_lossy().into_owned()],
        repository: temp.path().to_string_lossy().into(),
        model: "mock/model".into(),
        thinking_level: "medium".into(),
        max_parallel: 1,
        max_feedback: 0,
        auto_approve: false,
        role_models: Default::default(),
        post_task_review: false,
        isolated_workspaces_enabled: false,
    };
    // Both the first-attempt layout and manual Graph revisions must keep
    // independent RPC channels. Manual revisions share the parent directory
    // `planner-sessions`, so deriving an RPC key from it would collide.
    for manual_revision in [false, true] {
        let (ready_tx, ready_rx) = mpsc::channel();
        let mut workers = Vec::new();
        for run_id in ["run-a", "run-b"] {
            let config = config.clone();
            let root = temp.path().to_path_buf();
            let session = if manual_revision {
                root.join("planner-sessions").join(run_id)
            } else {
                root.join(format!("planning-{run_id}"))
                    .join("planner-session")
            };
            let ready = ready_tx.clone();
            workers.push(thread::spawn(move || {
                run_planner_turn(
                    PiRequest {
                        role: PiRole::Planner,
                        config: &config,
                        cwd: &root,
                        task: ExecutionInput::PlannerTurn { text: "original", literal_slash: false, note: None,
                            turn_id: &uuid::Uuid::new_v4().to_string() },
                        session_dir: &session,
                        extension: None,
                        tools: None,
                        session_id: None,
                        thinking: None,
                        binding: ExecutionBinding {
                            planner: Some(PlannerBinding { revision_run_id: Some(run_id.into()), ..Default::default() }),
                            run_id: Some(run_id.into()),
                            test_environment: vec![("PI_N_TEST_NODE_RPC", "1".into())],
                            ..Default::default()
                        },
                        system_prompt: None,
                        images: None,
                    },
                    PlannerLaunch { id: &format!("attempt-{run_id}"), review: false, dispatched: &mut false },
                    |line| {
                        if line.contains("tool_execution_start") {
                            let _ = ready.send(());
                        }
                    },
                )
            }));
        }
        ready_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        ready_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(planner_revision_run_id_for_run("missing-run").is_err());
        for run_id in ["run-a", "run-b"] {
            assert_eq!(
                planner_revision_run_id_for_run(run_id).unwrap().as_deref(),
                Some(run_id)
            );
        }
        assert!(steer_planner_for_run("run-b", "attempt-run-a", "run-a", None).is_err());
        steer_planner_for_run("run-b", "attempt-run-b", "run-b", None).unwrap();
        steer_planner_for_run("run-a", "attempt-run-a", "run-a", None).unwrap();
        for (worker, expected) in workers.into_iter().zip(["run-a", "run-b"]) {
            assert_eq!(worker.join().unwrap().unwrap(), expected);
        }
    }
}

#[cfg(feature = "fixture")]
#[test]
fn node_rpc_consecutive_steers_preserve_order_images_and_current_execution() {
    let temp = tempfile::tempdir().unwrap();
    let script = temp.path().join("rpc.py");
    fs::write(&script, r#"import json, sys
first = json.loads(sys.stdin.readline())
assert first['type'] == 'prompt' and first['message'] == 'original'
print(json.dumps({'type':'response','command':'prompt','id':first['id'],'success':True,'data':{'disposition':'started'}}), flush=True)
print(json.dumps({'type':'tool_execution_start'}), flush=True)
for index, expected in enumerate(['new instruction', 'same instruction', 'same instruction']):
    second = json.loads(sys.stdin.readline())
    assert second['type'] == 'prompt' and second['streamingBehavior'] == 'steer'
    assert second['message'] == expected
    assert second['images'][0]['data'] == str(index)
    print(json.dumps({'type':'response','id':second['id'],'command':'prompt','success':True,'data':{'disposition':'queued'}}), flush=True)
print(json.dumps({'type':'message_end','message':{'role':'assistant','content':[{'type':'text','text':'steered result'}]}}), flush=True)
print(json.dumps({'type':'agent_settled'}), flush=True)
sys.stdin.read()
"#).unwrap();
    let config = Config {
        feedback_enabled: false,
        post_task_review: false,
        isolated_workspaces_enabled: false,
        environment: None,
        engine: "pi".into(),
        pi_command: test_python(),
        pi_args: vec!["-u".into(), script.to_string_lossy().into_owned()],
        repository: temp.path().to_string_lossy().into(),
        model: "mock/model".into(),
        role_models: Default::default(),
        thinking_level: "medium".into(),
        max_parallel: 1,
        max_feedback: 0,
        auto_approve: false,
    };
    let id = uuid::Uuid::new_v4().to_string();
    let session = temp.path().join(&id);
    let (ready_tx, ready_rx) = mpsc::channel();
    let worker = thread::spawn({
        let root = temp.path().to_path_buf();
        let id = id.clone();
        move || {
            let mut output = String::new();
            let result = run_pi(
                PiRequest {
                    role: PiRole::NodeAgent,
                    config: &config,
                    cwd: &root,
                    task: "original".into(),
                    session_dir: &session,
                    extension: None,
                    tools: None,
                    session_id: Some(&id),
                    thinking: None,
                    binding: ExecutionBinding {
                        test_environment: vec![("PI_N_TEST_NODE_RPC", "1".into())],
                        ..Default::default()
                    },
                    system_prompt: None,
                    images: None,
                },
                |line| {
                    if line.contains("pi_n_process_started") {
                        assert!(rpc_registry().unwrap().contains_key(&id));
                        assert!(process_control::session_access(&id).unwrap().try_lock().is_ok());
                    }
                    if line.contains("tool_execution_start") {
                        let _ = ready_tx.send(());
                    }
                    output.push_str(&line);
                },
            );
            (result, output)
        }
    });
    ready_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    for (index, text) in ["new instruction", "same instruction", "same instruction"]
        .into_iter()
        .enumerate()
    {
        steer(
            &id,
            text,
            Some(vec![crate::model::ImageAttachment {
                r#type: "image".into(),
                mime_type: "image/png".into(),
                data: index.to_string(),
                name: None,
                original_path: None,
            }]),
        )
        .unwrap();
    }
    let (result, output) = worker.join().unwrap();
    assert_eq!(result.unwrap(), "steered result");
    assert!(output.contains("steered result"));
}

#[cfg(feature = "fixture")]
#[test]
fn node_rpc_steer_transmits_images_properly() {
    let temp = tempfile::tempdir().unwrap();
    let script = temp.path().join("rpc_images.py");
    fs::write(&script, r#"import json, sys
first = json.loads(sys.stdin.readline())
assert first['type'] == 'prompt' and first['message'] == 'original'
print(json.dumps({'type':'response','command':'prompt','id':first['id'],'success':True,'data':{'disposition':'started'}}), flush=True)
print(json.dumps({'type':'tool_execution_start'}), flush=True)
second = json.loads(sys.stdin.readline())
assert second['type'] == 'prompt' and second['streamingBehavior'] == 'steer'
assert second['message'] == 'instruction with image'
assert 'images' in second and len(second['images']) == 1
assert second['images'][0]['mimeType'] == 'image/png'
assert second['images'][0]['data'] == 'ZmFrZQ=='
assert 'originalPath' not in second['images'][0]
print(json.dumps({'type':'response','id':second['id'],'command':'prompt','success':True,'data':{'disposition':'queued'}}), flush=True)
print(json.dumps({'type':'message_end','message':{'role':'assistant','content':[{'type':'text','text':'image received'}]}}), flush=True)
print(json.dumps({'type':'agent_settled'}), flush=True)
sys.stdin.read()
"#).unwrap();
    let config = Config {
        feedback_enabled: false,
        post_task_review: false,
        isolated_workspaces_enabled: false,
        environment: None,
        engine: "pi".into(),
        pi_command: test_python(),
        pi_args: vec!["-u".into(), script.to_string_lossy().into_owned()],
        repository: temp.path().to_string_lossy().into(),
        model: "mock/model".into(),
        role_models: Default::default(),
        thinking_level: "medium".into(),
        max_parallel: 1,
        max_feedback: 0,
        auto_approve: false,
    };
    let id = uuid::Uuid::new_v4().to_string();
    let session = temp.path().join(&id);
    let (ready_tx, ready_rx) = mpsc::channel();
    let worker = thread::spawn({
        let root = temp.path().to_path_buf();
        move || {
            let mut output = String::new();
            let result = run_pi(
                PiRequest {
                    role: PiRole::NodeAgent,
                    config: &config,
                    cwd: &root,
                    task: "original".into(),
                    session_dir: &session,
                    extension: None,
                    tools: None,
                    session_id: None,
                    thinking: None,
                    binding: ExecutionBinding {
                        test_environment: vec![("PI_N_TEST_NODE_RPC", "1".into())],
                        ..Default::default()
                    },
                    system_prompt: None,
                    images: None,
                },
                |line| {
                    if line.contains("tool_execution_start") {
                        let _ = ready_tx.send(());
                    }
                    output.push_str(&line);
                },
            );
            (result, output)
        }
    });
    ready_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    let test_image = crate::model::ImageAttachment {
        r#type: "image".into(),
        mime_type: "image/png".into(),
        data: "ZmFrZQ==".into(),
        name: Some("test.png".into()),
        original_path: Some(
            "/tmp/attachment-inputs/11111111-1111-1111-1111-111111111111/test.png".into(),
        ),
    };
    steer(&id, "instruction with image", Some(vec![test_image])).unwrap();
    let (result, output) = worker.join().unwrap();
    assert_eq!(result.unwrap(), "image received");
    assert!(output.contains("image received"));
}

#[cfg(feature = "fixture")]
#[test]
fn node_rpc_initial_prompt_failure_closes_session() {
    let temp = tempfile::tempdir().unwrap();
    let script = temp.path().join("reject.py");
    fs::write(&script, r#"import json, sys
prompt = json.loads(sys.stdin.readline())
print(json.dumps({'type':'response','id':prompt['id'],'command':'prompt','success':False,'error':'no model available'}), flush=True)
sys.stdin.read()
"#).unwrap();
    let config = Config {
        feedback_enabled: false,
        environment: None,
        engine: "pi".into(),
        pi_command: test_python(),
        pi_args: vec!["-u".into(), script.to_string_lossy().into_owned()],
        repository: temp.path().to_string_lossy().into(),
        model: "mock/model".into(),
        thinking_level: "medium".into(),
        max_parallel: 1,
        max_feedback: 0,
        auto_approve: false,
        role_models: Default::default(),
        post_task_review: false,
        isolated_workspaces_enabled: false,
    };
    let result = run_pi_scoped(
        PiRequest {
            role: PiRole::NodeAgent,
            config: &config,
            cwd: temp.path(),
            task: "original".into(),
            session_dir: &temp.path().join("initial-prompt-failure"),
            extension: None,
            tools: None,
            session_id: None,
            thinking: None,
            binding: ExecutionBinding {
                test_environment: vec![("PI_N_TEST_NODE_RPC", "1".into())],
                ..Default::default()
            },
            system_prompt: None,
            images: None,
        },
        |_| {},
        Some(Duration::from_secs(5)),
        None,
    );
    let failure = result.unwrap_err();
    assert_eq!(failure.as_str(), "no model available");
    assert_eq!(failure.kind(), provider_failure("no model available").kind());
}

#[cfg(feature = "fixture")]
#[test]
fn timeout_settles_silent_and_streaming_children() {
    for script in [
        "while :; do sleep 1; done",
        "while :; do echo '{}'; sleep 0.01; done",
        "exec 1>&- 2>&-; sleep 10",
    ] {
        let temp = tempfile::tempdir().unwrap();
        let config = Config {
            feedback_enabled: false,
            environment: None,
            engine: "pi".into(),
            pi_command: "/bin/sh".into(),
            pi_args: vec!["-c".into(), script.into()],
            repository: temp.path().to_string_lossy().into(),
            model: "mock/model".into(),
            role_models: Default::default(),
            thinking_level: "medium".into(),
            post_task_review: false,
            isolated_workspaces_enabled: false,
            max_parallel: 1,
            max_feedback: 0,
            auto_approve: false,
        };
        let mut output = String::new();
        let task = "x".repeat(1024 * 1024);
        let start = Instant::now();
        let result = run_pi_with_timeout(
            PiRequest {
                role: PiRole::Planner,
                config: &config,
                cwd: temp.path(),
                task: task.as_str().into(),
                session_dir: &temp.path().join("session"),
                extension: None,
                tools: Some(""),
                session_id: None,
                thinking: None,
                binding: Default::default(),
                system_prompt: None,
                images: None,
            },
            |line| output.push_str(&line),
            Some(Duration::from_millis(150)),
        );
        assert!(result.unwrap_err().contains("Planner timed out"));
        assert!(start.elapsed() < Duration::from_secs(5));
        let exited: Value = serde_json::from_str(output.lines().last().unwrap()).unwrap();
        assert_eq!(exited["type"], "pi_n_process_exited");
        assert_eq!(exited["timedOut"], true);
        assert_eq!(exited["success"], false);
    }
}

#[cfg(feature = "fixture")]
#[test]
fn node_agent_has_no_deadline_even_if_timeout_env_is_set() {
    let _guard = lock_env();
    let variable = PiRole::NodeAgent
        .model_env_var()
        .replace("_MODEL", "_TIMEOUT_SECONDS");
    let original = std::env::var_os(&variable);
    std::env::set_var(&variable, "1");
    let temp = tempfile::tempdir().unwrap();
    let config = Config {
            feedback_enabled: false,
            environment: None,
            engine: "pi".into(),
            pi_command: "/bin/sh".into(),
            pi_args: vec!["-c".into(), "cat >/dev/null; sleep 1.2; echo '{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"completed\"}],\"stopReason\":\"stop\"}}'".into()],
            repository: temp.path().to_string_lossy().into(),
            model: "mock/model".into(),
            thinking_level: "medium".into(),
            max_parallel: 1,
            max_feedback: 0, auto_approve: false, post_task_review: false, isolated_workspaces_enabled: false,
            role_models: Default::default(),
        };
    let result = run_pi(
        PiRequest {
            role: PiRole::NodeAgent,
            config: &config,
            cwd: temp.path(),
            task: "test".into(),
            session_dir: &temp.path().join("session"),
            extension: None,
            tools: None,
            session_id: None,
            thinking: None,
            binding: Default::default(),
            system_prompt: None,
            images: None,
        },
        |_| {},
    );
    match original {
        Some(value) => std::env::set_var(&variable, value),
        None => std::env::remove_var(&variable),
    }
    assert_eq!(result.unwrap(), "completed");
}

#[cfg(feature = "fixture")]
#[test]
fn other_roles_ignore_legacy_timeout_environment() {
    let _guard = lock_env();
    let temp = tempfile::tempdir().unwrap();
    let config = Config {
            feedback_enabled: false,
            post_task_review: false, isolated_workspaces_enabled: false,
            environment: None,
            engine: "pi".into(),
            pi_command: "/bin/sh".into(),
            pi_args: vec!["-c".into(), "cat >/dev/null; echo '{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"completed\"}],\"stopReason\":\"stop\"}}'".into()],
            repository: temp.path().to_string_lossy().into(),
            model: "mock/model".into(),
            thinking_level: "medium".into(),
            max_parallel: 1,
            max_feedback: 0,
            auto_approve: false,
            role_models: Default::default(),
        };
    for role in [PiRole::Planner, PiRole::Merger] {
        let variable = role.model_env_var().replace("_MODEL", "_TIMEOUT_SECONDS");
        let original = std::env::var_os(&variable);
        std::env::set_var(&variable, "invalid");
        let result = run_pi(
            PiRequest {
                role,
                config: &config,
                cwd: temp.path(),
                task: "test".into(),
                session_dir: &temp.path().join(role.name()),
                extension: None,
                tools: None,
                session_id: None,
                thinking: None,
                binding: Default::default(),
                system_prompt: None,
                images: None,
            },
            |_| {},
        );
        match original {
            Some(value) => std::env::set_var(&variable, value),
            None => std::env::remove_var(&variable),
        }
        assert_eq!(result.unwrap(), "completed", "{role:?}");
    }
}

#[test]
fn planner_budget_is_explicit_and_overridable() {
    let _guard = lock_env();
    let original = std::env::var_os("PLANNER_THINKING");
    let mut config = Config {
        feedback_enabled: false,
        post_task_review: false,
        isolated_workspaces_enabled: false,
        environment: None,
        repository: "/tmp/fake".into(),
        model: "mock/model".into(),
        thinking_level: "medium".into(),
        max_parallel: 1,
        max_feedback: 0,
        auto_approve: false,
        #[cfg(feature = "fixture")]
        engine: "pi".into(),
        #[cfg(feature = "fixture")]
        pi_command: "node".into(),
        #[cfg(feature = "fixture")]
        pi_args: vec![],
        role_models: Default::default(),
    };
    std::env::remove_var("PLANNER_THINKING");
    assert_eq!(
        PiModelConfig::resolve(PiRole::Planner, &config)
            .thinking
            .as_deref(),
        Some("medium")
    );
    config.thinking_level = "low".into();
    assert_eq!(
        PiModelConfig::resolve(PiRole::Planner, &config)
            .thinking
            .as_deref(),
        Some("low")
    );
    assert_eq!(
        PiModelConfig::resolve(PiRole::NodeAgent, &config)
            .thinking
            .as_deref(),
        Some("low")
    );
    assert_eq!(
        PiModelConfig::resolve(PiRole::Merger, &config)
            .thinking
            .as_deref(),
        Some("low")
    );
    std::env::set_var("PLANNER_THINKING", "high");
    assert_eq!(
        PiModelConfig::resolve(PiRole::Planner, &config)
            .thinking
            .as_deref(),
        Some("high")
    );
    match original {
        Some(value) => std::env::set_var("PLANNER_THINKING", value),
        None => std::env::remove_var("PLANNER_THINKING"),
    }
}

#[test]
fn role_models_resolve_independently_and_environment_still_wins() {
    let _guard = lock_env();
    struct Restore(Vec<(&'static str, Option<std::ffi::OsString>)>);
    impl Drop for Restore {
        fn drop(&mut self) {
            for (key, value) in &self.0 {
                match value {
                    Some(value) => std::env::set_var(key, value),
                    None => std::env::remove_var(key),
                }
            }
        }
    }
    let _restore = Restore(
        [
            "PLANNER_MODEL",
            "PLANNER_THINKING",
            "NODE_AGENT_MODEL",
            "NODE_AGENT_THINKING",
            "MERGER_MODEL",
            "MERGER_THINKING",
        ]
        .into_iter()
        .map(|key| {
            let value = std::env::var_os(key);
            std::env::remove_var(key);
            (key, value)
        })
        .collect(),
    );
    let defaults = Config::default();
    assert_eq!(defaults.thinking_level, "max");
    assert_eq!(defaults.node_agent_settings().thinking_level.as_deref(), Some("high"));
    for (role, level) in [(PiRole::Planner, "max"), (PiRole::NodeAgent, "high"), (PiRole::Merger, "high")] {
        assert_eq!(PiModelConfig::resolve(role, &defaults).thinking.as_deref(), Some(level));
    }
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": "/tmp/fake", "model": "legacy/default", "thinkingLevel": "medium",
        "maxParallel": 2, "roleModels": {
            "planner": {"model": "example/large", "thinkingLevel": "high"},
            "nodeAgent": {"model": "example/coder", "thinkingLevel": "low"}
        }
    }))
    .unwrap();
    for (role, model, thinking) in [
        (PiRole::Planner, "example/large", "high"),
        (PiRole::NodeAgent, "example/coder", "low"),
        (PiRole::Merger, "example/coder", "low"),
    ] {
        let resolved = PiModelConfig::resolve(role, &config);
        assert_eq!(resolved.model, model);
        assert_eq!(resolved.thinking.as_deref(), Some(thinking));
        assert_eq!(resolved.effective_config(&config).model, model);
    }
    let graph_worker = ExecutionConfig::from(&config);
    assert_eq!(
        PiModelConfig::resolve(PiRole::Merger, &graph_worker),
        PiModelConfig::resolve(PiRole::Merger, &config)
    );
    let direct = crate::model::DirectConfig::from(&config);
    let worker = ExecutionConfig::from(&direct);
    let profiles: [&dyn PiConfig; 2] = [&direct, &worker];
    for profile in profiles {
        assert!(profile.role_model("planner").is_none());
        assert!(profile.graph_isolation().is_none() && profile.planner_feedback().is_none());
        let node = PiModelConfig::resolve(PiRole::NodeAgent, profile);
        assert_eq!(node.model, "example/coder");
        assert_eq!(node.thinking.as_deref(), Some("low"));
    }
    let mut partial = config.clone();
    partial.role_models = serde_json::from_value(serde_json::json!({
        "planner": {"thinkingLevel": "max"}
    }))
    .unwrap();
    assert_eq!(
        PiModelConfig::resolve(PiRole::Planner, &partial).model,
        "legacy/default"
    );
    assert_eq!(
        PiModelConfig::resolve(PiRole::Planner, &partial)
            .thinking
            .as_deref(),
        Some("max")
    );
    assert_eq!(
        PiModelConfig::resolve(PiRole::NodeAgent, &partial)
            .thinking
            .as_deref(),
        Some("medium")
    );

    std::env::set_var("PLANNER_MODEL", "env/planner");
    assert_eq!(
        PiModelConfig::resolve(PiRole::Planner, &config).model,
        "env/planner"
    );
    assert_eq!(
        PiModelConfig::resolve(PiRole::NodeAgent, &config).model,
        "example/coder"
    );

    std::env::set_var("NODE_AGENT_MODEL", "env/node");
    std::env::set_var("NODE_AGENT_THINKING", "off");
    for profile in profiles {
        let node = PiModelConfig::resolve(PiRole::NodeAgent, profile);
        assert_eq!(node.model, "env/node");
        assert_eq!(node.thinking.as_deref(), Some("off"));
        assert_eq!(node.effective_config(&worker).model, "env/node");
        assert_eq!(worker.model, "legacy/default");
    }
    for (model, thinking, expected_model, expected_thinking) in [
        ("", "", "env/node", "off"),
        ("  ", "  ", "env/node", "off"),
        ("env/merger", "", "env/merger", "off"),
        ("", "max", "env/node", "max"),
        ("env/merger", "high", "env/merger", "high"),
    ] {
        std::env::set_var("MERGER_MODEL", model);
        std::env::set_var("MERGER_THINKING", thinking);
        for base in [&config, &partial] {
            let merger = PiModelConfig::resolve(PiRole::Merger, base);
            assert_eq!(PiModelConfig::resolve(PiRole::Merger, &ExecutionConfig::from(base)), merger);
            assert_eq!(merger.model, expected_model);
            assert_eq!(merger.thinking.as_deref(), Some(expected_thinking));
            let node = PiModelConfig::resolve(PiRole::NodeAgent, base);
            assert_eq!(node.model, "env/node");
            assert_eq!(node.thinking.as_deref(), Some("off"));
        }
    }
}

#[test]
fn clean_model_error_formats_json_and_plain_messages() {
    let quota = r#"402: {"message":"Insufficient Balance (request_id: 3377e532-1486-4f6f-af77-71b9023c1ac8)","type":"unknown_error","param":null,"code":"invalid_request_error"}"#;
    assert_eq!(
        clean_model_error(quota),
        "402: Insufficient Balance (request_id: 3377e532-1486-4f6f-af77-71b9023c1ac8)"
    );

    let error_nested = r#"{"error":{"message":"You exceeded your current quota"}}"#;
    assert_eq!(
        clean_model_error(error_nested),
        "You exceeded your current quota"
    );

    let plain = "Authentication failed";
    assert_eq!(clean_model_error(plain), "Authentication failed");

    let code_and_plain = "401: Unauthorized access";
    assert_eq!(
        clean_model_error(code_and_plain),
        "401: Unauthorized access"
    );
}

#[test]
fn only_the_cli_warning_for_the_bound_session_signals_blank_fallback() {
    let warning = "Warning: No project session found with id 'x'; creating a new session with that id.";
    assert!(session_creation_warning(warning, Some("x")));
    assert!(session_creation_warning(&format!("\x1b[33m{warning}\x1b[39m"), Some("x")));
    assert!(!session_creation_warning(warning, Some("other")));
    assert!(!session_creation_warning(warning, None));
    assert!(!session_creation_warning(&format!("ordinary error: {warning}"), Some("x")));
    assert_eq!(provider_failure("Pi failed to resume the existing session").kind(), FailureKind::Unknown);
}

#[test]
fn failed_resume_cleans_only_new_complete_blank_sessions() {
    let temp = tempfile::tempdir().unwrap();
    let id = uuid::Uuid::new_v4().to_string();
    let dir = temp.path().join("planner-sessions").join(&id);
    fs::create_dir_all(&dir).unwrap();
    let header = serde_json::json!({
        "type":"session","id":id,"cwd":temp.path(),"piNRunId":id,"version":3,"piNFormat":1
    });
    let file = |name| dir.join(format!("{name}_{id}.jsonl"));
    fs::write(file("original"), format!("{header}\n")).unwrap();
    fs::write(file("blank"), format!("{header}\r\n \n")).unwrap();
    fs::write(file("torn"), header.to_string()).unwrap();
    let history = format!("{header}\n{}\n", serde_json::json!({
        "type":"message","id":"u","parentId":null,
        "message":{"role":"user","content":[{"type":"image","data":"A".repeat(128 * 1024)}]}
    }));
    fs::write(file("progress"), &history).unwrap();
    remove_stray_blank_sessions(&dir, &id, &[file("original")].into());
    assert!(file("original").exists());
    assert!(!file("blank").exists());
    assert!(file("torn").exists());
    assert_eq!(fs::read_to_string(file("progress")).unwrap(), history);
}

#[cfg(feature = "fixture")]
#[test]
fn resuming_existing_session_rejects_silent_blank_session_fallback() {
    let _guard = lock_env();
    let temp = tempfile::tempdir().unwrap();
    let session_dir = temp.path().join("session");
    fs::create_dir_all(&session_dir).unwrap();
    let session_id = uuid::Uuid::new_v4().to_string();
    let script = temp.path().join("session_warning.py");
    fs::write(
            &script,
            r#"import json, sys
print(f"Warning: No project session found with id 'x'; creating a new session with that id.", file=sys.stderr, flush=True)
sys.stdin.read()
print(json.dumps({'type':'message_end','message':{'role':'assistant','content':[{'type':'text','text':'SHOULD_SUCCEED_ON_NEW'}]}}), flush=True)
"#.replace("id 'x'", &format!("id '{session_id}'")),
        )
        .unwrap();
    let config = Config {
        feedback_enabled: false,
        environment: None,
        engine: "pi".into(),
        pi_command: test_python(),
        pi_args: vec!["-u".into(), script.to_string_lossy().into_owned()],
        repository: temp.path().to_string_lossy().into(),
        model: "mock/model".into(),
        thinking_level: "medium".into(),
        max_parallel: 1,
        max_feedback: 0,
        auto_approve: false,
        role_models: Default::default(),
        post_task_review: false,
        isolated_workspaces_enabled: false,
    };
    let initial = run_pi(
        PiRequest {
            role: PiRole::Planner,
            config: &config,
            cwd: temp.path(),
            task: "initial".into(),
            session_dir: &session_dir,
            extension: None,
            tools: None,
            session_id: Some(&session_id),
            thinking: None,
            binding: Default::default(),
            system_prompt: None,
            images: None,
        },
        |_| {},
    )
    .unwrap();
    assert_eq!(initial, "SHOULD_SUCCEED_ON_NEW");

    fs::write(
        session_dir.join(format!("2026-01-01T00-00-00-000Z_{session_id}.jsonl")),
        format!(
            "{}\n",
            serde_json::json!({
                "type": "session",
                "version": 3,
                "id": session_id,
                "cwd": temp.path()
            })
        ),
    )
    .unwrap();
    let mut output = String::new();
    let resumed = run_pi_scoped(
        PiRequest {
            role: PiRole::Planner,
            config: &config,
            cwd: temp.path(),
            task: "review".into(),
            session_dir: &session_dir,
            extension: None,
            tools: None,
            session_id: Some(&session_id),
            thinking: None,
            binding: Default::default(),
            system_prompt: None,
            images: None,
        },
        |line| output.push_str(&line),
        None,
        None,
    )
    .unwrap_err();
    assert_eq!(resumed.kind(), FailureKind::SessionStart);
    assert!(
        resumed.as_str().contains("failed to resume the existing session"),
        "{resumed}"
    );
    assert!(
        output.contains("No project session found with id"),
        "{output}"
    );
}

#[test]
fn generic_launch_rejects_run_scoped_planners_before_opening_the_session() {
    let temp = tempfile::tempdir().unwrap();
    let config: Config = serde_json::from_value(serde_json::json!({"repository": temp.path(), "model": "fake/model"})).unwrap();
    let session = temp.path().join("unopened");
    for binding in [
        ExecutionBinding { run_id: Some("scope".into()), ..Default::default() },
        ExecutionBinding { planner: Some(PlannerBinding {
            revision_run_id: Some("scope".into()), ..Default::default()
        }), ..Default::default() },
    ] {
        let result = run_pi(PiRequest {
            role: PiRole::Planner,
            config: &config,
            cwd: temp.path(),
            task: "test".into(),
            session_dir: &session,
            extension: None,
            tools: None,
            session_id: None,
            thinking: None,
            binding,
            system_prompt: None,
            images: None,
        }, |_| panic!("launched without an attempt"));
        assert!(result.unwrap_err().contains("planning ID"));
        assert!(!session.exists());
    }
}

pub(super) fn register_test_rpc(
    role: PiRole,
    id: &str,
    planning_id: Option<&str>,
    pending: &PendingRpcReplies,
) -> (NodeRpcGuard, mpsc::Receiver<String>) {
    let config: Config = serde_json::from_value(serde_json::json!({"repository": ".", "model": "fake/model"})).unwrap();
    let request = PiRequest {
        role,
        config: &config,
        cwd: Path::new("."),
        task: "open".into(),
        session_dir: Path::new("sessions"),
        extension: None,
        tools: None,
        session_id: Some(id),
        thinking: None,
        binding: if role == PiRole::Planner {
            ExecutionBinding {
                run_id: Some(id.into()),
                planner: Some(PlannerBinding { revision_run_id: Some(id.into()), ..Default::default() }),
                ..Default::default()
            }
        } else {
            ExecutionBinding { execution_id: Some(id.into()), ..Default::default() }
        },
        system_prompt: None,
        images: None,
    };
    let (sender, receiver) = mpsc::channel();
    let mut dispatched = false;
    let planner = planning_id.map(|id| PlannerLaunch { id, review: false, dispatched: &mut dispatched });
    let guard = host::start(
        &request, planner, sender, pending.clone(), Default::default(), "initial", host::InitialInput::Prompt,
    ).unwrap();
    assert_eq!(dispatched, planning_id.is_some());
    let opening: Value = serde_json::from_str(&receiver.try_recv().unwrap()).unwrap();
    assert_eq!(opening, serde_json::json!({"id":"initial","type":"prompt","message":"open"}));
    (guard, receiver)
}

fn acknowledge_aborts(
    pending: PendingRpcReplies,
    receiver: mpsc::Receiver<String>,
) -> thread::JoinHandle<usize> {
    thread::spawn(move || {
        let mut aborts = 0;
        for line in receiver {
            let frame: Value = serde_json::from_str(&line).unwrap();
            let reply = pending.lock().unwrap().remove(frame["id"].as_str().unwrap()).unwrap();
            reply.tx.unwrap().send(Ok(Value::Null)).unwrap();
            assert_eq!(frame["type"], "abort");
            aborts += 1;
        }
        aborts
    })
}

#[test]
fn execution_registration_fences_send_and_drop_even_on_a_reused_pending_map() {
    use mailbox::InputSlot;
    for role in [PiRole::NodeAgent, PiRole::Merger] {
        let id = uuid::Uuid::new_v4().to_string();
        let pending = PendingRpcReplies::default();
        let open = || register_test_rpc(role, &id, None, &pending);
        let (guard, old_pipe) = open();
        let first = execution_registration(&id).unwrap().unwrap();
        let claim = |bound, key| InputSlot::execution(bound, key).unwrap().unwrap();
        let stale = claim(&first, "send").queued("old", false, None, Default::default());
        let cancelled = claim(&first, "cancel");
        let unsent = claim(&first, "unsent");
        // An overlapping UI lookup can retain the old RPC past unregister.
        let ui = rpc_registry().unwrap()[&id].clone();
        drop(guard);
        assert!(execution_registration(&id).unwrap().is_none());

        let (_guard, receiver) = open();
        let current = execution_registration(&id).unwrap().unwrap();
        assert_eq!(first.id, current.id);
        assert_ne!(first.instance, current.instance);
        let live = claim(&current, "send");
        let cancel = claim(&current, "cancel");
        assert!(InputSlot::execution(&first, "send").unwrap().is_none());
        assert!(stale.send().is_err());
        drop(cancelled);
        drop(ui);
        assert_eq!(old_pipe.try_recv(), Err(mpsc::TryRecvError::Disconnected));
        drop(unsent); // an unsent slot cannot delay pipe shutdown
        assert!(InputSlot::execution(&current, "cancel").is_err());
        assert_eq!(pending.lock().unwrap().len(), 2);
        drop(cancel);
        assert_eq!(pending.lock().unwrap().len(), 1);
        assert!(receiver.try_recv().is_err());
        live.queued("new", false, None, Default::default()).send().unwrap();
        let frame: Value = serde_json::from_str(&receiver.try_recv().unwrap()).unwrap();
        let data = frame["message"].as_str().unwrap().strip_prefix("\0pi-n-v1:").unwrap();
        assert_eq!(serde_json::from_str::<Value>(data).unwrap(), serde_json::json!({
            "kind":"queue", "requestId":"send", "text":"new", "planner":false, "literal":false
        }));
        assert!(pending.lock().unwrap()["send"].expires_at.is_some());
        assert!(receiver.try_recv().is_err());
    }
}

#[test]
fn execution_registration_fences_abort_and_replacement_in_the_handoff_gap() {
    for role in [PiRole::NodeAgent, PiRole::Merger] {
        let id = uuid::Uuid::new_v4().to_string();
        let pending = PendingRpcReplies::default();
        let open = || {
            let (guard, receiver) = register_test_rpc(role, &id, None, &pending);
            let bound = execution_registration(&id).unwrap().unwrap();
            (guard, bound, acknowledge_aborts(pending.clone(), receiver))
        };
        let (guard, first, reader) = open();
        let (replacement, current, next_reader) = first.interrupt_then(|| {
            assert_eq!(pending.lock().unwrap().len(), 1, "abort released only its own waiter");
            assert_eq!(execution_registration(&id)?.as_ref(), Some(&first));
            drop(guard); // Forced shutdown, not an idle handoff.
            let next = open();
            assert!(mailbox::InputSlot::execution(&first, "message")?.is_none());
            Ok(next)
        }).unwrap();
        assert_eq!(reader.join().unwrap(), 1);
        assert_ne!(first.instance, current.instance);
        let forbidden = || -> Result<(), String> { panic!("stale interrupt ran work") };
        assert!(first.interrupt_then(forbidden).is_err());
        assert!(pending.lock().unwrap().is_empty());
        drop(replacement);
        assert_eq!(next_reader.join().unwrap(), 0);
    }
}

#[test]
fn execution_registration_shutdown_wakes_abort_without_running_work() {
    let id = uuid::Uuid::new_v4().to_string();
    let pending = PendingRpcReplies::default();
    let (guard, receiver) = register_test_rpc(PiRole::Merger, &id, None, &pending);
    let bound = execution_registration(&id).unwrap().unwrap();
    let worker = thread::spawn(move || {
        bound.interrupt_then(|| -> Result<(), String> { panic!("abort never acknowledged") })
    });
    let frame = receiver.recv_timeout(Duration::from_secs(2)).unwrap();
    assert_eq!(serde_json::from_str::<Value>(&frame).unwrap()["type"], "abort");
    assert_eq!(pending.lock().unwrap().len(), 2);
    drop(guard);
    assert!(worker.join().unwrap().unwrap_err().contains("process ended"));
    assert!(pending.lock().unwrap().is_empty());
    assert_eq!(receiver.try_recv(), Err(mpsc::TryRecvError::Disconnected));
}

fn register_test_planner(
    run: &str,
    planning_id: Option<&str>,
) -> (NodeRpcGuard, PlannerRegistration, PendingRpcReplies, mpsc::Receiver<String>) {
    let pending = PendingRpcReplies::default();
    let (guard, receiver) = register_test_rpc(PiRole::Planner, run, planning_id, &pending);
    let bound = planner_registration(run).unwrap().unwrap();
    assert_eq!(bound.planning_id.as_deref(), planning_id);
    assert_eq!(bound.revision_run_id.as_deref(), Some(run));
    (guard, bound, pending, receiver)
}

#[test]
fn planner_registration_fences_mailbox_across_run_key_reuse() {
    let run = uuid::Uuid::new_v4().to_string();
    let reserve = |bound: &PlannerRegistration| {
        mailbox::InputSlot::planner(bound, "message")
            .map(|slot| slot.map(|s| s.queued("hello", false, None, Default::default())))
    };
    for next in [Some("second"), Some("first"), None] {
        let (guard, first, _, _) = register_test_planner(&run, Some("first"));
        let held = reserve(&first).unwrap().unwrap();
        drop(guard);
        assert!(reserve(&first).unwrap().is_none());

        let (_guard, current, pending, receiver) = register_test_planner(&run, next);
        assert_eq!(first.id, current.id);
        assert_ne!(first.instance, current.instance);
        assert!(held.send().is_err());
        assert!(reserve(&first).unwrap().is_none());
        let wrong = PlannerRegistration { planning_id: Some("wrong".into()), ..current.clone() };
        assert!(reserve(&wrong).unwrap().is_none());
        assert!(pending.lock().unwrap().is_empty());
        assert!(receiver.try_recv().is_err());
        let reservation = reserve(&current).unwrap();
        if next.is_none() {
            assert!(reservation.is_none(), "unscoped registrations cannot be targeted");
            continue;
        }
        // Neither a stale lookup nor a duplicate may overwrite a live slot.
        assert!(reserve(&first).unwrap().is_none());
        assert!(reserve(&current).is_err());
        reservation.unwrap().send().unwrap();
        let message: Value = serde_json::from_str(&receiver.try_recv().unwrap()).unwrap();
        assert_eq!(message["id"], "message");
        assert!(receiver.try_recv().is_err());
    }
}

#[test]
fn planner_registration_fences_abort_and_leases_current_instance_through_work() {
    let run = uuid::Uuid::new_v4().to_string();
    let (guard, first, _, _) = register_test_planner(&run, Some("first"));
    drop(guard);
    for next in [Some("second"), Some("first"), None] {
        let (guard, current, pending, receiver) = register_test_planner(&run, next);
        let reader = acknowledge_aborts(pending.clone(), receiver);
        let wrong = PlannerRegistration { planning_id: Some("wrong".into()), ..current.clone() };
        let forbidden = || -> Result<(), String> { panic!("stale interrupt ran work") };
        assert!(first.interrupt_then(forbidden).is_err());
        assert!(wrong.interrupt_then(forbidden).is_err());
        assert!(composer::interrupt_then(&current.id, forbidden).is_err());
        assert!(execution_registration(&current.id).unwrap().is_none());
        let forged = ExecutionRegistration { id: current.id.clone(), instance: current.instance.clone() };
        assert!(forged.interrupt_then(forbidden).is_err());
        assert!(mailbox::InputSlot::execution(&forged, "message").unwrap().is_none());
        assert!(pending.lock().unwrap().is_empty());

        if next.is_some() {
            current.interrupt_then(|| {
                assert_eq!(pending.lock().unwrap().len(), 1, "only the handoff lease remains");
                assert_eq!(planner_registration(&run)?.unwrap().instance, current.instance);
                Ok(())
            }).unwrap();
        } else {
            assert!(current.interrupt_then(forbidden).is_err());
            assert!(composer::start_request(
                &current.id, &current.instance, serde_json::json!({"type":"get_commands"}),
            ).is_err());
        }
        assert!(pending.lock().unwrap().is_empty());
        drop(guard);
        assert_eq!(reader.join().unwrap(), usize::from(next.is_some()));
    }
}

#[test]
fn disarmed_node_rpc_guard_does_not_remove_reused_key() {
    let id = format!("test-disarm-{}", uuid::Uuid::new_v4());
    let (guard, _receiver) = register_test_rpc(PiRole::NodeAgent, &id, None, &Default::default());
    guard.disarm();
    assert!(rpc_registry().unwrap().remove(&id).is_some());
}

#[test]
fn child_reaper_terminates_and_reaps_unclaimed_child_on_drop() {
    let mut command = if cfg!(windows) {
        let mut c = std::process::Command::new("cmd");
        c.args(["/C", "ping 127.0.0.1 -n 30 > NUL"]);
        c
    } else {
        let mut c = std::process::Command::new("sh");
        c.args(["-c", "sleep 30"]);
        c
    };
    process_control::configure_command(&mut command);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let child = command.spawn().unwrap();
    let tree = process_control::track(&child).unwrap();
    {
        let _reaper = ChildReaper::new(child, tree.clone());
    }
    assert!(tree.ensure_drained().is_ok());
}
