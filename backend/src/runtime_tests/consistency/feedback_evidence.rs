//! A projected verdict can agree at every checkpoint while its independent
//! transcript disagrees. Keep both byte ranges valid to isolate that case.
use super::*;
use crate::process_control;

const ACCEPT: &str = "repair  \n<ACCEPT>";

fn replace_verdict(rt: &Runtime, id: &str, from: &str, to: &str) {
    assert_eq!(from.len(), to.len());
    let db = Connection::open(rt.root.join("events.sqlite")).unwrap();
    assert_eq!(
        db.execute(
            "UPDATE execution_logs SET text=replace(text,?3,?4)
             WHERE run_id=?1 AND execution_id=?2 AND instr(text,?3)>0",
            rusqlite::params![rt.state.run_id, id, from, to],
        )
        .unwrap(),
        1
    );
}

fn complete(rt: &mut Runtime, receipts: &mut BTreeSet<Uuid>, output: &str) -> Job {
    let job = dispatch(rt, receipts);
    rt.finish_test_turn(&job, output);
    assert!(receipts.insert(Uuid::parse_str(job.turn_id().unwrap()).unwrap()));
    job
}

#[test]
fn restart_cannot_turn_a_rejected_callback_into_an_acceptance() {
    let (_temp, _, mut rt) = setup(false, review_graph());
    rt.approve().unwrap();
    let mut receipts = BTreeSet::new();
    complete(&mut rt, &mut receipts, "built");
    let review = complete(&mut rt, &mut receipts, ACCEPT);
    replace_verdict(&rt, &review.execution.id, ACCEPT, VERDICT);
    let conflict = rt.apply_feedback("review", ACCEPT).unwrap_err();
    assert!(conflict.contains("verdict differs"));
    let root = rt.root.clone();
    drop(rt);
    let mut rt = Runtime::open(&root).unwrap();
    rt.recover_on_startup().unwrap();
    rt.pause(false).unwrap();
    let cursor = rt.state.event_cursor();
    assert_eq!(rt.drain_feedback().unwrap_err(), conflict);
    assert_eq!(rt.state.event_cursor(), cursor);
    assert_eq!(rt.state.mode.compile_view().feedback.pending.len(), 1);
    invariants::check(&rt, &receipts, 0);

    replace_verdict(&rt, &review.execution.id, VERDICT, ACCEPT);
    rt.drain_feedback().unwrap();
    assert!(rt.state.mode.compile_view().feedback.pending.is_empty());
    assert!(rt.state.mode.compile_view().feedback.counts.is_empty());
    assert_eq!(rt.state.nodes["owner"].status, "completed");
    invariants::check(&rt, &receipts, 0);
}

fn siblings(also_reviews: bool) -> (TempDir, Runtime, Job, Job, BTreeSet<Uuid>) {
    let mut graph = review_graph();
    graph.nodes.push(Node {
        id: "peer".into(),
        task: "peer".into(),
        isolated_workspace: None,
    });
    for node in &mut graph.nodes {
        node.isolated_workspace = Some(true);
    }
    graph.edges.push(Edge {
        from: "owner".into(),
        to: "peer".into(),
        feedback: false,
    });
    if also_reviews {
        graph.edges.push(Edge {
            from: "peer".into(),
            to: "owner".into(),
            feedback: true,
        });
    }
    let (temp, _, mut rt) = setup(true, graph);
    rt.approve().unwrap();
    let mut receipts = BTreeSet::new();
    complete(&mut rt, &mut receipts, "built");
    let mut jobs = rt.jobs().unwrap();
    assert_eq!(jobs.len(), 2);
    let review = jobs.remove(
        jobs.iter()
            .position(|j| j.execution.node == "review")
            .unwrap(),
    );
    rt.finish_test_turn(&review, VERDICT);
    receipts.insert(Uuid::parse_str(review.turn_id().unwrap()).unwrap());
    (temp, rt, review, jobs.pop().unwrap(), receipts)
}

#[test]
fn a_valid_callback_cannot_apply_a_batch_with_a_conflicting_peer_verdict() {
    let (_temp, mut rt, _, peer, mut receipts) = siblings(true);
    rt.finish_test_turn(&peer, ACCEPT);
    receipts.insert(Uuid::parse_str(peer.turn_id().unwrap()).unwrap());
    replace_verdict(&rt, &peer.execution.id, ACCEPT, VERDICT);
    let cursor = rt.state.event_cursor();
    assert!(rt.apply_feedback("review", VERDICT).is_err());
    assert_eq!(rt.state.event_cursor(), cursor);
    assert_eq!(rt.state.mode.compile_view().feedback.pending.len(), 2);
    assert!(rt.state.mode.compile_view().feedback.counts.is_empty());
    invariants::check(&rt, &receipts, 0);

    replace_verdict(&rt, &peer.execution.id, VERDICT, ACCEPT);
    rt.drain_feedback().unwrap();
    assert!(rt.state.mode.compile_view().feedback.pending.is_empty());
    assert_eq!(rt.state.mode.compile_view().feedback.counts["review->owner"], 1);
    assert_eq!(rt.state.nodes["owner"].instruction, "Feedback:\nrepair");
    invariants::check(&rt, &receipts, 0);
}

#[test]
fn pending_rejection_must_be_verified_before_signalling_a_live_peer() {
    let (_temp, mut rt, review, peer, receipts) = siblings(false);
    let owner = process_control::execution_owner(&rt.state.run_id, "peer", &peer.execution.id);
    let stopped =
        || process_control::with_owner(&owner, process_control::check_current_owner_stop).is_err();
    let cursor = rt.state.event_cursor();
    for invalid in [ACCEPT, "      \n<FEEDBACK>"] {
        replace_verdict(&rt, &review.execution.id, VERDICT, invalid);
        let result = rt.drain_feedback();
        assert!(!stopped(), "unverified verdict stopped the other worker");
        assert!(result.is_err());
        assert_eq!(rt.state.event_cursor(), cursor);
        invariants::check(&rt, &receipts, 0);
        replace_verdict(&rt, &review.execution.id, invalid, VERDICT);
    }
    rt.drain_feedback().unwrap();
    assert!(stopped());
    assert_eq!(rt.state.mode.compile_view().feedback.pending.len(), 1);
    rt.finish(&peer.execution, Err("stopped".into())).unwrap();
    rt.drain_feedback().unwrap();
    assert_eq!(rt.state.mode.compile_view().feedback.counts["review->owner"], 1);
    invariants::check(&rt, &receipts, 0);
}
