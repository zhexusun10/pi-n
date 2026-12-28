//! The progress callback deliberately commits the next transition before
//! the observer can sleep. It must hold neither Runtime nor the wake mutex.
use super::*;
use crate::server::service_responsiveness_tests::primary;
use std::{
    sync::mpsc,
    time::{Duration, Instant},
};

fn running() -> (tempfile::TempDir, Arc<Service>, String) {
    let temp = tempfile::tempdir().unwrap();
    let service = primary(temp.path());
    let run = Uuid::new_v4().to_string();
    let mut runtime = service.runtime.lock().unwrap();
    let mut state = Snapshot {
        run_id: run.clone(),
        ..Default::default()
    };
    runtime
        .store
        .append_batch(&mut state, start("graph", true))
        .unwrap();
    runtime.replace_state(state).unwrap();
    service.driving.store(true, Ordering::SeqCst);
    drop(runtime);
    (temp, service, run)
}

fn observe(
    service: Arc<Service>,
    owner: String,
    cancelled: bool,
    mut report: impl FnMut(&Arc<Service>, &CompileProgress) + Send + 'static,
) -> (Vec<CompilePhase>, Result<(), CompileError>) {
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let mut phases = vec![];
        let result = service.wait_for_compile(&owner, &AtomicBool::new(cancelled), |progress| {
            phases.push(progress.phase);
            report(&service, progress);
        });
        tx.send((phases, result)).unwrap();
    });
    rx.recv_timeout(Duration::from_secs(5))
        .expect("missed a Run wakeup")
}

#[test]
fn progress_write_cannot_lose_delivery_review_or_final_owner_release() {
    use CompilePhase::*;
    let (_temp, service, run) = running();
    let mut review = PlanningSummary {
        run_id: Some(run.clone()),
        planning_id: "audit".into(),
        status: Some("running".into()),
        plan_type: Some("graph".into()),
        review: Some(ReviewDelivery {
            execution_id: "worker".into(),
        }),
        ..Default::default()
    };
    let (phases, outcome) = observe(service, run.clone(), false, move |service, progress| {
        let mut runtime = service.runtime.try_lock().expect("report held the Run");
        match progress.phase {
            Execution => {
                assert_eq!(progress.nodes[0].1, "running");
                runtime
                    .emit_outputs(vec![
                        finish(),
                        E::PublicationStarted {
                            repository: "project".into(),
                            heads: vec!["result".into()],
                        },
                    ])
                    .unwrap();
            }
            Delivery => {
                runtime
                    .emit_outputs(vec![
                        E::PublicationCompleted {
                            head: "published".into(),
                        },
                        E::SharedWorkspaceReviewRequested {
                            execution_id: "worker".into(),
                        },
                        E::PlannerReviewStarted {
                            planning: review.clone(),
                        },
                    ])
                    .unwrap();
            }
            Review => {
                // The browser can already report delivery. The headless
                // caller still owes the review and driver teardown.
                assert!(settled_result(&runtime.state).is_ok());
                review.status = Some("success".into());
                runtime
                    .emit(E::PlannerReviewFinished {
                        planning: review.clone(),
                        approval_required: false,
                    })
                    .unwrap();
                drop(runtime);
                RunLifecycle::driver_finished(service, &run, false);
            }
            Completed => assert_eq!(progress.nodes[0].1, "completed"),
            phase => panic!("unexpected progress: {phase:?}"),
        }
    });
    outcome.unwrap();
    assert_eq!(phases, [Execution, Delivery, Review, Completed]);
}

#[test]
fn cancellation_still_waits_for_the_last_planner_even_on_drop() {
    let (_temp, service, run) = running();
    service
        .runtime
        .lock()
        .unwrap()
        .emit_outputs(vec![finish(), E::Settled])
        .unwrap();
    let mut planner = Some(Lifecycle::acquire_revision(&service, &run).unwrap());
    RunLifecycle::driver_finished(&service, &run, false);
    let (phases, outcome) = observe(service, run, true, move |service, progress| {
        if progress.phase == CompilePhase::Execution {
            let runtime = service.runtime.try_lock().unwrap();
            assert!(settled_result(&runtime.state).is_ok());
            drop(planner.take());
        }
    });
    assert_eq!(phases, [CompilePhase::Execution, CompilePhase::Cancelled]);
    assert!(matches!(outcome, Err(CompileError::Stopped)));
}

#[test]
fn lost_publication_owner_is_incomplete_not_retryable_or_successful() {
    let (_temp, service, run) = running();
    service
        .runtime
        .lock()
        .unwrap()
        .emit_outputs(vec![
            finish(),
            E::PublicationStarted {
                repository: "project".into(),
                heads: vec!["result".into()],
            },
        ])
        .unwrap();
    let (phases, outcome) = observe(service, run.clone(), false, move |service, progress| {
        if progress.phase == CompilePhase::Delivery {
            RunLifecycle::driver_finished(service, &run, false);
        }
    });
    assert_eq!(phases, [CompilePhase::Delivery, CompilePhase::Failed]);
    assert!(matches!(outcome, Err(CompileError::Incomplete)));
}

#[test]
fn observer_rejects_replacement_even_if_the_event_cursor_is_unchanged() {
    let (_temp, service, run) = running();
    let (phases, outcome) = observe(service, run, false, |service, _| {
        let mut runtime = service.runtime.lock().unwrap();
        let mut next = runtime.state.clone();
        next.run_id = Uuid::new_v4().to_string();
        runtime.replace_state(next).unwrap();
    });
    assert_eq!(phases, [CompilePhase::Execution]);
    assert!(matches!(outcome, Err(CompileError::Other(error)) if error.contains("Run changed")));
}

#[test]
fn output_and_rolled_back_events_do_not_advance_run_observation() {
    let (_temp, service, _) = running();
    let mut runtime = service.runtime.lock().unwrap();
    let before = runtime.changes.observe();
    let output = || E::Output {
        execution_id: "worker".into(),
        text: "progress\n".into(),
    };
    runtime.emit(output()).unwrap();
    wake_driver(&service);
    assert!(!before.wait_until(Instant::now()));
    let db = rusqlite::Connection::open(runtime.root.join("events.sqlite")).unwrap();
    db.execute_batch(
        "CREATE TRIGGER reject_terminal BEFORE INSERT ON events
        WHEN NEW.kind='finished' BEGIN SELECT RAISE(ABORT,'reject terminal'); END;",
    )
    .unwrap();
    let before = runtime.changes.observe();
    assert!(runtime
        .emit_outputs(vec![output(), finish()])
        .unwrap_err()
        .contains("reject terminal"));
    assert!(!before.wait_until(Instant::now()));
    db.execute_batch("DROP TRIGGER reject_terminal").unwrap();
    let before = runtime.changes.observe();
    runtime
        .emit_outputs(vec![output(), finish(), E::Settled])
        .unwrap();
    assert!(before.wait_until(Instant::now()));
}
