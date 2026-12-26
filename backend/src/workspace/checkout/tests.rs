use super::*;
use std::cell::Cell;

struct Fixture {
    _temp: tempfile::TempDir,
    source: PathBuf,
    run: PathBuf,
    base: String,
}

impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("source");
        fs::create_dir(&source).unwrap();
        fs::write(source.join("file"), "initial\n").unwrap();
        let base = snapshot_repository(&source).unwrap();
        let run = temp
            .path()
            .join(".pi-n-worktrees")
            .join(uuid::Uuid::new_v4().to_string());
        Self {
            _temp: temp,
            source,
            run,
            base,
        }
    }

    fn parent(&self, label: &str) -> String {
        let path = self.run.join(crate::compiler::node_id(label));
        prepare(&self.source, &path, &self.base, &[]).unwrap();
        fs::write(path.join("file"), format!("{label}\n")).unwrap();
        snapshot_node(&path, &self.source, label).unwrap()
    }
}

#[test]
fn checkout_admission_never_allocates_a_slot_and_source_bypasses_writers() {
    let input = Fixture::new();
    let target = input.run.join("worker");
    let request = || Request::project(&input.source, &target, &input.base, &[]);
    assert!(matches!(request().admit(), Ok(Admission::Separate(_))));
    assert!(!input.run.exists());
    for invalid in [
        Request {
            run_id: Some("not-a-run"),
            ..request()
        },
        Request {
            expected_source_head: "missing",
            ..request()
        },
    ] {
        let error = invalid
            .execute(
                |_, _, _| panic!("invalid input reached disk gate"),
                || panic!("invalid input reached resolver"),
            )
            .unwrap_err();
        assert!(matches!(error, PreparationError::Failed(_)));
        assert!(!input.run.exists());
    }
    let alias = input.source.join(".");
    let current = Request::project(&input.source, &alias, &input.base, &[])
        .execute(
            |_, _, _| panic!("source checkout"),
            || panic!("unexpected merge"),
        )
        .unwrap();
    assert_eq!(current, input.base);
    assert_eq!(fs::read(input.source.join("file")).unwrap(), b"initial\n");
}

#[test]
fn checkout_gate_rechecks_the_direct_parent_and_preserves_a_ready_slot_on_rejection() {
    let input = Fixture::new();
    let parent = input.parent("parent / scoped");
    let slot = input.run.join("child");
    prepare(&input.source, &slot, &input.base, &[]).unwrap();
    let calls = Cell::new(0);
    let shadow = shadow_use_lock(&shadow_repo_dir(&input.source).unwrap()).unwrap();
    let refs = host_ref_lock(&input.source).unwrap();
    let result = prepare_with_checkout_gate(
        &input.source,
        &slot,
        &input.base,
        &["parent / scoped".into()],
        &input.base,
        None,
        &[],
        true,
        |path, target, incremental| {
            assert!(shadow.try_write().is_ok() && refs.try_lock().is_ok());
            assert_eq!(path, slot);
            assert_eq!(target, parent);
            assert!(incremental);
            calls.set(calls.get() + 1);
            Err("checkout cancelled".into())
        },
        || panic!("a rejected checkout must never merge"),
    );
    assert!(
        matches!(result, Err(PreparationError::Failed(error)) if error == "checkout cancelled")
    );
    assert_eq!(calls.get(), 1);
    assert_eq!(fs::read(slot.join("file")).unwrap(), b"initial\n");
    crate::workspace_view::validate_ready(&slot, &input.source).unwrap();
    let checked = prepare(
        &input.source,
        &slot,
        &input.base,
        std::slice::from_ref(&parent),
    )
    .unwrap();
    assert_eq!(checked, parent);
    assert_eq!(fs::read(slot.join("file")).unwrap(), b"parent / scoped\n");
}

#[test]
fn missing_parent_reports_the_original_failure_even_if_base_restore_is_rejected() {
    let input = Fixture::new();
    let slot = input.run.join("child");
    let calls = Cell::new(0);
    let result = Request::project(&input.source, &slot, &input.base, &["missing".into()]).execute(
        |_, target, _| {
            assert_eq!(target, source::BASE_REF);
            calls.set(calls.get() + 1);
            Err("base denied".into())
        },
        || panic!("no parent to resolve"),
    );
    assert_eq!(calls.get(), 1);
    assert!(
        matches!(result, Err(PreparationError::Failed(error)) if error.contains("missing") && !error.contains("base denied"))
    );
}

#[test]
fn conflict_is_not_sealed_if_the_resolver_returns_without_finishing() {
    let input = Fixture::new();
    let heads = [input.parent("left"), input.parent("right")];
    let slot = input.run.join("join");
    let mut calls = 0;
    let result = Request::project(&input.source, &slot, &input.base, &heads).execute(
        checkout_space::check,
        || {
            calls += 1;
            assert_eq!(git(&slot, &["rev-parse", "MERGE_HEAD"])?, heads[1]);
            Ok(())
        },
    );
    assert_eq!(calls, 1);
    assert!(
        matches!(result, Err(PreparationError::Conflict(error)) if error.contains("clean merge"))
    );
    assert_eq!(
        git(&slot, &["diff", "--name-only", "--diff-filter=U"]).unwrap(),
        "file"
    );
    assert!(crate::workspace_view::validate_ready(&slot, &input.source).is_err());
}

#[test]
fn publication_composition_defers_the_visible_project_view() {
    let input = Fixture::new();
    let head = input.parent("left");
    let slot = input.run.join("composition");
    let prepared = prepare_composition(
        &input.source,
        &slot,
        &input.base,
        std::slice::from_ref(&head),
    )
    .unwrap();
    assert_eq!(prepared, head);
    assert_eq!(fs::read(slot.join("file")).unwrap(), b"left\n");
    assert!(!crate::workspace_view::is_bound(&slot));
    let node = input.run.join("node");
    prepare(&input.source, &node, &input.base, &[head]).unwrap();
    crate::workspace_view::validate_ready(&node, &input.source).unwrap();
}

#[test]
fn chained_host_objects_use_an_independent_fetch_for_base_and_parent() {
    let input = Fixture::new();
    let parent = input.parent("parent");
    let shadow = shadow_repo_dir(&input.source).unwrap();
    let alternate = shadow.join("objects/info/alternates");
    fs::create_dir_all(alternate.parent().unwrap()).unwrap();
    // Simulate a repository using a second object database. An empty extra
    // store suffices: the private checkout must not inherit the chain.
    let shared = input._temp.path().join("shared-objects");
    fs::create_dir_all(shared.join("pack")).unwrap();
    fs::write(
        &alternate,
        format!("{}\n", normalize_workspace_display_path(&shared)),
    )
    .unwrap();
    let slot = input.run.join("fetched");
    let head = prepare(&input.source, &slot, &input.base, &["parent".into()]).unwrap();
    assert_eq!(head, parent);
    assert!(!private_git_dir(&slot)
        .unwrap()
        .join("objects/info/alternates")
        .exists());
    verify_prepared_ancestor(&slot, &input.base).unwrap();
    assert_eq!(fs::read(slot.join("file")).unwrap(), b"parent\n");
}
