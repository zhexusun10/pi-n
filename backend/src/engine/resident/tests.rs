use super::*;
use crate::engine::{host, idle};
use serde_json::json;
use std::process::{Command, Stdio};

fn rpc_host(script: &str) -> ParkedSerial {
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
    let status = host.child.try_wait().unwrap().unwrap();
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
    let status = host.child.wait().unwrap();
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
    assert!(worker.child.try_wait().unwrap().is_none());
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
