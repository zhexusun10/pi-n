//! An RPC rejection, a provider error after delivery, and an interruption
//! can all have the same diagnostic. Only dispatch evidence decides replay.
use super::*;
use serde_json::json;

const OLD: &str = "openai-codex/test";
const NEW: &str = "openai/test";
const AUTH: &str = "No API key found for openai-codex.";

#[test]
fn lost_workbench_input_cannot_restart_as_text_before_started() {
    for kind in [WorkbenchInput::Prepared, WorkbenchInput::Prompt] {
        let (_tmp, _, mut rt, config) = runtime_project(true);
        let origin = match kind {
            WorkbenchInput::Prompt => DirectOrigin::HomePrompt,
            WorkbenchInput::Prepared => DirectOrigin::HomePrepared,
        };
        rt.state.run_id = Uuid::new_v4().to_string();
        rt.emit(EventKind::DirectOpened {
            goal: "opening".into(), config: config.into(), origin, images: None, literal_slash: false,
        }).unwrap();
        rt.pause(true).unwrap();
        let id = rt.state.run_id.clone();
        let mut recovered = rt.open_run(&id).unwrap();
        assert_eq!(recovered.state.direct_origin().unwrap().workbench_input(), Some(kind));
        let cursor = recovered.state.event_cursor();
        assert!(recovered.resume_node("task").unwrap_err().contains("original Pi host"));
        assert!(recovered.intervene("task", "additional input").unwrap_err().contains("original Pi host"));
        assert_eq!(recovered.state.event_cursor(), cursor);
        assert_eq!(recovered.store.load(&id).unwrap().event_cursor(), cursor);
        // Even a previously committed recovery decision is not authority
        // to dispatch a new host on the next scheduler pass.
        recovered.emit(EventKind::Paused { paused: false }).unwrap();
        assert!(recovered.jobs().err().unwrap().contains("original Pi host"));
        assert!(recovered.state.executions.is_empty());
    }
}

fn direct() -> (TempDir, Runtime, PathBuf) {
    let (tmp, _source, mut rt, mut config) = runtime_project(true);
    config.model = OLD.into();
    rt.open_direct_fixture(OPENING_TEXT.into(), config, None).unwrap();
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
    fail(rt, &job, ExecutionFailure::provider(AUTH.into()));
    job
}

fn resume(rt: &mut Runtime) -> Job {
    rt.state = rt.store.load(&rt.state.run_id).unwrap();
    rt.resume_node("task").unwrap();
    rt.jobs().unwrap().remove(0)
}

#[test]
fn saved_opening_claim_survives_checkpoints_but_never_restores_a_launch() {
    let (_temp, mut rt, _) = direct();
    let session_id = rt.state.latest_attempt("task").unwrap().session_id.clone();
    let request_id = Uuid::new_v4().to_string();
    rt.emit(EventKind::Invalidated {
        identity: Some(crate::model::InputIdentity::fixture(crate::model::InputAction::Intervene)),
        replaces_sequence: None,
        target: "task".into(), nodes: vec!["task".into()], instruction: "/native".into(),
        request_id: Some(request_id.clone()), prepared_session: Some(session_id.clone()),
        literal_slash: true, source_direct: true, human: true, images: None, workspace: None,
    }).unwrap();
    rt.store.check_replay_cuts(&rt.state, |cut, snapshot| {
        let Some((OpeningClaim::Saved { session, ticket }, None)) = snapshot.opening_claim("task") else {
            panic!("missing original pending claim at cut {cut}");
        };
        assert_eq!(session, session_id);
        assert_eq!(ticket, request_id);
        assert!(snapshot.opening_claim("sibling").is_none());
    });
    let mut reopened = rt.open_run(&rt.state.run_id).unwrap();
    let cursor = reopened.state.event_cursor();
    assert!(reopened.check_opening_recovery("task", false).unwrap_err().contains("original Pi host"));
    assert_eq!(reopened.state.event_cursor(), cursor);
}

#[test]
fn prepared_direct_followup_survives_repeated_failures_before_prompt_dispatch() {
    let (_temp, mut rt, file) = direct();
    let history = fs::read_to_string(&file).unwrap();
    let text = "the new question, not a continuation";
    rt.intervene("task", text).unwrap();
    let mut job = rt.jobs().unwrap().remove(0);
    let session_id = job.execution.session_id.clone();
    let turn = job.turn_id().unwrap().to_owned();
    assert_ne!(job.execution.id, turn);
    for _ in 0..3 {
        rt.emit(EventKind::Prepared {
            execution_id: job.execution.id.clone(),
            head: String::new(),
        }).unwrap();
        // Force a local launch failure after Prepared without sending anything
        // to Pi. The real transcript and the dispatch cursor remain intact.
        let failure = crate::engine::run_pi_scoped(crate::engine::PiRequest {
            role: crate::engine::PiRole::NodeAgent,
            config: &job.config,
            cwd: Path::new(&job.execution.worktree),
            task: text.into(),
            session_dir: &file, // A regular file cannot be a launch directory.
            session_id: Some(&session_id),
            extension: None,
            tools: None,
            thinking: None,
            binding: crate::engine::ExecutionBinding {
                run_id: Some(job.run_id.clone()),
                execution_id: Some(job.execution.id.clone()),
                ..Default::default()
            },
            system_prompt: None,
            images: None,
        }, |_| panic!("unexpected worker output"), None, None).unwrap_err();
        rt.finish(&job.execution, Err(failure)).unwrap();
        rt.jobs().unwrap();
        let previous = job.execution.id;
        assert!(rt.state.events.windows(2).any(|pair| matches!((&pair[0].kind, &pair[1].kind),
            (EventKind::NodeInputDeferred { execution_id, .. },
             EventKind::Failed { execution_id: Some(failed), .. })
                if execution_id == &previous && failed == &previous)));
        job = resume(&mut rt);
        assert!(!job.is_continuation());
        assert_eq!(job.task, text);
        assert_eq!(job.execution.session_id, session_id);
        assert_eq!(job.turn_id(), Some(turn.as_str()));
        assert_ne!(job.execution.id, turn);
        assert_eq!(rt.node_input_binding(&job.execution.id).unwrap().replay_of, Some(previous.as_str()));
        assert_eq!(fs::read_to_string(&file).unwrap(), history);
    }
    finish_retained_turn(&mut rt, &job);
    assert_eq!(fs::read_to_string(file).unwrap().matches(text).count(), 1);
}

#[test]
fn direct_restart_recovers_a_bound_question_across_silent_failed_continues() {
    for (gaps, delivered) in [(0, false), (1, false), (2, true)] {
        let (_temp, mut rt, file) = direct();
        let text = "a question after a completed answer";
        rt.intervene("task", text).unwrap();
        let first = rt.jobs().unwrap().remove(0);
        let original = first.execution.clone();
        let mut attempt = original.clone();
        for i in 0..=gaps {
            if i > 0 {
                // A failed Continue has no new message claim or input binding.
                rt.resume_node("task").unwrap();
                attempt.id = Uuid::new_v4().to_string();
                attempt.attempt += 1;
                rt.emit(EventKind::Started {
                    execution: attempt.clone(),
                    message_sequences: Some(vec![]),
                    fresh_restart: false,
                }).unwrap();
            }
            rt.emit(EventKind::Prepared {
                execution_id: attempt.id.clone(),
                head: String::new(),
            }).unwrap();
            rt.finish(&attempt, Err("launch stopped without a receipt".into())).unwrap();
            rt.jobs().unwrap();
        }
        if delivered {
            let history = fs::read_to_string(&file).unwrap();
            let tip: serde_json::Value = serde_json::from_str(history.lines().last().unwrap()).unwrap();
            let row = json!({"type":"message","id":"late","parentId":tip["id"],
                "message":{"role":"user","content":text,"piNTurnId":first.turn_id()}});
            fs::write(&file, format!("{history}{row}\n")).unwrap();
        }
        let retry = resume(&mut rt);
        assert_eq!(retry.is_continuation(), delivered);
        if !delivered {
            assert_eq!(retry.task, text);
            assert!(retry.writer_seal.is_some());
            let owner = rt.state.executions.iter().find(|e| e.id == original.id).unwrap();
            assert_eq!(rt.input_replays(owner).last().unwrap().0.id, retry.execution.id);
            finish_retained_turn(&mut rt, &retry);
        }
        assert_eq!(fs::read_to_string(file).unwrap().matches(text).count(), 1);
    }
}

#[test]
fn mismatched_receipt_never_authorizes_replay_or_an_empty_continue() {
    for field in ["", ",\"piNTurnId\":\"wrong\"", ",\"piNTurnId\":\"a\",\"piNTurnId\":\"b\""] {
        let (_temp, mut rt, file) = direct();
        let first = rejection(&mut rt, "identical");
        let history = fs::read_to_string(&file).unwrap();
        let tip: serde_json::Value = serde_json::from_str(history.lines().last().unwrap()).unwrap();
        let row = format!(r#"{{"type":"message","id":"late","parentId":{},"message":{{"role":"user","content":"identical"{field}}}}}"#, tip["id"]);
        let bytes = format!("{history}{row}\n");
        fs::write(&file, &bytes).unwrap();
        rt.state = rt.store.load(&rt.state.run_id).unwrap();
        let before = rt.state.event_cursor();
        assert_eq!(rt.direct_recovery().unwrap().action, DirectRecoveryAction::Wait);
        assert!(rt.check_direct_delivery().is_err());
        assert_eq!(rt.state.event_cursor(), before);
        // Force the internal scheduling path too. It must independently fail
        // even when a caller bypasses the public recovery command.
        rt.resume_node("task").unwrap();
        let err = rt.jobs().err().expect("ambiguous input must not dispatch");
        assert!(err.contains("Cannot verify Pi input delivery"), "{err}");
        assert_eq!(rt.state.executions.last().unwrap().id, first.execution.id);
        assert_eq!(fs::read_to_string(file).unwrap(), bytes);
    }
}

#[test]
fn feedback_tag_cannot_acknowledge_a_regular_user_turn() {
    let (_tmp, mut rt, file) = direct();
    let job = rejection(&mut rt, "question");
    let history = fs::read_to_string(&file).unwrap();
    let tip: serde_json::Value = serde_json::from_str(history.lines().last().unwrap()).unwrap();
    let wrong = json!({"type":"message","id":"wrong","parentId":tip["id"],
        "message":{"role":"user","content":"question","piNFeedbackId":job.turn_id()}});
    fs::write(&file, format!("{history}{wrong}\n")).unwrap();
    rt.resume_node("task").unwrap();
    assert!(rt.jobs().is_err(), "a different receipt kind cannot settle this turn");
}

#[test]
fn completed_writer_cannot_be_claimed_while_missing() {
    let (_tmp, mut rt, file) = direct();
    let parked = file.with_extension("parked");
    fs::rename(&file, &parked).unwrap();
    rt.intervene("task", "question while history is offline").unwrap();
    let count = rt.state.executions.len();
    assert!(rt.jobs().is_err(), "cannot admit an input without its writer boundary");
    rt.state = rt.store.load(&rt.state.run_id).unwrap();
    assert_eq!(rt.state.executions.len(), count);
    assert_eq!(rt.state.nodes["task"].pending_messages.len(), 1);
    fs::rename(&parked, &file).unwrap();
    let job = rt.jobs().unwrap().remove(0);
    assert_eq!(job.task, "question while history is offline");
    fail(&mut rt, &job, "not launched".into());
    let retry = resume(&mut rt);
    assert_eq!(retry.turn_id(), job.turn_id());
    assert_eq!(retry.task, job.task);
}

#[test]
fn a_receipt_on_an_abandoned_branch_cannot_authorize_continue() {
    let (_tmp, mut rt, file) = direct();
    let prior = fs::read_to_string(&file).unwrap();
    let parent: serde_json::Value = serde_json::from_str(prior.lines().last().unwrap()).unwrap();
    rt.intervene("task", "new question").unwrap();
    let sent = rt.jobs().unwrap().remove(0);
    record_pi_turn(&mut rt, &sent, "partial");
    rt.finish(&sent.execution, Err("provider unavailable".into())).unwrap();
    rt.jobs().unwrap();
    let before = fs::read_to_string(&file).unwrap();
    let branch = json!({"type":"session_info","id":"other-leaf","parentId":parent["id"]});
    fs::write(&file, format!("{before}{branch}\n")).unwrap();
    rt.state = rt.store.load(&rt.state.run_id).unwrap();
    rt.resume_node("task").unwrap();
    assert!(rt.jobs().is_err(), "the active path no longer contains the receipt");
    assert_eq!(rt.state.executions.last().unwrap().id, sent.execution.id);
}

#[test]
fn a_second_opening_receipt_in_the_same_dispatch_is_not_an_acknowledgement() {
    let (_tmp, mut rt, file) = direct();
    let job = rejection(&mut rt, "new question");
    let before = fs::read_to_string(&file).unwrap();
    let tip: serde_json::Value = serde_json::from_str(before.lines().last().unwrap()).unwrap();
    let message = json!({"role":"user", "content":job.task, "piNTurnId":job.turn_id()});
    let first = json!({"type":"message", "id":"first", "parentId":tip["id"], "message":message});
    let second = json!({"type":"message", "id":"second", "parentId":"first", "message":message});
    fs::write(&file, format!("{before}{first}\n{second}\n")).unwrap();
    rt.resume_node("task").unwrap();
    assert!(rt.jobs().is_err(), "two durable receipts must not select an arbitrary opening");
}

#[test]
fn delivered_turn_with_a_lost_receipt_cannot_continue_the_previous_answer() {
    let (_tmp, mut rt, file) = direct();
    let history = fs::read_to_string(&file).unwrap();
    rt.intervene("task", "new question").unwrap();
    let sent = rt.jobs().unwrap().remove(0);
    record_pi_turn(&mut rt, &sent, "partial");
    rt.finish(&sent.execution, Err("provider unavailable".into())).unwrap();
    rt.jobs().unwrap();
    fs::write(&file, &history).unwrap();
    rt.state = rt.store.load(&rt.state.run_id).unwrap();
    rt.resume_node("task").unwrap();
    assert!(rt.jobs().is_err(), "lost evidence cannot authorize either resend or Continue");
    assert_eq!(fs::read_to_string(file).unwrap(), history);
}

#[test]
fn merged_input_keeps_its_own_receipt_identity_across_restart() {
    let (_tmp, mut rt, file) = direct();
    let first = rejection(&mut rt, "first");
    rt.intervene("task", "second").unwrap();
    let combined = rt.jobs().unwrap().remove(0);
    assert_ne!(first.turn_id(), combined.turn_id());
    fail(&mut rt, &combined, "not started".into());
    let retry = resume(&mut rt);
    assert_eq!(retry.turn_id(), combined.turn_id());
    assert_eq!(retry.task, combined.task);
    record_pi_turn(&mut rt, &retry, "partial");
    rt.finish(&retry.execution, Err("stopped".into())).unwrap();
    rt.jobs().unwrap();
    let next = resume(&mut rt);
    assert!(next.is_continuation() && next.task.is_empty());
    assert!(next.writer_seal.is_some());
    assert_eq!(fs::read_to_string(&file).unwrap().matches("second").count(), 1);
}

#[test]
fn missing_pi_receipt_despite_recorded_model_activity_cannot_repeat_a_turn() {
    let (_tmp, mut rt, file) = direct();
    let history = fs::read_to_string(&file).unwrap();
    rt.intervene("task", "side effect").unwrap();
    let sent = rt.jobs().unwrap().remove(0);
    record_pi_turn(&mut rt, &sent, "partial");
    // The durable execution log saw the turn but the Pi writer was rolled
    // back to exactly the previous tip before failure settlement.
    fs::write(&file, &history).unwrap();
    rt.finish(&sent.execution, Err("session write failed".into())).unwrap();
    rt.jobs().unwrap();
    rt.state = rt.store.load(&rt.state.run_id).unwrap();
    rt.resume_node("task").unwrap();
    assert!(rt.jobs().is_err(), "activity without its receipt is not a safe replay");
    assert_eq!(fs::read_to_string(file).unwrap(), history);
}

#[test]
fn a_prepared_call_must_not_take_an_unread_turn_and_can_claim_a_late_receipt() {
    let (_tmp, mut rt, file) = direct();
    let prior = rejection(&mut rt, "old question");
    let writer = rt.state.latest_attempt("task").unwrap();
    assert!(rt.before_prepared_call(writer).unwrap_err().contains("undelivered"));
    let history = fs::read_to_string(&file).unwrap();
    let tip: serde_json::Value = serde_json::from_str(history.lines().last().unwrap()).unwrap();
    let receipt = json!({"type":"message","id":"late","parentId":tip["id"],
        "message":{"role":"user","content":"transformed","piNTurnId":prior.turn_id()}});
    fs::write(&file, format!("{history}{receipt}\n")).unwrap();
    let event = rt.before_prepared_call(writer).unwrap().unwrap();
    assert!(matches!(&event, EventKind::NodeInputDelivered { execution_id } if execution_id == &prior.execution.id));
    assert!(rt.input_deferred(writer), "preflight cannot mutate delivery");
    rt.emit(event).unwrap();
    assert!(rt.before_prepared_call(rt.state.latest_attempt("task").unwrap()).unwrap().is_none());
}

#[test]
fn late_receipt_before_admission_leaves_only_the_queued_suffix_to_dispatch() {
    let (_tmp, mut rt, file) = direct();
    let prior = rejection(&mut rt, "old question");
    rt.intervene("task", "only the new question").unwrap();
    let history = fs::read_to_string(&file).unwrap();
    let tip: serde_json::Value = serde_json::from_str(history.lines().last().unwrap()).unwrap();
    let receipt = json!({"type":"message","id":"late","parentId":tip["id"],
        "message":{"role":"user","content":"transformed","piNTurnId":prior.turn_id()}});
    fs::write(&file, format!("{history}{receipt}\n")).unwrap();
    let cursor = rt.state.events.len();
    let next = rt.jobs().unwrap().remove(0);
    assert_eq!(next.task, "only the new question");
    assert_ne!(next.turn_id(), prior.turn_id());
    assert_eq!(next.execution.session_id, prior.execution.session_id);
    assert!(next.writer_seal.is_some());
    let committed = rt.store.load(&rt.state.run_id).unwrap();
    let events = &committed.events[cursor..];
    let delivered = events.iter().position(|event| matches!(&event.kind,
        EventKind::NodeInputDelivered { execution_id } if execution_id == &prior.execution.id)).unwrap();
    let bound = events.iter().position(|event| matches!(&event.kind,
        EventKind::NodeInputBound { execution_id, replay_of: None, .. }
            if execution_id == &next.execution.id)).unwrap();
    assert!(delivered < bound);
    assert_eq!(committed.indexes.node_turns.delivery(&prior.execution.id), Some(&InputDelivery::Delivered));
    assert!(committed.nodes["task"].pending_messages.is_empty());
}

#[test]
fn continuation_without_a_payload_cannot_take_a_waiting_message() {
    let (_tmp, mut rt, _) = direct();
    rt.intervene("task", "belongs to a new turn").unwrap();
    let before = rt.state.event_cursor();
    let node = rt.state.direct_node().unwrap();
    let result = rt.bind_node_input(&node, plan::InputPlan::Continue);
    assert!(matches!(result, Err(reason) if reason.contains("queued messages")));
    assert_eq!(rt.state.event_cursor(), before);
    let next = rt.jobs().unwrap().remove(0);
    assert_eq!(next.task, "belongs to a new turn");
    assert!(next.turn_id().is_some());
}

#[test]
fn a_late_receipt_for_the_original_does_not_acknowledge_a_new_queue_suffix() {
    let (_tmp, mut rt, file) = direct();
    let original = rejection(&mut rt, "first");
    let history = fs::read_to_string(&file).unwrap();
    rt.intervene("task", "second").unwrap();
    let combined = rt.jobs().unwrap().remove(0);
    assert!(combined.task.contains("first") && combined.task.contains("second"));
    // The first writer appends after admission, before the worker verifies its seal.
    let tip: serde_json::Value = serde_json::from_str(history.lines().last().unwrap()).unwrap();
    let user = json!({"type":"message","id":"late","parentId":tip["id"],
        "message":{"role":"user","content":"first","piNTurnId":original.turn_id()}});
    fs::write(&file, format!("{history}{user}\n")).unwrap();
    fail(&mut rt, &combined, "writer changed".into());
    assert!(rt.input_deferred(&combined.execution), "no receipt covers the second question");
    assert_ne!(original.turn_id(), combined.turn_id());
    rt.resume_node("task").unwrap();
    assert!(rt.jobs().is_err(), "do not repeat the first question or drop the second");
}

#[test]
fn restart_after_pi_append_reconciles_the_turn_without_a_worker_terminal() {
    let (_temp, mut rt, file) = direct();
    rt.intervene("task", "question").unwrap();
    let job = rt.jobs().unwrap().remove(0);
    rt.emit(EventKind::Prepared {
        execution_id: job.execution.id.clone(), head: String::new(),
    }).unwrap();
    let history = fs::read_to_string(&file).unwrap();
    let tip: serde_json::Value = serde_json::from_str(history.lines().last().unwrap()).unwrap();
    let row = json!({"type":"message","id":"user","parentId":tip["id"],
        "message":{"role":"user","content":"changed by a plugin","piNTurnId":job.turn_id()}});
    fs::write(&file, format!("{history}{row}\n")).unwrap();
    let root = rt.root.clone();
    drop(rt);
    let mut rt = Runtime::open(&root).unwrap();
    assert_eq!(rt.state.executions.last().unwrap().status, "running");
    assert!(!rt.state.events.iter().any(|event| matches!(&event.kind,
        EventKind::NodeInputDelivered { execution_id } if execution_id == &job.execution.id)));
    rt.recover_on_startup().unwrap();
    assert!(rt.state.events.iter().any(|event| matches!(&event.kind,
        EventKind::NodeInputDelivered { execution_id } if execution_id == &job.execution.id)));
    rt.pause(false).unwrap();
    let next = rt.jobs().unwrap().remove(0);
    assert!(next.is_continuation() && next.task.is_empty() && next.turn_id().is_none());
}

#[test]
fn turn_projection_survives_every_checkpoint_and_payload_is_written_once() {
    let (_tmp, mut rt, _) = direct();
    let original = rejection(&mut rt, "keep this batch");
    let retry = resume(&mut rt);
    fail(&mut rt, &retry, "rejected again".into());
    let last = resume(&mut rt);
    assert_ne!(original.execution.id, retry.execution.id);
    assert_eq!(original.turn_id(), last.turn_id());
    assert_ne!(original.turn_id(), Some(original.execution.id.as_str()));
    record_pi_turn(&mut rt, &last, "partial");
    rt.finish(&last.execution, Err("after receipt".into())).unwrap();
    rt.jobs().unwrap();
    let continued = resume(&mut rt);
    assert!(continued.is_continuation());
    finish_prepared_turn(&mut rt, &continued, "");
    let id = Uuid::parse_str(original.turn_id().unwrap()).unwrap();
    assert_eq!(rt.state.events.iter().filter(|e| matches!(&e.kind,
        EventKind::NodeInputBound { turn_id, .. } if *turn_id == id)).count(), 1);
    assert_eq!(rt.state.events.iter().filter(|e| matches!(&e.kind,
        EventKind::NodeInputRetried { turn_id, .. } if *turn_id == id)).count(), 2);
    rt.store.check_replay_cuts(&rt.state, |cut, state| {
        for attempt in [&original, &retry, &last] {
            let input = state.turn_input(&attempt.execution.id).unwrap();
            assert_eq!(input.turn_id, id, "cut {cut}");
            assert_eq!(input.text, original.task);
        }
        assert!(state.turn_input(&continued.execution.id).is_none());
        assert_eq!(state.indexes.node_turns.delivery(&last.execution.id), Some(&InputDelivery::Completed));
    });
}

#[test]
fn a_queued_steer_can_follow_the_only_opening_on_the_active_path() {
    let (_tmp, mut rt, file) = direct();
    let job = rejection(&mut rt, "new question");
    let prior = fs::read_to_string(&file).unwrap();
    let tip: serde_json::Value = serde_json::from_str(prior.lines().last().unwrap()).unwrap();
    let receipt = json!({"type":"message", "id":"first", "parentId":tip["id"],
        "message":{"role":"user", "content":"new question", "piNTurnId":job.turn_id()}});
    let steer = json!({"type":"message", "id":"second", "parentId":"first",
        "message":{"role":"user", "content":"one more detail"}});
    fs::write(&file, format!("{prior}{receipt}\n{steer}\n")).unwrap();
    let retry = resume(&mut rt);
    assert!(retry.is_continuation());
    assert_eq!(rt.state.indexes.node_turns.delivery(&job.execution.id), Some(&InputDelivery::Delivered));
}

#[test]
fn only_a_new_bound_batch_can_claim_queued_messages() {
    for retry in [false, true] {
        let (_tmp, mut rt, _) = direct();
        let first = rejection(&mut rt, "question");
        rt.intervene("task", "new detail").unwrap();
        let seq = rt.state.nodes["task"].pending_messages[0].sequence;
        let mut execution = first.execution.clone_without_output();
        execution.id = Uuid::new_v4().to_string();
        execution.revision = rt.state.nodes["task"].revision;
        let mut events = Vec::new();
        if retry {
            events.push(EventKind::NodeInputRetried {
                node: "task".into(),
                turn_id: Uuid::parse_str(first.turn_id().unwrap()).unwrap(),
                execution_id: execution.id.clone(),
                replay_of: first.execution.id.clone(), session_bytes: Some(0),
            });
        }
        events.push(EventKind::Started {
            execution, message_sequences: Some(vec![seq]), fresh_restart: false,
        });
        let count = rt.state.events.len();
        assert!(rt.emit_outputs(events).is_err(), "invalid queue claim, retry={retry}");
        rt.state = rt.store.load(&rt.state.run_id).unwrap();
        assert_eq!(rt.state.events.len(), count);
        assert_eq!(rt.state.nodes["task"].pending_messages[0].sequence, seq);
    }
}

#[test]
fn invalid_retry_cannot_rebind_a_different_turn_or_steal_its_payload() {
    let (_tmp, mut rt, _) = direct();
    let first = rejection(&mut rt, "first");
    let count = rt.state.events.len();
    let id = Uuid::parse_str(first.turn_id().unwrap()).unwrap();
    let retry_events = |turn_id, node: &str| {
        let mut execution = first.execution.clone_without_output();
        execution.id = Uuid::new_v4().to_string();
        execution.session_id = Uuid::new_v4().to_string();
        let binding = EventKind::NodeInputRetried {
            node: node.into(), turn_id, execution_id: execution.id.clone(),
            replay_of: first.execution.id.clone(), session_bytes: Some(0),
        };
        vec![binding, EventKind::Started {
            execution, message_sequences: Some(vec![]), fresh_restart: false,
        }]
    };
    let mut stolen = first.execution.clone_without_output();
    stolen.id = Uuid::new_v4().to_string();
    stolen.node = "other".into();
    let start = EventKind::Started {
        execution: stolen, message_sequences: Some(vec![]), fresh_restart: false,
    };
    assert!(rt.state.indexes.node_turns.validate_commit(&[start], &rt.state.executions).is_err());
    assert!(rt.emit(retry_events(id, "task").remove(0)).is_err());
    assert!(rt.emit_outputs(retry_events(Uuid::new_v4(), "task")).is_err());
    assert!(rt.emit_outputs(retry_events(id, "other")).is_err());
    let mut competing = retry_events(id, "task");
    competing.extend(retry_events(id, "task"));
    assert!(rt.emit_outputs(competing).is_err());
    let mut contradictory = retry_events(id, "task");
    contradictory.insert(0, EventKind::NodeInputDelivered { execution_id: first.execution.id.clone() });
    assert!(rt.emit_outputs(contradictory).is_err());
    assert_eq!(rt.state.events.len(), count);
    assert_eq!(rt.store.load(&rt.state.run_id).unwrap().events.len(), count);
    let retry = resume(&mut rt);
    assert_eq!(retry.turn_id(), first.turn_id());
    assert_eq!(retry.task, first.task);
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
        Some((Uuid::new_v4().to_string(), InputIdentity {
            literal_slash: true,
            branch_sequence: Some(rt.state.event_cursor()),
            ..InputIdentity::fixture(InputAction::Intervene)
        })),
    )
    .unwrap();
    let claim = rt.state.events.last().unwrap().sequence;
    let first = rt.jobs().unwrap().remove(0);
    fail(
        &mut rt,
        &first,
        ExecutionFailure::provider(AUTH.into()),
    );
    assert_eq!(
        rt.state.nodes["task"].failure_kind,
        Some(FailureKind::Authentication)
    );
    let retry = resume(&mut rt);
    assert_eq!(retry.config.node_agent_settings().model, OLD);
    assert_eq!(retry.task, text);
    assert!(!retry.is_continuation());
    let mut config = model_settings_request(&rt.state);
    config.model = NEW.into();
    rt.update_node_models(&config).unwrap();
    fail(
        &mut rt,
        &retry,
        ExecutionFailure::provider("another rejection".into()),
    );

    let last = resume(&mut rt);
    assert_eq!(last.config.node_agent_settings().model, NEW);
    assert_eq!(last.task, text);
    assert!(last.literal_slash && !last.is_continuation() && !last.recovers_initial());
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
fn direct_edit_requires_the_exact_active_turn_at_the_dispatch_boundary() {
    let (_temp, mut rt, file) = direct();
    let prior = fs::read_to_string(&file).unwrap();
    let parent: serde_json::Value = serde_json::from_str(prior.lines().last().unwrap()).unwrap();
    let text = rt.state.original_goal.clone();
    rt.intervene("task", &text).unwrap();
    let job = rt.jobs().unwrap().remove(0);
    finish_retained_turn(&mut rt, &job);
    rt.jobs().unwrap();
    rt.state = rt.store.load(&rt.state.run_id).unwrap();
    let valid = fs::read_to_string(&file).unwrap();
    let id = job.turn_id().unwrap();
    let untagged = json!({"type":"message","id":"decoy","parentId":parent["id"],
        "message":{"role":"user","content":text,"timestamp":job.execution.started_at}});
    let duplicate = json!({"type":"message","id":"duplicate","parentId":parent["id"],
        "message":{"role":"user","content":text,"piNTurnId":id,"timestamp":job.execution.started_at}});
    let leaf = json!({"type":"session_info","id":"other","parentId":parent["id"]});
    let edit = |rt: &mut Runtime| rt.edit_node_message("task", &job.execution.id, &text, "replacement", None);
    let cursor = rt.state.event_cursor();
    for changed in [
        valid.replace(id, "wrong"),
        valid.replace("piNTurnId", "piNFeedbackId"),
        valid.replacen(&prior, &format!("{prior}{untagged}\n"), 1),
        format!("{valid}{duplicate}\n"),
        format!("{valid}{leaf}\n"),
    ] {
        fs::write(&file, &changed).unwrap();
        assert!(edit(&mut rt).is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), changed);
        assert_eq!(rt.state.event_cursor(), cursor);
    }
    fs::write(&file, valid).unwrap();
    edit(&mut rt).unwrap();
    assert_eq!(rt.state.original_goal, text);
    let history = fs::read_to_string(file).unwrap();
    let marker: serde_json::Value = serde_json::from_str(history.lines().last().unwrap()).unwrap();
    assert_eq!(marker["parentId"], parent["id"]);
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
    assert!(!edited.is_continuation() && edited.writer_seal.is_some());
}

#[test]
fn an_unread_opening_can_be_edited_with_only_a_pi_header() {
    let (_tmp, _source, mut rt) = setup_direct(true);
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
        ExecutionFailure::provider(AUTH.into()),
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

#[cfg(not(feature = "fixture"))]
#[test]
fn launch_handoff_requires_both_prepared_commit_and_writer_recheck() {
    for refuse_commit in [true, false] {
        let (_tmp, mut rt, file) = direct();
        rejection(&mut rt, "followup");
        let mut job = resume(&mut rt);
        assert!(job.writer_seal.is_some());
        job.plan.launch = plan::LaunchRequirement::Saved;
        let prior = fs::read_to_string(&file).unwrap();
        let result = perform_dispatched(
            &job, &rt.root,
            |_| panic!("worker reached Pi"),
            |_| {
                if refuse_commit {
                    return Err(ExecutionFailure::new(FailureKind::Persistence, "Prepared rejected"));
                }
                let tip: serde_json::Value = serde_json::from_str(prior.lines().last().unwrap()).unwrap();
                let late = json!({"type":"message","id":"late","parentId":tip["id"],
                    "message":{"role":"user","content":"late"}});
                fs::write(&file, format!("{prior}{late}\n")).unwrap();
                Ok(())
            },
            |_| panic!("unexpected merger"),
            || panic!("worker took the launch before both barriers passed"),
        );
        let error = result.unwrap_err();
        if refuse_commit {
            assert_eq!(error.kind(), FailureKind::Persistence);
            assert_eq!(fs::read_to_string(file).unwrap(), prior);
        } else {
            assert!(error.as_str().contains("Pi session history changed"), "{error}");
        }
    }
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
        rt.intervene("task", "followup").unwrap();
        let job = rt.jobs().unwrap().remove(0);
        let user = json!({"type":"message","id":"saved","parentId":prior["id"],
            "message":{"role":"user","content":"rewritten by extension","piNTurnId":job.turn_id()}});
        let append = || fs::write(&file, format!("{old}{user}\n")).unwrap();
        if !late {
            append();
        }
        fail(
            &mut rt,
            &job,
            ExecutionFailure::provider(AUTH.into()),
        );
        if late {
            append();
        }
        assert!(rt
            .edit_node_message("task", &job.execution.id, "followup", "unsafe", None)
            .is_err());
        let next = resume(&mut rt);
        assert!(next.is_continuation() && next.task.is_empty());
        let replay = rt.store.load(&rt.state.run_id).unwrap();
        assert_eq!(replay.events.iter().filter(|e| matches!(&e.kind,
            EventKind::NodeInputDelivered { execution_id } if execution_id == &job.execution.id
        )).count(), 1, "even a late receipt must survive a restart");
    }
}

#[test]
fn provider_diagnostic_alone_cannot_authorize_resending_or_retargeting() {
    let (_temp, mut rt, file) = direct();
    rt.intervene("task", "same").unwrap();
    let first = rt.jobs().unwrap().remove(0);
    // Same error as rejection(), but this time Pi persisted the user.
    let old = fs::read_to_string(&file).unwrap();
    let prior: serde_json::Value = serde_json::from_str(old.lines().last().unwrap()).unwrap();
    let user = json!({"type":"message","id":"sent","parentId":prior["id"],
        "message":{"role":"user","content":"same","piNTurnId":first.turn_id()}});
    fs::write(&file, format!("{old}{user}\n")).unwrap();
    fail(&mut rt, &first, ExecutionFailure::provider(AUTH.into()));
    let retry = resume(&mut rt);
    assert!(retry.is_continuation() && retry.task.is_empty());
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
