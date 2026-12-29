//! Exhaust the order-preserving shuffles of two short, dependent lanes.
//! Each trace owns a fresh project, journal and real Pi session files.
use super::*;
use Op::*;

mod feedback_evidence;
mod invariants;
mod publication;
mod sequences;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Op {
    Dispatch,
    Prepare,
    Receipt,
    Reply,
    Edit,
    Finish,
    Fail,
    LateSuccess,
    LateFailure,
    Feedback,
    Drain,
    Pause,
    Stop,
    Tick,
    Resume,
    Revision,
    Conflict,
    StartMerger,
    Repair,
    Resolve,
    Publication,
    LoseAck,
    LatePublicationFailure,
    RetryPublication,
    Retry,
    Restart,
}

const VERDICT: &str = "repair\n<FEEDBACK>";

fn stop(rt: &mut Runtime) {
    // Same atomic intent as a Run Stop; no real processes to signal.
    let mut events = Vec::new();
    if rt.state.pause_blocker(true).is_none() {
        events.push(EventKind::Paused { paused: true });
    }
    events.push(EventKind::StopRequested);
    let execution_ids: Vec<_> = rt
        .state
        .executions
        .iter()
        .chain(&rt.state.mode.compile_view().mergers)
        .filter(|e| e.status == "running")
        .map(|e| e.id.clone())
        .collect();
    if !execution_ids.is_empty() {
        events.push(EventKind::ExecutionStopRequested { execution_ids });
    }
    rt.emit_outputs(events).unwrap();
}

fn dispatch(rt: &mut Runtime, receipts: &BTreeSet<Uuid>) -> Job {
    let mut jobs = rt.jobs().unwrap();
    assert_eq!(jobs.len(), 1);
    let job = jobs.pop().unwrap();
    if let Some(id) = job.turn_id() {
        assert!(
            !receipts.contains(&Uuid::parse_str(id).unwrap()),
            "sent consumed turn {id}"
        );
    }
    job
}

fn run(graph: Graph, trace: &[Op]) -> Snapshot {
    let (_temp, source, mut rt) = setup(trace.contains(&Publication), graph);
    rt.approve().unwrap();
    let mut jobs: Vec<Job> = Vec::new();
    let mut receipts = BTreeSet::new();
    let mut stopped = false;
    let mut publication = publication::Probe::default();
    invariants::check(&rt, &receipts, 0);
    for (step, &op) in trace.iter().enumerate() {
        eprintln!("Compile trace: {:?}", &trace[..=step]);
        let job = || jobs.last().expect("dispatch before worker operation");
        let cursor = rt.state.event_cursor();
        let first_cut = rt.state.events.len();
        match op {
            Dispatch => jobs.push(dispatch(&mut rt, &receipts)),
            Retry => {
                let original = job();
                let id = Uuid::parse_str(original.turn_id().unwrap()).unwrap();
                let next = dispatch(&mut rt, &receipts);
                if receipts.contains(&id) {
                    assert!(
                        next.is_continuation() && next.task.is_empty() && next.turn_id().is_none()
                    );
                } else {
                    assert_eq!(next.turn_id(), original.turn_id());
                    assert_eq!(next.task, original.task);
                }
                jobs.push(next);
            }
            Prepare => {
                assert!(job().in_source());
                rt.emit(EventKind::Prepared {
                    execution_id: job().execution.id.clone(),
                    head: String::new(),
                })
                .unwrap();
            }
            Receipt | Reply => {
                if op == Receipt {
                    record_session(&rt, &job().execution);
                } else {
                    // A timestamped, editable Pi turn, before worker settlement.
                    append_pi_turn(&rt, job(), "partial");
                }
                assert!(receipts.insert(Uuid::parse_str(job().turn_id().unwrap()).unwrap()));
            }
            Edit => {
                let e = &job().execution;
                rt.edit_node_message(&e.node, &e.id, &job().task, "replace the opening", None)
                    .unwrap();
                assert!(rt.state.superseded_execution_ids.contains(&e.id));
            }
            Finish => {
                let answer = if job().feedback_source {
                    VERDICT
                } else {
                    "done"
                };
                rt.finish_test_turn(job(), answer);
                if let Some(id) = job().turn_id() {
                    assert!(receipts.insert(Uuid::parse_str(id).unwrap()));
                }
            }
            Fail => {
                rt.finish(&job().execution, Err("worker lost".into()))
                    .unwrap();
            }
            LateSuccess | LateFailure => {
                let old = &jobs[0].execution;
                let nodes = serde_json::to_value(&rt.state.nodes).unwrap();
                let result = if op == LateSuccess {
                    Ok((String::new(), "obsolete".into()))
                } else {
                    Err(ExecutionFailure::new(
                        FailureKind::WorkspaceConflict,
                        "stale conflict",
                    ))
                };
                let draining = rt.state.executions[0].status == "running";
                assert!(rt.finish(old, result).unwrap().is_none());
                if draining {
                    assert_ne!(rt.state.executions[0].status, "running");
                } else {
                    assert_eq!(rt.state.event_cursor(), cursor);
                }
                assert_eq!(serde_json::to_value(&rt.state.nodes).unwrap(), nodes);
            }
            Feedback | Drain => {
                let held = rt.state.paused || stopped;
                if op == Feedback {
                    rt.apply_feedback("review", VERDICT).unwrap();
                } else {
                    rt.drain_feedback().unwrap();
                }
                if held {
                    assert_eq!(rt.state.event_cursor(), cursor);
                } else {
                    assert!(rt.state.mode.compile_view().feedback.pending.is_empty());
                }
            }
            Pause => {
                rt.pause(true).unwrap();
                assert!(rt.state.paused);
            }
            Stop => {
                stop(&mut rt);
                stopped = true;
            }
            Tick => {
                assert!(stopped || rt.state.paused);
                assert!(rt.jobs().unwrap().is_empty());
            }
            Resume => {
                rt.pause(false).unwrap();
                assert!(!rt.state.paused);
                stopped = false;
            }
            Revision => {
                let mut revised = rt.state.mode.compile_view().graph.clone();
                revised.nodes[0].task = "new generation".into();
                rt.revise_graph(
                    revised,
                    PlanningSummary {
                        planning_id: "revision".into(),
                        ..Default::default()
                    },
                )
                .unwrap();
                assert!(rt
                    .state
                    .superseded_execution_ids
                    .contains(&jobs[0].execution.id));
            }
            Conflict => {
                // Materialize the pinned checkout, but fail composition before
                // Prepared: a Merger cannot own a post-preparation failure.
                let result = perform_with_merger(
                    job(),
                    &rt.root,
                    |_| {},
                    |_| {
                        Err(ExecutionFailure::new(
                            FailureKind::WorkspaceConflict,
                            "conflicting inputs",
                        ))
                    },
                    |_| panic!("unexpected inline merger"),
                );
                assert_eq!(
                    result.as_ref().unwrap_err().kind(),
                    FailureKind::WorkspaceConflict
                );
                rt.finish(&job().execution, result).unwrap();
            }
            StartMerger => {
                let id = Uuid::new_v4().to_string();
                rt.emit(EventKind::MergerStarted {
                    execution: Execution {
                        merger_target: Some(crate::model::MergerTarget::Node("task".into())),
                        node: "merge:task".into(),
                        session_id: id.clone(),
                        id,
                        ..job().execution.clone()
                    },
                })
                .unwrap();
            }
            Repair => {
                let merger = &rt.state.mode.compile_view().mergers[0];
                let active = merger.status == "running";
                let id = merger.id.clone();
                let result = rt.finish_merger(&id, Ok("repaired".into()));
                if active {
                    result.unwrap();
                    assert_eq!(
                        rt.state.nodes["task"].status,
                        if stopped { "blocked" } else { "dirty" }
                    );
                } else {
                    assert!(result.is_err());
                    assert_eq!(rt.state.event_cursor(), cursor);
                }
            }
            Resolve => {
                let blocked = rt.state.nodes["task"].status == crate::model::NodePhase::Blocked;
                let active = rt.state.mode.compile_view().mergers.iter().any(|m| m.status == "running");
                if blocked && !active {
                    rt.resolved("task").unwrap();
                    assert_eq!(rt.state.nodes["task"].status, "dirty");
                    assert_eq!(rt.state.executions[0].status, "resolved");
                } else {
                    assert!(rt.resolved("task").is_err());
                    assert_eq!(rt.state.event_cursor(), cursor);
                }
            }
            Publication | LoseAck | LatePublicationFailure | RetryPublication => {
                publication.step(op, &mut rt, &source);
            }
            Restart => {
                let root = rt.root.clone();
                drop(rt);
                rt = Runtime::open(&root).unwrap();
                assert_eq!(rt.state.event_cursor(), cursor, "replay cannot perform recovery");
                assert_eq!(rt.store.load(&rt.state.run_id).unwrap().event_cursor(), cursor);
                rt.recover_on_startup().unwrap();
            }
        }
        assert_eq!(
            rt.state.stop_requested, stopped,
            "only explicit Resume may lift Stop"
        );
        if stopped {
            assert!(!rt.state.events.iter().any(|event| event.sequence > cursor
                && matches!(
                    event.kind,
                    EventKind::Started { .. } | EventKind::Feedback { .. }
                )));
        }
        publication.check(&rt, &source);
        invariants::check(&rt, &receipts, first_cut);
    }
    rt.into_snapshot()
}
