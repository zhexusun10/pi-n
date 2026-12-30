use super::*;

fn review_graph() -> Graph {
    let mut plan = planned(
        &["owner", "review"],
        &["owner", "review"],
        &[("owner", "review")],
    );
    plan.edges.push(Edge {
        from: "review".into(),
        to: "owner".into(),
        feedback: true,
    });
    plan
}

fn remove_reviewer(plan: &mut Graph) {
    plan.nodes.retain(|node| node.id != "review");
    plan.edges
        .retain(|edge| edge.from != "review" && edge.to != "review");
}

fn next_private(rt: &mut Runtime, name: &str) -> Job {
    let mut jobs = rt.jobs().unwrap();
    assert_eq!(jobs.len(), 1);
    let job = jobs.remove(0);
    assert_eq!(job.execution.node, name);
    assert!(!job.in_source());
    job
}

fn prepare_next(rt: &mut Runtime, name: &str) -> Job {
    let mut job = next_private(rt, name);
    prepare_private(rt, &mut job);
    job
}

fn complete_owner(rt: &mut Runtime) {
    let owner = prepare_next(rt, "owner");
    record_session(rt, &owner.execution);
    finish_private(rt, &owner, "owner.txt", "");
}

fn complete_review(rt: &mut Runtime) {
    complete_owner(rt);
    let review = prepare_next(rt, "review");
    record_session(rt, &review.execution);
    finish_private(rt, &review, "review.txt", "<ACCEPT>");
    complete_initial_delivery(rt);
}

fn complete_initial_delivery(rt: &mut Runtime) {
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(rt);
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.phase, "completed");
}

fn reopen(rt: Runtime) -> Runtime {
    let root = rt.root.clone();
    drop(rt);
    let mut rt = Runtime::open(&root).unwrap();
    rt.recover_on_startup().unwrap();
    if rt.state.paused {
        rt.resume_scheduling().unwrap();
    }
    rt
}

#[test]
fn dag_delivered_private_followup_after_reopening_graph_uses_fresh_source() {
    let plan = planned(&["owner"], &["owner"], &[]);
    let (_tmp, source, mut rt) = adaptive(false, plan, true, 2);
    complete_owner(&mut rt);
    complete_initial_delivery(&mut rt);
    rt.cleanup_worktrees().unwrap();
    rt.reclaim_shadow(&source).unwrap();
    assert!(workspace::shadow_repo_if_exists(&source).unwrap().is_none());

    let mut rt = reopen(rt);
    let original = rt.state.latest_attempt("owner").unwrap().id.clone();
    // This is a graph turn, not a standalone question: another branch is active.
    let revised = planned(&["owner", "peer"], &["owner"], &[]);
    rt.revise_graph(revised, PlanningSummary::default()).unwrap();
    let peer = rt.jobs().unwrap().remove(0);
    assert_eq!(peer.execution.node, "peer");
    // An in-graph history cut still needs its original input.
    let missing = workspace::check_shadow_base(&source, rt.latest_source_head()).unwrap_err();
    assert_eq!(
        rt.edit_node_message("owner", &original, "owner", "rewind", None).unwrap_err(),
        missing
    );
    rt.intervene("owner", "continue the delivered work").unwrap();
    assert!(rt.jobs().unwrap().is_empty(), "wait for the shared writer");
    fs::write(source.join("peer.txt"), "new source").unwrap();
    finish_shared(&mut rt, &peer, "");

    let next = prepare_next(&mut rt, "owner");
    assert!(!rt.state.is_standalone(&next.execution));
    assert_eq!(next.task, "continue the delivered work");
    assert_eq!(next.fork_source().unwrap().id, original);
    let path = Path::new(&next.execution.worktree);
    assert!(path.join("owner.txt").exists());
    assert_eq!(fs::read_to_string(path.join("peer.txt")).unwrap(), "new source");
    finish_private(&mut rt, &next, "followup.txt", "");
    complete_initial_delivery(&mut rt);
    assert!(source.join("followup.txt").exists());
}

#[test]
fn dag_private_followup_cannot_rebaseline_an_undelivered_result() {
    let plan = planned(&["owner"], &["owner"], &[]);
    let (_tmp, source, mut rt) = adaptive(false, plan, true, 1);
    complete_owner(&mut rt);
    let cursor = rt.state.event_cursor();
    workspace::remove_shadow_repo(&source).unwrap();
    assert!(rt.intervene("owner", "keep the private work").is_err());
    assert_eq!(rt.state.event_cursor(), cursor);
    assert_eq!(rt.state.nodes["owner"].status, "completed");
    assert!(!source.join("owner.txt").exists());
}

#[test]
fn dag_keeps_unpublished_result_on_followup_after_peer_edits() {
    check_private_followup(|_| {});
    check_private_followup(|plan| { plan.nodes.remove(1); });
}

fn check_private_followup(revise: impl FnOnce(&mut Graph)) {
    let mut plan = planned(&["a", "b", "c", "d"], &["a", "b", "c", "d"], &[]);
    let (_tmp, source, mut rt) = adaptive(false, plan.clone(), true, 4);
    let mut jobs = rt.jobs().unwrap();
    assert_eq!(jobs.len(), 4);
    let mut a = jobs.remove(0);
    assert_eq!(a.execution.node, "a");
    prepare_private(&mut rt, &mut a);
    finish_private(&mut rt, &a, "original_work.txt", "");
    for j in &jobs {
        rt.finish(&j.execution, Err("transient".into())).unwrap();
    }
    // Defer publication explicitly: normal DAG settlement can publish a
    // successful terminal even when unrelated workers failed.
    assert!(rt.jobs_with_publication(false).unwrap().is_empty());
    assert!(rt.state.mode.compile_view().publication.is_none());
    assert!(!source.join("original_work.txt").exists());
    rt.pause(true).unwrap();
    revise(&mut plan);
    if plan != rt.state.mode.compile_view().graph {
        rt.revise_graph(plan, PlanningSummary::default()).unwrap();
    }
    assert!(rt.state.is_compile());
    assert_eq!(rt.state.nodes["a"].status, "completed");
    rt.intervene("a", "please build on the previous result")
        .unwrap();
    rt.pause(false).unwrap();
    let mut next = rt.jobs().unwrap();
    let mut a = next.remove(next.iter().position(|j| j.execution.node == "a").unwrap());
    prepare_private(&mut rt, &mut a);
    assert!(Path::new(&a.execution.worktree)
        .join("original_work.txt")
        .exists());
    finish_private(&mut rt, &a, "additional_work.txt", "");
    for j in &next {
        rt.finish(&j.execution, Err("transient".into())).unwrap();
    }
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(&mut rt);
    assert!(
        source.join("original_work.txt").exists() && source.join("additional_work.txt").exists()
    );
}

#[test]
fn disk_backfill_includes_revised_shared_nodes() {
    let mut plan = planned(&["shared"], &[], &[]);
    let (_tmp, _src, mut rt) = adaptive(false, plan.clone(), true, 1);
    let j = rt.jobs().unwrap().remove(0);
    finish_shared(&mut rt, &j, "");
    rt.jobs().unwrap();
    plan.nodes[0].task = "revised".into();
    plan.nodes.insert(
        0,
        Node {
            id: "p".into(),
            task: "private".into(),
            isolated_workspace: Some(true),
        },
    );
    rt.revise_graph(plan, PlanningSummary::default()).unwrap();
    assert_eq!(rt.state.nodes["shared"].status, "dirty");
    workspace::TEST_DISK_SPACE.set(Some((Uuid::new_v4().as_u128() as u64, 0)));
    let next = rt.jobs().unwrap();
    workspace::TEST_DISK_SPACE.set(None);
    assert!(
        next.iter().any(|j| j.execution.node == "shared"),
        "phase = {}, status = {}",
        rt.state.phase,
        rt.state.nodes["shared"].status
    );
}

#[test]
fn standalone_child_question_and_retry_ignore_failed_parent_question() {
    let (_temp, source, mut rt) = adaptive(false, review_graph(), true, 2);
    complete_review(&mut rt);

    rt.intervene("owner", "Explain implementation").unwrap();
    let owner = prepare_next(&mut rt, "owner");
    rt.intervene("review", "Explain verdict").unwrap();
    let child = prepare_next(&mut rt, "review");
    assert!(!child.feedback_source && child.parent_heads.is_empty());
    rt.finish(&owner.execution, Err("provider failure".into()))
        .unwrap();
    rt.finish(&child.execution, Err("transient".into()))
        .unwrap();
    assert!(rt.jobs().unwrap().is_empty());
    let mut rt = reopen(rt);
    assert!(rt.state.resumable_nodes().contains("review"));
    rt.resume_node("review").unwrap();
    // Until delivery settles, the topology button must pause the scheduled
    // retry, not offer to resume the other failed branch as well.
    let check_scheduling = |rt: &Runtime| {
        let view = crate::snapshot_view::snapshot_metadata(&rt.state).unwrap();
        assert_eq!(view["canResume"], false);
        assert_eq!(view["nodes"]["owner"]["canResume"], true);
    };
    check_scheduling(&rt);
    let child = prepare_next(&mut rt, "review");
    assert!(!child.feedback_source && child.parent_heads.is_empty());
    finish_private(&mut rt, &child, "answer.txt", "ordinary answer");
    check_scheduling(&rt);
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(&mut rt);
    assert!(source.join("answer.txt").exists());
    assert_eq!(rt.state.nodes["owner"].status, "failed");
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.phase, "needs_attention");
    assert!(rt.state.can_resume());
    rt.intervene("review", "One more question").unwrap();
    let next = prepare_next(&mut rt, "review");
    assert!(!next.feedback_source && next.parent_heads.is_empty());
}

#[test]
fn private_retry_during_writeback_checks_pinned_paths_and_keeps_receipt() {
    let plan = planned(&["a", "b", "reader"], &["a", "b"], &[("a", "reader")]);
    let (_temp, source, mut rt) = adaptive(false, plan, true, 2);
    let mut roots = rt.jobs().unwrap();
    for job in &mut roots {
        prepare_private(&mut rt, job);
    }
    finish_private(&mut rt, &roots[0], "a.txt", "");
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.phase, "publishing");
    let pinned = rt.state.mode.compile_view().publication.as_ref().unwrap().heads.clone();
    rt.finish(&roots[1].execution, Err("transient".into()))
        .unwrap();

    for phase in ["publishing", "merging"] {
        let mut snapshot = rt.state.clone();
        snapshot.phase = phase.into();
        assert!(snapshot.can_resume_node("b"));
        assert!(!snapshot.can_resume());
        for path in [Path::new(&roots[0].execution.worktree), &source] {
            snapshot.executions[1].worktree = path.to_string_lossy().into_owned();
            assert!(!snapshot.can_resume_node("b"));
        }
    }
    rt.resume_node("b").unwrap();
    let retry = prepare_next(&mut rt, "b");
    assert_eq!(retry.execution.worktree, roots[1].execution.worktree);
    finish_private(&mut rt, &retry, "b.txt", "");
    assert_eq!(rt.state.mode.compile_view().publication.as_ref().unwrap().heads, pinned);
    deliver_batch(&mut rt);
    assert!(source.join("a.txt").exists() && !source.join("b.txt").exists());
}

#[test]
fn standalone_retry_unblocks_new_graph_work_without_restarting_completed_children() {
    let plan = planned(&["owner", "old"], &[], &[("owner", "old")]);
    let (_temp, _source, mut rt) = adaptive(false, plan, true, 2);
    for name in ["owner", "old"] {
        let job = rt.jobs().unwrap().remove(0);
        assert_eq!(job.execution.node, name);
        finish_shared(&mut rt, &job, "");
    }
    assert!(rt.jobs().unwrap().is_empty());
    rt.intervene("owner", "Explain this").unwrap();
    let question = rt.jobs().unwrap().remove(0);
    rt.finish(&question.execution, Err("transient".into()))
        .unwrap();
    assert!(rt.jobs().unwrap().is_empty());

    let revised = planned(
        &["owner", "old", "new", "indirect", "end"],
        &[],
        &[("owner", "old"), ("owner", "new"), ("old", "indirect"), ("indirect", "end")],
    );
    rt.revise_graph(revised, PlanningSummary::default())
        .unwrap();
    assert!(rt.jobs().unwrap().is_empty());
    for state in [&rt.state, &rt.store.load(&rt.state.run_id).unwrap()] {
        assert_eq!(state.nodes["old"].status, "completed");
        for name in ["new", "indirect", "end"] {
            assert!(state.nodes[name].dependency_blocked(), "{name}: {}", state.nodes[name].status);
        }
    }
    rt.resume_node("owner").unwrap();
    let retry = rt.jobs().unwrap().remove(0);
    assert!(rt.state.is_standalone(&retry.execution));
    finish_shared(&mut rt, &retry, "");
    let jobs = rt.jobs().unwrap();
    assert_eq!(jobs.iter().map(|job| job.execution.node.as_str()).collect::<Vec<_>>(), ["new", "indirect"]);
    for job in jobs {
        finish_shared(&mut rt, &job, "");
    }
    let jobs = rt.jobs().unwrap();
    assert_eq!(jobs.len(), 1);
    assert_eq!(jobs[0].execution.node, "end");
    finish_shared(&mut rt, &jobs[0], "");
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.phase, "completed");
}

#[test]
fn standalone_failed_question_cannot_mask_a_revised_graph() {
    let mut plan = planned(&["other", "owner", "review"], &[], &[("owner", "review")]);
    plan.edges.push(Edge {
        from: "review".into(),
        to: "owner".into(),
        feedback: true,
    });
    let (_temp, _source, mut rt) = adaptive(false, plan.clone(), true, 2);
    for root in rt.jobs().unwrap() {
        finish_shared(&mut rt, &root, "");
    }
    let review = rt.jobs().unwrap().remove(0);
    finish_shared(&mut rt, &review, "<ACCEPT>");
    assert!(rt.jobs().unwrap().is_empty());

    rt.intervene("other", "Explain this").unwrap();
    let question = rt.jobs().unwrap().remove(0);
    rt.finish(&question.execution, Err("transient".into()))
        .unwrap();
    assert!(rt.jobs().unwrap().is_empty());
    plan.nodes.push(Node {
        id: "consumer".into(),
        task: "use reviewed files".into(),
        isolated_workspace: Some(false),
    });
    plan.edges.push(Edge {
        from: "review".into(),
        to: "consumer".into(),
        feedback: false,
    });
    rt.revise_graph(plan, PlanningSummary::default()).unwrap();
    let consumer = rt.jobs().unwrap().remove(0);
    assert_eq!(consumer.execution.node, "consumer");
    rt.intervene("other", "Try again").unwrap();
    let retry = rt.jobs().unwrap().remove(0);
    assert!(rt.state.is_standalone(&retry.execution));
    assert!(rt.intervene("review", "review again").is_err());
    assert_eq!(rt.state.phase, "running");
    finish_shared(&mut rt, &consumer, "");
    rt.intervene("review", "review again").unwrap();
    let review = rt.jobs().unwrap().remove(0);
    assert!(review.feedback_source);
}

// A local print-mode worker persists exactly the messages it receives and
// reports. In particular, only the runtime can create a fork before launch.
pub(super) fn run_turn(rt: &mut Runtime, job: &mut Job, file: &str, answer: &str) -> PathBuf {
    let script = rt.root.join("review.cjs");
    fs::write(&script, r#"
const fs = require("node:fs");
const path = require("node:path");
const arg = key => process.argv[process.argv.indexOf(key) + 1];
const id = arg("--session-id");
const session = path.join(arg("--session-dir"), "pi_n_" + id + ".jsonl");
const [file, answer, mode] = process.argv.slice(2);
if (mode === "new") {
    const header = {type:"session", version:3, piNFormat:1, piNRunId:process.env.PI_N_ACTIVE_RUN_ID,
                    id, cwd:process.cwd(), timestamp:new Date().toISOString()};
    fs.writeFileSync(session, JSON.stringify(header) + "\n", {flag:"wx"});
}
const [header, ...history] = fs.readFileSync(session, "utf8").trimEnd().split("\n").map(JSON.parse);
if (header.id !== id || header.cwd !== process.cwd()) throw Error("wrong writer");
let parentId = history.at(-1)?.id ?? null;
const prompt = fs.readFileSync(0, "utf8");
for (const [role, text] of [["user", prompt], ["assistant", answer]]) {
    const message = {role, content:[{type:"text", text}], timestamp:Date.now()};
    const row = {type:"message", id:process.env.PI_N_NODE_EXECUTION_ID + role, parentId,
                 timestamp:new Date().toISOString(), message};
    fs.appendFileSync(session, JSON.stringify(row) + "\n");
    parentId = row.id;
    console.log(JSON.stringify({type:"message_end", message}));
}
fs.writeFileSync(file, prompt);
"#).unwrap();
    assert_admitted_source(rt, job);
    job.config.pi_command = crate::native::trusted_node().unwrap().to_string_lossy().into_owned();
    let new = job.session_origin().is_none() && job.fork_source().is_none();
    job.config.pi_args = vec![
        script.to_string_lossy().into_owned(),
        file.into(),
        answer.into(),
        if new { "new" } else { "resume" }.into(),
    ];
    let e = &job.execution;
    let root = rt.root.clone();
    let mut output = String::new();
    let result = perform(
        job,
        &root,
        |text| output.push_str(&text),
        |head| rt.emit(EventKind::Prepared { execution_id: e.id.clone(), head }),
    );
    assert_eq!(result.as_ref().unwrap().1, answer, "{output}");
    let dir = rt.node_session_directory(e).unwrap();
    assert_eq!(dir, rt.root.join("sessions").join(job.session_origin().unwrap_or(&e.id)));
    crate::session_branch::validate_session(&dir, &e.session_id, Path::new(&e.worktree)).unwrap();
    assert_eq!(fs::read_to_string(Path::new(&e.worktree).join(file)).unwrap(), job.task);
    rt.emit(EventKind::Output { execution_id: e.id.clone(), text: output }).unwrap();
    rt.finish(e, result).unwrap();
    assert_eq!(rt.state.nodes[&e.node].status, "completed");
    dir.join(format!("pi_n_{}.jsonl", e.session_id))
}

pub(super) fn block_before_prepared(rt: &mut Runtime, job: &mut Job) -> crate::runtime::NodeResult {
    assert_admitted_source(rt, job);
    let result = perform_with_merger(
        job,
        &rt.root,
        |_| panic!("blocked before launch"),
        |_| Err(ExecutionFailure::new(FailureKind::WorkspaceConflict, "Workspace composition blocked")),
        |_| Err("unexpected merger".into()),
    );
    assert_eq!(result.as_ref().unwrap_err().kind(), FailureKind::WorkspaceConflict);
    result
}

pub(super) fn assert_review_fork(job: &Job, original: &Job) {
    assert!(job.session_origin().is_none());
    assert_ne!(job.execution.worktree, original.execution.worktree);
    assert_ne!(job.execution.session_id, original.execution.session_id);
    let origin = job.fork_source().unwrap();
    assert_eq!(origin.node, "review");
    assert_eq!(origin.id, original.execution.id);
    assert_eq!(origin.session_id, original.execution.session_id);
    assert_eq!(origin.worktree, original.execution.worktree);
}

pub(super) fn assert_inherited(file: &Path, parent: &Path, prior: &str) {
    assert_eq!(fs::read_to_string(parent).unwrap(), prior);
    let fork = fs::read_to_string(file).unwrap();
    let (header, body) = fork.split_once('\n').unwrap();
    let header: serde_json::Value = serde_json::from_str(header).unwrap();
    assert_eq!(header["parentSession"], serde_json::json!(crate::native::host_path(parent)));
    let inherited = prior.split_once('\n').unwrap().1;
    assert_eq!(header["piNInheritedEntries"], inherited.lines().count());
    let suffix = body.strip_prefix(inherited).unwrap();
    assert_eq!(suffix.lines().count(), 2);
    let leaf: serde_json::Value = serde_json::from_str(inherited.lines().last().unwrap()).unwrap();
    let user: serde_json::Value = serde_json::from_str(suffix.lines().next().unwrap()).unwrap();
    assert_eq!(user["parentId"], leaf["id"]);
    assert_eq!(user["message"]["role"], "user");
}

#[test]
fn standalone_manual_resolution_does_not_reopen_the_review_or_its_children() {
    let mut graph = review_graph();
    graph.nodes.push(Node {
        id: "child".into(),
        task: "consume review".into(),
        isolated_workspace: Some(true),
    });
    graph.edges.push(Edge {
        from: "review".into(),
        to: "child".into(),
        feedback: false,
    });
    check_manual_resolution(graph, true);
}

#[test]
fn standalone_manual_resolution_reuses_the_live_review_writer() {
    check_manual_resolution(review_graph(), false);
}

fn check_manual_resolution(graph: Graph, handoff: bool) {
    let (_temp, source, mut rt) = adaptive(false, graph, true, 2);
    let mut owner = next_private(&mut rt, "owner");
    run_turn(&mut rt, &mut owner, "owner.txt", "done");
    let mut review = next_private(&mut rt, "review");
    assert!(review.feedback_source);
    let file = run_turn(&mut rt, &mut review, "review.txt", "<ACCEPT>");
    let prior = fs::read_to_string(&file).unwrap();
    let occupant = if handoff {
        let mut child = next_private(&mut rt, "child");
        assert_eq!(child.execution.worktree, review.execution.worktree);
        run_turn(&mut rt, &mut child, "child.txt", "done");
        child.execution.id
    } else {
        review.execution.id.clone()
    };
    complete_initial_delivery(&mut rt);
    let slot = rt.state.workspace_owner(&review.execution).unwrap();
    assert_eq!(slot.id, occupant);
    assert!(Path::new(&slot.worktree).is_dir());

    rt.intervene("review", "Explain this decision").unwrap();
    let mut question = next_private(&mut rt, "review");
    assert!(!question.feedback_source && rt.state.is_standalone(&question.execution));
    let in_place = |job: &Job| {
        assert_eq!(job.session_origin(), Some(review.execution.id.as_str()));
        assert_eq!(job.execution.session_id, review.execution.session_id);
        assert_eq!(job.execution.worktree, review.execution.worktree);
        assert!(job.fork_source().is_none());
    };
    if handoff {
        assert_review_fork(&question, &review);
    } else {
        in_place(&question);
    }
    // Only the checkout exists for an unprepared fork. In place, an
    // existing session does not prove the latest question was delivered.
    let result = block_before_prepared(&mut rt, &mut question);
    assert_eq!(rt.node_session_missing(&question.execution), handoff);
    assert_eq!(fs::read_to_string(&file).unwrap(), prior);
    let path = Path::new(&question.execution.worktree);
    fs::write(path.join("resolution.txt"), "manual").unwrap();
    workspace::snapshot_node_for_run(path, &source, "review", Some(&rt.state.run_id)).unwrap();
    rt.finish(&question.execution, result).unwrap();
    assert!(rt.jobs().unwrap().is_empty());
    if handoff {
        // A planned fork with no child file isn't a blank first launch.
        let count = rt.state.events.len();
        assert!(rt.edit_node_message("review", &question.execution.id, &question.task, "unsafe", None).is_err());
        assert_eq!(rt.state.events.len(), count);
        assert_eq!(fs::read_to_string(&file).unwrap(), prior);
    }
    rt.resolved("review").unwrap();
    let mut rt = reopen(rt);
    if handoff {
        assert_eq!(rt.state.nodes["child"].status, "completed");
    }
    let mut retry = next_private(&mut rt, "review");
    assert!(!retry.feedback_source && rt.state.is_standalone(&retry.execution));
    assert_eq!(retry.task, "Explain this decision");
    assert_eq!(retry.execution.worktree, question.execution.worktree);
    assert!(!retry.recovers_initial() && !retry.is_continuation());
    if handoff {
        assert_review_fork(&retry, &review);
        assert_ne!(retry.execution.session_id, question.execution.session_id);
    } else {
        in_place(&retry);
    }
    let writer = run_turn(&mut rt, &mut retry, "answer.txt", "plain answer");
    if handoff {
        assert_inherited(&writer, &file, &prior);
        assert_eq!(rt.state.workspace_owner(&review.execution).unwrap().id, occupant);
    } else {
        assert_eq!(writer, file);
        assert!(fs::read_to_string(writer).unwrap().starts_with(&prior));
    }
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(&mut rt);
    assert_eq!(fs::read_to_string(source.join("answer.txt")).unwrap(), retry.task);
    assert_eq!(fs::read_to_string(source.join("resolution.txt")).unwrap(), "manual");
    assert!(rt.jobs().unwrap().is_empty());
    assert!(rt.state.mode.compile_view().feedback.pending.is_empty());
    assert_eq!(rt.state.phase, "completed");
}

#[test]
fn standalone_merger_recovery_keeps_the_reviewers_turn_intent() {
    let (_temp, _source, mut rt) = adaptive(false, review_graph(), true, 2);
    complete_review(&mut rt);

    rt.intervene("review", "Explain this decision").unwrap();
    let question = rt.jobs().unwrap().remove(0);
    rt.finish(
        &question.execution,
        Err(ExecutionFailure::new(FailureKind::WorkspaceConflict, "Workspace composition blocked")),
    )
    .unwrap();
    let merger = Execution {
        merger_target: Some(crate::model::MergerTarget::Node("review".into())),
        id: Uuid::new_v4().to_string(),
        node: "merge:review".into(),
        ..question.execution.clone()
    };
    rt.emit(EventKind::MergerStarted {
        execution: merger.clone(),
    })
    .unwrap();
    rt.emit(EventKind::MergerFinished {
        execution_id: merger.id,
        head: question.execution.before.clone(),
        output_bytes: 0,
        metrics: None,
    })
    .unwrap();
    let retry = rt.jobs().unwrap().remove(0);
    assert!(!retry.feedback_source && rt.state.is_standalone(&retry.execution));
}

#[test]
fn revised_reviewer_does_not_inherit_a_cancelled_standalone_retry() {
    let mut plan = review_graph();
    let (_temp, _source, mut rt) = adaptive(false, plan.clone(), true, 2);
    complete_review(&mut rt);

    rt.intervene("review", "Please explain").unwrap();
    let question = prepare_next(&mut rt, "review");
    rt.finish(&question.execution, Err("provider failure".into()))
        .unwrap();
    assert!(rt.jobs().unwrap().is_empty());
    rt.resume_node("review").unwrap();
    plan.nodes[1].task = "recheck implementation".into();
    rt.revise_graph(plan, PlanningSummary::default()).unwrap();
    let review = prepare_next(&mut rt, "review");
    assert!(review.feedback_source);
    let replay = rt.store.load(&rt.state.run_id).unwrap();
    assert!(replay.is_standalone(&question.execution));
    assert!(!replay.is_standalone(&review.execution));
    let checkpoint: Snapshot =
        serde_json::from_value(crate::snapshot_view::checkpoint_projection(&replay)).unwrap();
    assert_eq!(
        checkpoint.mode.compile_view().standalone_execution_ids,
        replay.mode.compile_view().standalone_execution_ids
    );
    finish_private(&mut rt, &review, "new.txt", "fix it\n<FEEDBACK>");
    assert_eq!(rt.state.mode.compile_view().feedback.pending.len(), 1);
    let repair = prepare_next(&mut rt, "owner");
    assert_eq!(repair.task, "Feedback:\nfix it");
}

#[test]
fn withdrawing_review_restores_join_after_unchanged_followup_on_other_parent() {
    // The single slot lets the question finish before the proposed repair starts.
    let mut plan = private_graph(
        &["other", "owner", "join", "review"],
        &[("other", "join"), ("owner", "join"), ("owner", "review")],
    );
    plan.edges.push(Edge { from: "review".into(), to: "owner".into(), feedback: true });
    let (_temp, _source, mut rt) = adaptive(false, plan.clone(), true, 1);
    for name in ["other", "owner", "join", "review"] {
        let job = prepare_next(&mut rt, name);
        let answer = if name == "review" { "obsolete\n<FEEDBACK>" } else { "done" };
        finish_private(&mut rt, &job, &format!("{name}.txt"), answer);
    }
    rt.drain_feedback().unwrap();
    let original = rt.state.nodes["other"].head.clone().unwrap();
    rt.intervene("other", "explain the result").unwrap();
    let question = prepare_next(&mut rt, "other");
    rt.finish(&question.execution, Ok((original, "unchanged".into()))).unwrap();
    assert_eq!(rt.state.nodes["join"].status, "dirty");

    remove_reviewer(&mut plan);
    rt.revise_graph(plan, PlanningSummary::default()).unwrap();
    let mut rt = reopen(rt);
    assert_eq!(rt.state.nodes["join"].status, "completed");
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(&mut rt);
}

#[test]
fn withdrawn_review_keeps_queued_questions_without_rechecking_unchanged_results() {
    let mut plan = private_graph(
        &["owner", "middle", "leaf", "review"],
        &[("owner", "middle"), ("middle", "leaf"), ("leaf", "review")],
    );
    plan.edges.push(Edge { from: "review".into(), to: "owner".into(), feedback: true });
    let (_temp, _source, mut rt) = adaptive(false, plan.clone(), true, 1);
    for name in ["owner", "middle", "leaf", "review"] {
        let job = prepare_next(&mut rt, name);
        let answer = if name == "review" { "obsolete\n<FEEDBACK>" } else { "done" };
        finish_private(&mut rt, &job, &format!("{name}.txt"), answer);
    }
    rt.drain_feedback().unwrap();
    let questions = [("owner", "explain the design"), ("middle", "describe the interface")];
    for (name, text) in questions {
        rt.intervene(name, text).unwrap();
    }
    remove_reviewer(&mut plan);
    let preview = rt.planner_node_statuses(&plan);
    assert_eq!(preview["owner"], "waiting");
    assert_eq!(preview["middle"], "waiting");
    assert_eq!(preview["leaf"], "awaiting_integration");
    rt.revise_graph(plan, PlanningSummary::default()).unwrap();
    let mut rt = reopen(rt);
    assert_eq!(rt.planner_node_statuses(&rt.state.mode.compile_view().graph), preview);
    assert!(rt.state.mode.compile_view().feedback.counts.is_empty());
    for (name, text) in questions {
        let job = prepare_next(&mut rt, name);
        assert_eq!(job.task, text, "only the user question survives withdrawal");
        let head = rt.latest_node_execution(name).unwrap().after.clone().unwrap();
        rt.finish(&job.execution, Ok((head, "unchanged".into()))).unwrap();
    }
    assert_eq!(rt.state.nodes["leaf"].status, "completed");
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(&mut rt);
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.phase, "completed");
}

#[test]
fn reviewer_removal_restores_undelivered_user_message() {
    let mut plan = review_graph();
    let (_temp, _source, mut rt) = adaptive(false, plan.clone(), true, 2);
    complete_owner(&mut rt);
    let review = prepare_next(&mut rt, "review");
    finish_private(&mut rt, &review, "review.txt", "stale notes\n<FEEDBACK>");
    rt.drain_feedback().unwrap();
    let image = ImageAttachment {
        r#type: "image".into(),
        mime_type: "image/png".into(),
        data: "ABCD".repeat(2048),
        name: Some("example.png".into()),
        original_path: None,
    };
    rt.intervene_with_images("owner", "also make a README", Some(vec![image.clone()]))
        .unwrap();
    let first = rt.state.nodes["owner"].pending_messages[0].sequence;

    // Started has claimed the user message. The worker fails before Prepared.
    let repair = rt.jobs().unwrap().remove(0);
    assert!(repair.task.contains("also make a README"));
    rt.finish(&repair.execution, Err("preparation failed".into()))
        .unwrap();
    assert!(rt
        .state
        .execution_is_preparation_only(rt.state.executions.last().unwrap()));
    let mut rt = reopen(rt);
    rt.intervene("owner", "use the example").unwrap();
    let second = rt.state.nodes["owner"].pending_messages[0].sequence;
    remove_reviewer(&mut plan);
    rt.revise_graph(plan, PlanningSummary::default()).unwrap();
    let mut rt = reopen(rt);
    let queue = &rt.state.nodes["owner"].pending_messages;
    assert_eq!(
        queue.iter().map(|item| item.sequence).collect::<Vec<_>>(),
        [first, second]
    );
    let next = prepare_next(&mut rt, "owner");
    assert_eq!(next.images, Some(vec![image]));
    assert_eq!(next.task.matches("also make a README").count(), 1);
    assert!(
        next.task.find("also make a README").unwrap() < next.task.find("use the example").unwrap()
    );
    assert!(!next.task.contains("stale notes"));
    assert!(rt.state.nodes["owner"].pending_messages.is_empty());
}

#[test]
fn revising_repair_target_preserves_undelivered_user_messages() {
    let mut plan = review_graph();
    let (_temp, _source, mut rt) = adaptive(false, plan.clone(), true, 2);
    complete_owner(&mut rt);
    let review = prepare_next(&mut rt, "review");
    finish_private(&mut rt, &review, "review.txt", "obsolete notes\n<FEEDBACK>");
    rt.drain_feedback().unwrap();
    rt.intervene("owner", "first request").unwrap();
    let repair = rt.jobs().unwrap().remove(0);
    assert!(repair.task.contains("first request"));
    rt.finish(&repair.execution, Err("preparation failed".into()))
        .unwrap();
    rt.intervene("owner", "second request").unwrap();
    plan.nodes[0].task = "revised task".into();
    rt.revise_graph(plan, PlanningSummary::default()).unwrap();
    let mut rt = reopen(rt);
    let next = prepare_next(&mut rt, "owner");
    assert!(next.task.starts_with("revised task\n\n"));
    assert!(!next.task.contains("obsolete notes"));
    assert_eq!(next.task.matches("first request").count(), 1);
    assert_eq!(next.task.matches("second request").count(), 1);
    assert!(next.task.find("first request").unwrap() < next.task.find("second request").unwrap());
    assert!(next.parent_heads.is_empty());
}

#[test]
fn reviewer_removal_does_not_repeat_delivered_user_messages() {
    for late in [false, true] {
        check_reviewer_removal_delivery(late);
    }
}

fn check_reviewer_removal_delivery(late: bool) {
    let mut plan = review_graph();
    let (_temp, _source, mut rt) = adaptive(false, plan.clone(), true, 2);
    complete_owner(&mut rt);
    let review = prepare_next(&mut rt, "review");
    finish_private(&mut rt, &review, "review.txt", "fix\n<FEEDBACK>");
    rt.drain_feedback().unwrap();
    rt.intervene("owner", "already read").unwrap();
    let repair = prepare_next(&mut rt, "owner");
    if let Some(source) = repair.fork_source() {
        crate::session_branch::fork_session(
            &rt.root.join("sessions").join(&source.id), &source.session_id, Path::new(&source.worktree),
            &rt.root.join("sessions").join(&repair.execution.id), &repair.execution.session_id, Path::new(&repair.execution.worktree),
        ).unwrap();
    }
    if !late {
        append_pi_turn(&rt, &repair, "received");
    }
    rt.finish(&repair.execution, Err("provider failed".into())).unwrap();
    assert_eq!(rt.input_deferred(&repair.execution), late);
    if late {
        append_pi_turn(&rt, &repair, "late");
    }
    remove_reviewer(&mut plan);
    rt.revise_graph(plan, PlanningSummary::default()).unwrap();
    rt.state = rt.store.load(&rt.state.run_id).unwrap();
    assert_eq!(rt.state.nodes["owner"].status, "completed");
    assert!(rt.state.nodes["owner"].pending_messages.is_empty());
    assert_eq!(rt.state.indexes.node_turns.delivery(&repair.execution.id), Some(&InputDelivery::Delivered));
}

#[test]
fn new_user_message_after_failed_repair_preserves_other_reviewers() {
    let mut plan = review_graph();
    plan.nodes.push(Node {
        id: "keep".into(),
        task: "keep".into(),
        isolated_workspace: Some(true),
    });
    plan.edges.push(Edge {
        from: "owner".into(),
        to: "keep".into(),
        feedback: false,
    });
    plan.edges.push(Edge {
        from: "keep".into(),
        to: "owner".into(),
        feedback: true,
    });
    let (_temp, _source, mut rt) = adaptive(false, plan.clone(), true, 2);
    complete_owner(&mut rt);
    for mut job in rt.jobs().unwrap() {
        prepare_private(&mut rt, &mut job);
        let name = &job.execution.node;
        finish_private(
            &mut rt,
            &job,
            &format!("{name}.txt"),
            &format!("{name} message\n<FEEDBACK>"),
        );
    }
    let repair = prepare_next(&mut rt, "owner");
    assert_eq!(repair.parent_heads.len(), 2);
    rt.finish(&repair.execution, Err("failed before model launch".into()))
        .unwrap();
    assert!(rt.jobs().unwrap().is_empty());
    // User sends a new message directly, without pressing Continue first.
    rt.intervene("owner", "additional user message").unwrap();
    remove_reviewer(&mut plan);
    rt.revise_graph(plan, PlanningSummary::default()).unwrap();
    let next = rt.jobs().unwrap().remove(0);
    assert!(
        next.task.contains("keep message")
            && !next.task.contains("review message")
            && next.task.contains("additional user message")
            && next.parent_heads.len() == 1,
        "unexpected task {:?} and inputs {:?}",
        next.task,
        next.parent_heads
    );
}

#[test]
fn successful_private_followup_delivers_even_if_another_followup_fails() {
    let plan = planned(
        &["owner", "child"],
        &["owner", "child"],
        &[("owner", "child")],
    );
    let (_temp, source, mut rt) = adaptive(false, plan, true, 2);
    complete_owner(&mut rt);
    let child = prepare_next(&mut rt, "child");
    finish_private(&mut rt, &child, "child.txt", "");
    complete_initial_delivery(&mut rt);

    // Both turns were accepted after graph completion.
    rt.intervene("child", "standalone child turn").unwrap();
    let child_turn = prepare_next(&mut rt, "child");
    rt.intervene("owner", "standalone owner turn").unwrap();
    let owner_turn = prepare_next(&mut rt, "owner");
    assert!(rt.state.is_standalone(&owner_turn.execution));
    assert!(rt.state.is_standalone(&child_turn.execution));
    finish_private(&mut rt, &owner_turn, "requested_by_user.txt", "");
    rt.finish(&child_turn.execution, Err("failure".into()))
        .unwrap();
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(
        rt.state.phase,
        "publishing",
        "pending heads {:?}, owner {}",
        rt.state.undelivered_private_heads(None, Some(&source)),
        rt.state.nodes["owner"].status
    );
    deliver_batch(&mut rt);
    assert!(source.join("requested_by_user.txt").exists());
}

#[test]
fn reviewer_question_stays_standalone_after_failure_and_new_message() {
    let (_temp, _source, mut rt) = adaptive(false, review_graph(), true, 2);
    complete_review(&mut rt);

    rt.intervene("review", "Explain your verdict").unwrap();
    let question = prepare_next(&mut rt, "review");
    assert!(!question.feedback_source);
    rt.finish(&question.execution, Err("provider failure".into()))
        .unwrap();
    assert!(rt.jobs().unwrap().is_empty());
    let mut rt = reopen(rt);
    rt.intervene("review", "Just give me a brief answer")
        .unwrap();
    let followup = prepare_next(&mut rt, "review");
    finish_private(&mut rt, &followup, "more.txt", "ordinary answer");
    assert_eq!(
        rt.state.nodes["review"].status, "completed",
        "review flag {}, error {:?}",
        followup.feedback_source, rt.state.nodes["review"].error
    );
    assert!(!followup.feedback_source);
    assert!(rt.state.mode.compile_view().feedback.pending.is_empty());
}

#[test]
fn published_private_repair_protects_its_reviewer_from_deletion() {
    let mut plan = review_graph();
    plan.nodes.push(Node {
        id: "reader".into(),
        task: "read".into(),
        isolated_workspace: Some(false),
    });
    plan.edges.push(Edge {
        from: "owner".into(),
        to: "reader".into(),
        feedback: false,
    });
    let (_temp, source, mut rt) = adaptive(false, plan.clone(), true, 1);
    complete_owner(&mut rt);
    let review = prepare_next(&mut rt, "review");
    finish_private(&mut rt, &review, "review.txt", "fix\n<FEEDBACK>");
    let repair = prepare_next(&mut rt, "owner");
    let mut draft = plan.clone();
    remove_reviewer(&mut draft);
    // An active writer still owns the repair inputs. The preview cannot
    // assume failure and present its previous output as the new result.
    assert!(rt.revise_graph(draft.clone(), PlanningSummary::default()).is_err());
    assert_eq!(rt.planner_node_statuses(&draft)["owner"], "running");
    finish_private(&mut rt, &repair, "fixed.txt", "");
    assert_eq!(rt.planner_node_statuses(&draft)["owner"], "awaiting_integration");
    assert!(!rt
        .planner_unremovable_nodes()
        .iter()
        .any(|id| id == "review"));

    // Only the owner's repaired head is requested for the shared reader.
    let recheck = prepare_next(&mut rt, "review");
    rt.finish(&recheck.execution, Err("not finished".into()))
        .unwrap();
    assert!(rt.jobs().unwrap().is_empty());
    assert!(rt
        .planner_unremovable_nodes()
        .iter()
        .any(|id| id == "review"));
    deliver_batch(&mut rt);
    assert!(source.join("review.txt").exists());
    let mut rt = reopen(rt);
    assert!(rt
        .planner_unremovable_nodes()
        .iter()
        .any(|id| id == "review"));
    remove_reviewer(&mut plan);
    assert!(
        rt.revise_graph(plan, PlanningSummary::default()).is_err(),
        "deletion permitted after reviewer files were written to source"
    );
}

#[test]
fn publication_only_reserves_slots_for_its_ranked_consumers() {
    let plan = planned(
        &["a", "b", "consumer", "next", "other", "peer"],
        &["a", "b", "other", "peer"],
        &[
            ("a", "consumer"),
            ("consumer", "next"),
            ("b", "other"),
            ("b", "peer"),
        ],
    );
    let (_temp, _source, mut rt) = adaptive(false, plan, true, 2);
    let mut roots = rt.jobs().unwrap();
    for job in &mut roots {
        prepare_private(&mut rt, job);
    }
    finish_private(&mut rt, &roots[0], "a.txt", "");
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.phase, "publishing");
    finish_private(&mut rt, &roots[1], "b.txt", "");
    let other = prepare_next(&mut rt, "other");
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(&mut rt);
    assert_eq!(rt.jobs().unwrap()[0].execution.node, "consumer");
    assert_eq!(rt.state.nodes[&other.execution.node].status, "running");
    assert_eq!(rt.state.nodes["peer"].status, "waiting");
}

#[test]
fn critical_consumer_keeps_its_only_slot_across_publication_refill() {
    let plan = planned(
        &["a", "peer", "consumer", "next"],
        &["a", "peer"],
        &[("a", "consumer"), ("consumer", "next")],
    );
    let (_temp, _source, mut rt) = adaptive(false, plan, true, 1);
    let a = prepare_next(&mut rt, "a");
    finish_private(&mut rt, &a, "a.txt", "");
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.phase, "publishing");
    // The driver immediately reschedules after spawning the publication worker.
    let taken = rt.jobs().unwrap();
    deliver_batch(&mut rt);
    assert!(
        rt.jobs()
            .unwrap()
            .iter()
            .any(|job| job.execution.node == "consumer"),
        "slot occupied during write-back by {:?}",
        taken
            .iter()
            .map(|job| &job.execution.node)
            .collect::<Vec<_>>()
    );
}
