//! A competing transition takes the same Run mutex as the gate. No sleeps
//! or timing assumptions about how long it takes the Planner to start.
use super::super::tests::{config, graph};
use super::*;
use crate::server::service_responsiveness_tests::primary;
use std::{sync::mpsc, time::Duration};

fn approved() -> (tempfile::TempDir, Arc<Service>) {
    let temp = tempfile::tempdir().unwrap();
    let service = primary(&temp.path().join("data"));
    let mut runtime = service.runtime.lock().unwrap();
    runtime.create(graph(), config(temp.path())).unwrap();
    runtime.set_route("graph").unwrap();
    runtime.approve().unwrap();
    drop(runtime);
    (temp, service)
}

fn publish(service: &Service) {
    let mut runtime = service.runtime.lock().unwrap();
    let repository = runtime.state.mode.compile_view().config.as_ref().unwrap().repository.clone();
    service.driving.store(true, Ordering::SeqCst);
    runtime
        .emit(EventKind::PublicationStarted {
            repository,
            heads: vec!["delivery".into()],
        })
        .unwrap();
}

fn drain(service: &Arc<Service>) -> mpsc::Receiver<(Lifecycle, ApiResult<()>)> {
    let run = service.runtime.lock().unwrap().state.run_id.clone();
    let mut turn = Lifecycle::acquire_revision(service, &run).unwrap();
    let service = service.clone();
    let (ready, locked) = mpsc::channel();
    let (done, result) = mpsc::channel();
    thread::spawn(move || {
        let runtime = service.runtime.lock().unwrap();
        let mut changed = runtime.state.mode.compile_view().graph.clone();
        changed.nodes[0].task = "replace".into();
        let plan =
            RevisionPlan::prepare(changed, &turn.owner, runtime.state.mode.compile_view().config.as_ref().unwrap())
                .unwrap();
        // No competing commit can enter until the gate has observed the
        // generation and released the Run (or returned without waiting).
        ready.send(()).unwrap();
        let outcome = drain_revision(&mut turn, &plan, runtime);
        done.send((turn, outcome)).unwrap();
    });
    locked.recv_timeout(Duration::from_secs(5)).unwrap();
    result
}

#[test]
fn publication_completion_and_failure_recheck_the_gate_without_a_driver_wake() {
    for success in [true, false] {
        let (_temp, service) = approved();
        publish(&service);
        let result = drain(&service);
        {
            let mut runtime = service.runtime.lock().unwrap();
            assert!(!runtime.state.paused);
            runtime
                .emit(if success {
                    EventKind::PublicationCompleted {
                        head: "published".into(),
                    }
                } else {
                    EventKind::PublicationFailed {
                        error: "rejected".into(),
                    }
                })
                .unwrap();
        }
        let (_turn, outcome) = result.recv_timeout(Duration::from_secs(5)).unwrap();
        if success {
            outcome.unwrap();
        } else {
            assert!(outcome
                .unwrap_err()
                .message
                .contains("Batch publication failed"));
        }
        assert_eq!(*service.drive_signal.0.lock().unwrap(), 0);
    }
}

#[test]
fn unconfirmed_publication_releases_revision_without_retry_or_failure_event() {
    let (_temp, service) = approved();
    publish(&service);
    let result = drain(&service);
    let (owner, cursor) = {
        let runtime = service.runtime.lock().unwrap();
        (runtime.state.run_id.clone(), runtime.state.event_cursor())
    };
    RunLifecycle::driver_finished(&service, &owner, false);
    let (turn, outcome) = result.recv_timeout(Duration::from_secs(5)).unwrap();
    let error = outcome.unwrap_err();
    assert!(error.message.contains("unconfirmed"));
    drop(turn);
    let runtime = service.runtime.lock().unwrap();
    assert_eq!(runtime.state.event_cursor(), cursor);
    assert!(runtime.state.phase.publishing());
    assert!(!service.driving.load(Ordering::SeqCst));
}

#[test]
fn stop_and_run_replacement_interrupt_a_publication_wait() {
    for scope in [Some(StopScope::Planner), Some(StopScope::Run), None] {
        let (_temp, service) = approved();
        publish(&service);
        let result = drain(&service);
        {
            let mut runtime = service.runtime.lock().unwrap();
            if let Some(scope) = scope {
                cancel_planning(&service, &runtime, scope).unwrap();
            } else {
                runtime.replace_state(Snapshot::default()).unwrap();
            }
        }
        let (_turn, outcome) = result.recv_timeout(Duration::from_secs(5)).unwrap();
        let message = outcome.unwrap_err().message;
        assert!(message.contains(if scope.is_some() {
            "stopped"
        } else {
            "Run changed"
        }));
    }
}

#[test]
fn writer_terminal_unblocks_revision_but_cannot_undo_a_new_user_pause() {
    let (_temp, service) = approved();
    service.driving.store(true, Ordering::SeqCst);
    let job = service.runtime.lock().unwrap().jobs().unwrap().remove(0);
    let result = drain(&service);
    let snapshot = {
        let mut runtime = service.runtime.lock().unwrap();
        assert!(runtime.state.paused);
        runtime.pause(true).unwrap();
        runtime
            .finish(&job.execution, Err("worker stopped".into()))
            .unwrap();
        runtime.capture_snapshot()
    };
    let (turn, outcome) = result.recv_timeout(Duration::from_secs(5)).unwrap();
    outcome.unwrap();
    assert!(turn.finish(Ok(snapshot)).unwrap().paused);
    assert!(service.runtime.lock().unwrap().state.paused);
}

fn begin_merger(runtime: &mut Runtime) -> String {
    let id = Uuid::new_v4().to_string();
    let execution = serde_json::from_value(serde_json::json!({
        "id":id, "node":"merge:task", "mergerTarget": crate::model::MergerTarget::Node("task".into()), "attempt":1, "revision":1,
        "sessionId":"merge", "worktree":"source", "before":"base",
        "status":"running", "startedAt":1
    }))
    .unwrap();
    runtime
        .emit(EventKind::MergerStarted { execution })
        .unwrap();
    id
}

#[test]
fn publication_wake_is_not_permission_to_skip_the_next_writer() {
    let (_temp, service) = approved();
    publish(&service);
    let result = drain(&service);
    let mut runtime = service.runtime.lock().unwrap();
    // The first opportunity to recheck the graph includes both transitions.
    runtime
        .emit(EventKind::PublicationCompleted {
            head: "published".into(),
        })
        .unwrap();
    let merger = begin_merger(&mut runtime);
    let observed = runtime.changes.observe();
    drop(runtime);
    assert!(observed.wait_until(std::time::Instant::now() + Duration::from_secs(5)));
    let mut runtime = service.runtime.lock().unwrap();
    assert!(runtime.state.paused, "did not re-evaluate affected writers");
    assert!(matches!(result.try_recv(), Err(mpsc::TryRecvError::Empty)));
    runtime
        .emit(EventKind::MergerFinished {
            execution_id: merger,
            head: "repaired".into(),
            output_bytes: 0,
            metrics: None,
        })
        .unwrap();
    drop(runtime);
    let (_turn, outcome) = result.recv_timeout(Duration::from_secs(5)).unwrap();
    outcome.unwrap();
}

#[test]
fn lost_terminal_fails_closed_only_for_the_affected_writer() {
    for merger in [false, true] {
        let (_temp, service) = approved();
        let job = (!merger).then(|| service.runtime.lock().unwrap().jobs().unwrap().remove(0));
        let merger_id = merger.then(|| begin_merger(&mut service.runtime.lock().unwrap()));
        let result = drain(&service);
        let mut runtime = service.runtime.lock().unwrap();
        assert!(runtime.state.paused);
        let db = rusqlite::Connection::open(runtime.root.join("events.sqlite")).unwrap();
        db.execute_batch(
            "CREATE TRIGGER reject_terminal BEFORE INSERT ON events
            WHEN NEW.kind IN ('failed','merger_failed')
            BEGIN SELECT RAISE(ABORT,'reject terminal'); END;",
        )
        .unwrap();
        let fail = |rt: &mut Runtime| {
            if let Some(job) = &job {
                rt.finish(&job.execution, Err("worker stopped".into()))
                    .map(|_| ())
            } else {
                rt.emit(EventKind::MergerFailed {
                    execution_id: merger_id.clone().unwrap(),
                    error: "merger stopped".into(),
                    output_bytes: 0,
                    metrics: None,
                })
            }
        };
        assert!(fail(&mut runtime).unwrap_err().contains("reject terminal"));
        drop(runtime);

        let (turn, outcome) = result.recv_timeout(Duration::from_secs(5)).unwrap();
        let error = outcome.unwrap_err();
        assert!(error.message.contains("Cannot confirm"), "{error:?}");
        assert!(turn.finish(Err(TurnFailure::Rejected(error))).is_err());
        let mut runtime = service.runtime.lock().unwrap();
        assert!(runtime.state.paused);
        assert!(!service.driving.load(Ordering::SeqCst));
        let plan = |graph| {
            RevisionPlan::prepare(
                graph,
                &runtime.state.run_id,
                runtime.state.mode.compile_view().config.as_ref().unwrap(),
            )
            .unwrap()
        };
        let unaffected = plan(runtime.state.mode.compile_view().graph.clone());
        assert!(matches!(
            unaffected.gate(&runtime).unwrap(),
            RevisionGate::Ready(_)
        ));
        let mut changed = runtime.state.mode.compile_view().graph.clone();
        changed.nodes[0].task = "replace".into();
        let affected = plan(changed);
        assert!(matches!(
            affected.gate(&runtime).unwrap(),
            RevisionGate::UnconfirmedWriter
        ));
        db.execute_batch("DROP TRIGGER reject_terminal").unwrap();
        fail(&mut runtime).unwrap();
        assert!(matches!(
            affected.gate(&runtime).unwrap(),
            RevisionGate::Ready(_)
        ));
    }
}

#[test]
fn independent_merger_terminal_wakes_revision_without_an_active_driver() {
    let (_temp, service) = approved();
    let id = begin_merger(&mut service.runtime.lock().unwrap());
    let result = drain(&service);
    {
        let mut runtime = service.runtime.lock().unwrap();
        assert!(runtime.state.paused);
        runtime
            .emit(EventKind::MergerFailed {
                execution_id: id,
                error: "stopped".into(),
                output_bytes: 0,
                metrics: None,
            })
            .unwrap();
    }
    let (_turn, outcome) = result.recv_timeout(Duration::from_secs(5)).unwrap();
    outcome.unwrap();
}
