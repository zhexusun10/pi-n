//! Real loopback admission, asynchronous publication and SQLite outbox.
//! No watcher consumes the queue. The only actuator is the offline fixture.
use super::*;
use crate::{fixture, model::RunPhase, workspace};
use std::path::Path;
use rusqlite::Connection;
use serde_json::{json, Value};
use std::net::TcpStream;
use std::time::{Duration, Instant};

fn post(service: &Arc<Service>, name: &str, body: Value, token: Option<&str>) -> TcpStream {
    let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
    let addr = server.server_addr().to_ip().unwrap();
    let mut socket = TcpStream::connect(addr).unwrap();
    socket.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    let media = crate::api_contract::browser_api_media_type();
    let operation = token
        .map(|id| format!("X-Pi-N-Operation: {id}\r\n"))
        .unwrap_or_default();
    let body = body.to_string();
    write!(socket, "POST /api/{name} HTTP/1.1\r\nHost: {addr}\r\nContent-Type: {media}\r\nX-Pi-N-Request-Id: {}\r\n{operation}Content-Length: {}\r\nConnection: close\r\n\r\n{body}", Uuid::new_v4(), body.len()).unwrap();
    let request = server.recv_timeout(Duration::from_secs(5)).unwrap().unwrap();
    let root = service.runtime.lock().unwrap().root.clone();
    handle_http_request(request, service, &root, addr.port());
    socket
}

fn response(mut socket: TcpStream, status: u16) -> Value {
    let mut raw = String::new();
    socket.read_to_string(&mut raw).unwrap();
    let (headers, body) = raw.split_once("\r\n\r\n").unwrap();
    assert!(headers.starts_with(&format!("HTTP/1.1 {status} ")), "{raw}");
    serde_json::from_str::<Value>(body).unwrap()["result"].take()
}

fn receipt(service: &Arc<Service>, token: &str) -> Value {
    response(
        post(service, "operation_status", json!({"operationId":token}), None),
        200,
    )
}

fn turns(db: &Connection, run: &str) -> Vec<(i64, Option<String>)> {
    db.prepare(
        "SELECT sequence,json_extract(seal,'$.status') FROM event_outbox
        WHERE topic='ambient.turn' AND run_id=?1 ORDER BY sequence",
    )
    .unwrap()
    .query_map([run], |r| Ok((r.get(0)?, r.get(1)?)))
    .unwrap()
    .collect::<Result<_, _>>()
    .unwrap()
}

#[derive(Debug, PartialEq)]
struct Checkout {
    branch: String,
    head: String,
    index: Vec<u8>,
    refs: String,
}

fn checkout(repo: &Path) -> Checkout {
    let git = |args: &[&str]| workspace::git(repo, args).unwrap();
    Checkout {
        branch: git(&["symbolic-ref", "HEAD"]),
        head: git(&["rev-parse", "HEAD"]),
        index: fs::read(repo.join(".git/index")).unwrap(),
        refs: git(&["show-ref"]),
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Cut {
    Installed,
    Missing,
    Partial,
    OtherBranch,
    MovedHead,
    ChangedIndex,
    ForeignRun,
    StaleStart,
    Completed,
    NoJournal,
    WrongResult,
    Stopped,
    CompletionOnly,
}

fn interrupt(service: &Arc<Service>, db: &Connection, before: &Snapshot, cut: Cut) -> String {
    let root = service.runtime.lock().unwrap().root.clone();
    let publication = before.mode.compile_view().publication.as_ref().unwrap();
    let repo = Path::new(&publication.repository);
    let run = &before.run_id;
    let name = crate::graph_merge::publication_workspace(repo, &publication.heads).unwrap();
    let journal = workspace::workspaces_parent(&root)
        .join(".pi-n-worktrees")
        .join(run)
        .join(name.file_name().unwrap())
        .with_extension("publication")
        .join("00000000");
    let installed = journal.join("installed");
    let result = fs::read_to_string(&installed).unwrap();
    assert_eq!(
        workspace::repository_git(repo, &["rev-parse", "refs/pi-n/published/result"]).unwrap(),
        result
    );
    match cut {
        Cut::Missing | Cut::Partial => fs::remove_file(installed).unwrap(),
        Cut::WrongResult => fs::write(installed, checkout(repo).head).unwrap(),
        Cut::NoJournal => fs::rename(&journal, root.join("unavailable")).unwrap(),
        Cut::Stopped => service
            .runtime
            .lock()
            .unwrap()
            .emit(EventKind::StopRequested)
            .unwrap(),
        Cut::ForeignRun => {
            let binding = journal.join("delivery.json");
            let original = fs::read_to_string(&binding).unwrap();
            assert!(original.contains(run));
            fs::write(binding, original.replace(run, &Uuid::new_v4().to_string())).unwrap();
        }
        Cut::CompletionOnly => {
            // Simulate the adjacent cut: the exact result reached SQLite
            // but the driver's next scheduling pass never ran.
            let mut rt = service.runtime.lock().unwrap();
            rt.emit(EventKind::PublicationCompleted { head: result.clone() })
                .unwrap();
            assert_eq!(rt.state.phase, RunPhase::Running);
            assert_eq!(turns(db, run), [(rt.state.event_cursor(), None)]);
            fs::rename(&journal, root.join("retired")).unwrap();
        }
        Cut::StaleStart => {
            // Even the same heads and Run do not transfer a completion
            // across a different durable PublicationStarted.
            service
                .runtime
                .lock()
                .unwrap()
                .emit_outputs(vec![
                    EventKind::PublicationFailed {
                        error: "interrupted".into(),
                    },
                    EventKind::PublicationStarted {
                        repository: publication.repository.clone(),
                        heads: publication.heads.clone(),
                    },
                ])
                .unwrap();
        }
        _ => {}
    }
    result
}

fn edit_checkout(repo: &Path, initial: &Checkout, cut: Cut) {
    let file = repo.join("task.md");
    fs::write(&file, "human edit after publication").unwrap();
    match cut {
        Cut::OtherBranch => {
            workspace::git(repo, &["checkout", "-qb", "other"]).unwrap();
            assert_ne!(checkout(repo).branch, initial.branch);
            assert_eq!(checkout(repo).head, initial.head);
        }
        Cut::Partial => {
            let peer = repo.join("peer.md");
            assert!(fs::read_to_string(&peer).unwrap().contains("offline delivery"));
            fs::remove_file(peer).unwrap();
        }
        Cut::MovedHead => {
            workspace::git(repo, &["commit", "-q", "--allow-empty", "-m", "user"]).unwrap();
            assert_ne!(checkout(repo).head, initial.head);
        }
        Cut::ChangedIndex => {
            workspace::git(repo, &["add", "task.md"]).unwrap();
            assert_ne!(checkout(repo).index, initial.index);
        }
        _ => {}
    }
}

fn assert_outcome(
    before: &Snapshot,
    state: &Snapshot,
    cut: Cut,
    result: &str,
    outbox: &[(i64, Option<String>)],
) {
    assert_eq!(state.executions.len(), before.mode.compile_view().graph.nodes.len());
    assert_eq!(
        state
            .events
            .iter()
            .filter(|e| matches!(e.kind, EventKind::Approved { .. }))
            .count(),
        1
    );
    assert_eq!(
        state.mode.compile_view().publication.as_ref().unwrap().heads,
        before.mode.compile_view().publication.as_ref().unwrap().heads
    );
    let completions = state
        .events
        .iter()
        .filter_map(|e| match &e.kind {
            EventKind::PublicationCompleted { head } => Some(head),
            _ => None,
        })
        .collect::<Vec<_>>();
    if matches!(cut, Cut::Installed | Cut::Completed | Cut::CompletionOnly) {
        assert_eq!(state.phase, RunPhase::Completed);
        assert_eq!(completions, [result]);
        assert_eq!(state.mode.compile_view().published.head.as_deref(), Some(result));
        assert_eq!(outbox, [(state.event_cursor(), Some("completed".into()))]);
        if cut != Cut::Completed {
            assert!(matches!(
                state.events[before.events.len()..],
                [
                    Event {
                        kind: EventKind::PublicationCompleted { .. },
                        ..
                    },
                    Event {
                        kind: EventKind::Settled,
                        ..
                    }
                ]
            ));
        } else {
            assert_eq!(state.event_cursor(), before.event_cursor());
        }
    } else if cut == Cut::Stopped {
        assert_eq!(state.phase, RunPhase::Paused);
        assert_eq!(completions, [result]);
        assert!(state.stop_requested);
        assert!(outbox.is_empty());
    } else {
        assert_eq!(state.phase, RunPhase::PublicationFailed);
        assert!(completions.is_empty() && state.mode.compile_view().published.head.is_none());
        let error = state.mode.compile_view().publication.as_ref().unwrap().error.as_deref().unwrap();
        assert!(error.contains("unknown") && error.contains("verify"), "{error}");
        assert!(outbox.is_empty());
    }
}

fn restart(cut: Cut) {
    restart_with_selection(cut, false);
}

fn restart_with_selection(cut: Cut, selected_first: bool) {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("runtime");
    let service = service_responsiveness_tests::primary(&root);
    let repo = fixture::repository(&root).unwrap();
    let file = repo.join("task.md");
    let initial = checkout(&repo);
    ambient_hooks::restore(&root, 0).unwrap();
    let db = Connection::open(root.join("events.sqlite")).unwrap();
    let task = |id: &str| Node {
        id: id.into(),
        task: "offline delivery".into(),
        isolated_workspace: Some(true),
    };
    let mut nodes = vec![task("task")];
    if cut == Cut::Partial {
        nodes.push(task("peer"));
    }
    let draft = save_graph(
        None,
        Graph { nodes, edges: vec![] },
        serde_json::from_value(json!({
            "repository":repo,"model":"test/model","engine":fixture::ENGINE,
            "autoApprove":false,"postTaskReview":false,"isolatedWorkspacesEnabled":true
        }))
        .unwrap(),
        None,
        &service,
    )
    .unwrap();
    let run = &draft.run_id;
    let epoch = receipt_owner(&service).unwrap().epoch().to_owned();
    let token = format!("{epoch}:{}:{}", now(), Uuid::new_v4());
    let body = json!({"runId":run,"action":"approve","draftSequence":draft.approval_sequence().unwrap()});
    if cut != Cut::Completed {
        // Fail after both the completion event and its candidate were inserted.
        // Other writes still work: the driver must not emit a false failure.
        db.execute_batch(
            "CREATE TRIGGER offline AFTER INSERT ON event_outbox
            WHEN (SELECT kind FROM events WHERE sequence=NEW.sequence)
            IN ('publication_completed','settled')
            BEGIN SELECT RAISE(ABORT,'offline after installation'); END;",
        )
        .unwrap();
    }
    let lost = post(&service, "control", body.clone(), Some(&token));
    let accepted = receipt(&service, &token);
    assert_eq!(accepted["state"], "completed", "{accepted}");
    assert_eq!(accepted["response"]["status"], 200, "{accepted}");
    let reply = &accepted["response"]["body"]["result"];
    assert_eq!(reply["runId"], *run, "{reply}");
    assert_eq!(reply["phase"], "running");
    let end = Instant::now() + Duration::from_secs(60);
    while service.driving.load(Ordering::SeqCst) || Arc::strong_count(&service) > 1 {
        assert!(Instant::now() < end, "driver did not drain");
        thread::sleep(Duration::from_millis(10));
    }
    drop(lost); // discard the control socket without consuming its reply
    assert_eq!(receipt(&service, &token), accepted);
    let before = service.runtime.lock().unwrap().store.load(run).unwrap();
    let publication = before.mode.compile_view().publication.as_ref().unwrap();
    assert_eq!(checkout(&repo), initial);
    assert!(fs::read_to_string(&file).unwrap().contains("offline delivery"));
    assert_eq!(before.mode.compile_view().source_branch.as_ref(), Some(&initial.branch));
    let queue = turns(&db, run);
    let cursor = before.event_cursor();
    let result = if cut == Cut::Completed {
        assert_eq!(before.phase, RunPhase::Completed);
        assert_eq!(queue, [(cursor, Some("completed".into()))]);
        publication.head.clone().unwrap()
    } else {
        assert_eq!(before.phase, RunPhase::Publishing);
        assert!(matches!(
            before.events.last().unwrap().kind,
            EventKind::PublicationStarted { .. }
        ));
        assert!(before.mode.compile_view().published.head.is_none());
        assert!(!before
            .events
            .iter()
            .any(|e| matches!(e.kind, EventKind::PublicationCompleted { .. })));
        let finished = before
            .events
            .iter()
            .rev()
            .find(|e| matches!(e.kind, EventKind::Finished { .. }))
            .unwrap();
        assert_eq!(queue, [(finished.sequence, None)]);
        // Once storage recovers, even a fresh scheduling request must
        // leave installation and the unresolved event transaction alone.
        if cut != Cut::Installed {
            db.execute_batch("DROP TRIGGER offline").unwrap();
        }
        {
            let runtime = service.runtime.lock().unwrap();
            assert!(runtime.publication_verification().is_some());
            assert!(!runtime.publication_ready(false));
            assert!(PublicationTask::capture(&runtime, run).is_err());
            drive_locked(&service, runtime);
            assert!(!service.driving.load(Ordering::SeqCst));
            let runtime = service.runtime.lock().unwrap();
            assert_eq!(runtime.state.event_cursor(), cursor);
            assert_eq!(runtime.store.load(run).unwrap().event_cursor(), cursor);
        }
        interrupt(&service, &db, &before, cut)
    };
    drop(service);
    edit_checkout(&repo, &initial, cut);
    let edited = checkout(&repo);
    let shadow = workspace::shadow_repo_dir(&repo).unwrap();
    let private = || {
        shadow.exists().then(|| {
            (
                workspace::repository_git(&repo, &["show-ref"]).unwrap(),
                fs::read(shadow.join("index")).unwrap(),
                fs::metadata(shadow.join("index")).unwrap().modified().unwrap(),
            )
        })
    };
    let original_shadow = private();
    if cut == Cut::Installed {
        // Fail the first cold recovery too, now on the final Settled
        // candidate. Neither event, nor the outbox replacement may escape.
        let mut replay = Runtime::open(&root).unwrap();
        assert_eq!(replay.state.event_cursor(), cursor);
        assert_eq!(turns(&db, run), queue);
        let failed = replay.recover_on_startup().expect_err("recovery transaction should fail");
        drop(replay);
        assert!(failed.contains("offline after installation"), "{failed}");
        assert_eq!(
            history_reader(&root).unwrap().load(run).unwrap().event_cursor(),
            cursor
        );
        assert_eq!(turns(&db, run), queue);
        assert_eq!(private(), original_shadow);
        db.execute_batch("DROP TRIGGER offline").unwrap();
    }
    let mut evidence = None;
    for selected in [selected_first, !selected_first] {
        let at_start = history_reader(&root).unwrap().load(run).unwrap().event_cursor();
        let reopened = if selected {
            // A selected Run is recovered before registering the live producer.
            let mut runtime = Runtime::open(&root).unwrap();
            assert_eq!(runtime.state.run_id, *run);
            assert_eq!(runtime.state.event_cursor(), at_start);
            assert_eq!(runtime.store.load(run).unwrap().event_cursor(), at_start);
            runtime.recover_on_startup().unwrap();
            let service = Arc::new(Service {
                runtime: Mutex::new(runtime),
                driving: AtomicBool::new(false),
                drive_signal: (Mutex::new(0), Condvar::new()),
                planning: AtomicBool::new(false),
                extension: root.join("unused.ts"),
            });
            register_primary(&service).unwrap();
            service
        } else {
            service_responsiveness_tests::primary(&root)
        };
        assert_ne!(receipt_owner(&reopened).unwrap().epoch(), epoch);
        // The watcher owns old candidates before any lazy Run can be selected.
        ambient_hooks::internal::recover(&reopened.runtime.lock().unwrap().store, &root).unwrap();
        let owner = service_for_run(&reopened, run, false).unwrap();
        assert_eq!(Arc::ptr_eq(&owner, &reopened), selected);
        assert!(!owner.driving.load(Ordering::SeqCst));
        let cursor_before_read = history_reader(&root).unwrap().load(run).unwrap().event_cursor();
        let status = receipt(&reopened, &token);
        assert_eq!(status["state"], "completed");
        assert_eq!(status["outcome"]["status"], 200);
        assert_eq!(status["outcome"]["projection"], "snapshot");
        assert_eq!(status["outcome"]["runId"], *run);
        assert!(status["response"].is_null());
        response(post(&reopened, "control", body.clone(), Some(&token)), 409);
        assert_eq!(
            history_reader(&root).unwrap().load(run).unwrap().event_cursor(),
            cursor_before_read
        );
        if !selected {
            assert_eq!(cursor_before_read, at_start);
            let raw = response(post(&reopened, "snapshot", json!({"runId":run}), None), 200);
            assert_eq!(raw["eventCursor"], at_start);
            assert_eq!(history_reader(&root).unwrap().load(run).unwrap().event_cursor(), at_start);
            let load = format!("{}:{}:{}", receipt_owner(&reopened).unwrap().epoch(), now(), Uuid::new_v4());
            response(post(&reopened, "load_run", json!({"runId":run}), Some(&load)), 200);
        }
        let recovered = owner.runtime.lock().unwrap().state.event_cursor();
        let snapshot = response(post(&reopened, "snapshot", json!({"runId":run}), None), 200);
        let state = history_reader(&root).unwrap().load(run).unwrap();
        assert_eq!(state.event_cursor(), recovered);
        assert!(owner.runtime.lock().unwrap().store.producer.is_some());
        assert!(!owner.driving.load(Ordering::SeqCst));
        assert_eq!(snapshot["runId"], *run);
        assert_eq!(snapshot["phase"], state.phase.to_string());
        let outbox = turns(&db, run);
        // The browser and Hook must refer to the same seal across both
        // boots. Neither a pending write nor an unknown install can notify.
        if matches!(cut, Cut::Installed | Cut::Completed | Cut::CompletionOnly) {
            assert_eq!(snapshot["turnOutcome"]["notification"]["sequence"], state.event_cursor());
        } else {
            assert!(snapshot["turnOutcome"].get("notification").is_none());
        }
        assert_eq!(state.events.iter().filter(|e| matches!(e.kind, EventKind::PublicationStarted { .. })).count(),
            if cut == Cut::StaleStart { 2 } else { 1 });
        eprintln!(
            "{cut:?}: accepted=200, {cursor} {:?} {queue:?} -> {} {:?} {outbox:?}",
            before.phase,
            state.event_cursor(),
            state.phase
        );
        assert_eq!(checkout(&repo), edited);
        assert_eq!(
            private(),
            original_shadow,
            "recovery must not even refresh the shadow index"
        );
        assert_eq!(fs::read_to_string(&file).unwrap(), "human edit after publication");
        if cut == Cut::Partial {
            assert!(!repo.join("peer.md").exists());
        }
        assert_outcome(&before, &state, cut, &result, &outbox);
        let observed = (state.event_cursor(), outbox, status);
        if let Some(previous) = &evidence {
            assert_eq!(previous, &observed);
        }
        evidence = Some(observed);
    }
}

#[test]
fn selected_startup_and_later_lazy_selection_keep_the_same_publication_seal() {
    for cut in [Cut::NoJournal, Cut::Installed] {
        restart_with_selection(cut, true);
    }
}

#[test]
fn installed_before_sql_rollback() {
    restart(Cut::Installed);
}

#[test]
fn missing_installation_is_unknown() {
    restart(Cut::Missing);
}

#[test]
fn another_branch_is_not_the_target() {
    restart(Cut::OtherBranch);
}

#[test]
fn committed_then_edited() {
    restart(Cut::Completed);
}

#[test]
fn committed_event_needs_only_settlement() {
    restart(Cut::CompletionOnly);
}

#[test]
fn partial_checkout_is_not_resumed_on_open() {
    restart(Cut::Partial);
}

#[test]
fn moving_head_requires_verification() {
    restart(Cut::MovedHead);
}

#[test]
fn staging_after_installation_requires_verification() {
    restart(Cut::ChangedIndex);
}

#[test]
fn another_runs_journal_cannot_complete_this_run() {
    restart(Cut::ForeignRun);
}

#[test]
fn same_heads_do_not_prove_a_later_start() {
    restart(Cut::StaleStart);
}

#[test]
fn acceptance_without_a_journal_is_not_delivery() {
    restart(Cut::NoJournal);
}

#[test]
fn another_result_is_not_evidence() {
    restart(Cut::WrongResult);
}

#[test]
fn installed_handoff_cannot_clear_stop() {
    restart(Cut::Stopped);
}
