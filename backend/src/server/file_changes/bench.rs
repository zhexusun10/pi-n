use super::*;
use crate::{
    runtime::Runtime,
    workspace::{git, GIT_PROCESSES},
};
use std::{
    cell::Cell,
    fs,
    sync::{atomic::AtomicBool, Condvar, Mutex},
    time::{Duration, Instant},
};

thread_local! {
    static RUNTIME_HOLD: Cell<Option<Duration>> = const { Cell::new(None) };
}

pub(super) fn record_runtime_hold(duration: Duration) {
    RUNTIME_HOLD.with(|total| total.set(total.get().map(|value| value + duration)));
}

fn p95(samples: &mut [Duration]) -> Duration {
    samples.sort_unstable();
    samples[(samples.len() * 95).div_ceil(100) - 1]
}

// Other tests deliberately hold the process-wide display cache. Like the UI,
// retry only its explicit contention response, not validation or routing errors.
fn read_changes(body: &serde_json::Value, service: &Arc<Service>) -> serde_json::Value {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        match get_file_changes(body, service) {
            Ok(value) => return value,
            Err(error) => {
                assert_eq!(error.message, "File-change cache is busy; retry the read");
                assert!(Instant::now() < deadline, "file-change cache stayed busy");
                std::thread::sleep(Duration::from_millis(1));
            }
        }
    }
}

fn fixture(file_count: usize) -> (tempfile::TempDir, Arc<Service>, Scope) {
    let env = tempfile::tempdir().unwrap();
    let repo = env.path().join("repo");
    fs::create_dir(&repo).unwrap();
    git(&repo, &["init", "-q"]).unwrap();
    for i in 0..file_count {
        fs::write(repo.join(format!("file-{i:04}.txt")), "base\n").unwrap();
    }
    git(&repo, &["add", "."]).unwrap();
    git(
        &repo,
        &[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "commit",
            "-qm",
            "base",
        ],
    )
    .unwrap();
    let before = git(&repo, &["rev-parse", "HEAD"]).unwrap();
    for i in 0..file_count {
        fs::write(repo.join(format!("file-{i:04}.txt")), "base\nadded\n").unwrap();
    }
    let mut runtime = Runtime::open(env.path()).unwrap();
    runtime.state.run_id = uuid::Uuid::new_v4().to_string();
    runtime.state.mode.compile_mut().config = Some(
        serde_json::from_value(serde_json::json!({
            "repository": repo, "model": "fixture",
        }))
        .unwrap(),
    );
    runtime.state.executions.push(
        serde_json::from_value(serde_json::json!({
            "id": "exec", "node": "worker", "revision": 1, "attempt": 1, "sessionId": "session",
            "worktree": repo, "before": before, "status": "running", "startedAt": 1,
        }))
        .unwrap(),
    );
    let scope = Scope {
        root: runtime.root.clone(),
        run: runtime.state.run_id.clone(),
        executions: Some(vec!["exec".into()]),
    };
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: Default::default(),
    });
    (env, service, scope)
}

#[test]
fn file_change_projection_reuses_pages_during_assistant_output() {
    use crate::model::EventKind;

    let (_env, service, scope) = fixture(3);
    let request = |offset| {
        serde_json::json!({
            "runId": scope.run, "executionId": "exec", "offset": offset, "limit": 1
        })
    };
    let first = read_changes(&request(0), &service);
    {
        let mut runtime = service.runtime.lock().unwrap();
        let version = runtime.snapshot_version();
        runtime
            .emit(EventKind::Output {
                execution_id: "exec".into(),
                text: "ordinary assistant output\n".into(),
            })
            .unwrap();
        assert_ne!(runtime.snapshot_version(), version);
    }

    GIT_PROCESSES.with(|count| count.set(Some(0)));
    let next = read_changes(&request(1), &service);
    let processes = GIT_PROCESSES.with(|count| count.take().unwrap());
    assert_eq!(processes, 0, "assistant output must not cause a Git rescan");
    assert_eq!(first["orderVersion"], next["orderVersion"]);
    assert_ne!(
        first["summary"]["files"][0]["path"],
        next["summary"]["files"][0]["path"]
    );

    service
        .runtime
        .lock()
        .unwrap()
        .emit_outputs(vec![EventKind::Output {
            execution_id: "exec".into(),
            text: format!(
                "{}\n",
                serde_json::json!({
                    "type": "tool_execution_start", "toolCallId": "write", "toolName": "write",
                    "args": {"path": "new.txt", "content": "a\nb\nc\n"}
                })
            ),
        }])
        .unwrap();
    let updated = read_changes(&request(0), &service);
    assert_eq!(updated["summary"]["totalFiles"], 4);
    assert_eq!(updated["summary"]["activeFilePath"], "new.txt");
}

#[test]
fn file_change_projection_refreshes_counts_without_reordering_after_external_edit() {
    let (env, service, scope) = fixture(3);
    let body = serde_json::json!({"runId": scope.run, "executionId": "exec", "offset": 2, "limit": 1});
    let initial = read_changes(&body, &service);
    assert_eq!(initial["summary"]["files"][0]["path"], "file-0002.txt");
    assert_eq!(initial["summary"]["totalAdditions"], 3);
    fs::write(
        env.path().join("repo/file-0002.txt"),
        "base\nextra\nlines\n",
    )
    .unwrap();
    let deadline = Instant::now() + Duration::from_secs(6);
    let changed = loop {
        let page = read_changes(&body, &service);
        assert_eq!(page["orderVersion"], initial["orderVersion"]);
        if page["summary"]["totalAdditions"] != initial["summary"]["totalAdditions"] {
            break page;
        }
        assert!(
            Instant::now() < deadline,
            "external edit did not invalidate the projection"
        );
        std::thread::sleep(Duration::from_millis(50));
    };
    assert_eq!(changed["summary"]["files"][0]["path"], "file-0002.txt");
    assert_eq!(changed["summary"]["files"][0]["additions"], 2);
    assert_eq!(changed["summary"]["totalAdditions"], 4);
}

#[test]
#[ignore = "local model-free benchmark"]
fn file_change_projection_benchmark() {
    let (_env, service, scope) = fixture(2_000);
    for cached in [false, true] {
        let mut request_times = Vec::new();
        let mut continuation_times = Vec::new();
        let mut hold_times = Vec::new();
        GIT_PROCESSES.with(|value| value.set(Some(0)));
        for _ in 0..6 {
            cache::expire(&scope);
            for page in 0..8 {
                if !cached {
                    cache::expire(&scope);
                }
                let body = serde_json::json!({"runId": scope.run, "executionIds": ["exec"], "offset": page * 100, "limit": 100});
                RUNTIME_HOLD.with(|total| total.set(Some(Duration::ZERO)));
                let started = Instant::now();
                let response = get_file_changes(&body, &service).unwrap();
                let elapsed = started.elapsed();
                request_times.push(elapsed);
                if page != 0 {
                    continuation_times.push(elapsed);
                }
                hold_times.push(RUNTIME_HOLD.with(|total| total.take().unwrap()));
                assert_eq!(response["summary"]["totalFiles"], 2_000);
            }
        }
        let processes = GIT_PROCESSES.with(|value| value.take().unwrap());
        eprintln!("cached={cached} requests={} git_processes={processes} p95={:?} continuation_p95={:?} run_lock_p95={:?}", request_times.len(), p95(&mut request_times), p95(&mut continuation_times), p95(&mut hold_times));
    }
}
