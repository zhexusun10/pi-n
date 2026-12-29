use super::*;
use crate::engine::{host, idle};
use serde_json::json;
use std::process::{Command, Stdio};

fn rpc_host(script: &str) -> ParkedHost {
    let mut command = Command::new(crate::native::trusted_node().unwrap());
    command
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap())
        .args(["--input-type=module", "-e", script])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    process_control::configure_command(&mut command);
    let owner = uuid::Uuid::new_v4().to_string();
    idle::spawn(
        command,
        Default::default(),
        None,
        &owner,
        None,
        &owner,
        None,
    )
    .unwrap()
}

const TIMEOUT: Duration = Duration::from_secs(5);

#[cfg(windows)]
#[test]
fn a_parked_writer_cannot_accept_work_after_windows_publishes_exit() {
    use std::io::{BufRead, BufReader};
    let mut host = rpc_host("process.stdin.once('data', () => process.exit(0));");
    // The same external observation as the sibling recovery HTTP test.
    // Windows can publish the exit code before the process handle signals.
    let mut observer = Command::new(crate::native::trusted_node().unwrap())
        .args(["-e", r#"
            const pid = Number(process.argv[1]);
            process.kill(pid, 0);
            console.log("ready");
            const start = performance.now();
            while (performance.now() - start < 5000) {
                try { process.kill(pid, 0); }
                catch (e) { console.log(e.code); break; }
            }
        "#]).arg(host.pid().to_string()).stdout(Stdio::piped()).spawn().unwrap();
    let mut lines = BufReader::new(observer.stdout.take().unwrap()).lines();
    assert_eq!(lines.next().unwrap().unwrap(), "ready");
    assert!(!host.exited());
    host.channels.rpc_sender.as_ref().unwrap().send("exit".into()).unwrap();
    assert_eq!(lines.next().unwrap().unwrap(), "ESRCH");
    let exited = host.exited();
    assert!(observer.wait().unwrap().success());
    host.retire();
    assert!(exited, "a published exit must revoke the launch before the next sweep");
}

#[test]
fn an_unknown_exit_keeps_the_original_writer_fenced_and_revocable() {
    for after_eof in [false, true] {
        let host = rpc_host("process.stdin.resume(); setInterval(() => {}, 1000)");
        let run = host.run_id.clone();
        let key = lingering::SessionKey { repository: std::env::temp_dir(), session_id: run.clone() };
        let tree = host.tree().clone();
        let pid = host.pid();
        let mut running = after_eof;
        let result = reclaim_with_probe(host, &lingering_pool().begin(key.clone(), run.clone()), |_| {
            process_control::ChildState::observed(if std::mem::take(&mut running) {
                Ok(None)
            } else {
                Err(std::io::Error::other("status unavailable"))
            })
        });
        let state = lingering_pool().with_parked(&run, &key, |host| {
            (host.pid(), host.commands.retiring(), host.channels.rpc_sender.is_some())
        });
        let live = tree.has_live_members();
        let retained = planner_service_count_for_run(&run);
        let fenced = lingering_pool().has_live(&key);
        stop_lingering_for_run(&run);
        assert!(result.is_err());
        assert!(fenced);
        assert_eq!(state, (!after_eof).then_some((pid, true, true)));
        assert!(live);
        assert_eq!(retained, 0);
        tree.ensure_drained().unwrap();
    }
}

#[test]
fn eviction_requires_fresh_positive_evidence_and_does_not_unpark_output() {
    let mut host = rpc_host(r#"
        import { createInterface } from 'node:readline';
        let missed;
        let n = 0;
        const ack = (id, disposition) => console.log(JSON.stringify({
            type: 'response', command: 'prompt', id, success: true, data: {disposition}
        }));
        createInterface({input: process.stdin}).on('line', line => {
            const { id } = JSON.parse(line);
            if (++n === 1) { missed = id; return; }
            if (n === 2) { ack(missed, 'handled'); ack(id, 'queued'); return; }
            ack(id, 'handled');
        });
    "#);
    host.channels.parked.store(true, Ordering::Release);
    host.allow_lru = true;
    assert!(!host.can_evict(), "a timeout must not authorize reclamation");
    assert!(!host.can_evict(), "neither a late reply nor a queued input is permission");
    assert!(host.can_evict());
    assert!(host.channels.parked.load(Ordering::Acquire));
    assert!(host.channels.receiver.try_recv().is_err());
    host.retire();
}

#[test]
fn a_promotion_applied_before_pipe_loss_is_not_replayed_or_followed_by_input() {
    let root = tempfile::tempdir().unwrap();
    let log = root.path().join("promotions");
    let script = r#"
        import { appendFileSync } from 'node:fs';
        import { createInterface } from 'node:readline';
        createInterface({input:process.stdin}).on('line', line => {
            const { message } = JSON.parse(line);
            appendFileSync(LOG, JSON.stringify(message) + '\n');
            // The side effect is durable, but the owning pipe exits before ack.
            process.exit(0);
        });
    "#.replace("LOG", &serde_json::to_string(&log).unwrap());
    let mut host = rpc_host(&script);
    let reservation = uuid::Uuid::new_v4().to_string();
    let binding = json!({"role":"node"});
    let promote = || crate::execution_contract::Command::PromoteInput {
        reservation_id: &reservation, binding: &binding,
    };
    assert!(matches!(host.control(promote()), Err(ParkedRpcError::Unconfirmed(_))));
    host.process.as_mut().wait().unwrap();
    let writes: Vec<String> = std::fs::read_to_string(log).unwrap().lines()
        .map(|line| serde_json::from_str(line).unwrap()).collect();
    assert_eq!(writes, [promote().encode()]);
    host.retire();
}

#[test]
fn an_unconfirmed_retirement_fences_the_writer_and_preserves_the_same_parent() {
    let host = rpc_host(r#"
        import { createInterface } from 'node:readline';
        let count = 0;
        createInterface({input: process.stdin}).on('line', line => {
            const { id, message } = JSON.parse(line);
            if (!message.includes('retireWriter')) process.exit(91);
            // The peer acted on the first request but lost its result.
            const data = ++count === 1 ? {} : { disposition: 'handled' };
            console.log(JSON.stringify({type:'response', command:'prompt', id, success:true, data}));
        });
    "#);
    let run = host.run_id.clone();
    let pid = host.pid();
    let tree = host.tree().clone();
    let key = lingering::SessionKey { repository: std::env::temp_dir(), session_id: run.clone() };
    assert!(retire_checked(host, &lingering_pool().begin(key.clone(), run.clone())).is_err());
    let held = lingering_pool().claim(&key).unwrap().expect("losing a receipt must keep the original host");
    assert!(held.commands.retiring());
    assert_eq!(held.pid(), pid);
    assert_eq!(planner_service_count_for_run(&run), 0);
    retire_checked(held, &lingering_pool().begin(key.clone(), run.clone())).unwrap();
    assert!(!lingering_pool().has_live(&key));
    assert_eq!(planner_service_count_for_run(&run), 1);
    assert_eq!(release_resident_processes(Some(&run), ResidentReleaseScope::Agents).released_agents, 0);
    assert!(tree.has_live_members());
    assert_eq!(release_resident_processes(Some(&run), ResidentReleaseScope::Services).released_services, 1);
    tree.ensure_drained().unwrap();
}

#[test]
fn parked_rpc_reports_the_engine_binding_failure_without_private_output() {
    let mut host = rpc_host(
        r#"
        import { verifyHostBinding } from './engine/execution-host.ts';
        import { writeSync } from 'node:fs';
        process.stdin.once('data', () => {
            writeSync(2, '🚀'.repeat(4096) + '\nsecret-token\n');
            verifyHostBinding('different binding');
        });
    "#,
    );
    let error = send_parked_rpc(&mut host, json!({"type":"get_state"}), TIMEOUT).unwrap_err();
    let status = host.process.as_mut().try_wait().unwrap().unwrap();
    host.retire();
    assert!(!status.success());
    assert!(error.contains(&status.to_string()), "{error}");
    assert!(error.contains("get_state"), "{error}");
    assert!(
        error.contains("Unsupported Piⁿ execution contract"),
        "{error}"
    );
    assert!(error.contains("Restart the backend"), "{error}");
    assert!(!error.contains("secret-token") && !error.contains("🚀"));
    assert!(!error.contains("execution-host.ts") && !error.contains("file:///"));
}

#[test]
fn parked_rpc_drains_startup_diagnostics_on_input_failure() {
    let mut host = rpc_host(
        r#"
        console.error('Execution Instance Engine unavailable: /private/path');
        console.error('private exception');
        process.exitCode = 23;
    "#,
    );
    let status = host.process.as_mut().wait().unwrap();
    // The input writer may have already closed before RPC starts.
    host.channels.rpc_sender = Some(mpsc::channel().0);
    let error = send_parked_rpc(&mut host, json!({"type":"get_commands"}), TIMEOUT).unwrap_err();
    host.retire();
    assert!(
        error.contains("get_commands") && error.contains(&status.to_string()),
        "{error}"
    );
    assert!(
        error.contains("Execution Instance Engine unavailable"),
        "{error}"
    );
    assert!(!error.contains("private"));
}

// A command and an idle read share a bounded reader. If the command
// outlives its last poll, the read cannot get past an undrained pipe.
fn command_host() -> ParkedHost {
    let mut host = rpc_host(r#"
        import { createInterface } from 'node:readline';
        const respond = id => console.log(JSON.stringify({type:'response', id, success:true}));
        let stalled, probe;
        createInterface({input: process.stdin}).on('line', line => {
            const {id, type, message, cancelled} = JSON.parse(line);
            if (type === 'prompt' && message.includes('/delegate')) {
                console.log(JSON.stringify({type:'pi_n_home_opening', goal:'prepared', late:false}));
            } else if (type === 'prompt' && message.includes('/stall')) {
                stalled = id;
            } else if (type === 'get_commands') {
                for (let i = 0; i < 512; i++) console.log('{"type":"diagnostic"}');
                if (!stalled) return respond(id);
                probe = id;
                console.log(JSON.stringify({type:'extension_ui_request',method:'confirm',id:'late'}));
            } else if (type === 'extension_ui_response' && id === 'late' && cancelled) {
                respond(stalled);
                respond(probe);
            } else respond(id);
        });
    "#);
    host.channels.parked.store(true, Ordering::Release);
    host.commands.catalog(json!({"data":{"commands":[
        {"source":"extension","name":"delegate"}, {"source":"extension","name":"stall"}
    ]}})).unwrap();
    host
}

#[test]
fn delegated_command_releases_the_reader_before_the_opening_is_consumed() {
    let mut host = command_host();
    let mut command = json!({"operation":"execute","text":"/delegate","commandId":uuid::Uuid::new_v4()});
    host.commands.command(&host.channels, &command).unwrap();
    command["operation"] = json!("poll");
    let deadline = Instant::now() + TIMEOUT;
    loop {
        let reply = host.commands.command(&host.channels, &command).unwrap();
        if reply["status"] == "complete" {
            assert_eq!(reply["opening"]["goal"], "prepared");
            break;
        }
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(5));
    }
    let probe = host.commands.read(&host.channels, json!({"type":"get_commands"})).unwrap();
    probe.wait(Duration::from_secs(2)).unwrap();
    assert!(host.channels.parked.load(Ordering::Acquire));
    assert!(host.commands.pending(), "parking output must not revoke the opening");
    host.retire();
}

#[test]
fn cancelled_command_keeps_exclusion_until_the_late_wire_receipt() {
    let mut host = command_host();
    let mut command = json!({"operation":"execute","text":"/stall","commandId":uuid::Uuid::new_v4()});
    host.commands.command(&host.channels, &command).unwrap();
    command["operation"] = json!("cancel");
    let reply = host.commands.command(&host.channels, &command).unwrap();
    assert_eq!(reply["status"], "cancelled");
    let next = json!({"operation":"execute","text":"/delegate","commandId":uuid::Uuid::new_v4()});
    assert!(host.commands.command(&host.channels, &next).is_err(), "the first handler is still running");
    let probe = host.commands.read(&host.channels, json!({"type":"get_commands"})).unwrap();
    probe.wait(Duration::from_secs(2)).unwrap();
    assert!(host.channels.parked.load(Ordering::Acquire));
    assert!(!host.channels.display.waiting_for_user());
    assert!(host.commands.command(&host.channels, &next).is_ok());
    host.retire();
}

#[test]
fn parked_rpc_forwards_abort_and_restores_the_previous_reader_mode() {
    let mut host = rpc_host(r#"
        import { createInterface } from 'node:readline';
        createInterface({input: process.stdin}).on('line', line => {
            const {id, type} = JSON.parse(line);
            console.log(JSON.stringify({type:'response', command:type, id, success:type === 'abort', error:'refused'}));
        });
    "#);
    for parked in [true, false] {
        host.channels.parked.store(parked, Ordering::Release);
        let receipt = send_parked_rpc(&mut host, json!({"type":"abort"}), Duration::from_secs(2)).unwrap();
        assert_eq!(receipt["command"], "abort");
        assert_eq!(host.channels.parked.load(Ordering::Acquire), parked);
        let error = send_parked_rpc(&mut host, json!({"type":"get_state"}), TIMEOUT).unwrap_err();
        assert_eq!(error, "refused");
        assert_eq!(host.channels.parked.load(Ordering::Acquire), parked);
    }
    host.retire();
}

#[test]
fn parked_rpc_preserves_replies_and_never_echoes_unrecognized_stderr_or_prompts() {
    let mut host = rpc_host(
        r#"
        import { createInterface } from 'node:readline';
        createInterface({input: process.stdin}).on('line', line => {
            const {id, type} = JSON.parse(line);
            if (type === 'prompt') {
                console.error('Error: private exception');
                process.exitCode = 17;
                process.stdin.destroy();
                return;
            }
            console.error('private warning');
            console.log(JSON.stringify({type: 'response', id, success: type === 'get_state', error: 'rejected'}));
        });
    "#,
    );
    let reply = send_parked_rpc(&mut host, json!({"type":"get_state"}), TIMEOUT).unwrap();
    assert_eq!(reply["success"], true);
    let rejection = send_parked_rpc(&mut host, json!({"type":"set_model"}), TIMEOUT).unwrap_err();
    assert_eq!(rejection, "rejected");
    let error = send_parked_rpc(
        &mut host,
        json!({"type":"prompt","message":"private payload"}),
        TIMEOUT,
    )
    .unwrap_err();
    host.retire();
    assert!(error.contains("prompt") && error.contains("17"), "{error}");
    assert!(!error.contains("private"));
}

#[test]
fn parked_rpc_does_not_infer_an_exit_from_timeout_or_eof() {
    let mut worker = rpc_host("process.stdin.resume()");
    let timeout =
        send_parked_rpc(&mut worker, json!({"type":"get_state"}), Duration::ZERO).unwrap_err();
    let (tx, rx) = host::pipe();
    tx.send((true, "SyntaxError: private warning".into()))
        .unwrap();
    drop(tx);
    worker.channels.receiver = rx;
    let closed = send_parked_rpc(&mut worker, json!({"type":"get_commands"}), TIMEOUT).unwrap_err();
    assert!(worker.process.as_mut().try_wait().unwrap().is_none());
    worker.retire();
    assert!(
        timeout.contains("Timed out") && timeout.contains("get_state"),
        "{timeout}"
    );
    assert!(
        closed.contains("disconnected") && closed.contains("get_commands"),
        "{closed}"
    );
    assert!(!closed.contains("exited") && !closed.contains("syntax error"));
}
