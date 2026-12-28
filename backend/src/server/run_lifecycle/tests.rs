use super::*;
use crate::server::service_responsiveness_tests::primary;
use std::sync::mpsc;

fn completed() -> (tempfile::TempDir, Arc<Service>, String) {
    let temp = tempfile::tempdir().unwrap();
    let service = primary(temp.path());
    let owner = Uuid::new_v4().to_string();
    service
        .runtime
        .lock()
        .unwrap()
        .replace_state(Snapshot {
            run_id: owner.clone(),
            lifecycle: RunState::fixture("completed", true),
            ..Default::default()
        })
        .unwrap();
    service.driving.store(true, Ordering::SeqCst);
    (temp, service, owner)
}

fn wait_for_result(service: &Arc<Service>, owner: &str) -> mpsc::Receiver<ApiResult<String>> {
    let (tx, rx) = mpsc::channel();
    let target = service.clone();
    let run = owner.to_owned();
    thread::spawn(move || {
        let result = target
            .result_launch_runtime(&run)
            .map(|rt| rt.state.run_id.clone());
        let _ = tx.send(result);
    });
    // This service has no Planner or other observer. Seeing its observation
    // under Runtime means the launcher has released the lock to wait.
    let deadline = Instant::now() + Duration::from_secs(2);
    while Arc::strong_count(&service.runtime.lock().unwrap().changes) == 1 {
        assert!(Instant::now() < deadline, "result did not wait for cleanup");
        thread::yield_now();
    }
    rx
}

#[test]
fn result_launch_observes_driver_retirement_without_a_new_event() {
    let (_temp, service, owner) = completed();
    let result = wait_for_result(&service, &owner);
    RunLifecycle::driver_finished(&service, &owner, false);
    assert_eq!(
        result
            .recv_timeout(Duration::from_secs(3))
            .unwrap()
            .unwrap(),
        owner
    );
    assert!(service.runtime.lock().unwrap().state.events.is_empty());
}

#[test]
fn result_launch_wait_cannot_cross_a_planner_claim_or_run_replacement() {
    for planning in [true, false] {
        let (_temp, service, owner) = completed();
        let result = wait_for_result(&service, &owner);
        let _turn = if planning {
            Some(Lifecycle::acquire_revision(&service, &owner).unwrap())
        } else {
            service
                .runtime
                .lock()
                .unwrap()
                .replace_state(Snapshot::default())
                .unwrap();
            None
        };
        let error = result
            .recv_timeout(Duration::from_secs(3))
            .unwrap()
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::Conflict);
        assert!(error
            .message
            .contains(if planning { "Planner" } else { "Run changed" }));
        assert!(service.driving.load(Ordering::SeqCst));
    }
}
