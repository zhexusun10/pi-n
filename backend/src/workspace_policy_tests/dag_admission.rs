use super::*;

#[test]
fn dag_admission_does_not_publish_an_unselected_consumers_inputs() {
    let plan = planned(
        &["left", "right", "slow", "short", "critical", "end"],
        &["left", "right", "slow"],
        &[
            ("left", "short"),
            ("right", "short"),
            ("right", "critical"),
            ("critical", "end"),
        ],
    );
    let (_temp, source, mut rt) = adaptive(false, plan, true, 2);
    let mut jobs = rt.jobs().unwrap();
    assert_eq!(jobs.len(), 2);
    for job in &mut jobs {
        prepare_private(&mut rt, job);
    }
    let left = jobs.remove(
        jobs.iter()
            .position(|j| j.execution.node == "left")
            .unwrap(),
    );
    finish_private(&mut rt, &left, "left.txt", "");
    let mut slow = rt.jobs().unwrap().remove(0);
    assert_eq!(slow.execution.node, "slow");
    prepare_private(&mut rt, &mut slow);
    finish_private(&mut rt, &jobs[0], "right.txt", "");
    // Only one slot is free. A conflicting edit on the short path must
    // not be in the critical consumer's publication.
    fs::write(source.join("left.txt"), "external").unwrap();
    assert!(rt.jobs().unwrap().is_empty());
    let heads = &rt.state.mode.compile_view().publication.as_ref().unwrap().heads;
    assert_eq!(heads, &[rt.state.nodes["right"].head.clone().unwrap()]);
    let consumers = &rt.state.mode.compile_view().batch_handoff.as_ref().unwrap().consumers;
    assert_eq!(consumers, &["critical"]);
    deliver_batch(&mut rt);
    assert_eq!(
        fs::read_to_string(source.join("left.txt")).unwrap(),
        "external"
    );
    let critical = rt.jobs().unwrap();
    assert_eq!(critical.len(), 1);
    assert_eq!(critical[0].execution.node, "critical");
    assert!(critical[0].in_source());
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.phase, "running");
    assert_eq!(rt.state.nodes["short"].status, "waiting");
}

#[test]
fn dag_admission_records_each_selected_reader_even_for_one_shared_input() {
    let plan = planned(
        &["producer", "first", "second", "later"],
        &["producer"],
        &[
            ("producer", "first"),
            ("producer", "second"),
            ("producer", "later"),
        ],
    );
    let (_temp, _source, mut rt) = adaptive(false, plan, true, 2);
    let mut producer = rt.jobs().unwrap().remove(0);
    prepare_private(&mut rt, &mut producer);
    finish_private(&mut rt, &producer, "input.txt", "");
    assert!(rt.jobs().unwrap().is_empty());
    let replay = rt.store.load(&rt.state.run_id).unwrap();
    assert_eq!(replay.mode.compile_view().publication.clone().unwrap().heads.len(), 1);
    assert_eq!(
        replay.mode.compile_view().batch_handoff.clone().unwrap().consumers,
        ["first", "second"]
    );
}

#[test]
fn dag_admission_an_unselected_snapshot_does_not_drain_active_source_writers() {
    let plan = planned(
        &["slow", "root", "private", "shared", "end"],
        &["private"],
        &[("root", "private"), ("root", "shared"), ("shared", "end")],
    );
    let (_temp, source, mut rt) = adaptive(false, plan, true, 2);
    let jobs = rt.jobs().unwrap();
    let root = jobs.iter().find(|j| j.execution.node == "root").unwrap();
    let slow = jobs.iter().find(|j| j.execution.node == "slow").unwrap();
    fs::write(source.join("root.txt"), "done").unwrap();
    finish_shared(&mut rt, root, "");
    let next = rt.jobs().unwrap();
    assert_eq!(next.len(), 1, "only the private sibling needs a snapshot");
    assert!(next[0].in_source());
    assert_eq!(next[0].execution.node, "shared");
    assert_eq!(rt.state.nodes["slow"].status, "running");
    assert!(rt.latest_source_head().is_empty());

    finish_shared(&mut rt, &next[0], "");
    // The pending capture now has priority. Drain before taking the snapshot.
    assert!(rt.jobs().unwrap().is_empty());
    finish_shared(&mut rt, slow, "");
    let mut next = rt.jobs().unwrap();
    let private = next.iter_mut().find(|j| !j.in_source()).unwrap();
    prepare_private(&mut rt, private);
    assert!(Path::new(&private.execution.worktree)
        .join("root.txt")
        .exists());
}

#[test]
fn dag_admission_backfills_shared_work_when_private_storage_is_full() {
    for slots in [1, 2] {
        let plan = planned(&["private", "shared"], &["private"], &[]);
        let (_temp, source, mut rt) = adaptive(false, plan, true, slots);
        let volume = Uuid::new_v4().as_u128() as u64;
        workspace::TEST_DISK_SPACE.set(Some((volume, 0)));
        let mut preflight = BatchPreflight::default();
        let mut jobs = Vec::new();
        rt.collect_dispatch(
            DispatchMode::Normal,
            &[],
            &mut jobs,
            None,
            Some(&mut preflight),
        )
        .unwrap();
        assert!(jobs.is_empty() && preflight.run_pending());
        rt.collect_dispatch(
            DispatchMode::Normal,
            &[],
            &mut jobs,
            None,
            Some(&mut preflight),
        )
        .unwrap();
        assert!(!preflight.run_pending());
        let blocked = rt.state.paused;
        workspace::TEST_DISK_SPACE.set(None);
        assert!(!blocked, "an independent source job needs no checkout");
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].execution.node, "shared");
        assert!(jobs[0].in_source());
        assert_eq!(rt.state.nodes["private"].status, "waiting");
        assert!(rt.latest_source_head().is_empty());
        fs::write(source.join("shared.txt"), "shared").unwrap();
        finish_shared(&mut rt, &jobs[0], "");
        workspace::TEST_DISK_SPACE.set(Some((volume, 0)));
        let idle = rt.jobs().unwrap();
        workspace::TEST_DISK_SPACE.set(None);
        assert!(idle.is_empty() && rt.state.paused);
        rt.pause(false).unwrap();
        let mut private = rt.jobs().unwrap().remove(0);
        assert_eq!(private.execution.node, "private");
        assert!(!private.in_source());
        prepare_private(&mut rt, &mut private);
        assert!(Path::new(&private.execution.worktree)
            .join("shared.txt")
            .exists());
    }
}

#[test]
fn dag_admission_snapshot_error_allows_shared_work_and_retries_private_input() {
    let plan = planned(&["private", "shared"], &["private"], &[]);
    let (_temp, source, mut rt) = adaptive(true, plan, true, 2);
    let merge = source.join(".git/MERGE_HEAD");
    let head = workspace::git(&source, &["rev-parse", "HEAD"]).unwrap();
    fs::write(&merge, format!("{head}\n")).unwrap();

    let mut preflight = BatchPreflight::default();
    let mut jobs = Vec::new();
    for pending in [true, false] {
        rt.collect_dispatch(
            DispatchMode::Normal,
            &[],
            &mut jobs,
            None,
            Some(&mut preflight),
        )
        .unwrap();
        assert_eq!(preflight.run_pending(), pending);
    }
    assert_eq!(jobs.len(), 1);
    assert_eq!(jobs[0].execution.node, "shared");
    assert_eq!(rt.state.nodes["private"].status, "waiting");
    assert!(rt.latest_source_head().is_empty());
    fs::write(source.join("shared.txt"), "updated").unwrap();
    finish_shared(&mut rt, &jobs[0], "");

    let error = rt
        .jobs()
        .err()
        .expect("private capture still needs a clean merge");
    assert!(
        error.contains("Unresolved or unrelated source merge"),
        "{error}"
    );
    fs::remove_file(merge).unwrap();
    let mut private = rt.jobs().unwrap().remove(0);
    assert_eq!(private.execution.node, "private");
    prepare_private(&mut rt, &mut private);
    let path = Path::new(&private.execution.worktree);
    assert_eq!(
        fs::read_to_string(path.join("shared.txt")).unwrap(),
        "updated"
    );
}

#[test]
fn dag_admission_failed_refresh_leaves_sealed_private_branch_runnable() {
    for (background, low_disk, slots) in [
        (true, true, 1),
        (false, true, 1),
        (true, false, 2),
        (false, false, 2),
    ] {
        let plan = planned(
            &["base", "source", "refresh", "sealed"],
            &["base", "refresh", "sealed"],
            &[("source", "refresh"), ("base", "sealed")],
        );
        let (_temp, source, mut rt) = adaptive(true, plan, true, slots);
        let mut roots = rt.jobs().unwrap();
        let mut base = roots.remove(0);
        prepare_private(&mut rt, &mut base);
        finish_private(&mut rt, &base, "base.txt", "");
        if slots == 1 {
            roots = rt.jobs().unwrap();
        }
        let pinned = rt.latest_source_head().to_owned();
        fs::write(source.join("live.txt"), "updated").unwrap();
        finish_shared(&mut rt, &roots[0], "");

        let merge = source.join(".git/MERGE_HEAD");
        if low_disk {
            // Enough for an in-place handoff, but not a new source snapshot.
            workspace::TEST_DISK_SPACE.set(Some((
                Uuid::new_v4().as_u128() as u64,
                workspace::DISK_HEADROOM,
            )));
        } else {
            let head = workspace::git(&source, &["rev-parse", "HEAD"]).unwrap();
            fs::write(&merge, format!("{head}\n")).unwrap();
        }
        let mut probes = BatchPreflight::default();
        let mut jobs = Vec::new();
        for _ in 0..3 {
            rt.collect_dispatch(
                DispatchMode::Normal,
                &[],
                &mut jobs,
                None,
                background.then_some(&mut probes),
            )
            .unwrap();
            let Some(work) = probes.take_background() else {
                break;
            };
            // The capture can finish before the driver refills the other slot.
            probes.receive(work.run_background()).unwrap();
        }
        workspace::TEST_DISK_SPACE.set(None);
        assert!(!rt.state.paused);
        assert_eq!(jobs.len(), 1);
        let mut sealed = jobs.pop().unwrap();
        assert_eq!(sealed.execution.node, "sealed");
        assert_eq!(sealed.expected_source_head, pinned);
        assert_eq!(rt.state.nodes["refresh"].status, "waiting");
        prepare_private(&mut rt, &mut sealed);
        let path = Path::new(&sealed.execution.worktree);
        assert!(path.join("base.txt").is_file() && !path.join("live.txt").exists());
        if !low_disk {
            fs::remove_file(merge).unwrap();
        }
        finish_private(&mut rt, &sealed, "sealed.txt", "");
        let mut refresh = rt.jobs().unwrap().remove(0);
        assert_eq!(refresh.execution.node, "refresh");
        prepare_private(&mut rt, &mut refresh);
        assert!(Path::new(&refresh.execution.worktree)
            .join("live.txt")
            .is_file());
    }
}

#[test]
fn dag_admission_retry_publication_only_waits_for_overlapping_writers() {
    let plan = planned(&["a", "b", "reader"], &["a", "b"], &[("a", "reader")]);
    let (_temp, source, mut rt) = adaptive(false, plan, true, 2);
    let mut jobs = rt.jobs().unwrap();
    for job in &mut jobs {
        prepare_private(&mut rt, job);
    }
    finish_private(&mut rt, &jobs[0], "a.txt", "");
    assert!(rt.jobs().unwrap().is_empty());
    let pinned = rt.state.mode.compile_view().publication.as_ref().unwrap().heads.clone();
    rt.emit(EventKind::PublicationFailed {
        error: "interrupted".into(),
    })
    .unwrap();
    let slot = rt.state.executions[1].worktree.clone();
    // A superseded attempt still owns its working directory until it exits,
    // even after the node has been marked dirty for the next attempt.
    for status in ["running", "dirty"] {
        rt.state.nodes.get_mut("b").unwrap().status = status.into();
        for path in [
            source.to_string_lossy().into_owned(),
            jobs[0].execution.worktree.clone(),
        ] {
            rt.state.executions[1].worktree = path;
            assert!(
                rt.retry_publication().is_err(),
                "must reject overlapping writer ({status})"
            );
            assert_eq!(rt.state.phase, "publication_failed");
        }
    }
    rt.state.nodes.get_mut("b").unwrap().status = "running".into();
    rt.state.executions[1].worktree = slot;
    // A Run-wide Stop prevents overlapping retry even on an unrelated slot.
    assert!(rt.can_overlap_publication_retry());
    rt.state.stop_requested = true;
    assert!(!rt.can_overlap_publication_retry());
    let metadata = crate::snapshot_view::snapshot_metadata(&rt.state).unwrap();
    assert_eq!(metadata["stopRequested"], true);
    rt.state.stop_requested = false;
    rt.retry_publication().unwrap();
    assert!(
        rt.retry_publication().is_err(),
        "cannot start a second worker"
    );
    assert_eq!(rt.state.mode.compile_view().publication.as_ref().unwrap().heads, pinned);
    deliver_batch(&mut rt);
    let reader = rt.jobs().unwrap().remove(0);
    assert_eq!(reader.execution.node, "reader");
    assert_eq!(rt.state.nodes["b"].status, "running");
}
