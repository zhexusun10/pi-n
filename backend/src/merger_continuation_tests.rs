use super::*;
use crate::model::MergerTarget;

fn setup(target: MergerTarget) -> (tempfile::TempDir, Arc<Service>, String, Execution, PathBuf) {
    setup_with_command(target, "/bin/sh")
}

fn setup_with_command(
    target: MergerTarget,
    command: &str,
) -> (tempfile::TempDir, Arc<Service>, String, Execution, PathBuf) {
    crate::ensure_test_data_root();
    let temp = tempfile::TempDir::new().unwrap();
    let source = temp.path().join("source");
    let data = temp.path().join("data");
    fs::create_dir_all(&source).unwrap();
    fs::create_dir_all(&data).unwrap();
    let script = temp.path().join("merger.sh");
    fs::write(&script, "cat >/dev/null\nprintf '%s\\n' '{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"resolved\"}]}}'\n").unwrap();
    let mut runtime = Runtime::open(&data).unwrap();
    let run = Uuid::new_v4().to_string();
    runtime.state.run_id = run.clone();
    runtime
        .emit(EventKind::Created {
            goal: "merger continuation".into(),
            graph: Graph {
                nodes: vec![Node {
                    isolated_workspace: None,
                    id: "task".into(),
                    task: "test".into(),
                }],
                edges: vec![],
            },
            config: serde_json::from_value(serde_json::json!({
                "repository": source, "model": "test", "maxParallel": 1,
                "piCommand": command, "piArgs": [script],
            }))
            .unwrap(),
            planning_id: None,
            planning: None,
        })
        .unwrap();
    runtime
        .emit(EventKind::Approved {
            base: String::new(),
        })
        .unwrap();
    let previous = Execution {
        id: Uuid::new_v4().to_string(),
        node: target.display_name(),
        merger_target: Some(target),
        revision: 1,
        attempt: 1,
        session_id: Uuid::new_v4().to_string(),
        worktree: source.to_string_lossy().into(),
        before: String::new(),
        workspace_lineage: vec![],
        after: None,
        input: None,
        result: None,
        status: "running".into(),
        output: String::new(),
        output_bytes: 0,
        pid: None,
        started_at: now(),
        completed_at: None,
        metrics: None,
    };
    runtime
        .emit(EventKind::MergerStarted {
            execution: previous.clone(),
        })
        .unwrap();
    runtime
        .emit(EventKind::MergerFailed {
            execution_id: previous.id.clone(),
            error: "original conflict".into(),
            output_bytes: 0,
            metrics: None,
        })
        .unwrap();
    // Keep the recovered node from dispatching before its durable state is checked.
    runtime.emit(EventKind::Paused { paused: true }).unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });
    (temp, service, run, previous, source)
}

fn continue_with(
    service: &Arc<Service>,
    run: &str,
    previous: &Execution,
    task: String,
) -> Result<Snapshot, String> {
    control(
        "continue_merger".into(),
        Some(previous.node.clone()),
        Some(task),
        Some(run.into()),
        Some(previous.id.clone()),
        None,
        service,
    )
}

fn wait_for_worker(service: &Arc<Service>) {
    // Windows Git/Node fixtures can take >10s to settle under the full parallel suite.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    loop {
        let active = service.runtime.lock().unwrap().active();
        // Wait for both worker and driver references to drain before
        // dropping their test workspace.
        if !active && !service.driving.load(Ordering::SeqCst) && Arc::strong_count(service) == 1 {
            return;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "merger worker did not settle"
        );
        thread::sleep(std::time::Duration::from_millis(10));
    }
}

#[test]
fn merger_continuation_external_attachment_never_touches_project_files() {
    for target in [MergerTarget::Publication, MergerTarget::Node("task".into())] {
        let (_temp, service, run, previous, source) = setup(target);
        let attachment = Uuid::new_v4().to_string();
        let root = service.runtime.lock().unwrap().root.clone();
        let stored =
            crate::attachment_inputs::store(&root, Some(&run), &attachment, "input.txt", b"content")
                .unwrap();
        let display = crate::attachment_inputs::display_path(&stored);
        // Even if the user has a file literally named `pi-n-attachments`,
        // external attachments never touch the project directory.
        fs::write(source.join("pi-n-attachments"), b"existing user file").unwrap();
        let snapshot = continue_with(&service, &run, &previous, format!("Read @{display}"))
            .unwrap();
        assert!(!snapshot.mode.compile_view().mergers.is_empty());
        assert_eq!(
            fs::read(source.join("pi-n-attachments")).unwrap(),
            b"existing user file"
        );
        assert_eq!(fs::read(&stored).unwrap(), b"content");
        wait_for_worker(&service);
    }
}

#[test]
fn merger_continuation_receipt_survives_retry_and_never_becomes_a_steer() {
    let (_temp, service, run, previous, _source) = setup(MergerTarget::Node("task".into()));
    let id = Uuid::new_v4().to_string();
    let send = |action: &str, node: &str, execution: &str, text: &str| {
        control_with_request_id(
            action.into(), Some(node.into()), Some(text.into()), Some(run.clone()),
            Some(execution.into()), None, Some(id.clone()), &service,
        )
    };
    let submit = || send("continue_merger", &previous.node, &previous.id, "repair");
    assert!(send("continue_merger", "merger", &previous.id, "repair").is_err());
    let started = submit().unwrap();
    let current = &started.mode.compile_view().mergers.last().unwrap().id;
    let check = |state: &Snapshot| {
        assert_eq!(state.mode.compile_view().mergers.len(), 2);
        assert_eq!(&state.mode.compile_view().mergers.last().unwrap().id, current);
        let events: Vec<_> = state.prompt_submissions().collect();
        assert_eq!(events.len(), 1);
        assert!(matches!(&events[0].kind, EventKind::MergerContinued {
            execution_id, previous_execution_id, request_id, instruction, ..
        } if execution_id == current && previous_execution_id == &previous.id
            && request_id == &id && instruction == "repair"));
        assert!(events[0].kind.delivery().is_none());
    };
    check(&started);
    check(&submit().unwrap());
    wait_for_worker(&service);
    check(&submit().unwrap());
    // Even a matching receipt cannot supply the missing node for a retry.
    let incomplete = serde_json::json!({
        "action":"continue_merger", "runId":run, "executionId":previous.id,
        "instruction":"repair", "requestId":id,
    });
    assert_eq!(
        dispatch(&service, "control", incomplete).unwrap_err().code,
        ErrorCode::InvalidRequest,
    );
    assert!(send("continue_merger", &previous.node, &previous.id, "different").is_err());
    assert!(send("continue_merger", &previous.node, current, "repair").is_err());
    assert!(send("steer", &previous.node, current, "repair").is_err());
    check(&service.runtime.lock().unwrap().store.load(&run).unwrap());
    let result = search::search_conversations(&serde_json::json!({
        "repository":previous.worktree, "query":"repair", "role":"user",
    }), &service).unwrap();
    assert_eq!(result.total_matches, 1);
    assert_eq!(result.matches[0].source_kind, "merger");
    assert_eq!(result.matches[0].execution_id.as_ref(), Some(current));
}

#[test]
fn merger_continuation_recovery_is_atomic_with_completion_and_replays() {
    let (_temp, service, run, previous, _source) = setup(MergerTarget::Node("task".into()));
    let revision = service.runtime.lock().unwrap().state.nodes["task"].revision;
    let accepted = continue_with(&service, &run, &previous, "repair".into()).unwrap();
    assert_eq!(accepted.mode.compile_view().mergers.last().unwrap().revision, revision);
    wait_for_worker(&service);
    let root;
    {
        let runtime = service.runtime.lock().unwrap();
        root = runtime.root.clone();
        assert_eq!(runtime.state.mode.compile_view().mergers.last().unwrap().status, "completed");
        assert_eq!(runtime.state.nodes["task"].status, "dirty");
        assert_eq!(runtime.state.nodes["task"].revision, revision + 1);
        assert!(runtime.state.nodes["task"].error.is_none());
        assert!(runtime.state.paused);
        let stored = runtime.store.load(&run).unwrap();
        let mut replay = Snapshot::default();
        for event in &runtime.state.events {
            crate::model::apply(&mut replay, event);
        }
        for state in [&stored, &replay] {
            assert_eq!(state.nodes["task"].status, "dirty");
            assert_eq!(state.nodes["task"].revision, revision + 1);
            assert!(state.nodes["task"].error.is_none());
        }
    }
    drop(service);
    let recovered = Runtime::open(&root).unwrap().open_run(&run).unwrap();
    assert_eq!(recovered.state.nodes["task"].status, "dirty");
    assert_eq!(recovered.state.nodes["task"].revision, revision + 1);
}

#[test]
fn merger_continuation_terminal_fault_preserves_output_and_fails_without_recovery() {
    let (_temp, service, run, previous, _source) = setup(MergerTarget::Node("task".into()));
    let db = {
        let runtime = service.runtime.lock().unwrap();
        rusqlite::Connection::open(runtime.root.join("events.sqlite")).unwrap()
    };
    db.execute_batch(
        "CREATE TRIGGER fail_completion BEFORE INSERT ON events WHEN NEW.kind='merger_finished'
         BEGIN SELECT RAISE(ABORT, 'merger terminal fault'); END;",
    )
    .unwrap();
    let started = continue_with(&service, &run, &previous, "repair".into()).unwrap();
    let id = &started.mode.compile_view().mergers.last().unwrap().id;
    wait_for_worker(&service);
    let runtime = service.runtime.lock().unwrap();
    let replay = runtime.store.load(&run).unwrap();
    assert_eq!(replay.mode.compile_view().mergers.last().unwrap().status, "failed");
    assert_eq!(replay.nodes["task"].revision, started.nodes["task"].revision);
    let log = runtime.store.execution_log_page(&run, id, 0, 65536).unwrap();
    assert!(log.complete && log.content.contains("resolved"));
    assert!(log.content.contains("merger terminal fault"));
    assert!(replay.events.iter().any(|event| matches!(&event.kind,
        EventKind::MergerFailed { execution_id, error, output_bytes, .. }
        if execution_id == id && error.kind() == FailureKind::Persistence && *output_bytes == log.total_bytes
    )));
}

#[test]
fn merger_continuation_stale_or_duplicate_completion_does_not_revive_nodes() {
    let (_temp, service, _run, previous, _source) = setup(MergerTarget::Node("task".into()));
    let mut runtime = service.runtime.lock().unwrap();
    let mut merger = previous;
    merger.id = Uuid::new_v4().to_string();
    merger.revision = runtime.state.nodes["task"].revision;
    runtime
        .emit(EventKind::MergerStarted {
            execution: merger.clone(),
        })
        .unwrap();
    let completed = EventKind::MergerFinished {
        execution_id: merger.id,
        head: String::new(),
        output_bytes: 0,
        metrics: None,
    };
    runtime
        .emit(EventKind::Invalidated {
            identity: None,
            replaces_sequence: None,
            prepared_session: None,
            nodes: vec!["task".into()],
            target: "task".into(),
            instruction: "new turn".into(),
            literal_slash: false,
            human: true,
            request_id: None,
            images: None,
            workspace: None,
            source_direct: true,
        })
        .unwrap();
    runtime
        .emit(EventKind::Blocked {
            node: "task".into(),
            error: "new failure".into(),
        })
        .unwrap();
    let revision = runtime.state.nodes["task"].revision;
    runtime.emit(completed.clone()).unwrap();
    runtime.emit(completed).unwrap();
    assert_eq!(runtime.state.nodes["task"].status, "blocked");
    assert_eq!(runtime.state.nodes["task"].revision, revision);
    assert_eq!(
        runtime.state.nodes["task"].error.as_deref(),
        Some("new failure")
    );
}

#[test]
fn retry_publication_rejects_concurrent_running_merger_and_stale_node_merger_is_rejected() {
    let (_temp, service, run, previous, source) = setup(MergerTarget::Publication);
    {
        let mut runtime = service.runtime.lock().unwrap();
        runtime
            .emit(EventKind::PublicationStarted {
                repository: source.to_string_lossy().into(),
                heads: vec!["h1".into()],
            })
            .unwrap();
        runtime
            .emit(EventKind::PublicationFailed {
                error: "conflict".into(),
            })
            .unwrap();
        let mut active_merger = previous.clone();
        active_merger.id = Uuid::new_v4().to_string();
        active_merger.status = "running".into();
        runtime
            .emit(EventKind::MergerStarted {
                execution: active_merger,
            })
            .unwrap();
        assert!(runtime
            .retry_publication()
            .unwrap_err()
            .contains("active executions or mergers"));
    }

    let (_temp2, service2, run2, prev2, _source2) = setup(MergerTarget::Node("task".into()));
    {
        let mut runtime = service2.runtime.lock().unwrap();
        runtime.state.nodes.get_mut("task").unwrap().status = "completed".into();
    }
    assert!(continue_with(&service2, &run2, &prev2, "late repair".into())
        .unwrap_err()
        .contains("no longer needs merge repair"));
    let _ = run;
}

#[test]
fn node_merger_cannot_repair_a_recreated_target_blocked_before_dispatch() {
    let (_temp, service, run, previous, _source) = setup(MergerTarget::Node("task".into()));
    {
        let mut runtime = service.runtime.lock().unwrap();
        let mut graph = runtime.state.mode.compile_view().graph.clone();
        runtime
            .revise_graph(Graph::default(), PlanningSummary::default())
            .unwrap();
        graph.nodes.push(Node {
            id: "parent".into(),
            task: "new input".into(),
            isolated_workspace: Some(false),
        });
        graph.edges.push(Edge {
            from: "parent".into(),
            to: "task".into(),
            feedback: false,
        });
        runtime
            .revise_graph(graph, PlanningSummary::default())
            .unwrap();
        // No Started event for the replacement: it can have the same
        // revision and status as the old target without owning its conflict.
        runtime
            .emit(EventKind::Blocked {
                node: "parent".into(),
                error: "preparation failed".into(),
            })
            .unwrap();
        runtime
            .emit(EventKind::Blocked {
                node: "task".into(),
                error: ExecutionFailure::upstream_blocked(),
            })
            .unwrap();
        assert_eq!(runtime.state.nodes["task"].revision, previous.revision);
    }
    let result = continue_with(&service, &run, &previous, "repair old conflict".into());
    wait_for_worker(&service);
    assert!(result.unwrap_err().contains("no longer needs merge repair"));
    let runtime = service.runtime.lock().unwrap();
    assert_eq!(runtime.state.mode.compile_view().mergers.len(), 1);
    assert!(runtime.state.nodes["task"].dependency_blocked());
    let replayed = runtime.store.load(&run).unwrap();
    let view = snapshot_metadata(&replayed).unwrap();
    assert_eq!(
        view["executionHistory"]["retiredIds"],
        serde_json::json!([previous.id])
    );
}

#[test]
fn node_merger_cannot_repair_a_replacement_block_without_a_new_dispatch() {
    for kind in [FailureKind::Admission, FailureKind::UpstreamBlocked, FailureKind::WorkspaceConflict] {
        let (_temp, service, run, previous, _source) = setup(MergerTarget::Node("task".into()));
        {
            let mut rt = service.runtime.lock().unwrap();
            // The retry never reached Started. Neither the checkout nor the
            // revision changed; the old Merger still exists in conversation history.
            rt.emit(EventKind::RecoveryQueued {
                nodes: vec!["task".into()],
                continuation_nodes: vec!["task".into()],
                resume_failed: true,
                source_direct_nodes: vec![],
            }).unwrap();
            rt.emit(EventKind::Blocked {
                node: "task".into(),
                error: ExecutionFailure::new(kind, "original conflict"),
            }).unwrap();
            rt.emit(EventKind::Settled).unwrap();
            rt.state = rt.store.load(&run).unwrap();
            let outcome = rt.state.turn_outcome(rt.state.activity_facts());
            assert_eq!(outcome.worker_failure, None, "no new writer failed");
            assert_eq!(rt.state.nodes["task"].revision, previous.revision);
            assert!(rt.state.execution_branch().position(&previous.id).is_some());
        }
        let result = continue_with(&service, &run, &previous, "stale repair".into());
        wait_for_worker(&service);
        assert!(result.is_err(), "replaced block: {kind:?}");
        let rt = service.runtime.lock().unwrap();
        assert_eq!(rt.state.mode.compile_view().mergers.len(), 1);
        assert_eq!(rt.state.nodes["task"].failure(), Some(kind));
    }
}

#[test]
fn node_merger_rejects_repair_after_a_new_attempt_fails_in_the_same_workspace() {
    let (_temp, service, run, previous, _source) = setup(MergerTarget::Node("task".into()));
    {
        let mut runtime = service.runtime.lock().unwrap();
        // A normal retry need not change the graph revision or invoke another Merger.
        let retry = Execution {
            merger_target: None,
            id: Uuid::new_v4().to_string(),
            node: "task".into(),
            revision: runtime.state.nodes["task"].revision,
            attempt: 2,
            ..previous.clone()
        };
        runtime
            .emit(EventKind::Started {
                execution: retry.clone(),
                message_sequences: Some(vec![]),
                fresh_restart: true,
            })
            .unwrap();
        runtime
            .finish(&retry, Err("provider failed".into()))
            .unwrap();
        assert_eq!(runtime.state.nodes["task"].status, "failed");
    }
    let result = continue_with(&service, &run, &previous, "repair the old conflict".into());
    wait_for_worker(&service);
    assert!(result.unwrap_err().contains("no longer needs merge repair"));
    let runtime = service.runtime.lock().unwrap();
    assert_eq!(runtime.state.mode.compile_view().mergers.len(), 1);
    assert_eq!(runtime.state.nodes["task"].status, "failed");
}

#[test]
fn continue_merger_rejects_while_planning_and_rejects_settled_or_superseded_publication_merger() {
    let (_temp, service, run, previous, _source) = setup(MergerTarget::Publication);
    // 1. Concurrent Planner turn blocks continue_merger.
    service.planning.store(true, Ordering::SeqCst);
    assert!(
        continue_with(&service, &run, &previous, "while planning".into())
            .unwrap_err()
            .contains("Wait for planning to finish")
    );
    service.planning.store(false, Ordering::SeqCst);

    // 2. A completed intermediate publication Merger (no completed `publication`) is rejected.
    {
        let mut runtime = service.runtime.lock().unwrap();
        runtime.state.mode.compile_mut().mergers[0].status = "completed".into();
        runtime.state.mode.compile_mut().publication = None;
        runtime.state.phase = "running".into();
    }
    assert!(
        continue_with(&service, &run, &previous, "stale handoff".into())
            .unwrap_err()
            .contains("already settled")
    );

    // 3. A superseded publication Merger attempt is rejected once a newer attempt exists.
    {
        let mut runtime = service.runtime.lock().unwrap();
        runtime.state.phase = "publication_failed".into();
        runtime.state.mode.compile_mut().mergers[0].status = "failed".into();
        let mut newer = previous.clone();
        newer.id = Uuid::new_v4().to_string();
        newer.attempt = previous.attempt + 1;
        newer.status = "failed".into();
        runtime.state.mode.compile_mut().mergers.push(newer);
    }
    assert!(
        continue_with(&service, &run, &previous, "old attempt".into())
            .unwrap_err()
            .contains("newer merger attempt")
    );

    // 4. Invalidated (dirty/waiting) node no longer accepts stale merge:<node> continuation,
    //    and a running merge:<node> blocks node invalidation in the same branch.
    let (_temp2, service2, run2, prev2, _source2) = setup(MergerTarget::Node("task".into()));
    {
        let mut runtime = service2.runtime.lock().unwrap();
        runtime.state.nodes.get_mut("task").unwrap().status = "dirty".into();
    }
    assert!(
        continue_with(&service2, &run2, &prev2, "stale dirty repair".into())
            .unwrap_err()
            .contains("no longer needs merge repair")
    );
    {
        let mut runtime = service2.runtime.lock().unwrap();
        runtime.state.nodes.get_mut("task").unwrap().status = "completed".into();
        runtime.state.mode.compile_mut().mergers[0].status = "running".into();
        runtime.state.executions.push(Execution {
            merger_target: None,
            id: Uuid::new_v4().to_string(),
            node: "task".into(),
            revision: 1,
            attempt: 1,
            session_id: Uuid::new_v4().to_string(),
            worktree: prev2.worktree.clone(),
            before: String::new(),
            workspace_lineage: vec![],
            after: Some("h1".into()),
            input: None,
            result: None,
            status: "completed".into(),
            output: String::new(),
            output_bytes: 0,
            pid: None,
            started_at: now(),
            completed_at: Some(now()),
            metrics: None,
        });
        assert!(runtime
            .intervene("task", "concurrent edit")
            .unwrap_err()
            .contains("running mergers"));
    }
}

#[test]
fn merger_continuation_worker_start_failure_is_terminal_after_restart() {
    let (_temp, service, run, previous, _source) =
        setup_with_command(MergerTarget::Node("task".into()), "pi-n-nonexistent-fixture-process");
    let root = service.runtime.lock().unwrap().root.clone();
    continue_with(&service, &run, &previous, "repair".into()).unwrap();
    wait_for_worker(&service);
    assert_eq!(
        service
            .runtime
            .lock()
            .unwrap()
            .state
            .mode.compile_view().mergers
            .last()
            .unwrap()
            .status,
        "failed"
    );
    drop(service);
    let recovered = Runtime::open(&root).unwrap().open_run(&run).unwrap();
    assert!(!recovered.active());
    assert_eq!(recovered.state.mode.compile_view().mergers.last().unwrap().status, "failed");
}

#[test]
fn node_merger_continuation_preserves_resolved_merge_through_target_and_publication() {
    crate::ensure_test_data_root();
    let temp = tempfile::TempDir::new().unwrap();
    let source = temp.path().join("source");
    let data = temp.path().join("data");
    fs::create_dir_all(&source).unwrap();
    fs::create_dir_all(&data).unwrap();

    // Initialize a real Git source repo.
    let git = |dir: &std::path::Path, args: &[&str]| crate::workspace::git(dir, args).unwrap();
    git(&source, &["init", "-q"]);
    git(&source, &["config", "user.email", "test@pi-n.local"]);
    git(&source, &["config", "user.name", "Pi-n Test"]);
    fs::write(source.join("shared.txt"), "base\n").unwrap();
    git(&source, &["add", "-A"]);
    git(&source, &["commit", "-qm", "initial"]);
    let original_source_head = git(&source, &["rev-parse", "HEAD"]);

    // Fixture agent script (Node.js for cross-platform reliability):
    // - On initial merge conflict (no repair instruction): fails immediately
    //   so `merge:join` ends in `failed` and `join` becomes `blocked`.
    // - On continued merge repair (task contains "repair conflict"): resolves
    //   `shared.txt` cleanly with `left+right` and stages it.
    // - On node `join` execution: verifies `shared.txt` ALREADY contains
    //   `left+right` (proving the Merger's resolution was NOT wiped out!).
    let script = temp.path().join("agent.mjs");
    fs::write(
        &script,
        r#"
import fs from "node:fs";
import { execFileSync } from "node:child_process";

const input = fs.readFileSync(0, "utf8");

function reply(text) {
  process.stdout.write(JSON.stringify({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text }] },
  }) + "\n");
}

if (input.trim() === "Resolve merge conflicts") {
  // Initial node-composition Merger intentionally fails so we exercise repair continuation.
  process.stderr.write("initial merger cannot resolve automatically\n");
  process.exit(1);
} else if (input.includes("repair conflict")) {
  fs.writeFileSync("shared.txt", "left+right\n");
  execFileSync("git", ["add", "-f", "--", "shared.txt"], { stdio: "inherit" });
  reply("resolved conflict with left+right");
} else if (input.includes("JOIN_TASK")) {
  const shared = fs.readFileSync("shared.txt", "utf8").replace(/\r\n/g, "\n");
  if (shared !== "left+right\n") {
    process.stderr.write(`expected resolved shared.txt, got: ${JSON.stringify(shared)}\n`);
    process.exit(2);
  }
  fs.writeFileSync("joined.txt", `verified:${shared}`);
  reply("join completed on resolved workspace");
} else {
  reply("ok");
}
"#,
    )
    .unwrap();

    // Seed two conflicting private parent commits (`left`, `right`) under this Run.
    let base_snapshot = crate::workspace::snapshot_repository(&source).unwrap();
    let run = Uuid::new_v4().to_string();
    let run_worktrees = crate::workspace::workspaces_parent(&data)
        .join(".pi-n-worktrees")
        .join(&run);
    let left_dir = run_worktrees.join("left");
    let right_dir = run_worktrees.join("right");
    crate::workspace::prepare(&source, &left_dir, &base_snapshot, &[]).unwrap();
    fs::write(left_dir.join("shared.txt"), "left\n").unwrap();
    let left_head =
        crate::workspace::snapshot_node_for_run(&left_dir, &source, "left", Some(&run)).unwrap();

    crate::workspace::prepare(&source, &right_dir, &base_snapshot, &[]).unwrap();
    fs::write(right_dir.join("shared.txt"), "right\n").unwrap();
    let right_head =
        crate::workspace::snapshot_node_for_run(&right_dir, &source, "right", Some(&run)).unwrap();

    let mut runtime = Runtime::open(&data).unwrap();
    runtime.state.run_id = run.clone();
    let graph = Graph {
        nodes: vec![
            Node { isolated_workspace: Some(true), id: "left".into(), task: "LEFT".into() },
            Node { isolated_workspace: Some(true), id: "right".into(), task: "RIGHT".into() },
            Node { isolated_workspace: Some(true), id: "join".into(), task: "JOIN_TASK".into() },
        ],
        edges: vec![
            Edge { from: "left".into(), to: "join".into(), feedback: false },
            Edge { from: "right".into(), to: "join".into(), feedback: false },
        ],
    };
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": source,
        "model": "fixture/test",
        "maxParallel": 4,
        "isolatedWorkspacesEnabled": true,
        "postTaskReview": false,
        "piCommand": "node",
        "piArgs": [script],
    }))
    .unwrap();
    runtime
        .emit(EventKind::Created {
            goal: "merge repair and publish".into(),
            graph,
            config,
            planning_id: None,
            planning: None,
        })
        .unwrap();
    runtime.set_route("graph").unwrap();
    runtime
        .emit(EventKind::SourceBranchBound { branch: crate::workspace::source_branch(&source).unwrap() })
        .unwrap();
    runtime
        .emit(EventKind::Approved {
            base: base_snapshot.clone(),
        })
        .unwrap();
    runtime
        .emit(EventKind::ExecutionBatchStarted {
            nodes: vec!["left".into(), "right".into()],
            isolated: true,
            resumed: true,
        })
        .unwrap();
    for (node_name, dir, head) in [
        ("left", &left_dir, &left_head),
        ("right", &right_dir, &right_head),
    ] {
        let exec = Execution {
            merger_target: None,
            id: Uuid::new_v4().to_string(),
            node: node_name.into(),
            revision: 1,
            attempt: 1,
            session_id: Uuid::new_v4().to_string(),
            worktree: dir.to_string_lossy().into(),
            before: base_snapshot.clone(),
            workspace_lineage: vec![node_name.into()],
            after: None,
            input: None,
            result: None,
            status: "running".into(),
            output: String::new(),
            output_bytes: 0,
            pid: None,
            started_at: now(),
            completed_at: None,
            metrics: None,
        };
        runtime
            .emit(EventKind::Started {
                execution: exec.clone(),
                message_sequences: None,
                fresh_restart: true,
            })
            .unwrap();
        runtime
            .emit(EventKind::Finished {
                execution_id: exec.id,
                head: head.clone(),
                output: String::new(),
                output_bytes: 0,
                metrics: None,
            })
            .unwrap();
    }

    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });

    // Step 1: Drive `join` -> hits conflict between `left` and `right`, initial
    // `merge:join` Merger fails, `join` becomes `blocked`.
    drive(service.clone());
    wait_for_worker(&service);
    let failed_merger = {
        let runtime = service.runtime.lock().unwrap();
        assert_eq!(runtime.state.nodes["join"].status, "blocked");
        let merger = runtime
            .state
            .mode.compile_view().mergers
            .iter()
            .find(|m| m.merger_node() == Some("join") && m.status == "failed")
            .expect("expected failed merge:join attempt")
            .clone();
        merger
    };

    // Step 2: Send repair follow-up to `merge:join`.
    // The Merger resolves the conflict, imports the commit, wakes `drive()`,
    // `join` runs directly on the resolved workspace (WITHOUT re-triggering a
    // second conflict!), and publication delivers the final files to `source`.
    continue_with(&service, &run, &failed_merger, "repair conflict".into()).unwrap();
    wait_for_worker(&service);

    {
        let runtime = service.runtime.lock().unwrap();
        assert_eq!(
            runtime.state.phase, "completed",
            "expected completed phase, got {:?}, join={:?}, pub={:?}",
            runtime.state.phase, runtime.state.nodes["join"], runtime.state.mode.compile_view().publication
        );
        assert_eq!(runtime.state.nodes["join"].status, "completed");
        let join_mergers: Vec<_> = runtime
            .state
            .mode.compile_view().mergers
            .iter()
            .filter(|m| m.merger_node() == Some("join"))
            .collect();
        assert_eq!(
            join_mergers.len(),
            2,
            "must not spawn a third Merger after repair continuation succeeded"
        );
        assert_eq!(join_mergers[1].status, "completed");
    }

    let literal_node_ref = format!("refs/pi-n/runs/{run}/nodes/{}", crate::compiler::node_id("merge:join"));
    let merger_head = service.runtime.lock().unwrap().state.mode.compile_view().mergers
        .iter().filter(|m| m.merger_node() == Some("join")).last().unwrap().after.clone().unwrap();
    // Publication reclaims finished Run refs on completion; seed a pre-publication
    // check in graph_merge tests and verify here that no literal `merge:join` task ref was written.
    assert!(!merger_head.is_empty());
    assert!(
        crate::workspace::repository_git(&source, &["rev-parse", "--verify", &literal_node_ref]).is_err(),
        "Merger snapshot must never write to the task node ref namespace"
    );
    // Files-only publication delivered BOTH the Merger's resolution and `join`'s output,
    // without moving the user's Git HEAD!
    assert_eq!(
        fs::read_to_string(source.join("shared.txt"))
            .unwrap()
            .replace("\r\n", "\n"),
        "left+right\n"
    );
    assert_eq!(
        fs::read_to_string(source.join("joined.txt"))
            .unwrap()
            .replace("\r\n", "\n"),
        "verified:left+right\n"
    );
    assert_eq!(git(&source, &["rev-parse", "HEAD"]), original_source_head);
}

#[test]
fn stop_targets_running_merger_without_stopping_unrelated_nodes() {
    use super::composer::tests::admit;
    use serde_json::json;

    let (temp, service, run, previous, _source) = setup(MergerTarget::Publication);
    // Replace the fixture script with one that sleeps until terminated.
    let sleep_script = temp.path().join("sleep-merger.mjs");
    fs::write(
        &sleep_script,
        "setTimeout(() => process.exit(0), 30000);\n",
    )
    .unwrap();
    {
        let mut runtime = service.runtime.lock().unwrap();
        if let Some(config) = runtime.state.mode.compile_mut().config.as_mut() {
            config.pi_command = "node".into();
            config.pi_args = vec![sleep_script.to_string_lossy().into()];
        }
    }

    let started = continue_with(&service, &run, &previous, "long running repair".into()).unwrap();
    let merger_id = started.mode.compile_view().mergers.last().unwrap().id.clone();

    // Wait briefly for the merger process to launch.
    let started_deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        if service
            .runtime
            .lock()
            .unwrap()
            .state
            .mode.compile_view().mergers
            .last()
            .is_some_and(|m| m.id == merger_id && m.status == "running" && m.output.contains("pi_n_process_started"))
        {
            break;
        }
        assert!(std::time::Instant::now() < started_deadline);
        thread::sleep(std::time::Duration::from_millis(10));
    }

    // The fixture has no live mailbox. Feed its normal admission and output
    // events; only the sealed log sees an end without a marked start.
    let unread = {
        let mut runtime = service.runtime.lock().unwrap();
        let merger = started.mode.compile_view().mergers.last().unwrap();
        let (read, _) = admit(&mut runtime, merger, "read", "queued");
        let (_, unread) = admit(&mut runtime, merger, "unread", "queued");
        let turn = json!({"type":"message_end", "piNRequestId":read,
            "message":{"role":"user","content":"same"}});
        runtime.emit(EventKind::Output {
            execution_id: merger_id.clone(),
            text: format!("{turn}\n"),
        }).unwrap();
        unread
    };

    // Stopping the targeted Merger by execution identity must terminate it
    // without touching unrelated nodes or emitting a global StopRequested.
    let stop_started = std::time::Instant::now();
    control(
        "stop_merger".into(),
        Some("merger".into()),
        None,
        Some(run.clone()),
        Some(merger_id.clone()),
        None,
        &service,
    )
    .unwrap();
    wait_for_worker(&service);
    assert!(
        stop_started.elapsed() < std::time::Duration::from_secs(5),
        "stopping merger took too long: {:?}",
        stop_started.elapsed()
    );
    let mut runtime = service.runtime.lock().unwrap();
    let stopped = runtime.state.mode.compile_view().mergers.last().unwrap();
    assert_eq!(stopped.status, "failed");
    let log = runtime.store.execution_log_page(&run, &merger_id, 0, 65536).unwrap();
    let exit = log.content.lines().filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .find(|frame| frame["type"] == "pi_n_process_exited").expect(&log.content);
    assert_eq!(exit["exitObserved"], true);
    assert_eq!(exit["stopSignalSent"], true);
    assert_eq!(exit["success"], false);
    let replay = runtime.store.load(&run).unwrap();
    assert_eq!(replay.execution_stop_requests, [merger_id.clone()]);
    assert!(replay.events.iter().any(|event| matches!(&event.kind,
        EventKind::MergerFailed { execution_id, error, .. }
            if execution_id == &merger_id && error.kind() == FailureKind::UserStopped
    )));
    assert!(
        !runtime.state.stop_requested,
        "stopping a single Merger must not set run-wide stop_requested"
    );
    runtime.state = replay;
    drop(runtime);

    let claim = json!({
        "operation":"recover_stopped", "runId":run, "node":"merger",
        "executionId":merger_id, "requestId":Uuid::new_v4(),
    });
    for _ in 0..2 {
        let result = dispatch(&service, "composer_command", claim.clone()).unwrap();
        assert_eq!(result["pending"], false);
        assert_eq!(result["messages"].as_array().unwrap().len(), 1);
        assert_eq!(result["messages"][0]["text"], "same");
        assert_eq!(result["messages"][0]["images"][0]["data"], "unread");
    }
    let replay = service.runtime.lock().unwrap().store.load(&run).unwrap();
    assert_eq!(replay.withdrawn_steer_sequences(), BTreeSet::from([unread]));
    assert_eq!(replay.events.iter().filter(|event| {
        matches!(event.kind, EventKind::QueueWithdrawalRecorded { .. })
    }).count(), 1);
}

#[test]
fn stop_node_named_like_merger_never_stops_parallel_target_and_reserved_merger_stops_before_worker_starts() {
    let (_temp, service, run, previous, _source) = setup(MergerTarget::Publication);
    // 1. Literal nodes named `merge:build` and `build` running in parallel:
    //    stopping `merge:build` must never stop `build`.
    let (merge_like_id, build_id, spaces_id) = {
        let mut runtime = service.runtime.lock().unwrap();
        for name in ["merge:build", "build", "  "] {
            runtime.state.mode.compile_mut().graph.nodes.push(Node { isolated_workspace: None, id: name.into(), task: name.into() });
            runtime.state.nodes.insert(name.into(), NodeState::default());
        }
        let make = |name: &str| Execution {
            merger_target: None,
            id: Uuid::new_v4().to_string(), node: name.into(), revision: 1, attempt: 1,
            session_id: Uuid::new_v4().to_string(), worktree: previous.worktree.clone(),
            before: String::new(), workspace_lineage: vec![], after: None, input: None, result: None,
            status: "running".into(), output: String::new(), output_bytes: 0, pid: None,
            started_at: now(), completed_at: None, metrics: None,
        };
        let merge_like = make("merge:build");
        let build = make("build");
        let spaces = make("  ");
        for exec in [&merge_like, &build, &spaces] {
            runtime.emit(EventKind::Started {
                execution: exec.clone(), message_sequences: None, fresh_restart: true,
            }).unwrap();
        }
        (merge_like.id, build.id, spaces.id)
    };
    // Missing execution ID must fail closed, even with a literal target.
    let unbound = serde_json::from_value(serde_json::json!({"action":"stop","runId":run,"node":"  "})).unwrap();
    assert!(dispatch_control(unbound, &service).is_err());
    assert!(service.runtime.lock().unwrap().state.execution_stop_requests.is_empty());
    // A fresh click captures the writer; spaces are not the Run sentinel.
    control(
        "stop".into(), Some("  ".into()), None, Some(run.clone()), None, None, &service,
    ).unwrap();
    {
        let runtime = service.runtime.lock().unwrap();
        assert!(!runtime.state.stop_requested);
        assert_eq!(runtime.state.execution_stop_requests, [spaces_id.clone()]);
    }
    crate::process_control::clear_owner_stop(&crate::process_control::execution_owner(
        &run, "  ", &spaces_id,
    ));
    control(
        "stop".into(), Some("merge:build".into()), None, Some(run.clone()),
        Some(merge_like_id.clone()), None, &service,
    ).unwrap();
    {
        let runtime = service.runtime.lock().unwrap();
        assert!(runtime.state.execution_stop_requests.contains(&merge_like_id));
        assert!(!runtime.state.execution_stop_requests.contains(&build_id));
    }

    // 2. MergerStarted is visible before the worker thread starts; stop_merger
    //    must cancel the reserved operation before any model turn runs.
    let pending_merger = Execution {
        merger_target: Some(crate::model::MergerTarget::Node("build".into())),
        id: Uuid::new_v4().to_string(), node: "merge:build".into(), revision: 1, attempt: 2,
        session_id: previous.session_id.clone(), worktree: previous.worktree.clone(),
        before: String::new(), workspace_lineage: vec![], after: None, input: None, result: None,
        status: "running".into(), output: String::new(), output_bytes: 0, pid: None,
        started_at: now(), completed_at: None, metrics: None,
    };
    let (owner, _reservation) = {
        let mut runtime = service.runtime.lock().unwrap();
        let control = reserve_merger_continuation(&runtime.state.run_id, &pending_merger.id).unwrap();
        runtime.emit(EventKind::MergerStarted { execution: pending_merger.clone() }).unwrap();
        control
    };
    control(
        "stop_merger".into(), Some("merge:build".into()), None, Some(run.clone()),
        Some(pending_merger.id.clone()), None, &service,
    ).unwrap();
    let worker_check = crate::process_control::with_owner(
        &owner, crate::process_control::check_current_owner_stop_typed,
    );
    assert_eq!(worker_check.unwrap_err().kind(), FailureKind::UserStopped);
    assert!(
        !service.runtime.lock().unwrap().state.execution_stop_requests.contains(&build_id),
        "stopping a reserved merge:build continuation must not stop the literal build node"
    );
    crate::process_control::clear_owner_stop(&crate::process_control::execution_owner(
        &run, "merge:build", &merge_like_id,
    ));
}

#[test]
fn merger_stop_without_a_worker_terminal_is_host_interrupted_on_restart() {
    let (_temp, service, run, previous, _source) = setup(MergerTarget::Publication);
    let pending_merger = Execution { id: Uuid::new_v4().to_string(), attempt: 2, ..previous };
    let root = {
        let mut runtime = service.runtime.lock().unwrap();
        runtime.emit(EventKind::MergerStarted { execution: pending_merger.clone() }).unwrap();
        runtime.emit(EventKind::ExecutionStopRequested { execution_ids: vec![pending_merger.id.clone()] }).unwrap();
        runtime.root.clone()
    };
    drop(service);
    let mut recovered = Runtime::open(&root).unwrap().open_run(&run).unwrap();
    assert_eq!(recovered.state.mode.compile_view().mergers.last().unwrap().status, "running");
    recovered.recover_on_startup().unwrap();
    assert!(recovered.state.events.iter().any(|event| matches!(&event.kind,
        EventKind::MergerFailed { execution_id, error, .. }
            if execution_id == &pending_merger.id && error.kind() == FailureKind::HostInterrupted
    )));
}

#[test]
fn full_pipeline_compile_graph_merge_feedback_publication_and_review() {
    crate::ensure_test_data_root();
    let temp = tempfile::TempDir::new().unwrap();
    let source = temp.path().join("project");
    let data = temp.path().join("data");
    let web_root = temp.path().join("web");
    fs::create_dir_all(&source).unwrap();
    fs::create_dir_all(&data).unwrap();
    fs::create_dir_all(&web_root).unwrap();

    // 1. Initialize a real Git project repository with an initial commit.
    let git = |dir: &std::path::Path, args: &[&str]| crate::workspace::git(dir, args).unwrap();
    git(&source, &["init", "-q"]);
    git(&source, &["config", "user.email", "sim@pi-n.local"]);
    git(&source, &["config", "user.name", "Pi-n Simulation"]);
    fs::write(source.join("shared_config.txt"), "base-config\n").unwrap();
    fs::write(source.join("README.md"), "# Demo Project\n").unwrap();
    git(&source, &["add", "-A"]);
    git(&source, &["commit", "-qm", "initial commit"]);
    let initial_source_head = git(&source, &["rev-parse", "HEAD"]);
    let initial_index = fs::read(source.join(".git/index")).unwrap();

    // 2. Start a dedicated loopback HTTP server so the Planner
    //    uses the real `/internal/planner/{edit_graph,read_graph}` RPC path.
    let runtime = Runtime::open(&data).unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("planner-ext.ts"),
    });
    let http = planner_test_server::start(&service, web_root);

    // 3. Cross-platform Node.js simulator driving all 3 roles (Planner, NodeAgent, Merger).
    let state_file = temp.path().join("sim-state.json");
    fs::write(&state_file, "{}").unwrap();
    let script = temp.path().join("sim-agent.mjs");
    fs::write(
        &script,
        r#"
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const input = fs.readFileSync(0, "utf8");
const statePath = new URL("./sim-state.json", import.meta.url);
const mode = process.env.PI_N_MODE || "";

function loadState() {
  return JSON.parse(fs.readFileSync(statePath, "utf8"));
}
function saveState(next) {
  fs.writeFileSync(statePath, JSON.stringify(next, null, 2));
}

// Print-mode openings are plain text. The recheck carries a typed feedback
// turn and must inherit the reviewer's own session, not the integrator's.
function saveNodeTurn(answer) {
  const arg = key => process.argv[process.argv.indexOf(key) + 1];
  const id = arg("--session-id");
  const file = path.join(arg("--session-dir"), "pi_n_" + id + ".jsonl");
  const prefix = "\0pi-n-v1:";
  const frame = input.startsWith(prefix) ? JSON.parse(input.slice(prefix.length)) : null;
  const prior = fs.existsSync(file)
    ? fs.readFileSync(file, "utf8").trimEnd().split("\n").map(JSON.parse) : [];
  if (frame?.kind === "feedback" || input.includes("include-v2")) {
    const opening = frame?.kind === "feedback" ? "Verify bundle.txt" : "Assemble bundle.txt";
    if (!prior.some(row => row.message?.role === "user" && row.message.content[0].text.includes(opening))) {
      throw new Error("Missing original conversation: " + opening);
    }
    const key = frame?.kind === "feedback" ? "reviewerRechecked" : "integratorResumed";
    saveState({...loadState(), [key]:true});
  }
  if (!prior.length) {
    const header = {type:"session", version:3, piNFormat:1, piNRunId:process.env.PI_N_ACTIVE_RUN_ID,
      id, cwd:process.cwd(), timestamp:new Date().toISOString()};
    fs.mkdirSync(path.dirname(file), {recursive:true});
    fs.writeFileSync(file, JSON.stringify(header) + "\n", {flag:"wx"});
  }
  const user = {role:"user", content:[{type:"text", text:frame?.text ?? input}],
    piNFeedbackId:frame?.kind === "feedback" ? frame.turnId : undefined};
  let parentId = prior.at(-1)?.type === "message" ? prior.at(-1).id : null;
  for (const message of [user, answer]) {
    const row = {type:"message", id:crypto.randomUUID(), parentId, timestamp:new Date().toISOString(),
      message:{...message, timestamp:Date.now()}};
    fs.appendFileSync(file, JSON.stringify(row) + "\n");
    parentId = row.id;
  }
}
function reply(text) {
  const message = {role:"assistant", content:[{type:"text", text}]};
  if (mode === "node") saveNodeTurn(message);
  process.stdout.write(JSON.stringify({type:"message_end", message}) + "\n");
}
async function plannerRpc(endpoint, payload) {
  const url = `${process.env.PI_N_PLANNER_RPC_URL}/${endpoint}`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${process.env.PI_N_PLANNER_RPC_TOKEN}`,
    },
    body: JSON.stringify(payload),
  });
  return { status: res.status, body: await res.json() };
}

if (mode === "planner") {
  const isReview = input.includes("All nodes are completed.");
  if (!isReview) {
    // 1) Verify compiler rejects a dependency cycle (E101) and leaves graph unchanged.
    const cycleRes = await plannerRpc("edit_graph", {
      nodes: [
        { id: "c1", task: "cycle 1" },
        { id: "c2", task: "cycle 2" },
      ],
      edges: [
        { from: "c1", to: "c2" },
        { from: "c2", to: "c1" },
      ],
    });
    if (cycleRes.body.ok !== false || !cycleRes.body.diagnostics?.some(d => d.code === "E101")) {
      throw new Error(`Expected E101 cycle rejection, got: ${JSON.stringify(cycleRes)}`);
    }

    // 2) Create a 6-node DAG with 4 parallel private roots,
    //    an integrator, a reviewer with a feedback edge, AND a redundant shortcut edge
    //    worker_a -> reviewer that the compiler must auto-prune!
    const buildRes = await plannerRpc("edit_graph", {
      nodes: [
        { id: "worker_a", isolatedWorkspace: true, task: "Produce module A and update shared_config.txt" },
        { id: "worker_b", isolatedWorkspace: true, task: "Produce module B and update shared_config.txt" },
        { id: "worker_c", isolatedWorkspace: true, task: "Produce module C" },
        { id: "worker_d", isolatedWorkspace: true, task: "Produce module D" },
        { id: "integrator", isolatedWorkspace: false, task: "Assemble bundle.txt from merged modules" },
        { id: "reviewer", isolatedWorkspace: false, task: "Verify bundle.txt and return <ACCEPT> or <FEEDBACK>" },
      ],
      edges: [
        { from: "worker_a", to: "integrator" },
        { from: "worker_b", to: "integrator" },
        { from: "worker_c", to: "integrator" },
        { from: "worker_d", to: "integrator" },
        { from: "integrator", to: "reviewer" },
        { from: "worker_a", to: "reviewer" }, // redundant direct shortcut -> must be auto-pruned
        { from: "reviewer", to: "integrator", feedback: true },
      ],
    });
    if (buildRes.body.ok !== true) {
      throw new Error(`Expected edit_graph ok, got: ${JSON.stringify(buildRes)}`);
    }
    const readRes = await plannerRpc("read_graph", {});
    if (readRes.body.ok !== true || readRes.body.nodes.length !== 6) {
      throw new Error(`Unexpected read_graph result: ${JSON.stringify(readRes)}`);
    }
    const st = loadState();
    st.cycleRejected = true;
    st.prunedNote = (buildRes.body.notes || []).join("\n");
    st.edgeCountAfterPrune = readRes.body.edges.length;
    saveState(st);
    reply("Compiled 6-node graph with 4 parallel workers, integrator, and reviewer feedback.");
  } else {
    // Post-task Planner review: verify published node `worker_a` cannot be removed (E210).
    const deletePublished = await plannerRpc("edit_graph", {
      nodes: [{ id: "worker_a", delete: true }],
      edges: [],
    });
    if (deletePublished.body.ok !== false || !deletePublished.body.diagnostics?.some(d => d.code === "E210")) {
      throw new Error(`Expected E210 published-node protection, got: ${JSON.stringify(deletePublished)}`);
    }
    const bundle = fs.readFileSync("bundle.txt", "utf8").replace(/\r\n/g, "\n");
    const shared = fs.readFileSync("shared_config.txt", "utf8").replace(/\r\n/g, "\n");
    const st = loadState();
    st.reviewVerified = true;
    st.publishedDeleteRejected = true;
    st.reviewObservedBundle = bundle;
    st.reviewObservedShared = shared;
    saveState(st);
    reply("Post-task review complete: all artifacts verified.");
  }
} else if (process.env.PI_N_MODE === "merger") {
  // Publication Merger: intentionally fail validation on turn 1 (leave conflict markers)
  // to verify the bounded diagnostic repair loop, then resolve cleanly on turn 2!
  const st = loadState();
  const turns = (st.mergerTurns || 0) + 1;
  st.mergerTurns = turns;
  saveState(st);
  if (turns === 1) {
    // Stage conflict markers to trigger backend `git diff --cached --check` repair prompt.
    execFileSync("git", ["add", "-f", "--", "shared_config.txt"], { stdio: "inherit" });
    reply("attempted first merge pass");
  } else {
    fs.writeFileSync("shared_config.txt", "from-A+from-B\n");
    execFileSync("git", ["add", "-f", "--", "shared_config.txt"], { stdio: "inherit" });
    reply("resolved shared_config.txt cleanly with from-A+from-B");
  }
} else if (input.includes("Produce module A")) {
  fs.writeFileSync("shared_config.txt", "from-A\n");
  fs.writeFileSync("module_a.txt", "A\n");
  reply("worker_a finished");
} else if (input.includes("Produce module B")) {
  fs.writeFileSync("shared_config.txt", "from-B\n");
  fs.writeFileSync("module_b.txt", "B\n");
  reply("worker_b finished");
} else if (input.includes("Produce module C")) {
  fs.writeFileSync("module_c.txt", "C\n");
  reply("worker_c finished");
} else if (input.includes("Produce module D")) {
  fs.writeFileSync("module_d.txt", "D\n");
  reply("worker_d finished");
} else if (input.includes("Assemble bundle.txt") || input.includes("include-v2")) {
  const shared = fs.readFileSync("shared_config.txt", "utf8").replace(/\r\n/g, "\n").trim();
  const mods = ["module_a.txt", "module_b.txt", "module_c.txt", "module_d.txt"]
    .map(file => fs.readFileSync(file, "utf8").trim())
    .join(",");
  if (input.includes("include-v2")) {
    fs.writeFileSync("bundle.txt", `v2:${shared}:${mods}\n`);
    reply("integrator updated bundle.txt to v2 after feedback");
  } else {
    fs.writeFileSync("bundle.txt", `v1:${shared}\n`);
    reply("integrator wrote initial v1 bundle");
  }
} else if (input.includes("Verify bundle.txt") || input.includes("The workspace has been updated") || input.includes("Feedback Protocol Error")) {
  const bundle = fs.readFileSync("bundle.txt", "utf8").replace(/\r\n/g, "\n").trim();
  if (bundle.startsWith("v2:") && bundle.endsWith(":A,B,C,D")) {
    reply("Looks good!\n<ACCEPT>");
  } else {
    reply(`Bundle '${bundle}' is missing modules; please include-v2 with all 4 modules.\n<FEEDBACK>`);
  }
} else {
  throw new Error(`Unexpected invocation: mode=${mode} input=${input.slice(0, 120)}`);
}
"#,
    )
    .unwrap();

    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": source,
        "model": "fixture/sim",
        "maxParallel": 2,
        "maxFeedback": 2,
        "autoApprove": false,
        "isolatedWorkspacesEnabled": true,
        "feedbackEnabled": true,
        "postTaskReview": true,
        "piCommand": "node",
        "piArgs": [script],
    }))
    .unwrap();

    // Stage 1: Planning + Compiler + Planner RPC + live preview callback.
    let previews = Arc::new(Mutex::new(Vec::<Graph>::new()));
    let previews_cb = previews.clone();
    let planned = fixture_graph(
        "Build parallel modules, merge conflicts, integrate, review with feedback, and publish"
            .into(),
        config,
    )
    .observe(
        &service,
        PlannerCallbacks {
            started: &mut |_, _| {},
            route: &mut |_| {},
            line: &mut |_| {},
            preview: Some(Arc::new(move |graph: &Graph, _, _| {
                previews_cb.lock().unwrap().push(graph.clone());
            })),
        },
    )
    .expect("initial planning turn must succeed");

    let run_id = planned.run_id.clone();
    assert_eq!(planned.phase, "awaiting_approval");
    assert_eq!(planned.plan_type(), Some("graph"));
    assert_eq!(planned.mode.compile_view().graph.nodes.len(), 6);
    assert!(
        !planned
            .mode.compile_view().graph
            .edges
            .iter()
            .any(|e| e.from == "worker_a" && e.to == "reviewer"),
        "redundant edge worker_a -> reviewer must have been pruned by compiler"
    );
    assert_eq!(
        planned.mode.compile_view().plan.as_ref().unwrap().execution_batches.len(),
        3,
        "expected 3 execution layers: [4 workers], [integrator], [reviewer]"
    );
    assert_eq!(
        previews.lock().unwrap().len(),
        1,
        "Planner RPC must emit live graph preview"
    );

    // Stage 2 -> 5: Approve & drive full pipeline:
    //   - 4 private workers share two slots
    //   - The shared integrator requests publication with a conflict on shared_config.txt
    //   - Publication Merger (turn 1 fails validation -> turn 2 repairs -> files-only write-back)
    //   - Shared-source integrator -> reviewer (<FEEDBACK>) -> integrator rework -> reviewer (<ACCEPT>)
    //   - Post-task Planner review (verifies E210 published-node protection & final artifacts)
    control(
        "approve".into(),
        None,
        None,
        Some(run_id.clone()),
        None,
        None,
        &service,
    )
    .expect("approval must succeed");

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    loop {
        let (done, terminal_error) = {
            let runtime = service.runtime.lock().unwrap();
            let review_done = runtime.state.events.iter().any(|e| {
                matches!(
                    e.kind,
                    EventKind::PlannerReviewFinished { .. }
                )
            });
            let idle = !runtime.active()
                && !service.driving.load(Ordering::SeqCst)
                && !service.planning.load(Ordering::SeqCst);
            let done = runtime.state.phase == "completed" && review_done && idle;
            let err = idle
                && matches!(
                    runtime.state.phase.as_str(),
                    "needs_attention" | "publication_failed" | "paused"
                );
            (done, err)
        };
        if done {
            break;
        }
        assert!(
            !terminal_error && std::time::Instant::now() < deadline,
            "full pipeline simulation failed or timed out; snapshot={:?}",
            {
                let rt = service.runtime.lock().unwrap();
                (
                    rt.state.phase.clone(),
                    rt.state
                        .nodes
                        .iter()
                        .map(|(k, v)| (k.clone(), v.status.clone(), v.error.clone()))
                        .collect::<Vec<_>>(),
                    rt.state.mode.compile_view().publication.clone(),
                )
            }
        );
        thread::sleep(std::time::Duration::from_millis(25));
    }

    drop(http);

    // Verify full end-to-end invariants!
    let sim_state: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&state_file).unwrap()).unwrap();
    assert_eq!(sim_state["cycleRejected"], true);
    assert_eq!(sim_state["edgeCountAfterPrune"], 6); // 4 worker->integrator + 1 integrator->reviewer + 1 feedback
    assert_eq!(sim_state["mergerTurns"], 2, "Merger must run validation repair loop (2 turns)");
    assert_eq!(sim_state["integratorResumed"], true);
    assert_eq!(sim_state["reviewerRechecked"], true);
    assert_eq!(sim_state["reviewVerified"], true);
    assert_eq!(snapshot_metadata(&service.runtime.lock().unwrap().state).unwrap()["turnOutcome"]["status"],
        "completed");
    assert_eq!(sim_state["publishedDeleteRejected"], true);
    assert_eq!(sim_state["reviewObservedShared"], "from-A+from-B\n");
    assert_eq!(sim_state["reviewObservedBundle"], "v2:from-A+from-B:A,B,C,D\n");

    // Verify files-only publication delivered everything to source without touching Git HEAD/index!
    assert_eq!(
        fs::read_to_string(source.join("shared_config.txt"))
            .unwrap()
            .replace("\r\n", "\n"),
        "from-A+from-B\n"
    );
    assert_eq!(
        fs::read_to_string(source.join("bundle.txt"))
            .unwrap()
            .replace("\r\n", "\n"),
        "v2:from-A+from-B:A,B,C,D\n"
    );
    for (file, expected) in [
        ("module_a.txt", "A\n"),
        ("module_b.txt", "B\n"),
        ("module_c.txt", "C\n"),
        ("module_d.txt", "D\n"),
    ] {
        assert_eq!(
            fs::read_to_string(source.join(file))
                .unwrap()
                .replace("\r\n", "\n"),
            expected
        );
    }
    assert_eq!(
        git(&source, &["rev-parse", "HEAD"]),
        initial_source_head,
        "Files-only publication must never advance the user's Git HEAD"
    );
    assert_eq!(
        fs::read(source.join(".git/index")).unwrap(),
        initial_index,
        "Files-only publication must never mutate the user's Git index"
    );

    // Verify full SQLite event-sourced replay integrity!
    {
        let runtime = service.runtime.lock().unwrap();
        assert_eq!(runtime.state.phase, "completed");
        assert!(runtime.state.mode.compile_view().published.head.is_some());
        assert_eq!(
            runtime
                .state
                .mode.compile_view().feedback.counts
                .get(&crate::model::feedback_key("reviewer", "integrator"))
                .copied(),
            Some(1)
        );
        assert!(
            runtime
                .state
                .mode.compile_view().mergers
                .iter()
                .any(|m| m.is_publication_merger() && m.status == "completed"),
            "Publication Merger must be recorded as completed"
        );
        // Placement is per execution. A topology layer can span several
        // admission passes, and the shared reader needs all four receipts.
        let state = &runtime.state;
        let delivery = state.events.iter().find(|event| {
            matches!(event.kind, EventKind::PublicationCompleted { .. })
        }).expect("private inputs must reach source");
        for execution in &state.executions {
            if execution.node.starts_with("worker_") {
                assert!(!state.execution_in_source(execution));
                let head = execution.after.as_ref().unwrap();
                assert!(!head.is_empty() && state.mode.compile_view().published.heads.contains(head));
            } else {
                assert!(state.execution_in_source(execution));
                assert_eq!(execution.after.as_deref(), Some(""));
                assert!(state.events.iter().any(|event| {
                    event.sequence > delivery.sequence
                        && matches!(&event.kind, EventKind::Started { execution: started, .. }
                            if started.id == execution.id)
                }));
            }
        }
    }
    drop(service);

    let replayed = Runtime::open(&data).unwrap().open_run(&run_id).unwrap();
    assert_eq!(replayed.state.phase, "completed");
    assert_eq!(replayed.state.nodes.len(), 6);
    assert!(replayed
        .state
        .nodes
        .values()
        .all(|node| node.status == "completed"));
    assert!(replayed.state.mode.compile_view().published.head.is_some());
    assert_eq!(
        replayed
            .state
            .mode.compile_view().feedback.counts
            .get(&crate::model::feedback_key("reviewer", "integrator"))
            .copied(),
        Some(1)
    );
}

#[test]
fn publication_merger_failure_repair_concurrent_source_edit_and_retry() {
    crate::ensure_test_data_root();
    let temp = tempfile::TempDir::new().unwrap();
    let source = temp.path().join("project");
    let data = temp.path().join("data");
    let web_root = temp.path().join("web");
    fs::create_dir_all(&source).unwrap();
    fs::create_dir_all(&data).unwrap();
    fs::create_dir_all(&web_root).unwrap();

    let git = |dir: &std::path::Path, args: &[&str]| crate::workspace::git(dir, args).unwrap();
    git(&source, &["init", "-q"]);
    git(&source, &["config", "user.email", "sim@pi-n.local"]);
    git(&source, &["config", "user.name", "Pi-n Simulation"]);
    fs::write(source.join("shared.txt"), "base\n").unwrap();
    fs::write(source.join("user_note.txt"), "initial-note\n").unwrap();
    git(&source, &["add", "-A"]);
    git(&source, &["commit", "-qm", "base"]);
    let initial_head = git(&source, &["rev-parse", "HEAD"]);
    let initial_index = fs::read(source.join(".git/index")).unwrap();

    let runtime = Runtime::open(&data).unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("planner-ext.ts"),
    });
    let http = planner_test_server::start(&service, web_root);

    let script = temp.path().join("pub-sim.mjs");
    fs::write(
        &script,
        r#"
import fs from "node:fs";
import { execFileSync } from "node:child_process";

const input = fs.readFileSync(0, "utf8");
const mode = process.env.PI_N_MODE || "";
function reply(text) {
  process.stdout.write(JSON.stringify({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text }] },
  }) + "\n");
}
async function plannerRpc(endpoint, payload) {
  const res = await fetch(`${process.env.PI_N_PLANNER_RPC_URL}/${endpoint}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${process.env.PI_N_PLANNER_RPC_TOKEN}`,
    },
    body: JSON.stringify(payload),
  });
  return res.json();
}

if (mode === "planner") {
  const res = await plannerRpc("edit_graph", {
    nodes: [
      { id: "w1", isolatedWorkspace: true, task: "worker 1 conflict" },
      { id: "w2", isolatedWorkspace: true, task: "worker 2 conflict" },
      { id: "w3", isolatedWorkspace: true, task: "worker 3 clean" },
      { id: "w4", isolatedWorkspace: true, task: "worker 4 clean" },
      { id: "finalizer", isolatedWorkspace: false, task: "assemble final summary" },
    ],
    edges: [
      { from: "w1", to: "finalizer" },
      { from: "w2", to: "finalizer" },
      { from: "w3", to: "finalizer" },
      { from: "w4", to: "finalizer" },
    ],
  });
  if (!res.ok) throw new Error(JSON.stringify(res));
  reply("planned 4-way batch + finalizer");
} else if (input.trim() === "Resolve merge conflicts") {
  // Initial publication Merger intentionally fails (process error) so we exercise
  // publication_failed -> continue_merger -> concurrent source edit -> retry_publication.
  process.stderr.write("simulated initial publication merger failure\n");
  process.exit(1);
} else if (input.includes("repair publication conflict")) {
  fs.writeFileSync("shared.txt", "w1+w2-repaired\n");
  execFileSync("git", ["add", "-f", "--", "shared.txt"], { stdio: "inherit" });
  reply("resolved shared.txt cleanly in publication repair");
} else if (input.includes("worker 1 conflict")) {
  fs.writeFileSync("shared.txt", "from-w1\n");
  fs.writeFileSync("w1.txt", "W1\n");
  reply("w1 done");
} else if (input.includes("worker 2 conflict")) {
  fs.writeFileSync("shared.txt", "from-w2\n");
  fs.writeFileSync("w2.txt", "W2\n");
  reply("w2 done");
} else if (input.includes("worker 3 clean")) {
  fs.writeFileSync("w3.txt", "W3\n");
  reply("w3 done");
} else if (input.includes("worker 4 clean")) {
  fs.writeFileSync("w4.txt", "W4\n");
  reply("w4 done");
} else if (input.includes("assemble final summary")) {
  const shared = fs.readFileSync("shared.txt", "utf8").replace(/\r\n/g, "\n").trim();
  const note = fs.readFileSync("user_note.txt", "utf8").replace(/\r\n/g, "\n").trim();
  fs.writeFileSync("summary.txt", `${shared}|${note}\n`);
  reply("finalizer done");
} else {
  throw new Error(`unexpected input: ${input.slice(0, 120)}`);
}
"#,
    )
    .unwrap();

    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": source,
        "model": "fixture/sim",
        "maxParallel": 4,
        "autoApprove": true,
        "isolatedWorkspacesEnabled": true,
        "feedbackEnabled": false,
        "postTaskReview": false,
        "piCommand": "node",
        "piArgs": [script],
    }))
    .unwrap();

    let planned = fixture_graph(
        "Test publication failure, repair, concurrent source edit, and retry".into(),
        config,
    )
    .run(&service)
    .unwrap();
    let run_id = planned.run_id.clone();

    // Wait for the 4-worker private batch handoff publication to hit `publication_failed`.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    loop {
        let state = service.runtime.lock().unwrap().state.clone();
        if state.phase == "publication_failed" && !service.driving.load(Ordering::SeqCst) {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "expected publication_failed, got phase={} pub={:?}",
            state.phase,
            state.mode.compile_view().publication
        );
        thread::sleep(std::time::Duration::from_millis(25));
    }

    // Source must remain completely untouched while publication is failed!
    assert_eq!(
        fs::read_to_string(source.join("shared.txt")).unwrap().replace("\r\n", "\n"),
        "base\n"
    );
    assert!(!source.join("w1.txt").exists());
    assert_eq!(git(&source, &["rev-parse", "HEAD"]), initial_head);
    assert_eq!(fs::read(source.join(".git/index")).unwrap(), initial_index);

    // Step 2: Repair the failed publication Merger via `continue_merger`.
    let failed_merger = service
        .runtime
        .lock()
        .unwrap()
        .state
        .mode.compile_view().mergers
        .iter()
        .find(|m| m.is_publication_merger() && m.status == "failed")
        .expect("expected failed publication merger")
        .clone();
    continue_with(
        &service,
        &run_id,
        &failed_merger,
        "repair publication conflict".into(),
    )
    .unwrap();
    // The HTTP worker holds one extra service reference.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
    loop {
        let active = service.runtime.lock().unwrap().active();
        if !active && !service.driving.load(Ordering::SeqCst) && Arc::strong_count(&service) == 2 {
            break;
        }
        assert!(std::time::Instant::now() < deadline, "merger continuation did not settle");
        thread::sleep(std::time::Duration::from_millis(10));
    }

    let repaired_merger = {
        let runtime = service.runtime.lock().unwrap();
        let m = runtime
            .state
            .mode.compile_view().mergers
            .iter()
            .rev()
            .find(|m| m.is_publication_merger())
            .unwrap()
            .clone();
        assert_eq!(m.status, "completed");
        assert!(m.after.as_deref().is_some_and(|h| !h.is_empty()));
        m
    };
    // Verify the repaired publication Merger commit was imported into the host repo under
    // the dedicated `refs/pi-n/runs/<run>/mergers/<id>` namespace (Bug #3 fix).
    let merger_ref = format!("refs/pi-n/runs/{run_id}/mergers/{}", repaired_merger.id);
    assert_eq!(
        crate::workspace::repository_git(&source, &["rev-parse", "--verify", &merger_ref]).unwrap(),
        repaired_merger.after.as_deref().unwrap()
    );

    // Step 3: User edits an unrelated file in `source` BEFORE retrying publication!
    fs::write(source.join("user_note.txt"), "concurrent-user-edit\n").unwrap();

    // Step 4: Retry publication! Must compose `user_note.txt` on top of the repaired
    // publication Merger commit WITHOUT re-running any Merger (Bug #2 fix), deliver
    // all files, and automatically dispatch `finalizer` to completion.
    control(
        "retry_publication".into(),
        None,
        None,
        Some(run_id.clone()),
        None,
        None,
        &service,
    )
    .unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    loop {
        let (done, failed) = {
            let runtime = service.runtime.lock().unwrap();
            let idle = !runtime.active() && !service.driving.load(Ordering::SeqCst);
            (
                runtime.state.phase == "completed" && idle,
                idle && matches!(runtime.state.phase.as_str(), "publication_failed" | "needs_attention"),
            )
        };
        if done {
            break;
        }
        assert!(
            !failed && std::time::Instant::now() < deadline,
            "retry publication did not settle to completed: {:?}",
            service.runtime.lock().unwrap().state.mode.compile_view().publication
        );
        thread::sleep(std::time::Duration::from_millis(25));
    }

    drop(http);

    {
        let runtime = service.runtime.lock().unwrap();
        assert_eq!(runtime.state.phase, "completed");
        assert_eq!(
            runtime.state.mode.compile_view().mergers.iter().filter(|m| m.is_publication_merger()).count(),
            2,
            "retry_publication must reuse the repaired merge commit without launching a 3rd Merger"
        );
    }
    assert_eq!(
        fs::read_to_string(source.join("shared.txt")).unwrap().replace("\r\n", "\n"),
        "w1+w2-repaired\n"
    );
    assert_eq!(
        fs::read_to_string(source.join("user_note.txt")).unwrap().replace("\r\n", "\n"),
        "concurrent-user-edit\n"
    );
    assert_eq!(
        fs::read_to_string(source.join("summary.txt")).unwrap().replace("\r\n", "\n"),
        "w1+w2-repaired|concurrent-user-edit\n"
    );
    for (file, expected) in [("w1.txt", "W1\n"), ("w2.txt", "W2\n"), ("w3.txt", "W3\n"), ("w4.txt", "W4\n")] {
        assert_eq!(
            fs::read_to_string(source.join(file)).unwrap().replace("\r\n", "\n"),
            expected
        );
    }
    assert_eq!(git(&source, &["rev-parse", "HEAD"]), initial_head);
    assert_eq!(fs::read(source.join(".git/index")).unwrap(), initial_index);

    drop(service);
    let replayed = Runtime::open(&data).unwrap().open_run(&run_id).unwrap();
    assert_eq!(replayed.state.phase, "completed");
    assert!(replayed.state.nodes.values().all(|n| n.status == "completed"));
}

#[test]
fn node_merger_repair_handles_three_way_fanin_and_preserves_followup_session_history() {
    crate::ensure_test_data_root();
    let temp = tempfile::TempDir::new().unwrap();
    let source = temp.path().join("source");
    fs::create_dir(&source).unwrap();
    let git = |dir: &std::path::Path, args: &[&str]| crate::workspace::git(dir, args).unwrap();
    git(&source, &["init", "-q"]);
    git(&source, &["config", "user.email", "test@test"]);
    git(&source, &["config", "user.name", "Test"]);
    fs::write(source.join("shared.txt"), "base\n").unwrap();
    fs::write(source.join("extra.txt"), "base-extra\n").unwrap();
    git(&source, &["add", "-A"]);
    git(&source, &["commit", "-qm", "base"]);
    let base_snapshot = crate::workspace::snapshot_repository(&source).unwrap();
    let original_head = git(&source, &["rev-parse", "HEAD"]);

    let mut runtime = Runtime::open(&temp.path().join("runtime")).unwrap();
    let run = Uuid::new_v4().to_string();
    runtime.state.run_id = run.clone();
    let worktrees = crate::workspace::workspaces_parent(&runtime.root)
        .join(".pi-n-worktrees")
        .join(&run);

    // Three parents: `left` & `right` conflict on `shared.txt`, `extra` cleanly edits `extra.txt`.
    let left_dir = worktrees.join("left");
    crate::workspace::prepare(&source, &left_dir, &base_snapshot, &[]).unwrap();
    fs::write(left_dir.join("shared.txt"), "left\n").unwrap();
    let left_head = crate::workspace::snapshot_node_for_run(&left_dir, &source, "left", Some(&run)).unwrap();

    let right_dir = worktrees.join("right");
    crate::workspace::prepare(&source, &right_dir, &base_snapshot, &[]).unwrap();
    fs::write(right_dir.join("shared.txt"), "right\n").unwrap();
    let right_head = crate::workspace::snapshot_node_for_run(&right_dir, &source, "right", Some(&run)).unwrap();

    let extra_dir = worktrees.join("extra");
    crate::workspace::prepare(&source, &extra_dir, &base_snapshot, &[]).unwrap();
    fs::write(extra_dir.join("extra.txt"), "from-extra\n").unwrap();
    let extra_head = crate::workspace::snapshot_node_for_run(&extra_dir, &source, "extra", Some(&run)).unwrap();

    let script = temp.path().join("three-way.mjs");
    fs::write(
        &script,
        r#"
import fs from "node:fs";
import { execFileSync } from "node:child_process";
const input = fs.readFileSync(0, "utf8");
function reply(text) {
  process.stdout.write(JSON.stringify({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text }] },
  }) + "\n");
}
if (input.trim() === "Resolve merge conflicts") {
  process.stderr.write("initial node merger failed\n");
  process.exit(1);
} else if (input.includes("repair 3-way conflict")) {
  fs.writeFileSync("shared.txt", "left+right\n");
  execFileSync("git", ["add", "-f", "--", "shared.txt"], { stdio: "inherit" });
  reply("repaired left+right conflict");
} else if (input.includes("run join")) {
  const shared = fs.readFileSync("shared.txt", "utf8").replace(/\r\n/g, "\n").trim();
  const extra = fs.readFileSync("extra.txt", "utf8").replace(/\r\n/g, "\n").trim();
  fs.writeFileSync("out.txt", `${shared}+${extra}\n`);
  reply("join succeeded");
} else {
  throw new Error(`unexpected: ${input.slice(0, 120)}`);
}
"#,
    )
    .unwrap();

    let graph = Graph {
        nodes: vec![
            Node { isolated_workspace: Some(true), id: "left".into(), task: "left".into() },
            Node { isolated_workspace: Some(true), id: "right".into(), task: "right".into() },
            Node { isolated_workspace: Some(true), id: "extra".into(), task: "extra".into() },
            Node { isolated_workspace: Some(true), id: "join".into(), task: "run join".into() },
        ],
        edges: vec![
            Edge { from: "left".into(), to: "join".into(), feedback: false },
            Edge { from: "right".into(), to: "join".into(), feedback: false },
            Edge { from: "extra".into(), to: "join".into(), feedback: false },
        ],
    };
    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": source,
        "model": "fixture/sim",
        "maxParallel": 4,
        "isolatedWorkspacesEnabled": true,
        "postTaskReview": false,
        "piCommand": "node",
        "piArgs": [script],
    }))
    .unwrap();
    runtime.emit(EventKind::Created { goal: "3-way fan-in with node merger repair".into(), graph, config, planning_id: None, planning: None }).unwrap();
    runtime.set_route("graph").unwrap();
    runtime.emit(EventKind::SourceBranchBound { branch: crate::workspace::source_branch(&source).unwrap() }).unwrap();
    runtime.emit(EventKind::Approved { base: base_snapshot.clone() }).unwrap();
    runtime.emit(EventKind::ExecutionBatchStarted {
        nodes: vec!["left".into(), "right".into(), "extra".into()],
        isolated: true,
        resumed: true,
    }).unwrap();
    for (name, dir, head) in [("left", &left_dir, &left_head), ("right", &right_dir, &right_head), ("extra", &extra_dir, &extra_head)] {
        let exec = Execution {
            merger_target: None,
            id: Uuid::new_v4().to_string(), node: name.into(), revision: 1, attempt: 1,
            session_id: Uuid::new_v4().to_string(), worktree: dir.to_string_lossy().into(),
            before: base_snapshot.clone(), workspace_lineage: vec![name.into()],
            after: None, input: None, result: None, status: "running".into(),
            output: String::new(), output_bytes: 0, pid: None, started_at: now(),
            completed_at: None, metrics: None,
        };
        runtime.emit(EventKind::Started { execution: exec.clone(), message_sequences: None, fresh_restart: true }).unwrap();
        runtime.emit(EventKind::Finished { execution_id: exec.id, head: head.clone(), output: String::new(), output_bytes: 0, metrics: None }).unwrap();
    }

    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });

    // Step 1: `join` hits left/right conflict before merging `extra`, initial Merger fails.
    drive(service.clone());
    wait_for_worker(&service);
    let failed_merger = {
        let rt = service.runtime.lock().unwrap();
        assert_eq!(rt.state.nodes["join"].status, "blocked");
        rt.state.mode.compile_view().mergers.iter().find(|m| m.merger_node() == Some("join") && m.status == "failed").unwrap().clone()
    };

    // Step 2: Repair `merge:join` -> resolves left+right into `M_lr`, then `join` dispatches,
    // merges `extra` cleanly onto `M_lr` with correct view composition (Bug #1 fix!),
    // runs `join`, and publishes to `source`.
    continue_with(&service, &run, &failed_merger, "repair 3-way conflict".into()).unwrap();
    wait_for_worker(&service);

    {
        let rt = service.runtime.lock().unwrap();
        assert_eq!(rt.state.phase, "completed");
        assert_eq!(rt.state.nodes["join"].status, "completed");
    }
    assert_eq!(
        fs::read_to_string(source.join("out.txt")).unwrap().replace("\r\n", "\n"),
        "left+right+from-extra\n"
    );
    assert_eq!(git(&source, &["rev-parse", "HEAD"]), original_head);

    // Step 3 (Bug #4 unit check): Verify that a node with a prior completed Pi session
    // whose human follow-up failed during composition and was repaired by `continue_merger`
    // forks its prior session rather than wiping conversation history with `fresh_restart = true`.
    let mut rt = Runtime::open(&temp.path().join("runtime-followup")).unwrap();
    let run2 = Uuid::new_v4().to_string();
    rt.state.run_id = run2.clone();
    let slot_dir = crate::workspace::workspaces_parent(&rt.root)
        .join(".pi-n-worktrees")
        .join(&run2)
        .join("join");
    crate::workspace::prepare(&source, &slot_dir, &base_snapshot, &[]).unwrap();
    let cfg2: Config = serde_json::from_value(serde_json::json!({
        "repository": source, "model": "fixture/sim", "maxParallel": 4,
        "isolatedWorkspacesEnabled": true, "postTaskReview": false,
    })).unwrap();
    let g2 = Graph {
        nodes: vec![
            Node { isolated_workspace: None, id: "left".into(), task: "left".into() },
            Node { isolated_workspace: None, id: "right".into(), task: "right".into() },
            Node { isolated_workspace: None, id: "join".into(), task: "join".into() },
        ],
        edges: vec![
            Edge { from: "left".into(), to: "join".into(), feedback: false },
            Edge { from: "right".into(), to: "join".into(), feedback: false },
        ],
    };
    rt.emit(EventKind::Created { goal: "preserve history after merger repair".into(), graph: g2, config: cfg2, planning_id: None, planning: None }).unwrap();
    rt.set_route("graph").unwrap();
    rt.emit(EventKind::Approved { base: base_snapshot.clone() }).unwrap();
    for (name, dir, head) in [("left", &left_dir, &left_head), ("right", &right_dir, &right_head)] {
        let exec = Execution {
            merger_target: None,
            id: Uuid::new_v4().to_string(), node: name.into(), revision: 1, attempt: 1,
            session_id: Uuid::new_v4().to_string(), worktree: dir.to_string_lossy().into(),
            before: base_snapshot.clone(), workspace_lineage: vec![name.into()],
            after: None, input: None, result: None, status: "running".into(),
            output: String::new(), output_bytes: 0, pid: None, started_at: now(),
            completed_at: None, metrics: None,
        };
        rt.emit(EventKind::Started { execution: exec.clone(), message_sequences: None, fresh_restart: true }).unwrap();
        rt.emit(EventKind::Finished { execution_id: exec.id, head: head.clone(), output: String::new(), output_bytes: 0, metrics: None }).unwrap();
    }
    // Prior completed execution `exec1` with a persisted Pi session JSONL file.
    let exec1_id = Uuid::new_v4().to_string();
    let exec1_session = Uuid::new_v4().to_string();
    let exec1_session_dir = rt.root.join("sessions").join(&exec1_id);
    fs::create_dir_all(&exec1_session_dir).unwrap();
    fs::write(
        exec1_session_dir.join(format!("2026-01-01_{exec1_session}.jsonl")),
        format!("{}\n", serde_json::json!({
            "type":"session", "version":3, "piNFormat":1, "piNRunId":rt.state.run_id,
            "id":exec1_session, "cwd":slot_dir,
        })),
    ).unwrap();
    let exec1 = Execution {
        merger_target: None,
        id: exec1_id.clone(), node: "join".into(), revision: 1, attempt: 1,
        session_id: exec1_session.clone(), worktree: slot_dir.to_string_lossy().into(),
        before: base_snapshot.clone(), workspace_lineage: vec!["join".into()],
        after: None, input: None, result: None, status: "running".into(),
        output: String::new(), output_bytes: 0, pid: None, started_at: now(),
        completed_at: None, metrics: None,
    };
    rt.emit(EventKind::Started { execution: exec1, message_sequences: None, fresh_restart: true }).unwrap();
    rt.emit(EventKind::Finished { execution_id: exec1_id.clone(), head: left_head.clone(), output: String::new(), output_bytes: 0, metrics: None }).unwrap();

    // Human follow-up -> attempt 2 starts with NodeInputBound, then fails in composition!
    rt.intervene("join", "Add structured logging").unwrap();
    let exec2_id = Uuid::new_v4().to_string();
    let exec2 = Execution {
        merger_target: None,
        id: exec2_id.clone(), node: "join".into(), revision: rt.state.nodes["join"].revision, attempt: 2,
        session_id: Uuid::new_v4().to_string(), worktree: slot_dir.to_string_lossy().into(),
        before: base_snapshot.clone(), workspace_lineage: vec!["join".into()],
        after: None, input: None, result: None, status: "running".into(),
        output: String::new(), output_bytes: 0, pid: None, started_at: now(),
        completed_at: None, metrics: None,
    };
    let msg_seqs: Vec<i64> = rt.state.nodes["join"].pending_messages.iter().map(|m| m.sequence).collect();
    rt.emit_outputs(vec![
        EventKind::NodeInputBound {
            node: "join".into(),
            turn_id: uuid::Uuid::new_v4(),
            channel: crate::model::NodeChannel::User,
            replay_of: None,
            session_bytes: None,
            literal_slash: false,
            execution_id: exec2_id.clone(),
            instruction: "Add structured logging".into(),
            images: None,
        },
        EventKind::Started { execution: exec2, message_sequences: Some(msg_seqs), fresh_restart: false },
    ]).unwrap();
    rt.emit(EventKind::Failed {
        node: "join".into(), execution_id: Some(exec2_id), error: ExecutionFailure::new(FailureKind::WorkspaceConflict, "Workspace composition blocked"),
        output_bytes: 0, metrics: None,
    }).unwrap();
    rt.emit(EventKind::Blocked { node: "join".into(), error: ExecutionFailure::new(FailureKind::WorkspaceConflict, "Workspace composition blocked") }).unwrap();

    // `merge:join` continuation repairs the conflict and emits MergerFinished -> `join` becomes dirty.
    let repair_id = Uuid::new_v4().to_string();
    let repair_exec = Execution {
        merger_target: Some(crate::model::MergerTarget::Node("join".into())),
        id: repair_id.clone(), node: "merge:join".into(), revision: rt.state.nodes["join"].revision, attempt: 2,
        session_id: repair_id.clone(), worktree: slot_dir.to_string_lossy().into(),
        before: base_snapshot.clone(), workspace_lineage: vec![], after: None, input: None, result: None,
        status: "running".into(), output: String::new(), output_bytes: 0, pid: None, started_at: now(),
        completed_at: None, metrics: None,
    };
    rt.emit(EventKind::MergerStarted { execution: repair_exec }).unwrap();
    rt.emit(EventKind::MergerFinished {
        execution_id: repair_id, head: right_head.clone(), output_bytes: 0, metrics: None,
    }).unwrap();
    assert_eq!(rt.state.nodes["join"].status, "dirty");

    let jobs = rt.jobs().unwrap();
    assert_eq!(jobs.len(), 1);
    let job = &jobs[0];
    assert_eq!(job.execution.node, "join");
    assert_eq!(job.execution.before, right_head);
    assert_eq!(job.task, "Add structured logging");
    assert_eq!(
        job.fork_source().map(|s| s.id.as_str()),
        Some(exec1_id.as_str()),
        "repaired node follow-up must fork prior completed Pi session instead of wiping history"
    );
    assert!(
        !rt.state.superseded_execution_ids.contains(&exec1_id),
        "prior completed session must not be superseded after merger repair"
    );
}

#[test]
fn plain_folder_multi_batch_publication_repair_shadow_reclaim_and_review_cycle() {
    crate::ensure_test_data_root();
    let temp = tempfile::TempDir::new().unwrap();
    let source = temp.path().join("plain-project");
    let data = temp.path().join("data");
    let web_root = temp.path().join("web");
    fs::create_dir_all(&source).unwrap();
    fs::create_dir_all(&data).unwrap();
    fs::create_dir_all(&web_root).unwrap();

    // Pure plain folder: NO `.git` directory!
    fs::write(source.join("config.json"), "{\"v\":0}\n").unwrap();
    fs::write(source.join("notes.txt"), "base-note\n").unwrap();
    assert!(!source.join(".git").exists());

    let runtime = Runtime::open(&data).unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("planner-ext.ts"),
    });
    let http = planner_test_server::start(&service, web_root);

    let state_file = temp.path().join("plain-sim-state.json");
    fs::write(&state_file, "{}").unwrap();
    let script = temp.path().join("plain-sim.mjs");
    fs::write(
        &script,
        r#"
import fs from "node:fs";
import { execFileSync } from "node:child_process";

const input = fs.readFileSync(0, "utf8");
const mode = process.env.PI_N_MODE || "";
const statePath = process.env.PI_N_PLAIN_SIM_STATE;
const load = () => JSON.parse(fs.readFileSync(statePath, "utf8"));
const save = (next) => fs.writeFileSync(statePath, JSON.stringify(next, null, 2));
const reply = (text) => process.stdout.write(JSON.stringify({
  type: "message_end",
  message: { role: "assistant", content: [{ type: "text", text }] },
}) + "\n");

async function plannerRpc(endpoint, payload) {
  const res = await fetch(`${process.env.PI_N_PLANNER_RPC_URL}/${endpoint}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${process.env.PI_N_PLANNER_RPC_TOKEN}`,
    },
    body: JSON.stringify(payload),
  });
  return res.json();
}

if (mode === "planner") {
  const isReview = input.includes("All nodes are completed.");
  const st = load();
  if (!isReview) {
    const res = await plannerRpc("edit_graph", {
      nodes: [
        { id: "a1", isolatedWorkspace: true, task: "batch1 a1 conflict" },
        { id: "a2", isolatedWorkspace: true, task: "batch1 a2 conflict" },
        { id: "a3", isolatedWorkspace: true, task: "batch1 a3" },
        { id: "a4", isolatedWorkspace: true, task: "batch1 a4" },
        { id: "joiner", isolatedWorkspace: false, task: "batch1 joiner" },
      ],
      edges: [
        { from: "a1", to: "joiner" },
        { from: "a2", to: "joiner" },
        { from: "a3", to: "joiner" },
        { from: "a4", to: "joiner" },
      ],
    });
    if (!res.ok) throw new Error(JSON.stringify(res));
    reply("planned batch 1");
  } else if (!st.reviewCount) {
    // Post-task review #1: edit source directly AND add a 2nd 4-way private batch!
    st.reviewCount = 1;
    st.review1Joiner = fs.readFileSync("joiner.txt", "utf8").replace(/\r\n/g, "\n").trim();
    save(st);
    fs.writeFileSync("review_note.txt", "from-review-1\n");
    const res = await plannerRpc("edit_graph", {
      nodes: [
        { id: "b1", isolatedWorkspace: true, task: "batch2 b1 conflict" },
        { id: "b2", isolatedWorkspace: true, task: "batch2 b2 conflict" },
        { id: "b3", isolatedWorkspace: true, task: "batch2 b3" },
        { id: "b4", isolatedWorkspace: true, task: "batch2 b4" },
      ],
      edges: [
        { from: "joiner", to: "b1" },
        { from: "joiner", to: "b2" },
        { from: "joiner", to: "b3" },
        { from: "joiner", to: "b4" },
      ],
    });
    if (!res.ok) throw new Error(JSON.stringify(res));
    reply("review 1 added batch 2");
  } else {
    // Post-task review #2: verify batch 2 results and settle cleanly.
    st.reviewCount = 2;
    st.review2Config = fs.readFileSync("config.json", "utf8").replace(/\r\n/g, "\n").trim();
    save(st);
    reply("review 2 complete");
  }
} else if (input.trim() === "Resolve merge conflicts") {
  const st = load();
  if (!st.pub1FailedOnce) {
    st.pub1FailedOnce = true;
    save(st);
    process.stderr.write("simulated plain-folder pub1 merger failure\n");
    process.exit(1);
  }
  // Batch 2 publication conflict resolves directly on turn 1.
  fs.writeFileSync("config.json", "{\"v\":2,\"merged\":\"b1+b2\"}\n");
  execFileSync("git", ["add", "-f", "--", "config.json"], { stdio: "inherit" });
  reply("resolved batch 2 config.json");
} else if (input.includes("repair plain pub1")) {
  fs.writeFileSync("config.json", "{\"v\":1,\"merged\":\"a1+a2\"}\n");
  execFileSync("git", ["add", "-f", "--", "config.json"], { stdio: "inherit" });
  reply("resolved batch 1 config.json");
} else if (input.includes("batch1 a1 conflict")) {
  fs.writeFileSync("config.json", "{\"v\":1,\"from\":\"a1\"}\n");
  fs.writeFileSync("a1.txt", "A1\n");
  reply("a1");
} else if (input.includes("batch1 a2 conflict")) {
  fs.writeFileSync("config.json", "{\"v\":1,\"from\":\"a2\"}\n");
  fs.writeFileSync("a2.txt", "A2\n");
  reply("a2");
} else if (input.includes("batch1 a3")) {
  fs.writeFileSync("a3.txt", "A3\n");
  reply("a3");
} else if (input.includes("batch1 a4")) {
  fs.writeFileSync("a4.txt", "A4\n");
  reply("a4");
} else if (input.includes("batch1 joiner")) {
  const cfg = fs.readFileSync("config.json", "utf8").replace(/\r\n/g, "\n").trim();
  const note = fs.readFileSync("notes.txt", "utf8").replace(/\r\n/g, "\n").trim();
  fs.writeFileSync("joiner.txt", `${cfg}|${note}\n`);
  reply("joiner");
} else if (input.includes("batch2 b1 conflict")) {
  const reviewNote = fs.readFileSync("review_note.txt", "utf8").replace(/\r\n/g, "\n").trim();
  fs.writeFileSync("config.json", "{\"v\":2,\"from\":\"b1\"}\n");
  fs.writeFileSync("b1.txt", `B1:${reviewNote}\n`);
  reply("b1");
} else if (input.includes("batch2 b2 conflict")) {
  fs.writeFileSync("config.json", "{\"v\":2,\"from\":\"b2\"}\n");
  fs.writeFileSync("b2.txt", "B2\n");
  reply("b2");
} else if (input.includes("batch2 b3")) {
  fs.writeFileSync("b3.txt", "B3\n");
  reply("b3");
} else if (input.includes("batch2 b4")) {
  fs.writeFileSync("b4.txt", "B4\n");
  reply("b4");
} else {
  throw new Error(`unexpected input: ${input.slice(0, 120)}`);
}
"#,
    )
    .unwrap();

    let prev_env = std::env::var_os("PI_N_PLAIN_SIM_STATE");
    unsafe {
        std::env::set_var("PI_N_PLAIN_SIM_STATE", &state_file);
    }

    let config: Config = serde_json::from_value(serde_json::json!({
        "repository": source,
        "model": "fixture/sim",
        "maxParallel": 4,
        "autoApprove": true,
        "isolatedWorkspacesEnabled": true,
        "feedbackEnabled": false,
        "postTaskReview": true,
        "piCommand": "node",
        "piArgs": [script],
    }))
    .unwrap();

    let planned = fixture_graph(
        "Plain folder multi-batch publication, repair, shadow reclaim, and review".into(),
        config,
    )
    .run(&service)
    .unwrap();
    let run_id = planned.run_id.clone();

    // Wait for Batch 1 publication to fail on initial Merger.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    loop {
        let state = service.runtime.lock().unwrap().state.clone();
        if state.phase == "publication_failed" && !service.driving.load(Ordering::SeqCst) {
            break;
        }
        assert!(std::time::Instant::now() < deadline, "expected publication_failed, got {}", state.phase);
        thread::sleep(std::time::Duration::from_millis(25));
    }
    assert!(!source.join(".git").exists(), "plain folder must never get a .git directory");
    assert_eq!(fs::read_to_string(source.join("config.json")).unwrap().replace("\r\n", "\n"), "{\"v\":0}\n");

    // Repair Batch 1 Publication Merger via continue_merger, make a concurrent plain-folder edit,
    // then retry_publication -> delivers Batch 1 -> runs joiner -> Review #1 adds Batch 2 ->
    // Batch 2 recreates shadow after reclaim -> resolves Batch 2 conflict -> delivers -> Review #2 settles!
    let failed_merger = service
        .runtime
        .lock()
        .unwrap()
        .state
        .mode.compile_view().mergers
        .iter()
        .find(|m| m.is_publication_merger() && m.status == "failed")
        .unwrap()
        .clone();
    continue_with(&service, &run_id, &failed_merger, "repair plain pub1".into()).unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
    loop {
        let active = service.runtime.lock().unwrap().active();
        if !active && !service.driving.load(Ordering::SeqCst) && Arc::strong_count(&service) == 2 {
            break;
        }
        assert!(std::time::Instant::now() < deadline, "plain pub1 repair did not settle");
        thread::sleep(std::time::Duration::from_millis(10));
    }

    fs::write(source.join("notes.txt"), "edited-in-plain-folder\n").unwrap();
    control("retry_publication".into(), None, None, Some(run_id.clone()), None, None, &service).unwrap();

    // Wait for Batch 1 delivery -> joiner -> Review #1 -> Batch 2 private execution + Publication #2 -> Review #2 -> completed!
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    loop {
        let (done, failed) = {
            let rt = service.runtime.lock().unwrap();
            let reviews = rt
                .state
                .events
                .iter()
                .filter(|e| matches!(e.kind, EventKind::PlannerReviewFinished { .. }))
                .count();
            let idle = !rt.active()
                && !service.driving.load(Ordering::SeqCst)
                && !service.planning.load(Ordering::SeqCst);
            (
                rt.state.phase == "completed" && reviews >= 2 && idle,
                idle && matches!(rt.state.phase.as_str(), "publication_failed" | "needs_attention"),
            )
        };
        if done {
            break;
        }
        assert!(
            !failed && std::time::Instant::now() < deadline,
            "plain-folder multi-batch simulation failed or timed out: {:?}",
            {
                let rt = service.runtime.lock().unwrap();
                (rt.state.phase.clone(), rt.state.mode.compile_view().publication.clone(), rt.state.nodes.iter().map(|(k, v)| (k.clone(), v.status.clone(), v.error.clone())).collect::<Vec<_>>())
            }
        );
        thread::sleep(std::time::Duration::from_millis(25));
    }

    drop(http);
    match prev_env {
        Some(val) => unsafe { std::env::set_var("PI_N_PLAIN_SIM_STATE", val) },
        None => unsafe { std::env::remove_var("PI_N_PLAIN_SIM_STATE") },
    }

    // Verify NO `.git` was ever created in the plain folder and ALL multi-batch artifacts exist!
    assert!(!source.join(".git").exists(), "plain folder must stay Git-free after multi-batch publications");
    assert_eq!(
        fs::read_to_string(source.join("config.json")).unwrap().replace("\r\n", "\n"),
        "{\"v\":2,\"merged\":\"b1+b2\"}\n"
    );
    assert_eq!(
        fs::read_to_string(source.join("joiner.txt")).unwrap().replace("\r\n", "\n"),
        "{\"v\":1,\"merged\":\"a1+a2\"}|edited-in-plain-folder\n"
    );
    assert_eq!(
        fs::read_to_string(source.join("b1.txt")).unwrap().replace("\r\n", "\n"),
        "B1:from-review-1\n"
    );
    for (file, expected) in [
        ("a1.txt", "A1\n"), ("a2.txt", "A2\n"), ("a3.txt", "A3\n"), ("a4.txt", "A4\n"),
        ("b2.txt", "B2\n"), ("b3.txt", "B3\n"), ("b4.txt", "B4\n"),
        ("review_note.txt", "from-review-1\n"),
    ] {
        assert_eq!(
            fs::read_to_string(source.join(file)).unwrap().replace("\r\n", "\n"),
            expected
        );
    }
    let sim_state: serde_json::Value = serde_json::from_str(&fs::read_to_string(&state_file).unwrap()).unwrap();
    assert_eq!(sim_state["reviewCount"], 2);
    let reviews: Vec<_> = service.runtime.lock().unwrap().state.events.iter().filter_map(|event| {
        if let EventKind::PlannerReviewFinished { planning, .. } = &event.kind {
            planning.status.clone()
        } else { None }
    }).collect();
    assert_eq!(reviews, ["success", "success"]);
    assert_eq!(sim_state["review1Joiner"], "{\"v\":1,\"merged\":\"a1+a2\"}|edited-in-plain-folder");
    assert_eq!(sim_state["review2Config"], "{\"v\":2,\"merged\":\"b1+b2\"}");

    // Verify shadow repo was reclaimed cleanly after final completion!
    assert!(
        crate::workspace::shadow_repo_if_exists(&source).unwrap().is_none(),
        "plain folder shadow snapshot must be reclaimed after final settlement"
    );

    drop(service);
    let replayed = Runtime::open(&data).unwrap().open_run(&run_id).unwrap();
    assert_eq!(replayed.state.phase, "completed");
    assert_eq!(replayed.state.nodes.len(), 9);
    assert!(replayed.state.nodes.values().all(|n| n.status == "completed"));
}
