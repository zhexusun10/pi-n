use super::*;

#[test]
fn native_runtime_selectors_follow_external_chains_not_equal_replacement_bytes() {
    let temp = tempfile::tempdir().unwrap();
    let a = temp.path().join("a");
    let b = temp.path().join("b");
    for path in [&a, &b] {
        fs::create_dir(path).unwrap();
        fs::write(path.join("native"), "equal bytes").unwrap();
    }
    let outer = temp.path().join("outer");
    let inner = temp.path().join("inner");
    crate::path_safety::directory_link(&a, &inner);
    crate::path_safety::directory_link(&inner, &outer);
    let evidence = observed(&[&outer.join("native")], &[]);
    let files = Files::environment(&temp.path().join("store"), &[], &[]).unwrap();
    let version = uuid::Uuid::new_v4().to_string();
    files.capture_empty(&version).unwrap();
    let check = |e: &RuntimeEvidence| e.preflight(&files, &version, "workspace", &BTreeMap::new());
    check(&evidence).unwrap();
    crate::path_safety::remove_directory_link(&inner);
    crate::path_safety::directory_link(&b, &inner);
    assert!(check(&evidence)
        .unwrap_err()
        .contains("selector was redirected"));
    assert_eq!(fs::read_to_string(a.join("native")).unwrap(), "equal bytes");
    // Equivalent intermediate aliases are allowed: the original selector still
    // selects the same canonical file. We do not freeze link spelling/topology.
    let equivalent = temp.path().join("equivalent");
    crate::path_safety::directory_link(&a, &equivalent);
    crate::path_safety::remove_directory_link(&inner);
    crate::path_safety::directory_link(&equivalent, &inner);
    check(&evidence).unwrap();
    crate::path_safety::remove_directory_link(&outer);
    crate::path_safety::remove_directory_link(&inner);
    crate::path_safety::remove_directory_link(&equivalent);
}

#[test]
fn native_runtime_selectors_require_captured_state_links_before_restore() {
    let temp = tempfile::tempdir().unwrap();
    let work = temp.path().join("W");
    let state = temp.path().join("S");
    let host = temp.path().join("host");
    for path in [&work, &state, &host] {
        fs::create_dir(path).unwrap();
    }
    fs::write(host.join("native"), "bytes").unwrap();
    let external = temp.path().join("external-selector");
    let work_alias = temp.path().join("W-alias");
    crate::path_safety::directory_link(&host, &external);
    crate::path_safety::directory_link(&work, &work_alias);
    for root in [&work, &state] {
        crate::path_safety::directory_link(&external, &root.join("prefix"));
    }
    // This is a selector traversal fixture, not authority to snapshot an
    // external directory link as owned bytes. Only its external file is listed.
    let evidence = observed(
        &[
            &work_alias.join("prefix/native"),
            &state.join("prefix/native"),
        ],
        &[("workspace", &work_alias), ("state", &state)],
    );
    let files = Files::environment(&temp.path().join("store"), &[], &[]).unwrap();
    let version = uuid::Uuid::new_v4().to_string();
    files.capture_empty(&version).unwrap();
    for root in [&work, &state] {
        crate::path_safety::remove_directory_link(&root.join("prefix"));
        fs::remove_dir(root).unwrap();
    }
    let roots = BTreeMap::from([("workspace".into(), work), ("state".into(), state)]);
    // The external bytes still match, but no recorded state link can select them.
    let error = evidence.preflight(&files, &version, "state", &roots).unwrap_err();
    assert!(error.contains("no captured state path: state:prefix"), "{error}");
    assert!(roots.values().all(|root| !root.exists()));
    crate::path_safety::remove_directory_link(&work_alias);
    crate::path_safety::remove_directory_link(&external);
}

#[test]
fn native_runtime_selectors_reject_a_target_redirected_after_the_probe() {
    let temp = tempfile::tempdir().unwrap();
    let a = temp.path().join("a");
    let b = temp.path().join("b");
    for path in [&a, &b] {
        fs::create_dir(path).unwrap();
        fs::write(path.join("native"), "equal bytes").unwrap();
    }
    let recorded = text(&canonical(&a.join("native")).unwrap());
    let output = framed_probe(&probe(&[Path::new(&recorded)]));
    fs::rename(&a, temp.path().join("original-a")).unwrap();
    crate::path_safety::directory_link(&b, &a);
    assert!(RuntimeEvidence::from_probe(&output, &[])
        .unwrap_err()
        .contains("target changed during observation"));
    crate::path_safety::remove_directory_link(&a);
}

#[cfg(unix)]
#[test]
fn native_runtime_selectors_follow_relative_owned_interpreter_links() {
    let temp = tempfile::tempdir().unwrap();
    let work = temp.path().join("W");
    let host = temp.path().join("host");
    fs::create_dir_all(work.join("env/bin")).unwrap();
    fs::create_dir(&host).unwrap();
    fs::write(host.join("native"), "native bytes").unwrap();
    let alias = temp.path().join("selected-host");
    crate::path_safety::directory_link(&host, &alias);
    std::os::unix::fs::symlink("../../../selected-host/native", work.join("env/bin/python"))
        .unwrap();
    let evidence = observed(&[&work.join("env/bin/python")], &[("workspace", &work)]);
    let files = Files::environment(&temp.path().join("store"), &[], &[]).unwrap();
    let version = uuid::Uuid::new_v4().to_string();
    files.capture_empty(&version).unwrap();
    fs::remove_dir_all(&work).unwrap();
    evidence
        .preflight(
            &files,
            &version,
            "workspace",
            &BTreeMap::from([("workspace".into(), work)]),
        )
        .unwrap();
    crate::path_safety::remove_directory_link(&alias);
}

#[test]
fn native_runtime_selector_metadata_is_bounded_complete_and_validated_without_io() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("native");
    fs::write(&path, "input").unwrap();
    let evidence = observed(&[&path], &[]);
    let valid = serde_json::to_value(&evidence).unwrap();
    fs::remove_file(&path).unwrap();
    evidence.validate().unwrap(); // Metadata validation never resolves selectors.
    let selector = valid["selectors"][0].clone();
    for invalid in [
        serde_json::Value::Null,
        serde_json::json!([]),
        serde_json::json!([selector.clone(), selector.clone()]),
        serde_json::json!([{"path":"relative", "target":selector["target"]}]),
        serde_json::json!([{"path":selector["path"], "target":text(&temp.path().join("unobserved"))}]),
    ] {
        let mut value = valid.clone();
        value["selectors"] = invalid;
        assert!(!serde_json::from_value::<RuntimeEvidence>(value)
            .is_ok_and(|evidence| evidence.validate().is_ok()));
    }
    let mut huge = valid;
    huge["selectors"] = serde_json::json!(vec![selector; 129]);
    assert!(serde_json::from_value::<RuntimeEvidence>(huge)
        .unwrap()
        .validate()
        .is_err());
}

#[test]
fn native_runtime_probe_records_current_selectors_without_rewriting_launch() {
    use std::process::Command;
    let temp = tempfile::tempdir().unwrap();
    let work = temp.path().join("W");
    fs::create_dir(&work).unwrap();
    git2::Repository::init(&work).unwrap();
    let prefix = work.join("env");
    let mut create = Command::new(if cfg!(windows) { "python" } else { "python3" });
    create
        .args(["-m", "venv", "--copies", "--without-pip"])
        .arg(&prefix);
    crate::environment::controlled_output(create).unwrap();
    let roots = [("workspace", work.as_path())];
    let binding =
        super::super::super::verify(&work, "workspace", "env", "venv", false, &roots).unwrap();
    assert_eq!(binding.runtime_evidence.schema, 1);
    let python = super::super::super::interpreter(&prefix, "venv");
    let mut launch = crate::environment_automatic::resolve(&work, false)
        .unwrap()
        .0
        .unwrap()
        .launch;
    launch.entry = text(&python);
    launch.path.insert(0, text(python.parent().unwrap()));
    launch.environment = Some(binding);
    let bytes = serde_json::to_vec(&launch).unwrap();
    super::super::super::validate_launch(&work, &launch, false).unwrap();
    assert_eq!(serde_json::to_vec(&launch).unwrap(), bytes);
}
