//! Deterministic hot-path checks plus an opt-in, provider-free timing probe.
use super::*;
use crate::model::{CacheWarming, Execution, ExecutionMetrics, TokenUsage};

fn attempt(id: &str, session: &str, started: u64) -> Execution {
    serde_json::from_value(serde_json::json!({
        "id": id, "sessionId": session, "node": "task", "attempt": 1,
        "revision": 1, "worktree": "", "before": "", "startedAt": started,
        "status": "running", "metrics": ExecutionMetrics::default()
    })).unwrap()
}

fn output(id: &str, text: &str) -> EventKind {
    EventKind::Output { execution_id: id.into(), text: text.into() }
}

const MESSAGE: &str = concat!(
    r#"{"type":"message_end","message":{"role":"assistant","usage":{"input":10,"cacheWrite":4,"cacheRead":80,"output":3,"reasoning":1,"totalTokens":97}}}"#,
    "\n"
);

fn warm_charge(input: usize) -> TokenUsage {
    TokenUsage {
        input, total_tokens: input, consumed_tokens: input,
        warming: Some(CacheWarming {
            requests: 1, input_tokens: input, total_tokens: input, consumed_tokens: input, ..Default::default()
        }),
        ..Default::default()
    }
}

#[test]
fn live_deltas_match_replay_for_resumed_parallel_and_warmed_sessions() {
    let store = Store::open(Path::new(":memory:")).unwrap();
    let mut state = Snapshot {
        mode: crate::model::CompileState {
            mergers: vec![Execution {
                merger_target: Some(crate::model::MergerTarget::Publication),
                ..attempt("merge", "s", 2)
            }],
            ..Default::default()
        }.into(),
        run_id: "metrics".into(),
        executions: vec![attempt("old", "s", 1), attempt("active", "s", 2)],
        ..Default::default()
    };
    state.warm_usage.insert("s".into(), warm_charge(9));
    state.rebuild_run_metrics();
    for (id, text) in [
        ("active", &MESSAGE[..33]), ("active", &MESSAGE[33..]),
        ("merge", "{\"type\":\"pi_n_context_usage\",\"tokens\":22,\"window\":1024}\n"),
        ("active", MESSAGE), ("old", "{\"type\":\"pi_n_context_usage\",\"tokens\":400}\n"),
        ("active", "{\"type\":\"tool_execution_start\",\"toolName\":\"read\"}\n"),
        ("active", "{\"type\":\"tool_execution_end\",\"toolName\":\"read\",\"isError\":true}\n"),
        ("merge", "{\"type\":\"pi_n_context_usage\",\"tokens\":null}\n"),
    ] {
        let offset = state.executions.iter().chain(&state.mode.compile_view().mergers).find(|e| e.id == id).unwrap().output_bytes;
        logs::apply_output(&store, &mut state, id, text, offset + text.len(), &mut |_| {});
        assert!(state.indexes.metric_context_index.is_some(), "unexpected full fold on {id}");
        assert_eq!(state.run_metrics.as_ref(), Some(&state.compute_run_metrics()));
    }
    let totals = state.run_metrics.unwrap();
    assert_eq!(totals.total_usage.consumed_tokens, 43);
    assert_eq!(totals.total_usage.warming.unwrap().requests, 1);
    assert_eq!(totals.session_context["s"].tokens, 0);
    assert_eq!(totals.session_context["s"].peak, 400);
}

#[test]
fn mixed_live_batch_rebuilds_once_when_a_session_first_activates_a_charge() {
    let mut store = Store::open(Path::new(":memory:")).unwrap();
    let mut unseen = attempt("new", "resumed", 4);
    unseen.metrics = None;
    let mut state = Snapshot {
        run_id: "mixed".into(),
        executions: vec![attempt("active", "other", 3), unseen],
        ..Default::default()
    };
    state.warm_usage.insert("resumed".into(), warm_charge(8));
    state.rebuild_run_metrics();
    for messages in 1..=2 {
        store.append_batch(&mut state, vec![output("active", MESSAGE), output("new", MESSAGE)]).unwrap();
        assert_eq!(state.run_metrics, Some(state.compute_run_metrics()));
        let totals = state.run_metrics.as_ref().unwrap();
        assert_eq!(totals.total_usage.input, 20 * messages + 8);
        assert_eq!(totals.total_usage.warming.as_ref().unwrap().requests, 1);
    }
}

fn graph_draft() -> EventKind {
    EventKind::Created {
        goal: "work".into(),
        graph: crate::model::direct_graph("work"),
        config: Default::default(),
        planning_id: None,
        planning: None,
    }
}

#[test]
fn unsupported_checkpoint_is_reported_and_preserved_across_reads_and_saves() {
    let mut store = Store::open(Path::new(":memory:")).unwrap();
    let mut state = Snapshot { run_id: "adaptive".into(), ..Default::default() };
    store.append_batch(&mut state, vec![
        graph_draft(),
        EventKind::Approved { base: String::new() },
        EventKind::SourceSnapshotted { head: "first".into() },
        EventKind::ManualGraphRevised {
            graph: Default::default(), invalidated: vec![], source_head: Some("latest".into()),
        },
        EventKind::Prepared { execution_id: "old".into(), head: "unrelated".into() },
    ]).unwrap();
    let (current, _) = super::checkpoint::encode(&state).unwrap();
    let incompatible = current.replacen(
        &format!("\"formatVersion\":{}", crate::snapshot_view::CHECKPOINT_VERSION),
        "\"formatVersion\":999", 1,
    );
    store.connection.execute("INSERT OR REPLACE INTO checkpoints VALUES('adaptive',?1,?2)",
        params![state.events.last().unwrap().sequence, &incompatible]).unwrap();
    assert!(store.load("adaptive").unwrap_err().contains("Unsupported checkpoint format 999"));
    assert!(store.load_for_retention("adaptive").unwrap_err().contains("Unsupported checkpoint format 999"));
    store.save_checkpoint(&state, false);
    let saved: String = store.connection.query_row(
        "SELECT payload FROM checkpoints WHERE run_id='adaptive'", [], |row| row.get(0),
    ).unwrap();
    assert_eq!(saved, incompatible);
}

#[test]
fn retention_keeps_covered_and_later_heads_but_releases_only_completed_views() {
    let mut store = Store::open(Path::new(":memory:")).unwrap();
    let mut live = Snapshot { run_id: "graph".into(), ..Default::default() };
    store.append_batch(&mut live, vec![
        graph_draft(),
        EventKind::Approved { base: "base".into() },
        EventKind::Prepared { execution_id: "old".into(), head: "prepared".into() },
        EventKind::ManualGraphRevised {
            graph: Default::default(), invalidated: vec![], source_head: Some("revision".into()),
        },
        EventKind::GraphRevised {
            graph: None, planning_id: "turn".into(), planning: Default::default(),
            invalidated: vec![], source_head: None,
        },
        EventKind::PublicationCompleted { head: "published".into() },
    ]).unwrap();
    store.save_checkpoint(&live, false);
    let (state, covered) = store.load_for_retention("graph").unwrap();
    assert_eq!(state.mode.compile_view().latest_source_base, live.mode.compile_view().latest_source_base);
    assert!(state.events.is_empty());
    assert_eq!(covered, BTreeSet::from(["base".into(), "prepared".into(), "revision".into(), "published".into()]));
    store.append_batch(&mut live, vec![graph_draft(), EventKind::Approved { base: "next".into() }]).unwrap();
    let collect = || crate::cleanup::shadow_retention_for_repository(&store, "", None).unwrap();
    let mut expected = covered;
    expected.insert("next".into());
    assert_eq!(collect(), (expected.clone(), expected.clone()));
    store.append(&mut live, EventKind::PublicationCompleted { head: "done".into() }).unwrap();
    expected.insert("done".into());
    assert_eq!(collect(), (expected, BTreeSet::new()));
}

#[test]
fn checkpoints_skip_only_recoverable_bytes_and_retry_after_failure() {
    let mut store = Store::open(Path::new(":memory:")).unwrap();
    let mut state = Snapshot {
        run_id: "checkpoint".into(),
        nodes: [("task".into(), Default::default())].into(),
        ..Default::default()
    };
    store.append(&mut state, EventKind::Started {
        execution: attempt("live", "s", 1), message_sequences: None, fresh_restart: false,
    }).unwrap();
    store.connection.execute_batch("CREATE TEMP TABLE writes(n INTEGER);
        CREATE TEMP TRIGGER count_writes AFTER UPDATE ON checkpoints BEGIN INSERT INTO writes VALUES(1); END;").unwrap();
    let batch = |first: &str| std::iter::once(output("live", first))
        .chain((1..CHECKPOINT_INTERVAL).map(|_| output("live", " "))).collect();
    store.append_batch(&mut state, batch("bytes\n")).unwrap();
    assert!(store.load_valid_checkpoint("checkpoint").unwrap().is_some());
    store.append_batch(&mut state, batch("more\n")).unwrap();
    let writes = |store: &Store| store.connection.query_row("SELECT count(*) FROM writes", [], |r| r.get::<_, i64>(0)).unwrap();
    assert_eq!(writes(&store), 0);
    assert_eq!(store.load("checkpoint").unwrap().executions[0].output_bytes, state.executions[0].output_bytes);
    store.append_batch(&mut state, batch("{\"type\":\"pi_n_process_started\",\"pid\":123}\n")).unwrap();
    assert_eq!(writes(&store), 1);
    store.connection.execute_batch("CREATE TEMP TRIGGER fail_cp BEFORE UPDATE ON checkpoints
        BEGIN SELECT RAISE(ABORT,'test'); END;").unwrap();
    store.append_batch(&mut state, batch(MESSAGE)).unwrap();
    store.connection.execute_batch("DROP TRIGGER fail_cp").unwrap();
    store.append_batch(&mut state, batch("retry\n")).unwrap();
    assert_eq!(writes(&store), 2);
    let loaded = store.load("checkpoint").unwrap();
    assert_eq!(loaded.executions[0].pid, Some(123));
    assert_eq!(loaded.run_metrics, state.run_metrics);
    store.append_batch(&mut state, vec![output("live", "{\"type\":\"pi_n_process_exited\",\"elapsedMs\":1250}\n")]).unwrap();
    assert_eq!(state.run_metrics, Some(state.compute_run_metrics()));
    assert_eq!(state.run_metrics.unwrap().execution_duration_seconds, 1.25);
}

#[test]
#[ignore = "local CPU/SQLite timing probe; run explicitly with --ignored --nocapture"]
fn streaming_baseline() {
    use std::time::Instant;
    let mut store = Store::open(Path::new(":memory:")).unwrap();
    let control_store = Store::open(Path::new(":memory:")).unwrap();
    for size in [32, 1024] {
        let mut state = Snapshot { run_id: format!("run-{size}"), ..Default::default() };
        for i in 0..size {
            let mut exec = attempt(&format!("{size}-{i}"), &format!("session-{i}"), i);
            exec.status = "completed".into();
            exec.metrics = Some(ExecutionMetrics { tools: 2, ..Default::default() });
            state.executions.push(exec);
        }
        let id = format!("live-{size}");
        state.executions.push(attempt(&id, "active", size));
        state.rebuild_run_metrics();
        let mut full = Vec::new();
        let mut live = Vec::new();
        let mut writes = Vec::new();
        for round in 0..21 {
            // Identical parsed records and prior state. The control forces
            // the original full fold after every output rather than patching.
            let mut control = state.clone();
            control.indexes.metric_context_index = None;
            let start = Instant::now();
            for _ in 0..32 {
                let end = control.executions.last().unwrap().output_bytes + MESSAGE.len();
                logs::apply_output(&control_store, &mut control, &id, MESSAGE, end, &mut |_| {});
                control.run_metrics = Some(control.compute_run_metrics());
            }
            let full_us = start.elapsed().as_micros();
            let start = Instant::now();
            for _ in 0..32 {
                let end = state.executions.last().unwrap().output_bytes + MESSAGE.len();
                logs::apply_output(&store, &mut state, &id, MESSAGE, end, &mut |_| {});
            }
            let live_us = start.elapsed().as_micros();
            assert!(state.indexes.metric_context_index.is_some());
            assert_eq!(state.run_metrics, control.run_metrics);
            let start = Instant::now();
            store.append_batch(&mut state, (0..128).map(|_| EventKind::Paused { paused: false }).collect()).unwrap();
            let write_us = start.elapsed().as_micros();
            if round > 0 { full.push(full_us); live.push(live_us); writes.push(write_us); }
        }
        for (name, mut samples) in [("full_apply_32", full), ("live_apply_32", live), ("events_128_with_checkpoint", writes)] {
            samples.sort_unstable();
            println!("history={size} {name} median_us={} p95_us={}", (samples[9] + samples[10]) / 2, samples[18]);
        }
    }
}
