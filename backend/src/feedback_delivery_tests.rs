use super::*;
use std::io::Write;

fn ready_rechecks() -> (TempDir, Runtime, Job, Job) {
    ready_rechecks_with_images(None)
}

fn ready_rechecks_with_images(
    images: Option<Vec<ImageAttachment>>,
) -> (TempDir, Runtime, Job, Job) {
    let (temp, _source, mut runtime) = configured(true);
    let (_, review, _) = invalidate(&mut runtime, false);
    let repair = runtime.jobs().unwrap().remove(0);
    finish(&mut runtime, &repair, "repaired");
    if images.is_some() {
        runtime
            .intervene_with_images("review", "Review this screenshot", images)
            .unwrap();
    }
    let jobs = runtime.jobs().unwrap();
    let recheck = jobs
        .iter()
        .find(|job| job.execution.node == "review")
        .unwrap()
        .clone();
    for other in jobs.iter().filter(|job| job.execution.node != "review") {
        finish(&mut runtime, other, "done");
    }
    (temp, runtime, review, recheck)
}

/// Mirror perform's boundary, without running a model or delivering a user turn.
pub(super) fn bind(runtime: &Runtime, job: &Job) {
    if let Some(original) = job.fork_source() {
        crate::session_branch::fork_session(
            &runtime.root.join("sessions").join(&original.id),
            &original.session_id,
            Path::new(&original.worktree),
            &runtime.root.join("sessions").join(&job.execution.id),
            &job.execution.session_id,
            Path::new(&job.execution.worktree),
        )
        .unwrap();
    }
    feedback_continuation::record_feedback_input(&runtime.root, job).unwrap();
}

pub(super) fn deliver(runtime: &Runtime, job: &Job) {
    deliver_text(runtime, job, &job.task, job.turn_id(), false);
}

fn deliver_text(runtime: &Runtime, job: &Job, text: &str, delivery: Option<&str>, conflicting: bool) {
    bind(runtime, job);
    let origin = job.session_origin().unwrap_or(&job.execution.id);
    let directory = runtime.root.join("sessions").join(origin);
    let suffix = format!("_{}.jsonl", job.execution.session_id);
    let path = fs::read_dir(directory)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .find(|path| {
            path.file_name()
                .unwrap()
                .to_string_lossy()
                .ends_with(&suffix)
        })
        .unwrap();
    let history = fs::read_to_string(&path).unwrap();
    let tip: serde_json::Value = serde_json::from_str(history.lines().last().unwrap()).unwrap();
    let mut entry = serde_json::json!({"type":"message", "id":Uuid::new_v4().to_string(), "parentId":tip["id"],
        "message":{"role":"user", "content":[{"type":"text", "text":text}]}});
    if let Some(id) = delivery { entry["message"]["piNFeedbackId"] = id.into(); }
    if conflicting { entry["message"]["piNPlannerSteerId"] = Uuid::new_v4().to_string().into(); }
    writeln!(
        fs::OpenOptions::new().append(true).open(path).unwrap(),
        "{entry}"
    )
    .unwrap();
}

#[test]
fn feedback_delivery_image_normalization_survives_retry_and_restart() {
    for restart in [false, true] {
        let (_temp, mut runtime, _review, recheck) =
            ready_rechecks_with_images(Some(vec![image("screenshot")]));
        assert_eq!(recheck.images.as_ref().unwrap().len(), 1);
        let prompt = &recheck.task;
        // Pinned Pi appends normalization hints to the user text before it is
        // stored, even though the original instruction was accepted unchanged.
        let normalized = format!("{prompt}\n\n[Image: original 3000x2000, displayed at 2000x1333. Multiply coordinates by 1.50 to map to original image.]");
        deliver_text(&runtime, &recheck, &normalized, recheck.turn_id(), false);
        runtime
            .finish(
                &recheck.execution,
                Err("provider stopped after input".into()),
            )
            .unwrap();
        if restart {
            runtime.jobs().unwrap();
            let root = runtime.root.clone();
            drop(runtime);
            runtime = Runtime::open(&root).unwrap();
            runtime.recover_on_startup().unwrap();
            runtime.pause(false).unwrap();
        } else {
            runtime.resume_node("review").unwrap();
        }
        let retry = runtime.jobs().unwrap().remove(0);
        assert!(
            retry.is_continuation() && retry.task.is_empty(),
            "a normalized but delivered turn must not be resent"
        );
        assert!(retry.turn_id().is_none());
    }
}

#[test]
fn feedback_delivery_rejects_missing_or_ambiguous_identity_without_resending() {
    for mode in ["missing", "wrong", "ambiguous", "missingBoundaryId"] {
        let (_temp, mut runtime, _review, recheck) = ready_rechecks();
        let wrong = Uuid::new_v4().to_string();
        let delivery = match mode {
            "wrong" => Some(wrong.as_str()),
            "ambiguous" => recheck.turn_id(),
            _ => None,
        };
        let text = format!("{}\n\n<pi-n-feedback-id>{}</pi-n-feedback-id>", recheck.task, recheck.execution.id);
        deliver_text(&runtime, &recheck, &text, delivery, mode == "ambiguous");
        if mode == "missingBoundaryId" {
            let receipt = runtime
                .root
                .join("sessions")
                .join(&recheck.execution.id)
                .join("feedback-input.json");
            let mut boundary: serde_json::Value =
                serde_json::from_slice(&fs::read(&receipt).unwrap()).unwrap();
            boundary.as_object_mut().unwrap().remove("turn_id");
            fs::write(receipt, boundary.to_string()).unwrap();
        }
        runtime
            .finish(&recheck.execution, Err("provider stopped".into()))
            .unwrap();
        runtime.resume_node("review").unwrap();
        let count = runtime.state.executions.len();
        let error = runtime.jobs().err().unwrap();
        assert!(
            error.contains(if mode == "missingBoundaryId" {
                "Invalid feedback delivery evidence"
            } else {
                "differs from the recorded turn"
            }),
            "{mode}: {error}"
        );
        assert_eq!(
            runtime.state.executions.len(),
            count,
            "uncertain input cannot become a duplicate turn"
        );
    }
}

#[test]
fn rejected_prepared_commit_cannot_fork_or_record_a_feedback_cursor() {
    let (_temp, runtime, _, job) = ready_rechecks();
    assert!(job.fork_source().is_some());
    assert!(matches!(job.plan.input.turn(), Some(input::Dispatch::Feedback(_))));
    let destination = runtime.node_session_directory(&job.execution).unwrap();
    assert!(!destination.exists());
    let result = perform_with_merger(
        &job, &runtime.root,
        |_| panic!("rejected preparation reached Pi"),
        |_| Err(ExecutionFailure::new(FailureKind::Persistence, "Prepared rejected")),
        |_| panic!("unexpected merger"),
    );
    assert_eq!(result.unwrap_err().kind(), FailureKind::Persistence);
    assert!(!destination.exists(), "no fork or feedback-input.json before Prepared");
}

#[test]
fn feedback_delivery_prepared_fork_is_not_a_consumed_notice() {
    for restart in [false, true] {
        let (_temp, mut runtime, _review, recheck) = ready_rechecks();
        runtime
            .emit(EventKind::Prepared {
                execution_id: recheck.execution.id.clone(),
                head: String::new(),
            })
            .unwrap();
        bind(&runtime, &recheck);
        runtime
            .finish(
                &recheck.execution,
                Err("attachment delivery failed before Pi".into()),
            )
            .unwrap();
        if restart {
            runtime.jobs().unwrap(); // settle dependent blocks before reopening
            let root = runtime.root.clone();
            drop(runtime);
            runtime = Runtime::open(&root).unwrap();
            runtime.recover_on_startup().unwrap();
            runtime.pause(false).unwrap();
        } else {
            runtime.resume_node("review").unwrap();
        }
        let retry = runtime.jobs().unwrap().remove(0);
        assert_eq!(retry.task, recheck.task);
        assert_eq!(retry.turn_id(), recheck.turn_id());
        assert_ne!(retry.execution.id, recheck.execution.id);
        assert!(!retry.is_continuation());
        assert_eq!(
            retry.session_origin(),
            Some(recheck.execution.id.as_str())
        );
    }
}

#[test]
fn feedback_delivery_restart_after_fork_before_receipt_keeps_the_notice() {
    let (_temp, mut runtime, _, recheck) = ready_rechecks_with_images(Some(vec![image("new")]));
    runtime.emit(EventKind::Prepared {
        execution_id: recheck.execution.id.clone(),
        head: String::new(),
    }).unwrap();
    // Fork succeeded; the process stopped before record_feedback_input.
    let mut fork_only = recheck.clone();
    fork_only.plan.input = plan::InputPlan::Continue;
    bind(&runtime, &fork_only);
    let root = runtime.root.clone();
    drop(runtime);
    let mut runtime = Runtime::open(&root).unwrap();
    runtime.recover_on_startup().unwrap();
    runtime.pause(false).unwrap();
    let retry = runtime.jobs().unwrap().remove(0);
    assert_eq!(retry.task, recheck.task);
    assert_eq!(retry.images, recheck.images);
    assert!(!retry.is_continuation());
    assert_eq!(retry.execution.session_id, recheck.execution.session_id);
}

#[test]
fn feedback_delivery_user_followup_after_failed_fork_retains_notice_and_anchor() {
    for fork_created in [false, true] {
        let (_temp, mut runtime, review, recheck) = ready_rechecks();
        if fork_created {
            runtime
                .emit(EventKind::Prepared {
                    execution_id: recheck.execution.id.clone(),
                    head: String::new(),
                })
                .unwrap();
            bind(&runtime, &recheck);
        }
        runtime
            .finish(&recheck.execution, Err("failed before input".into()))
            .unwrap();
        runtime
            .intervene("review", "also check the error case")
            .unwrap();
        let next = runtime.jobs().unwrap().remove(0);
        if fork_created {
            assert_eq!(
                next.session_origin(),
                Some(recheck.execution.id.as_str())
            );
        } else {
            assert_eq!(next.fork_source().unwrap().id, review.execution.id);
        }
        assert_eq!(next.task.matches(&recheck.task).count(), 1);
        assert!(next.task.contains("also check the error case"));
        assert!(!next.is_continuation());
        runtime
            .finish(&next.execution, Err("failed again before input".into()))
            .unwrap();
        runtime.resume_node("review").unwrap();
        let again = runtime.jobs().unwrap().remove(0);
        assert_eq!(again.task, next.task);
    }
}

#[test]
fn feedback_delivery_missing_template_drains_unrelated_workers_before_error() {
    for unreadable in [false, true] {
        let (_temp, _source, mut runtime) = configured(true);
        let roots = runtime.jobs().unwrap();
        let owner = roots
            .iter()
            .find(|job| job.execution.node == "owner")
            .unwrap();
        let unrelated = roots
            .iter()
            .find(|job| job.execution.node == "unrelated")
            .unwrap();
        history(&runtime, owner);
        finish(&mut runtime, owner, "done");
        let review = runtime.jobs().unwrap().remove(0);
        assert_eq!(review.execution.node, "review");
        history(&runtime, &review);
        finish(&mut runtime, &review, "fix\n<FEEDBACK>");
        let repair = runtime.jobs().unwrap().remove(0);
        finish(&mut runtime, &repair, "repaired");
        let template = runtime.root.join("prompts/feedback-returned.md");
        if unreadable {
            fs::remove_file(&template).unwrap();
            fs::create_dir(&template).unwrap();
        } else {
            fs::write(&template, "").unwrap();
        }
        assert_eq!(runtime.state.nodes["unrelated"].status, "running");
        assert!(runtime.jobs().unwrap().is_empty());
        // The driver remains alive to commit this completion before it reports
        // an idle-boundary admission error, rather than losing its channel.
        finish(&mut runtime, unrelated, "unrelated completed");
        assert!(runtime.jobs().is_err());
        assert_eq!(
            runtime.store.load(&runtime.state.run_id).unwrap().nodes["unrelated"].status,
            "completed"
        );
    }
}

fn image(data: &str) -> ImageAttachment {
    ImageAttachment {
        r#type: "image".into(),
        mime_type: "image/png".into(),
        data: data.into(),
        name: Some(data.into()),
        original_path: None,
    }
}

#[test]
fn feedback_delivery_retry_keeps_images_and_appends_new_ones_in_order() {
    let (_temp, _source, mut runtime) = configured(true);
    invalidate(&mut runtime, false);
    let repair = runtime.jobs().unwrap().remove(0);
    finish(&mut runtime, &repair, "repaired");
    for n in ["first", "second"] {
        runtime
            .intervene_with_images("review", n, Some(vec![image(n)]))
            .unwrap();
    }
    let jobs = runtime.jobs().unwrap();
    let recheck = jobs
        .iter()
        .find(|job| job.execution.node == "review")
        .unwrap();
    assert_eq!(recheck.images.as_ref().unwrap().len(), 2);
    for job in &jobs {
        if job.execution.node == "review" {
            runtime
                .finish(&job.execution, Err("failed before fork".into()))
                .unwrap();
        } else {
            finish(&mut runtime, job, "done");
        }
    }
    runtime.jobs().unwrap();
    let root = runtime.root.clone();
    drop(runtime);
    let mut runtime = Runtime::open(&root).unwrap();
    runtime.recover_on_startup().unwrap();
    runtime.pause(false).unwrap();
    let retry = runtime.jobs().unwrap().remove(0);
    assert_eq!(retry.task, recheck.task);
    assert_eq!(
        retry
            .images
            .as_ref()
            .unwrap()
            .iter()
            .map(|image| &image.data)
            .collect::<Vec<_>>(),
        vec!["first", "second"]
    );
    runtime
        .finish(&retry.execution, Err("still before input".into()))
        .unwrap();
    runtime
        .intervene_with_images("review", "third", Some(vec![image("third")]))
        .unwrap();
    let next = runtime.jobs().unwrap().remove(0);
    assert_eq!(
        next.images
            .as_ref()
            .unwrap()
            .iter()
            .map(|image| &image.data)
            .collect::<Vec<_>>(),
        vec!["first", "second", "third"]
    );
    assert!(next.task.contains("attached images 3-3"));
    assert_eq!(next.task.matches(&retry.task).count(), 1);
}

#[test]
fn feedback_delivery_session_receipt_survives_crash_without_output_and_prevents_duplicates() {
    let (_temp, mut runtime, _review, recheck) = ready_rechecks();
    runtime
        .emit(EventKind::Prepared {
            execution_id: recheck.execution.id.clone(),
            head: String::new(),
        })
        .unwrap();
    deliver(&runtime, &recheck); // Pi saved the user entry, but Output never committed
    runtime
        .finish(
            &recheck.execution,
            Err("provider failed before output flush".into()),
        )
        .unwrap();
    runtime.jobs().unwrap();
    let root = runtime.root.clone();
    drop(runtime);
    let mut runtime = Runtime::open(&root).unwrap();
    runtime.recover_on_startup().unwrap();
    runtime.pause(false).unwrap();
    let retry = runtime.jobs().unwrap().remove(0);
    assert!(retry.is_continuation() && retry.task.is_empty());
    assert!(retry.turn_id().is_none());
    runtime
        .finish(&retry.execution, Err("provider failed again".into()))
        .unwrap();
    runtime
        .intervene("review", "new human instruction")
        .unwrap();
    let followup = runtime.jobs().unwrap().remove(0);
    assert_eq!(followup.task, "new human instruction");
    assert!(matches!(followup.plan.input.turn(), Some(input::Dispatch::User(_))));
    assert!(!followup.task.contains(&recheck.task));
    // Losing a later unstarted human turn must not resend the already-delivered
    // notice, or treat earlier activity in the same session as its own launch.
    runtime
        .finish(&followup.execution, Err("before new input boundary".into()))
        .unwrap();
    runtime.resume_node("review").unwrap();
    let recovered = runtime.jobs().unwrap().remove(0);
    assert_eq!(recovered.task, followup.task);
}

#[test]
fn feedback_delivery_late_receipt_is_committed_before_an_empty_continue() {
    let (_temp, mut runtime, _review, recheck) = ready_rechecks();
    bind(&runtime, &recheck);
    runtime.finish(&recheck.execution, Err("stopped".into())).unwrap();
    assert!(runtime.input_deferred(&recheck.execution));
    append_pi_turn(&runtime, &recheck, "late");
    runtime.resume_node("review").unwrap();
    let next = runtime.jobs().unwrap().remove(0);
    assert!(next.is_continuation());
    assert!(next.writer_seal.is_some());
    assert_eq!(runtime.state.indexes.node_turns.delivery(&recheck.execution.id), Some(&InputDelivery::Delivered));
    let replay = runtime.store.load(&runtime.state.run_id).unwrap();
    assert_eq!(replay.indexes.node_turns.delivery(&recheck.execution.id), Some(&InputDelivery::Delivered));
}

#[test]
fn feedback_delivery_rejects_a_receipt_outside_the_active_path() {
    let (_temp, mut runtime, _review, recheck) = ready_rechecks();
    bind(&runtime, &recheck);
    let file = runtime.node_session_directory(&recheck.execution).unwrap()
        .join(format!("pi_n_{}.jsonl", recheck.execution.session_id));
    let before = fs::read_to_string(&file).unwrap();
    let parent: serde_json::Value = serde_json::from_str(before.lines().last().unwrap()).unwrap();
    append_pi_turn(&runtime, &recheck, "partial");
    runtime.finish(&recheck.execution, Err("failure".into())).unwrap();
    let other = serde_json::json!({"type":"session_info","id":"other","parentId":parent["id"]});
    writeln!(fs::OpenOptions::new().append(true).open(file).unwrap(), "{other}").unwrap();
    runtime.resume_node("review").unwrap();
    assert!(runtime.jobs().is_err(), "a discarded review cannot be continued");
}

#[test]
fn feedback_delivery_missing_boundary_after_unflushed_input_fails_closed() {
    let (_temp, mut runtime, _review, recheck) = ready_rechecks();
    runtime
        .emit(EventKind::Prepared {
            execution_id: recheck.execution.id.clone(),
            head: String::new(),
        })
        .unwrap();
    deliver(&runtime, &recheck);
    runtime
        .finish(&recheck.execution, Err("no output flushed".into()))
        .unwrap();
    fs::remove_file(
        runtime
            .root
            .join("sessions")
            .join(&recheck.execution.id)
            .join("feedback-input.json"),
    )
    .unwrap();
    runtime.resume_node("review").unwrap();
    let count = runtime.state.executions.len();
    assert!(runtime
        .jobs()
        .err()
        .unwrap()
        .contains("refusing to guess consumption"));
    assert_eq!(runtime.state.executions.len(), count);
}

#[test]
fn feedback_delivery_missing_or_damaged_consumption_evidence_never_resends() {
    for damage in ["receipt", "session", "newline", "lost-user"] {
        let (_temp, mut runtime, _review, recheck) = ready_rechecks();
        deliver(&runtime, &recheck);
        runtime
            .emit(EventKind::Output {
                execution_id: recheck.execution.id.clone(),
                text: "{\"type\":\"tool_execution_start\"}\n".into(),
            })
            .unwrap();
        runtime
            .finish(&recheck.execution, Err("provider stopped".into()))
            .unwrap();
        let directory = runtime.root.join("sessions").join(&recheck.execution.id);
        let session = directory.join(format!("pi_n_{}.jsonl", recheck.execution.session_id));
        match damage {
            "receipt" => fs::remove_file(directory.join("feedback-input.json")).unwrap(),
            "session" => fs::remove_file(session).unwrap(),
            "lost-user" => {
                let history = fs::read_to_string(&session).unwrap();
                let prior = history.trim_end().rsplit_once('\n').unwrap().0;
                fs::write(&session, format!("{prior}\n")).unwrap();
            }
            _ => {
                let bytes = fs::read(&session).unwrap();
                fs::write(&session, &bytes[..bytes.len() - 1]).unwrap();
            }
        }
        runtime.resume_node("review").unwrap();
        let count = runtime.state.executions.len();
        assert!(
            runtime.jobs().is_err(),
            "lost {damage} must not become a resend"
        );
        assert_eq!(runtime.state.executions.len(), count);
    }
}

#[test]
fn feedback_delivery_old_equal_identity_is_not_a_receipt_and_corrupt_evidence_fails_closed() {
    let (_temp, mut runtime, review, recheck) = ready_rechecks();
    let source = runtime
        .root
        .join("sessions")
        .join(&review.execution.id)
        .join(format!("test_{}.jsonl", review.execution.session_id));
    let prior = fs::read_to_string(&source).unwrap();
    let tip: serde_json::Value = serde_json::from_str(prior.lines().last().unwrap()).unwrap();
    writeln!(fs::OpenOptions::new().append(true).open(source).unwrap(), "{}",
        serde_json::json!({"type":"message", "id":"historical", "parentId":tip["id"], "message":{"role":"user",
            "content":recheck.task, "piNFeedbackId":recheck.turn_id()}})).unwrap();
    bind(&runtime, &recheck);
    runtime
        .finish(&recheck.execution, Err("not sent".into()))
        .unwrap();
    runtime.resume_node("review").unwrap();
    let retry = runtime.jobs().unwrap().remove(0);
    assert_eq!(retry.task, recheck.task);
    deliver(&runtime, &retry);
    runtime
        .finish(&retry.execution, Err("after input".into()))
        .unwrap();
    let receipt = runtime
        .root
        .join("sessions")
        .join(&retry.execution.id)
        .join("feedback-input.json");
    fs::write(receipt, "broken json").unwrap();
    runtime.resume_node("review").unwrap();
    let count = runtime.state.executions.len();
    assert!(runtime
        .jobs()
        .err()
        .unwrap()
        .contains("Invalid feedback delivery evidence"));
    assert_eq!(runtime.state.executions.len(), count);
}
