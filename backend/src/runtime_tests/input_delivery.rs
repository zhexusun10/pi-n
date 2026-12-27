//! An RPC rejection, a provider error after delivery, and an interruption
//! can all have the same diagnostic. Only dispatch evidence decides replay.
use super::*;
use serde_json::json;

const OLD: &str = "openai-codex/test";
const NEW: &str = "openai/test";
const AUTH: &str = "No API key found for openai-codex.";

fn direct() -> (TempDir, Runtime, PathBuf) {
    let graph = single();
    let (tmp, _source, mut rt, mut config) = runtime_fixture(true, &graph);
    config.model = OLD.into();
    rt.create_with_goal(graph.nodes[0].task.clone(), graph, config)
        .unwrap();
    rt.set_route("serial").unwrap();
    rt.approve().unwrap();
    let first = rt.jobs().unwrap().remove(0);
    finish_retained_turn(&mut rt, &first);
    rt.jobs().unwrap();
    let e = &first.execution;
    let file = rt
        .node_session_directory(e)
        .unwrap()
        .join(format!("test_{}.jsonl", e.session_id));
    (tmp, rt, file)
}

fn fail(rt: &mut Runtime, job: &Job, error: ExecutionFailure) {
    let id = &job.execution.id;
    rt.emit(EventKind::Prepared {
        execution_id: id.clone(),
        head: String::new(),
    })
    .unwrap();
    let response =
        json!({"type":"response","command":"prompt","success":false,"error":error.as_str()});
    rt.emit(EventKind::Output {
        execution_id: id.clone(),
        text: format!("{response}\n"),
    })
    .unwrap();
    rt.finish(&job.execution, Err(error)).unwrap();
    rt.jobs().unwrap();
}

fn rejection(rt: &mut Runtime, text: &str) -> Job {
    rt.intervene("task", text).unwrap();
    let job = rt.jobs().unwrap().remove(0);
    fail(rt, &job, ExecutionFailure::rejected_prompt(AUTH.into()));
    job
}

fn resume(rt: &mut Runtime) -> Job {
    rt.state = rt.store.load(&rt.state.run_id).unwrap();
    rt.resume_node("task").unwrap();
    rt.jobs().unwrap().remove(0)
}

#[test]
fn provider_switch_replays_unread_input_and_edits_the_original_claim() {
    let (_temp, mut rt, file) = direct();
    let history = fs::read_to_string(&file).unwrap();
    let text = "/literal";
    let image = ImageAttachment {
        r#type: "image".into(),
        mime_type: "image/png".into(),
        data: "YQ==".into(),
        name: None,
        original_path: None,
    };
    rt.intervene_with_request_id(
        "task",
        text,
        Some(vec![image]),
        Some(Uuid::new_v4().to_string()),
        true,
    )
    .unwrap();
    let claim = rt.state.events.last().unwrap().sequence;
    let first = rt.jobs().unwrap().remove(0);
    fail(
        &mut rt,
        &first,
        ExecutionFailure::rejected_prompt(AUTH.into()),
    );
    assert_eq!(
        rt.state.nodes["task"].failure_kind,
        Some(FailureKind::Authentication)
    );
    let retry = resume(&mut rt);
    assert_eq!(retry.config.node_agent_settings().model, OLD);
    assert_eq!(retry.task, text);
    assert!(!retry.continuation);
    let mut config = rt.state.config.clone().unwrap();
    config.model = NEW.into();
    rt.update_node_models(&config).unwrap();
    fail(
        &mut rt,
        &retry,
        ExecutionFailure::rejected_prompt("another rejection".into()),
    );

    let last = resume(&mut rt);
    assert_eq!(last.config.node_agent_settings().model, NEW);
    assert_eq!(last.task, text);
    assert!(last.literal_slash && !last.continuation && !last.initial_recovery);
    assert_eq!(last.images, first.images);
    assert_eq!(last.execution.session_id, first.execution.session_id);
    finish_retained_turn(&mut rt, &last);
    rt.jobs().unwrap();
    rt.state = rt.store.load(&rt.state.run_id).unwrap();
    assert_eq!(fs::read_to_string(&file).unwrap().matches(text).count(), 1);
    rt.edit_node_message("task", &first.execution.id, text, "replacement", None)
        .unwrap();
    assert!(matches!(&rt.state.events.last().unwrap().kind,
        EventKind::ConversationEdited { from_execution_id, from_event_sequence, first_turn: false, .. }
        if from_execution_id == &first.execution.id && *from_event_sequence == claim));
    assert!(rt
        .state
        .superseded_execution_ids
        .contains(&last.execution.id));
    let marker = fs::read_to_string(file).unwrap();
    let marker: serde_json::Value = serde_json::from_str(marker.lines().last().unwrap()).unwrap();
    let prior: serde_json::Value = serde_json::from_str(history.lines().last().unwrap()).unwrap();
    assert_eq!(marker["parentId"], prior["id"]);
    let replacement = rt.jobs().unwrap().remove(0);
    assert_eq!(replacement.task, "replacement");
    assert!(replacement.images.is_none());
}

#[test]
fn editing_an_unread_rejection_keeps_the_exact_previous_tip() {
    let (_temp, mut rt, file) = direct();
    let history = fs::read_to_string(&file).unwrap();
    let question = rt.state.original_goal.clone();
    let failed = rejection(&mut rt, &question);
    rt.state = rt.store.load(&rt.state.run_id).unwrap();
    let edit = |rt: &mut Runtime| {
        rt.edit_node_message("task", &failed.execution.id, &question, "different", None)
    };
    let count = rt.state.events.len();
    fs::write(&file, history.replace("completed", "rewritten")).unwrap();
    assert!(edit(&mut rt).is_err());
    assert_eq!(rt.state.events.len(), count);
    fs::write(&file, &history).unwrap();
    edit(&mut rt).unwrap();
    let after = fs::read_to_string(&file).unwrap();
    let marker: serde_json::Value =
        serde_json::from_str(after.strip_prefix(&history).unwrap()).unwrap();
    let prior: serde_json::Value = serde_json::from_str(history.lines().last().unwrap()).unwrap();
    assert_eq!(marker["parentId"], prior["id"]);
    assert_eq!(rt.state.original_goal, question);
    rt.state = rt.store.load(&rt.state.run_id).unwrap();
    let edited = rt.jobs().unwrap().remove(0);
    assert_eq!(edited.task, "different");
    assert!(!edited.continuation && edited.writer_seal.is_some());
}

#[test]
fn an_unread_opening_can_be_edited_with_only_a_pi_header() {
    let graph = single();
    let (_tmp, _source, mut rt, config) = runtime_fixture(true, &graph);
    rt.create_with_goal(graph.nodes[0].task.clone(), graph, config)
        .unwrap();
    rt.set_route("serial").unwrap();
    rt.approve().unwrap();
    let job = rt.jobs().unwrap().remove(0);
    let e = &job.execution;
    let dir = rt.node_session_directory(e).unwrap();
    fs::create_dir_all(&dir).unwrap();
    let file = dir.join(format!("test_{}.jsonl", e.session_id));
    let header = json!({"type":"session","version":3,"piNFormat":1,"piNRunId":job.run_id,
        "timestamp":"2026-01-01T00:00:00.000Z","id":e.session_id,"cwd":e.worktree});
    fs::write(&file, format!("{header}\n")).unwrap();
    fail(
        &mut rt,
        &job,
        ExecutionFailure::rejected_prompt(AUTH.into()),
    );
    rt.edit_node_message("task", &e.id, &job.task, "new opening", None)
        .unwrap();
    rt.state = rt.store.load(&rt.state.run_id).unwrap();
    assert_eq!(rt.state.original_goal, "new opening");
    let rows = fs::read_to_string(file).unwrap();
    let marker: serde_json::Value = serde_json::from_str(rows.lines().last().unwrap()).unwrap();
    assert!(marker["parentId"].is_null());
    assert_eq!(marker["timestamp"], header["timestamp"]);
    let edited = rt.jobs().unwrap().remove(0);
    assert_eq!(edited.task, "new opening");
    assert!(edited.writer_seal.is_some());
}

#[test]
fn replay_rechecks_the_writer_after_workspace_preparation() {
    let (_tmp, mut rt, file) = direct();
    rejection(&mut rt, "followup");
    let job = resume(&mut rt);
    assert!(job.writer_seal.is_some());
    let old = fs::read_to_string(&file).unwrap();
    let prior: serde_json::Value = serde_json::from_str(old.lines().last().unwrap()).unwrap();
    let user = json!({"type":"message","id":"late","parentId":prior["id"],
        "message":{"role":"user","content":"followup"}});
    let result = perform(
        &job,
        &rt.root,
        &[],
        |_| panic!("replay reached Pi"),
        |_| {
            fs::write(&file, format!("{old}{user}\n")).unwrap();
            Ok(())
        },
    );
    assert!(result
        .unwrap_err()
        .as_str()
        .contains("Pi session history changed"));
}

#[test]
fn a_saved_user_row_overrides_rejection_even_if_it_arrives_after_failure() {
    for late in [false, true] {
        let (_temp, mut rt, file) = direct();
        let old = fs::read_to_string(&file).unwrap();
        let prior: serde_json::Value = serde_json::from_str(old.lines().last().unwrap()).unwrap();
        let user = json!({"type":"message","id":"saved","parentId":prior["id"],
            "message":{"role":"user","content":"followup"}});
        let append = || fs::write(&file, format!("{old}{user}\n")).unwrap();
        rt.intervene("task", "followup").unwrap();
        let job = rt.jobs().unwrap().remove(0);
        if !late {
            append();
        }
        fail(
            &mut rt,
            &job,
            ExecutionFailure::rejected_prompt(AUTH.into()),
        );
        if late {
            append();
        }
        assert!(rt
            .edit_node_message("task", &job.execution.id, "followup", "unsafe", None)
            .is_err());
        let next = resume(&mut rt);
        assert!(next.continuation && next.task.is_empty());
    }
}

#[test]
fn provider_diagnostic_alone_cannot_authorize_resending_or_retargeting() {
    let (_temp, mut rt, _file) = direct();
    rt.intervene("task", "same").unwrap();
    let first = rt.jobs().unwrap().remove(0);
    fail(&mut rt, &first, ExecutionFailure::provider(AUTH.into()));
    let retry = resume(&mut rt);
    assert!(retry.continuation && retry.task.is_empty());
    finish_prepared_turn(&mut rt, &retry, "");
    rt.jobs().unwrap();
    rt.intervene("task", "same").unwrap();
    let another = rt.jobs().unwrap().remove(0);
    finish_retained_turn(&mut rt, &another);
    rt.jobs().unwrap();
    assert!(rt
        .edit_node_message("task", &first.execution.id, "same", "unsafe", None)
        .is_err());
    rt.edit_node_message("task", &another.execution.id, "same", "safe", None)
        .unwrap();
}
