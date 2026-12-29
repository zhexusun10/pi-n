use super::*;

// Use production's automatic native policy, but replace Pi with an offline
// process. Read/write relative paths so a bad worker cwd cannot go unnoticed.
fn delivered_node(git: bool, private: bool) -> (TempDir, PathBuf, Runtime, Job) {
    let plan = planned(&["a"], if private { &["a"] } else { &[] }, &[]);
    let (temp, source, mut rt, mut config) = runtime_fixture(git, &plan);
    let script = temp.path().join("agent.cjs");
    fs::write(
        &script,
        r#"
const fs = require('node:fs');
const task = fs.readFileSync(0, 'utf8').trim();
if (task === 'a') {
    fs.writeFileSync('change.txt', 'delivered');
} else if (task === 'revised') {
    if (fs.existsSync('deleted.txt')) throw new Error('restored a deleted file');
    const input = ['change.txt', 'tracked.txt', 'later.txt'].map(p => fs.readFileSync(p, 'utf8'));
    fs.writeFileSync('revised.txt', input.join('|'));
} else {
    throw new Error('Unexpected input: ' + task);
}
console.log(JSON.stringify({type: 'message_end', message: {
    role: 'assistant', content: [{type: 'text', text: 'completed ' + task}]
}}));
"#,
    )
    .unwrap();
    config.pi_command = crate::native::trusted_node()
        .unwrap()
        .to_string_lossy()
        .into_owned();
    config.pi_args = vec![script.to_string_lossy().into_owned()];
    rt.create(plan, config).unwrap();
    rt.emit(EventKind::EnvironmentPolicyRequested).unwrap();
    rt.set_route("graph").unwrap();
    rt.approve().unwrap();
    let original = rt.jobs().unwrap().remove(0);
    assert_eq!(original.config.environment.is_some(), git && private);
    run_node(&mut rt, &original);
    feedback_workspace::history(&rt, &original, &original.task);
    assert!(rt.jobs().unwrap().is_empty());
    if private {
        deliver_batch(&mut rt);
        assert!(rt.jobs().unwrap().is_empty());
    }
    assert_eq!(rt.state.phase, "completed");
    assert_eq!(
        fs::read_to_string(source.join("change.txt")).unwrap(),
        "delivered"
    );
    (temp, source, rt, original)
}

fn run_node(rt: &mut Runtime, job: &Job) {
    let root = rt.root.clone();
    let mut output = String::new();
    let result = perform(
        job,
        &root,
        |chunk| output.push_str(&chunk),
        |head| {
            rt.emit(EventKind::Prepared {
                execution_id: job.execution.id.clone(),
                head,
            })
        },
    );
    let error = result.as_ref().err().cloned();
    if !output.is_empty() {
        rt.emit(EventKind::Output {
            execution_id: job.execution.id.clone(),
            text: output.clone(),
        })
        .unwrap();
    }
    rt.finish(&job.execution, result).unwrap();
    assert!(
        error.is_none(),
        "worker in {}: {error:?}, {output}",
        job.execution.worktree
    );
    assert_eq!(rt.state.nodes["a"].status, "completed");
}

fn log(rt: &Runtime, id: &str) -> String {
    rt.store
        .execution_log_page(&rt.state.run_id, id, 0, usize::MAX)
        .unwrap()
        .content
}

fn edit_and_run(rt: &mut Runtime, source: &Path, original: &Job) -> Job {
    fs::write(source.join("tracked.txt"), "external").unwrap();
    fs::write(source.join("later.txt"), "later").unwrap();
    fs::remove_file(source.join("deleted.txt")).unwrap();
    let old = &original.execution;
    let session = rt
        .root
        .join("sessions")
        .join(&old.id)
        .join(format!("test_{}.jsonl", old.session_id));
    let original_history = fs::read_to_string(&session).unwrap();
    rt.edit_node_message("a", &old.id, &original.task, "revised", None)
        .unwrap();
    let branched = fs::read_to_string(&session).unwrap();
    assert!(branched.starts_with(&original_history));
    let edit = rt.jobs().unwrap().remove(0);
    run_node(rt, &edit);
    if let Some(owner) = edit.fork_source() {
        // Only the new session gets a different identity and cwd.
        assert_eq!(owner.id, old.id);
        assert_eq!(fs::read_to_string(session).unwrap(), branched);
        let dir = rt.root.join("sessions").join(&edit.execution.id);
        let id = &edit.execution.session_id;
        crate::session_branch::validate_session(&dir, id, Path::new(&edit.execution.worktree))
            .unwrap();
        let fork = fs::read_to_string(dir.join(format!("pi_n_{id}.jsonl"))).unwrap();
        assert_eq!(
            fork.split_once('\n').unwrap().1,
            branched.split_once('\n').unwrap().1
        );
    }
    assert!(edit.history_edit && rt.state.is_standalone(&edit.execution));
    assert!(log(rt, &edit.execution.id).contains("completed revised"));
    edit
}

enum Cleanup {
    Complete,
    Restart,
    CheckoutOnly,
}

fn check_cleaned_edit(git: bool, cleanup: Cleanup) {
    let (_temp, source, mut rt, original) = delivered_node(git, true);
    let old = &original.execution;
    let path = Path::new(&old.worktree);
    let metadata = serde_json::to_value(rt.state.executions[0].clone_without_output()).unwrap();
    let first_log = log(&rt, &old.id);
    assert!(first_log.contains("completed a"));
    if matches!(cleanup, Cleanup::CheckoutOnly) {
        fs::remove_dir_all(path).unwrap();
        assert!(workspace::private_git_dir(path).is_some());
        assert!(crate::workspace_state::process_root(path).unwrap().is_dir());
    } else {
        rt.cleanup_worktrees().unwrap();
    }
    rt.reclaim_shadow(&source).unwrap();
    assert!(!path.exists());
    if matches!(cleanup, Cleanup::Restart) {
        let root = rt.root.clone();
        drop(rt);
        rt = Runtime::open(&root).unwrap();
        rt.recover_on_startup().unwrap();
    }

    let edit = edit_and_run(&mut rt, &source, &original);
    assert!(!edit.in_source() && !edit.inherits_workspace() && edit.retained_workspace().is_none());
    assert_eq!(edit.config.environment.is_some(), git);
    assert_eq!(edit.plan.environment.selected, rt.state.mode.compile_view().environment_baseline);
    assert!(edit.plan.environment.previous_launch.is_none());
    assert_eq!(edit.execution.before, edit.expected_source_head);
    assert_ne!(edit.execution.worktree, old.worktree);
    assert!(!path.exists() && !source.join("revised.txt").exists());
    assert!(edit.fork_source().is_some());
    assert_ne!(edit.execution.session_id, old.session_id);
    assert!(rt.jobs().unwrap().is_empty());
    deliver_batch(&mut rt);
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.phase, "completed");
    for (name, expected) in [
        ("revised.txt", "delivered|external|later"),
        ("change.txt", "delivered"),
        ("tracked.txt", "external"),
        ("later.txt", "later"),
    ] {
        assert_eq!(fs::read_to_string(source.join(name)).unwrap(), expected);
    }
    assert!(!source.join("deleted.txt").exists());
    let replay = rt.store.load(&rt.state.run_id).unwrap();
    assert!(replay.is_standalone(&edit.execution));
    assert_eq!(
        serde_json::to_value(replay.executions[0].clone_without_output()).unwrap(),
        metadata
    );
    assert_eq!(log(&rt, &old.id), first_log);
}

#[test]
fn delivered_private_edit_runs_after_checkout_cleanup() {
    check_cleaned_edit(true, Cleanup::Complete);
}

#[test]
fn delivered_private_edit_runs_after_cleanup_and_restart() {
    check_cleaned_edit(true, Cleanup::Restart);
}

#[test]
fn delivered_private_edit_ignores_orphaned_slot_metadata() {
    check_cleaned_edit(true, Cleanup::CheckoutOnly);
}

#[test]
fn delivered_private_edit_rebuilds_plain_source_after_reclamation() {
    check_cleaned_edit(false, Cleanup::Complete);
}

#[test]
fn delivered_shared_edit_runs_in_source_without_a_private_layout() {
    let (_temp, source, mut rt, original) = delivered_node(true, false);
    let edit = edit_and_run(&mut rt, &source, &original);
    assert!(edit.in_source() && edit.config.environment.is_none());
    assert_eq!(Path::new(&edit.execution.worktree), source);
    assert_eq!(edit.execution.session_id, original.execution.session_id);
    assert!(edit.fork_source().is_none());
    assert_eq!(
        fs::read_to_string(source.join("revised.txt")).unwrap(),
        "delivered|external|later"
    );
    assert!(rt.jobs().unwrap().is_empty());
    assert_eq!(rt.state.phase, "completed");
}
