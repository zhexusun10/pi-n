use super::*;
use crate::server::service_responsiveness_tests::primary;
use serde_json::json;

fn setup() -> (tempfile::TempDir, Arc<Service>, Input) {
    let temp = tempfile::tempdir().unwrap();
    let service = primary(&temp.path().join("data"));
    let run = Uuid::new_v4().to_string();
    let repo = temp.path().join("project");
    fs::create_dir(&repo).unwrap();
    let mut rt = service.runtime.lock().unwrap();
    rt.replace_state(Snapshot {
        run_id: run.clone(),
        ..Default::default()
    })
    .unwrap();
    let previous = Uuid::new_v4().to_string();
    rt.emit_outputs(vec![
        EventKind::Created {
            goal: "repair".into(),
            graph: serde_json::from_value(json!({"nodes":[{"id":"task","task":"task"}],"edges":[]})).unwrap(),
            config: serde_json::from_value(json!({"repository":repo,"model":"test/model"})).unwrap(),
            planning_id: None, planning: None,
        },
        EventKind::Approved { base: String::new() },
        EventKind::PublicationStarted { repository: repo.to_string_lossy().into(), heads: vec!["head".into()] },
        EventKind::MergerStarted { execution: serde_json::from_value(json!({
            "id":previous, "node":"merger", "mergerTarget": crate::model::MergerTarget::Publication, "attempt":1, "revision":1,
            "sessionId":previous, "worktree":repo, "before":"base", "status":"running", "startedAt":1
        })).unwrap() },
        EventKind::MergerFailed { execution_id: previous, error: "failed".into(), output_bytes: 0, metrics: None },
        EventKind::PublicationFailed { error: "merge failed".into() },
    ]).unwrap();
    drop(rt);
    let mut request = ControlRequest::new(ControlAction::ContinueMerger, Some(run));
    request.instruction = Some("repair".into());
    (temp, service, Input::normalize(request).unwrap())
}

fn select(service: &Service) -> MergerReservation {
    let rt = service.runtime.lock().unwrap();
    MergerReservation::select(service, &rt, &rt.state.mode.compile_view().mergers[0]).unwrap()
}

#[test]
fn identical_publication_retry_between_selection_and_claim_invalidates_repair() {
    let (_temp, service, input) = setup();
    let selected = select(&service);
    let cursor = {
        let mut rt = service.runtime.lock().unwrap();
        rt.retry_publication().unwrap();
        rt.emit(EventKind::PublicationFailed {
            error: "merge failed again".into(),
        })
        .unwrap();
        rt.state.event_cursor()
    };
    let err = selected.reserve(&service, input).err().unwrap();
    assert_eq!(err.code, ErrorCode::Conflict);
    assert!(err.message.contains("target changed"), "{err:?}");
    let rt = service.runtime.lock().unwrap();
    assert_eq!(rt.state.event_cursor(), cursor);
    assert_eq!(rt.state.mode.compile_view().mergers.len(), 1);
}

#[test]
fn unrelated_metadata_does_not_steal_a_publication_repair() {
    let (_temp, service, input) = setup();
    let selected = select(&service);
    service
        .runtime
        .lock()
        .unwrap()
        .emit(EventKind::ConversationRenamed {
            title: "new".into(),
        })
        .unwrap();
    let (worker, snapshot) = selected.reserve(&service, input).unwrap();
    assert_eq!(worker.previous.session_id, worker.execution.session_id);
    assert_ne!(worker.execution.id, worker.previous.id);
    assert_eq!(snapshot.mode.compile_view().mergers.len(), 2);
    assert!(
        crate::process_control::MergerStop::capture(&worker.execution.id)
            .unwrap()
            .is_some()
    );
    let mut rt = service.runtime.lock().unwrap();
    rt.finish_merger(&worker.execution.id, Ok("resolved".into()))
        .unwrap();
    assert_eq!(rt.state.phase, RunPhase::PublicationFailed);
    assert!(rt.state.mode.compile_view().published.head.is_none());
}

#[test]
fn rejected_opening_drops_cancellation_and_writer_claim_together() {
    let (_temp, service, input) = setup();
    let selected = select(&service);
    let db = rusqlite::Connection::open(service.runtime.lock().unwrap().root.join("events.sqlite"))
        .unwrap();
    db.execute_batch(
        "CREATE TRIGGER refuse_repair AFTER INSERT ON events
        WHEN NEW.kind='merger_continued' BEGIN SELECT RAISE(ABORT,'refuse repair'); END;",
    )
    .unwrap();
    let result = selected.reserve(&service, input);
    assert!(result.err().unwrap().message.contains("refuse repair"));
    let rt = service.runtime.lock().unwrap();
    assert_eq!(rt.state.mode.compile_view().mergers.len(), 1);
    assert_eq!(rt.store.load(&rt.state.run_id).unwrap().mode.compile_view().mergers.len(), 1);
    assert!(!rt.active());
}
