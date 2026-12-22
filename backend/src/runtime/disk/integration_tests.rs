//! Exercise dispatch and the real Git checkout together. Only the free-space
//! reading is simulated. No native reflink support is required on the host.
use super::{
    tests::{run, volume},
    *,
};

fn capacity(volume: u64, bytes: u64) {
    TEST_SPACE.set(Some((volume, HEADROOM + bytes)));
}

fn prepare(rt: &mut Runtime, job: &Job) -> ExecutionFailure {
    let root = rt.root.clone();
    perform(
        job,
        &root,
        &[],
        |_| {},
        |head| {
            rt.emit(EventKind::Prepared {
                execution_id: job.execution.id.clone(),
                head,
            })?;
            Err("reached Prepared".into())
        },
    )
    .unwrap_err()
}

#[test]
fn warm_dense_slot_is_credited_once_and_only_for_matching_bytes() {
    let temp = tempfile::tempdir().unwrap();
    let mut rt = run(temp.path(), true, 2);
    let source = rt.source_repository().unwrap().unwrap();
    let volume = volume();
    let name = "weights.bin";
    fs::write(source.join(name), vec![42; (32 * MIB) as usize]).unwrap();
    let base = workspace::snapshot_repository(&source).unwrap();
    let idle = rt.run_workspace_root().join("cached");
    workspace::prepare(&source, &idle, &base, &[]).unwrap();
    // Same length but different bytes must not earn a discount. There is
    // space for the snapshot but less than even the minimum fresh copy.
    fs::write(source.join(name), vec![17; (32 * MIB) as usize]).unwrap();
    capacity(volume, 48 * MIB);
    assert!(rt.jobs().unwrap().is_empty() && rt.state.paused);
    assert!(!RESERVED.lock().unwrap().contains_key(&volume));
    fs::write(source.join(name), vec![42; (32 * MIB) as usize]).unwrap();
    fs::write(source.join("added.txt"), b"delta").unwrap();
    rt.pause(false).unwrap();
    let mut jobs = rt.jobs().unwrap();
    assert_eq!(jobs.len(), 1, "one idle slot must not fund two workers");
    let job = &mut jobs[0];
    assert!(Runtime::same_workspace_path(
        &idle,
        Path::new(&job.execution.worktree)
    ));
    rt.attach_job_source(job, &[]).unwrap();
    assert_eq!(
        RESERVED.lock().unwrap()[&volume],
        5,
        "only the new file needs a copy"
    );
    capacity(volume, MIB);
    assert_eq!(prepare(&mut rt, job).as_str(), "reached Prepared");
    assert_eq!(fs::read(idle.join("added.txt")).unwrap(), b"delta");
    assert_eq!(
        fs::read(idle.join(name)).unwrap(),
        fs::read(source.join(name)).unwrap()
    );
    assert!(!RESERVED.lock().unwrap().contains_key(&volume));
    TEST_SPACE.set(None);
}

#[test]
fn disappearing_seed_requires_top_up_and_preserves_other_workers() {
    let temp = tempfile::tempdir().unwrap();
    let mut rt = run(temp.path(), true, 2);
    let source = rt.source_repository().unwrap().unwrap();
    let volume = volume();
    let name = "weights.bin";
    crate::native_copy::sparse::fixture(&source.join(name), 32 * MIB);
    capacity(volume, 72 * MIB);
    let mut jobs = rt.jobs().unwrap();
    assert_eq!(jobs.len(), 2);
    let head = rt.attach_job_source(&mut jobs[0], &[]).unwrap();
    rt.attach_job_source(&mut jobs[1], &[]).unwrap();
    let record = workspace::shadow_repo_dir(&source)
        .unwrap()
        .join("agent-views")
        .join(&head);
    fs::remove_file(record.join("large-files.json")).unwrap();
    assert_eq!(RESERVED.lock().unwrap()[&volume], 2 * MIN_COPY);
    // Each worker alone could pass a physical-space check. They cannot
    // both upgrade their 16 MiB reservations to a dense 32 MiB checkout.
    capacity(volume, 34 * MIB);
    let error = prepare(&mut rt, &jobs[0]);
    assert!(error.as_str().contains("磁盘空间不足"), "{error}");
    assert!(!Path::new(&jobs[0].execution.worktree).join(name).exists());
    assert_eq!(RESERVED.lock().unwrap()[&volume], MIN_COPY);
    rt.finish(&jobs[0].execution, Err(error)).unwrap();
    assert!(rt.state.paused);
    assert_eq!(
        rt.state.nodes["n0"].failure_kind,
        Some(FailureKind::WorkspaceDisk)
    );
    assert_eq!(rt.state.nodes["n1"].status, "running");
    assert!(matches!(
        rt.state.events.last().unwrap().kind,
        EventKind::WorkspaceDiskPaused { .. }
    ));
    // The surviving worker borrows the returned space; its previous lease
    // is counted once, not subtracted twice. Even cloned jobs cannot keep it.
    let sibling = jobs[1].clone();
    let root = rt.root.clone();
    let result = perform(
        &sibling,
        &root,
        &[],
        |_| {},
        |before| {
            assert!(RESERVED.lock().unwrap()[&volume] >= 32 * MIB);
            rt.emit(EventKind::Prepared {
                execution_id: sibling.execution.id.clone(),
                head: before,
            })?;
            Err("reached Prepared".into())
        },
    );
    assert_eq!(result.unwrap_err().as_str(), "reached Prepared");
    assert!(!RESERVED.lock().unwrap().contains_key(&volume));
    let slot = Path::new(&sibling.execution.worktree);
    assert_eq!(
        fs::read(slot.join(name)).unwrap(),
        fs::read(source.join(name)).unwrap()
    );
    rt.finish(&sibling.execution, Ok((head, "done".into())))
        .unwrap();
    drop(rt);
    let mut rt = Runtime::open(temp.path()).unwrap();
    assert!(rt.state.paused && rt.disk_permits.is_empty());
    assert_eq!(rt.state.interrupted_nodes(), ["n0"]);
    capacity(volume, 40 * MIB);
    rt.pause(false).unwrap();
    let retry = rt.jobs().unwrap();
    assert_eq!(retry.len(), 1);
    assert_eq!(retry[0].execution.node, "n0");
    assert!(!retry[0].source_direct && retry[0].initial_recovery);
    assert_eq!(retry[0].task, jobs[0].task);
    assert_eq!(prepare(&mut rt, &retry[0]).as_str(), "reached Prepared");
    assert_eq!(rt.state.nodes["n1"].status, "completed");
    TEST_SPACE.set(None);
}

#[test]
fn sparse_discount_does_not_select_an_unverified_nonempty_slot() {
    let temp = tempfile::tempdir().unwrap();
    let mut rt = run(temp.path(), true, 1);
    let source = rt.source_repository().unwrap().unwrap();
    crate::native_copy::sparse::fixture(&source.join("weights.bin"), 32 * MIB);
    // A previous interrupted allocation has no ready marker. Its leftover
    // file prevents cold priming, so it cannot spend a fresh slot's discount.
    let stale = rt.run_workspace_root().join("unfinished");
    fs::create_dir_all(&stale).unwrap();
    fs::write(stale.join("partial"), b"keep").unwrap();
    let volume = volume();
    capacity(volume, 60 * MIB);
    let mut job = rt.jobs().unwrap().remove(0);
    assert!(!Runtime::same_workspace_path(
        &stale,
        Path::new(&job.execution.worktree)
    ));
    rt.attach_job_source(&mut job, &[]).unwrap();
    capacity(volume, MIN_COPY);
    assert_eq!(prepare(&mut rt, &job).as_str(), "reached Prepared");
    assert_eq!(fs::read(stale.join("partial")).unwrap(), b"keep");
    TEST_SPACE.set(None);
}

#[test]
fn sparse_fresh_slot_beats_recycling_a_slot_missing_the_weight() {
    let temp = tempfile::tempdir().unwrap();
    let mut rt = run(temp.path(), true, 1);
    let source = rt.source_repository().unwrap().unwrap();
    let old = workspace::snapshot_repository(&source).unwrap();
    let idle = rt.run_workspace_root().join("cached");
    workspace::prepare(&source, &idle, &old, &[]).unwrap();
    let volume = volume();
    let name = "weights.bin";
    crate::native_copy::sparse::fixture(&source.join(name), 32 * MIB);
    capacity(volume, 60 * MIB);
    let mut job = rt.jobs().unwrap().remove(0);
    let path = PathBuf::from(&job.execution.worktree);
    assert!(!Runtime::same_workspace_path(&idle, &path));
    rt.attach_job_source(&mut job, &[]).unwrap();
    capacity(volume, MIN_COPY);
    assert_eq!(prepare(&mut rt, &job).as_str(), "reached Prepared");
    assert_eq!(
        fs::read(path.join(name)).unwrap(),
        fs::read(source.join(name)).unwrap()
    );
    assert!(!idle.join(name).exists());
    fs::write(path.join(name), "edit").unwrap();
    assert_eq!(fs::metadata(source.join(name)).unwrap().len(), 32 * MIB);
    TEST_SPACE.set(None);
}
