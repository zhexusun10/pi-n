use super::*;

#[test]
fn dag_review_does_not_hold_ready_work_until_a_rejection() {
    let mut plan = planned(
        &["owner", "slow", "fast", "review", "next"],
        &[],
        &[
            ("owner", "slow"),
            ("owner", "fast"),
            ("fast", "review"),
            ("slow", "next"),
        ],
    );
    plan.edges.push(Edge {
        from: "review".into(),
        to: "owner".into(),
        feedback: true,
    });
    let (_temp, _source, mut rt) = adaptive(false, plan, true, 2);
    let owner = rt.jobs().unwrap().remove(0);
    finish_shared(&mut rt, &owner, "");
    let mut peers = rt.jobs().unwrap();
    let fast = peers.remove(
        peers
            .iter()
            .position(|j| j.execution.node == "fast")
            .unwrap(),
    );
    finish_shared(&mut rt, &fast, "");
    let review = rt.jobs().unwrap().remove(0);
    assert_eq!(review.execution.node, "review");
    assert_eq!(rt.state.nodes["slow"].status, "running");
    finish_shared(&mut rt, &review, "needs work\n<FEEDBACK>");
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.mode.compile_view().feedback.pending.len(), 1);
    rt.finish(&peers[0].execution, Err("stopped for feedback".into()))
        .unwrap();
    let repair = rt.jobs().unwrap().remove(0);
    assert_eq!(repair.execution.node, "owner");
    assert_eq!(rt.state.nodes["next"].status, "waiting");
}

#[test]
fn dag_review_discards_a_queued_retry_of_an_obsolete_input() {
    let mut plan = planned(
        &["owner", "worker", "review"],
        &["worker"],
        &[("owner", "worker"), ("owner", "review")],
    );
    plan.edges.push(Edge {
        from: "review".into(),
        to: "owner".into(),
        feedback: true,
    });
    let (_temp, source, mut rt) = adaptive(false, plan, true, 2);
    let owner = rt.jobs().unwrap().remove(0);
    finish_shared(&mut rt, &owner, "");
    let mut jobs = rt.jobs().unwrap();
    let mut worker = jobs.remove(jobs.iter().position(|j| !j.in_source()).unwrap());
    prepare_private(&mut rt, &mut worker);
    fs::write(
        Path::new(&worker.execution.worktree).join("stale.txt"),
        "old",
    )
    .unwrap();
    rt.finish(&worker.execution, Err("session did not start".into()))
        .unwrap();
    rt.resume_node("worker").unwrap();
    finish_shared(&mut rt, &jobs[0], "repair\n<FEEDBACK>");
    let repair = rt.jobs().unwrap().remove(0);
    assert_eq!(repair.execution.node, "owner");
    fs::write(source.join("updated.txt"), "new").unwrap();
    finish_shared(&mut rt, &repair, "");
    let mut rerun = rt
        .jobs()
        .unwrap()
        .into_iter()
        .find(|j| !j.in_source())
        .unwrap();
    assert!(rerun.retained_workspace().is_none());
    prepare_private(&mut rt, &mut rerun);
    let path = Path::new(&rerun.execution.worktree);
    assert!(path.join("updated.txt").exists());
    assert!(!path.join("stale.txt").exists());
}

#[test]
fn overlapping_feedback_keeps_each_senders_own_recheck_notice() {
    let mut plan = planned(
        &["a", "b", "ra", "rb"],
        &[],
        &[("a", "ra"), ("b", "ra"), ("b", "rb")],
    );
    for (from, to) in [("ra", "a"), ("rb", "b")] {
        plan.edges.push(Edge {
            from: from.into(),
            to: to.into(),
            feedback: true,
        });
    }
    let (_temp, _source, mut rt) = adaptive(false, plan, true, 2);
    for job in rt.jobs().unwrap() {
        finish_shared(&mut rt, &job, "");
    }
    let reviews = rt.jobs().unwrap();
    for name in ["ra", "rb"] {
        let job = reviews
            .iter()
            .find(|job| job.execution.node == name)
            .unwrap();
        finish_shared(&mut rt, job, "repair\n<FEEDBACK>");
    }
    rt.drain_feedback().unwrap();
    rt.state = rt.store.load(&rt.state.run_id).unwrap();
    for repair in rt.jobs().unwrap() {
        finish_shared(&mut rt, &repair, "updated");
    }
    let rechecks = rt.jobs().unwrap();
    assert_eq!(rechecks.len(), 2);
    for job in rechecks {
        let name = &job.execution.node;
        let target = if name == "ra" { "a" } else { "b" };
        assert!(job.feedback_source);
        assert!(
            job.task
                .contains(&format!("feedback returned from {target}")),
            "wrong notice for {name}: {}",
            job.task
        );
    }
}

#[test]
fn dag_review_with_sealed_inputs_can_run_beside_an_unrelated_publication() {
    let mut plan = planned(
        &["producer", "owner", "reader", "review"],
        &["producer", "owner", "review"],
        &[("producer", "reader"), ("owner", "review")],
    );
    plan.edges.push(Edge {
        from: "review".into(),
        to: "owner".into(),
        feedback: true,
    });
    let (_temp, source, mut rt) = adaptive(false, plan, true, 2);
    let mut roots = rt.jobs().unwrap();
    for job in &mut roots {
        prepare_private(&mut rt, job);
    }
    finish_private(&mut rt, &roots[1], "owner.txt", "");
    let mut review = rt.jobs().unwrap().remove(0);
    prepare_private(&mut rt, &mut review);
    finish_private(&mut rt, &roots[0], "producer.txt", "");
    assert!(rt.jobs().unwrap().is_empty());
    let heads = rt.state.mode.compile_view().publication.as_ref().unwrap().heads.clone();
    assert_eq!(heads.len(), 1);
    finish_private(&mut rt, &review, "notes.txt", "repair\n<FEEDBACK>");
    let mut repair = rt.jobs().unwrap().remove(0);
    assert_eq!(repair.execution.node, "owner");
    prepare_private(&mut rt, &mut repair);
    assert!(Path::new(&repair.execution.worktree)
        .join("notes.txt")
        .exists());
    finish_private(&mut rt, &repair, "fixed.txt", "");
    let mut recheck = rt.jobs().unwrap().remove(0);
    assert_eq!(recheck.execution.node, "review");
    prepare_private(&mut rt, &mut recheck);
    assert_eq!(rt.state.mode.compile_view().publication.as_ref().unwrap().heads, heads);
    deliver_batch(&mut rt);
    assert!(source.join("producer.txt").exists() && !source.join("fixed.txt").exists());
}

#[test]
fn dag_review_waits_for_publication_of_its_own_target() {
    let mut plan = planned(
        &["owner", "other", "review", "reader"],
        &["owner", "other", "review"],
        &[
            ("owner", "review"),
            ("owner", "reader"),
            ("other", "reader"),
        ],
    );
    plan.edges.push(Edge {
        from: "review".into(),
        to: "owner".into(),
        feedback: true,
    });
    let (_temp, source, mut rt) = adaptive(false, plan, true, 2);
    let mut roots = rt.jobs().unwrap();
    for job in &mut roots {
        prepare_private(&mut rt, job);
    }
    finish_private(&mut rt, &roots[0], "owner.txt", "");
    let mut review = rt.jobs().unwrap().remove(0);
    prepare_private(&mut rt, &mut review);
    finish_private(&mut rt, &roots[1], "other.txt", "");
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.phase, "publishing");

    finish_private(&mut rt, &review, "notes.txt", "repair\n<FEEDBACK>");
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.mode.compile_view().feedback.pending.len(), 1);
    assert_eq!(rt.state.nodes["owner"].status, "completed");
    deliver_batch(&mut rt);
    assert!(!source.join("notes.txt").exists());
    let mut repair = rt.jobs().unwrap().remove(0);
    assert_eq!(repair.execution.node, "owner");
    assert_eq!(rt.state.nodes["reader"].status, "waiting");
    prepare_private(&mut rt, &mut repair);
    let path = Path::new(&repair.execution.worktree);
    assert!(path.join("notes.txt").exists() && path.join("other.txt").exists());
}
