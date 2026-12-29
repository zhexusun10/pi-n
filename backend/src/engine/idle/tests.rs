use super::*;

// Keep an actual prompt receipt outstanding on the resident pipe. No sleeps
// or mock runtime locks decide whether the command has reached the worker.
fn park(run: &str, repo: &Path, direct: bool, stall: &str) -> (lingering::SessionKey, Value) {
    park_session(run, run, repo, direct, stall)
}

fn park_session(run: &str, session: &str, repo: &Path, direct: bool, stall: &str) -> (lingering::SessionKey, Value) {
    let mut command = std::process::Command::new(crate::native::trusted_node().unwrap());
    command.args(["-e", r#"
        const fs = require('node:fs');
        require('node:readline').createInterface({input:process.stdin}).on('line', raw => {
            const { id, type, message } = JSON.parse(raw);
            if (process.env.STALL === 'retireWriter' && message?.includes('checkEviction')) {
                // A serving parent must be fenced, never released via idle eviction.
                return console.log(JSON.stringify({ type:'response', command:type, id, success:false, error:'serving' }));
            }
            if (process.env.STALL === 'ambiguous' && message?.includes('rollbackInput')) {
                fs.appendFileSync('rollbacks', message + '\n');
                return console.log(JSON.stringify({ type:'response', command:type, id, success:true, data:{} }));
            }
            const respond = () => console.log(JSON.stringify({ type:'response', command:type, id,
                success:true, data:{ disposition:'handled', commands:[] } }));
            if (!message?.includes(process.env.STALL)) return respond();
            fs.appendFileSync('waiting', 'x');
            const timer = setInterval(() => {
                if (!fs.existsSync('resume')) return;
                clearInterval(timer);
                respond();
            }, 10);
        });
    "#]).current_dir(repo).env("STALL", stall)
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    process_control::configure_command(&mut command);
    let mut host = spawn(command, Default::default(), None, run, None, run, direct.then_some(session)).unwrap();
    let key = lingering::SessionKey {
        repository: crate::path_identity::actual_path(repo).unwrap(), session_id: session.into(),
    };
    host.commands.attempt = (!direct).then(|| Attempt {
        role: PiRole::Planner, directory: repo.into(), cwd: repo.into(), source: true,
    });
    let mut body = json!({"operation":"cancel", "instance":host.commands.instance, "repository":repo,
        "sessionRunId":run, "mode":"graph"});
    if matches!(stall, "residentOpening" | "discardWriter") {
        let turn = decode_opening(&host.commands.instance, &json!({"goal":"suspended"})).unwrap();
        body["commandId"] = json!(turn.ticket);
        assert!(host.commands.inbox.opening.set(Ok(turn)).is_ok());
    }
    host.channels.parked.store(true, Ordering::Release);
    lingering_pool().park(key.clone(), run.into(), host);
    (key, body)
}

pub(crate) fn park_for_input(run: &str, session: &str, repo: &Path) {
    park_session(run, session, repo, true, "reserveInput");
}

pub(crate) fn park_for_edit(run: &str, session: &str, repo: &Path) {
    park_session(run, session, repo, true, "retireWriter");
}

pub(crate) fn wait_for_pipe(repo: &Path) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while !repo.join("waiting").exists() {
        assert!(Instant::now() < deadline, "the request never reached Pi");
        thread::sleep(Duration::from_millis(5));
    }
}

pub(crate) fn during_cancel<T>(run: &str, repo: &Path, direct: bool, check: impl FnOnce(String) -> T) -> T {
    let (_, body) = park(run, repo, direct, "residentOpening");
    let instance = body["instance"].as_str().unwrap().to_owned();
    let cancel = thread::spawn(move || dispatch(&body));
    wait_for_pipe(repo);
    let result = check(instance);
    fs::write(repo.join("resume"), "").unwrap();
    assert_eq!(cancel.join().unwrap().unwrap().unwrap()["status"], "cancelled");
    result
}

#[test]
fn cleanup_during_a_saved_reservation_cannot_resurrect_its_writer() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path();
    let run = Uuid::new_v4().to_string();
    let (key, _) = park(&run, repo, false, "unused");
    let held = reserve_planner(&run, repo, None, "pending", None).unwrap().unwrap();
    assert!(lingering_pool().has_live(&key));
    assert!(reserve_planner(&run, repo, None, "competing", None).is_err());
    assert_eq!(lingering_pool().evict_where(|id| id == run), 0);
    stop_lingering_for_run(&run);
    drop(held);
    let reappeared = lingering_pool().has_live(&key);
    stop_lingering_for_run(&run);
    assert!(!reappeared, "a late refusal cannot restore a removed Run's writer");
}

#[test]
fn a_committed_direct_queue_keeps_one_reservation_until_launch() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path();
    let run = Uuid::new_v4().to_string();
    let (key, _) = park(&run, repo, true, "unused");
    let reserve = || reserve_node(&run, repo, &run, AgentKind::Serial, None, "typed", None).unwrap();
    let fence = || lingering_pool().with_parked(&run, &key, |worker| {
        let host::InitialInput::ReservedDirect(id) = worker.commands.initial_input().unwrap() else {
            panic!("expected an ordinary Direct reservation");
        };
        id.to_owned()
    }).unwrap();
    let held = reserve().unwrap();
    assert_eq!(held.prepared_session(), None);
    assert!(held.commit().is_none());
    let id = fence();
    assert!(retire_for_replacement(&run, repo, &run, Some(AgentKind::Serial)).is_err());
    assert!(prepare_catalog(&run, repo, &run, Some(AgentKind::Serial)).is_err());
    assert_eq!(fence(), id, "a history cut cannot consume a committed queue");
    // A second queued message may be refused by SQLite. It cannot
    // obtain a rollback right over the first message's committed fence.
    assert!(reserve().is_none());
    assert_eq!(fence(), id);
    assert!(reserve_node(&run, repo, &run, AgentKind::Serial, Some(("stale", "ticket")), "typed", None).is_err());
    assert_eq!(fence(), id);
    stop_lingering_for_run(&run);
    assert!(!lingering_pool().has_live(&key));
}

#[test]
fn catalog_resolves_a_quiet_writer_only_after_confirmed_retirement() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path();
    let run = Uuid::new_v4().to_string();
    let (key, _) = park(&run, repo, false, "retireWriter");
    assert!(matches!(prepare_catalog(&run, repo, &run, None), Ok(CatalogTarget::Resident)));
    let held = reserve_planner(&run, repo, None, "next", None).unwrap().unwrap();
    assert!(held.commit().is_none());
    thread::scope(|scope| {
        let catalog = scope.spawn(|| prepare_catalog(&run, repo, &run, None));
        wait_for_pipe(repo);
        assert!(lingering_pool().has_live(&key));
        assert!(prepare_catalog(&run, repo, &run, None).is_err());
        fs::write(repo.join("resume"), "").unwrap();
        assert!(matches!(catalog.join().unwrap(), Ok(CatalogTarget::Transcript)));
    });
    assert!(!lingering_pool().has_live(&key));
    assert_eq!(resident::planner_service_count_for_run(&run), 1);
    stop_lingering_for_run(&run);
}

#[test]
fn an_ambiguous_rollback_fences_the_original_source_writer() {
    check_ambiguous_rollback(false);
    check_ambiguous_rollback(true);
}

fn check_ambiguous_rollback(direct: bool) {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path();
    let run = Uuid::new_v4().to_string();
    let (key, _) = park(&run, repo, direct, "ambiguous");
    let pid = lingering_pool().with_parked(&run, &key, |host| host.pid()).unwrap();
    let held = if direct {
        reserve_node(&run, repo, &run, AgentKind::Serial, None, "first", None)
    } else {
        reserve_planner(&run, repo, None, "first", None)
    };
    drop(held.unwrap().unwrap());
    let state = lingering_pool().with_parked(&run, &key, |host| {
        (host.pid(), host.alive(), host.commands.retiring(), host.commands.initial_input().is_err())
    });
    stop_lingering_for_run(&run);
    assert_eq!(state, Some((pid, true, true, true)));
    let log = fs::read_to_string(repo.join("rollbacks")).unwrap();
    let frames: Vec<_> = log.lines().collect();
    assert_eq!(frames.len(), 2);
    assert_eq!(frames[0], frames[1], "only the original rollback ID may be retried");
}

#[test]
fn cleanup_revokes_a_pending_transfer_to_the_service_pool() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path();
    let run = Uuid::new_v4().to_string();
    let (key, _) = park(&run, repo, false, "retireWriter");
    // Simulate a serving writer: it cannot be reclaimed via an idle probe.
    lingering_pool().with_parked(&run, &key, |host| {
        host.allow_lru = false;
        host.commands.retire_writer();
    }).unwrap();
    let result = thread::scope(|scope| {
        let transfer = scope.spawn(|| reserve_planner(&run, repo, None, "next", None));
        wait_for_pipe(repo);
        stop_lingering_for_run(&run);
        stop_planner_services_for_run(&run);
        fs::write(repo.join("resume"), "").unwrap();
        transfer.join().unwrap()
    });
    let retained = resident::planner_service_count_for_run(&run);
    stop_planner_services_for_run(&run);
    assert_eq!(retained, 0, "the closed Run cannot acquire a late service");
    assert!(result.is_err(), "lost ownership cannot authorize a replacement");
}

#[test]
fn failed_launch_holds_the_original_interval_until_fenced_and_cannot_outlive_cleanup() {
    for direct in [true, false] {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path();
        let run = Uuid::new_v4().to_string();
        let (key, body) = park(&run, repo, direct, "discardWriter");
        let opening = Some((body["instance"].as_str().unwrap(), body["commandId"].as_str().unwrap()));
        let reserved = if direct {
            reserve_node(&run, repo, &run, AgentKind::Serial, opening, "suspended", None)
        } else {
            reserve_planner(&run, repo, opening, "suspended", None)
        }.unwrap().unwrap();
        let mut launch = reserved.commit().unwrap();
        let tree = launch.host().tree().clone();
        // Exercise both validation failure and the last fallible window:
        // the RPC owner rejected registration before accepting the prompt.
        if direct { launch.for_enqueue().unwrap(); }
        drop(launch);
        wait_for_pipe(repo);
        assert!(lingering_pool().has_live(&key));
        assert!(lingering_pool().claim_checked(Some(&run), &key, |_| Ok(())).is_err());
        assert!(tree.has_live_members());
        stop_lingering_for_run(&run);
        stop_planner_services_for_run(&run);
        fs::write(repo.join("resume"), "").unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while tree.has_live_members() {
            assert!(Instant::now() < deadline, "late fence resurrected the deleted launch");
            thread::sleep(Duration::from_millis(10));
        }
        assert!(!lingering_pool().has_live(&key));
        assert_eq!(resident::planner_service_count_for_run(&run), 0);
        assert_eq!(fs::read(repo.join("waiting")).unwrap(), b"x");
    }
}

#[test]
fn dropping_a_saved_reservation_never_waits_for_the_rollback_receipt() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path();
    let run = Uuid::new_v4().to_string();
    let (key, _) = park(&run, repo, false, "rollbackInput");
    let held = reserve_planner(&run, repo, None, "first", None).unwrap().unwrap();
    let (tx, rx) = mpsc::channel();
    let rollback = thread::spawn(move || { drop(held); tx.send(()).unwrap(); });
    wait_for_pipe(repo);
    let returned = rx.recv_timeout(Duration::from_secs(1)).is_ok();
    let registered = lingering_pool().has_live(&key);
    fs::write(repo.join("resume"), "").unwrap();
    rollback.join().unwrap();
    let retry = reserve_planner(&run, repo, None, "retry", None).unwrap().unwrap();
    assert!(retry.commit().is_none());
    stop_lingering_for_run(&run);
    assert!(returned, "Drop held the caller until Pi answered");
    assert!(registered, "another writer could see a vacant slot during rollback");
    assert_eq!(fs::read(repo.join("waiting")).unwrap(), b"x");
}
