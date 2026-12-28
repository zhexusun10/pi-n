use super::*;
use crate::server::service_responsiveness_tests::primary;
use std::sync::mpsc;

const GUARD: Duration = Duration::from_secs(5);

fn select(service: &Service, run: &str) {
    service
        .runtime
        .lock()
        .unwrap()
        .replace_state(Snapshot {
            run_id: run.to_owned(),
            ..Default::default()
        })
        .unwrap();
}

// The registry has the only permanent signal reference. Contenders clone it
// under that mutex, so reacquiring it proves they have actually entered wait.
fn waiting(turn: &Lifecycle, count: usize) {
    let deadline = Instant::now() + GUARD;
    loop {
        let n = {
            let active = active_turns().lock().unwrap();
            Arc::strong_count(&active[&turn.owner].released) - 1
        };
        if n == count {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "expected {count} admission waiters, found {n}"
        );
        thread::yield_now();
    }
}

fn revise(service: &Arc<Service>, run: &str, count: usize) -> mpsc::Receiver<ApiResult<Lifecycle>> {
    let (tx, rx) = mpsc::channel();
    for _ in 0..count {
        let (service, run, tx) = (service.clone(), run.to_owned(), tx.clone());
        thread::spawn(move || {
            let _ = tx.send(Lifecycle::acquire_revision(&service, &run));
        });
    }
    rx
}

#[test]
fn provisional_owner_releases_on_unwind_and_does_not_transfer_stop() {
    let temp = tempfile::tempdir().unwrap();
    let service = primary(temp.path());
    let turn = Lifecycle::acquire_opening(&service, None).unwrap();
    let run = turn.owner.clone();
    let mut runtime = service.runtime.lock().unwrap();
    assert_ne!(runtime.state.run_id, run);
    let result = revise(&service, &run, 1);
    waiting(&turn, 1);
    runtime
        .replace_state(Snapshot {
            run_id: run.clone(),
            ..Default::default()
        })
        .unwrap();
    turn.publish_identity(&runtime.root, &Uuid::new_v4().to_string());
    cancel_planning(&service, &runtime, StopScope::Planner).unwrap();
    assert!(turn.stop_requested());
    assert!(result.try_recv().is_err(), "Stop is not a release");
    drop(runtime);
    let unwind = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
        let _turn = turn;
        panic!("interrupted predecessor");
    }));
    assert!(unwind.is_err());
    let next = result.recv_timeout(GUARD).unwrap().unwrap();
    assert_eq!(next.owner, run);
    next.check_cancelled().unwrap();
    assert!(active_planning_id(&service.runtime.lock().unwrap())
        .unwrap()
        .is_none());
    assert_eq!(*service.drive_signal.0.lock().unwrap(), 0);
}

#[test]
fn release_does_not_grant_multiple_waiters_or_block_automatic_review() {
    let temp = tempfile::tempdir().unwrap();
    let service = primary(temp.path());
    let run = Uuid::new_v4().to_string();
    select(&service, &run);
    let first = Lifecycle::acquire_revision(&service, &run).unwrap();
    let result = revise(&service, &run, 2);
    waiting(&first, 2);
    {
        let runtime = service.runtime.lock().unwrap();
        assert!(Lifecycle::try_review_locked(&service, &runtime, &run)
            .unwrap()
            .is_none());
    }
    let rejected = TurnFailure::Rejected(ApiError::conflict("rejected start"));
    assert!(first.finish(Err(rejected)).is_err());
    let second = result.recv_timeout(GUARD).unwrap().unwrap();
    waiting(&second, 1);
    assert!(matches!(result.try_recv(), Err(mpsc::TryRecvError::Empty)));
    drop(second);
    let third = result.recv_timeout(GUARD).unwrap().unwrap();
    assert_eq!(third.owner, run);
    drop(third);
    assert!(!service.planning.load(Ordering::SeqCst));
}

#[test]
fn waiting_revision_cannot_claim_a_replacement_run() {
    let temp = tempfile::tempdir().unwrap();
    let service = primary(temp.path());
    let run = Uuid::new_v4().to_string();
    select(&service, &run);
    let first = Lifecycle::acquire_revision(&service, &run).unwrap();
    let result = revise(&service, &run, 1);
    waiting(&first, 1);
    let next = Uuid::new_v4().to_string();
    select(&service, &next);
    drop(first);
    let error = result.recv_timeout(GUARD).unwrap().err().unwrap();
    assert_eq!(error.code, ErrorCode::Conflict);
    assert!(error.message.contains("Run changed"));
    assert!(!service.planning.load(Ordering::SeqCst));
    assert!(!active_turns().lock().unwrap().contains_key(&next));
}

#[test]
fn same_run_on_another_service_waits_for_the_exact_registered_owner() {
    let temp = tempfile::tempdir().unwrap();
    let service = primary(&temp.path().join("a"));
    let other = primary(&temp.path().join("b"));
    let run = Uuid::new_v4().to_string();
    select(&service, &run);
    select(&other, &run);
    let first = Lifecycle::acquire_revision(&service, &run).unwrap();
    let result = revise(&other, &run, 1);
    waiting(&first, 1);
    assert!(!other.planning.load(Ordering::SeqCst));
    assert!(other.runtime.try_lock().is_ok());
    drop(first);
    let next = result.recv_timeout(GUARD).unwrap().unwrap();
    assert!(Arc::ptr_eq(&next.service, &other));
}

#[test]
fn provisional_opening_cannot_cancel_a_different_services_selected_run() {
    let temp = tempfile::tempdir().unwrap();
    let service = primary(&temp.path().join("source"));
    let other = primary(&temp.path().join("other"));
    let run = Uuid::new_v4().to_string();
    select(&service, &run);
    let active = Lifecycle::acquire_revision(&service, &run).unwrap();

    // An opening can own a new UUID before its service changes selection.
    crate::server::service_responsiveness_tests::stored_run(&other, &run);
    other.runtime.lock().unwrap().load_run(&run).unwrap();
    let opening = Lifecycle::acquire_opening(&other, None).unwrap();
    assert_ne!(opening.owner, run);
    let runtime = other.runtime.lock().unwrap();
    cancel_planning(&other, &runtime, StopScope::Run).unwrap();
    active.check_cancelled().unwrap();
    opening.check_cancelled().unwrap();
}

#[test]
fn busy_service_timeout_does_not_need_the_run_lock_or_cancel_the_owner() {
    let temp = tempfile::tempdir().unwrap();
    let service = primary(temp.path());
    let first = Lifecycle::acquire_opening(&service, None).unwrap();
    let _runtime = service.runtime.lock().unwrap();
    let (tx, rx) = mpsc::channel();
    let target = service.clone();
    thread::spawn(move || {
        let result = Target::Opening { reserved: None }.acquire(&target, Duration::from_millis(25));
        let _ = tx.send(result);
    });
    let error = rx.recv_timeout(GUARD).unwrap().err().unwrap();
    assert_eq!(error.code, ErrorCode::Conflict);
    assert!(error.message.contains("Planner"));
    assert!(service.planning.load(Ordering::SeqCst));
    first.check_cancelled().unwrap();
}

#[test]
fn opening_rechecks_driver_and_workbench_ownership_before_claiming() {
    let temp = tempfile::tempdir().unwrap();
    let service = primary(temp.path());
    let run = Uuid::new_v4().to_string();
    select(&service, &run);
    let first = Lifecycle::acquire_revision(&service, &run).unwrap();
    let (tx, rx) = mpsc::channel();
    let target = service.clone();
    thread::spawn(move || {
        let _ = tx.send(Lifecycle::acquire_opening(&target, None));
    });
    waiting(&first, 1);
    service.driving.store(true, Ordering::SeqCst);
    drop(first);
    let error = rx.recv_timeout(GUARD).unwrap().err().unwrap();
    assert_eq!(error.code, ErrorCode::Conflict);
    assert!(error.message.contains("driver"));
    // A driver prevents a new opening, not an in-place revision.
    drop(Lifecycle::acquire_revision(&service, &run).unwrap());
    service.driving.store(false, Ordering::SeqCst);
    let wrong = Lifecycle::acquire_opening(&service, Some("different"))
        .err()
        .unwrap();
    assert_eq!(wrong.code, ErrorCode::SessionInUse);
    assert!(!service.planning.load(Ordering::SeqCst));
    let bound = Lifecycle::acquire_opening(&service, Some(&run)).unwrap();
    assert_eq!(bound.owner, run);
}
