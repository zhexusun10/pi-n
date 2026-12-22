use super::*;
fn setup() -> (tempfile::TempDir, PathBuf, PathBuf, LaunchConfig, String) {
    setup_with_context()
}
fn setup_with_context() -> (tempfile::TempDir, PathBuf, PathBuf, LaunchConfig, String) {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("workspace");
    fs::create_dir(&root).unwrap();
    git2::Repository::init(&root).unwrap();
    let policy = crate::environment_automatic::resolve(&root, false)
        .unwrap()
        .0
        .unwrap();
    let launch = policy.launch.expanded(&root);
    let session = temp.path().join("session");
    let generation = Uuid::new_v4().to_string();
    context(&root, &generation, &launch, &session, false).unwrap();
    (temp, root, session, launch, generation)
}

#[test]
fn observer_source_binding_is_immutable_and_missing_source_cannot_be_adopted() {
    let (temp, root, session, launch, generation) = setup();
    let source = temp.path().join("source");
    fs::create_dir_all(&source).unwrap();
    let file = session.join(format!("environment-observer-{generation}.json"));
    let legacy = fs::read(&file).unwrap();
    assert!(context_with_source(
        &root,
        None,
        Some(&source),
        &generation,
        &launch,
        &session,
        false,
    )
    .is_err());
    assert_eq!(fs::read(&file).unwrap(), legacy);
    let mut changed = launch.clone();
    changed
        .variables
        .insert("BUSINESS".into(), "changed".into());
    assert!(context_with_source(
        &root,
        None,
        Some(&source),
        &generation,
        &changed,
        &session,
        false
    )
    .is_err());
    let generation = Uuid::new_v4().to_string();
    let file = context_with_source(
        &root,
        None,
        Some(&source),
        &generation,
        &launch,
        &session,
        true,
    )
    .unwrap();
    let current = fs::read(&file).unwrap();
    let context: Context = serde_json::from_slice(&current).unwrap();
    assert_eq!(
        context.source.as_deref(),
        Some(text(&canonical(&source).unwrap()).as_str())
    );
    assert!(context_with_source(
        &root,
        None,
        Some(&root),
        &generation,
        &launch,
        &session,
        true
    )
    .is_err());
    assert_eq!(fs::read(&file).unwrap(), current);
}

#[test]
fn copied_venv_activation_cannot_run_or_modify_the_source_environment_through_observed_tools() {
    let (temp, root, _session, launch, generation) = setup();
    let source = temp.path().join("source project");
    fs::create_dir_all(&source).unwrap();
    let source_env = source.join("custom-python");
    let private_env = root.join("custom-python");
    let python = python(&launch);
    let mut create = Command::new(&python);
    create
        .args(["-m", "venv", "--without-pip"])
        .arg(&source_env);
    environment::controlled_output(create).unwrap();
    fs::create_dir_all(&private_env).unwrap();
    crate::native_copy::copy_tree(&source_env, &private_env, |_| false).unwrap();
    let activation = if cfg!(windows) {
        "Scripts/activate"
    } else {
        "bin/activate"
    };
    let original = fs::read(source_env.join(activation)).unwrap();
    let quote = |value: &str| format!("'{}'", value.replace('\\', "/").replace('\'', "'\\''"));
    let script =
        "import json,sys; print(json.dumps({'executable':sys.executable,'prefix':sys.prefix}))";
    let mut bash = Command::new(&launch.shell);
    bash.args([
        "--noprofile",
        "--norc",
        "-c",
        &format!(
            "source {} && python -c {}",
            quote(&text(&private_env.join(activation))),
            quote(script)
        ),
    ])
    .current_dir(&root)
    .env_remove("BASH_ENV")
    .env_remove("ENV")
    .env("PYTHONDONTWRITEBYTECODE", "1");
    let output: serde_json::Value =
        serde_json::from_slice(&environment::controlled_output(bash).unwrap()).unwrap();
    assert!(
        crate::path_identity::same_path(Path::new(output["prefix"].as_str().unwrap()), &source_env),
        "a standard copied activation still selects its original prefix"
    );
    let session = temp.path().join("guarded-session");
    let observer = context_with_source(
        &root,
        None,
        Some(&source),
        &generation,
        &launch,
        &session,
        true,
    )
    .unwrap();
    let marker = source_env.join("must-not-be-written");
    let source_alias = temp.path().join("source-alias");
    crate::path_safety::directory_link(&source, &source_alias);
    for executable in [
        PathBuf::from(output["executable"].as_str().unwrap()),
        interpreter(&source_alias.join("custom-python"), "venv"),
    ] {
        let error = tool(vec![
            text(&observer),
            "python".into(),
            text(&executable),
            "-c".into(),
            "import pathlib,sys; pathlib.Path(sys.argv[1]).write_text('source modified')".into(),
            text(&marker),
        ])
        .unwrap_err();
        assert!(
            error.contains("Source-bound environment tool") && error.contains("Recreate/install"),
            "{error}"
        );
        assert!(!marker.exists());
    }
    assert_eq!(fs::read(source_env.join(activation)).unwrap(), original);
    assert_eq!(fs::read(private_env.join(activation)).unwrap(), original);
    // Direct local interpreter use remains valid; do not turn a copied
    // activation diagnostic into a blanket ban on private/ambient Python.
    assert_eq!(tool(vec![text(&observer), "python".into(), text(&interpreter(&private_env, "venv")), "-I".into(), "-c".into(),
            "import pathlib,sys; assert pathlib.Path(sys.prefix).resolve()==pathlib.Path(sys.argv[1]).resolve()".into(), text(&private_env)]).unwrap(), 0);
    assert_eq!(
        tool(vec![
            text(&observer),
            "python".into(),
            python,
            "-c".into(),
            "pass".into()
        ])
        .unwrap(),
        0
    );
    // Deleting a local environment after activation must not silently
    // authorize the stale source prefix again.
    fs::remove_dir_all(&private_env).unwrap();
    let error = tool(vec![
        text(&observer),
        "python".into(),
        text(&interpreter(&source_env, "venv")),
        "-c".into(),
        "import pathlib,sys; pathlib.Path(sys.argv[1]).write_text('source modified')".into(),
        text(&marker),
    ])
    .unwrap_err();
    assert!(error.contains("Source-bound environment tool"), "{error}");
    assert!(!marker.exists());
    assert_eq!(fs::read(source_env.join(activation)).unwrap(), original);
    reject_source_environment_tool(
        &source,
        Some(&text(&source)),
        &interpreter(&source_env, "venv"),
    )
    .unwrap();
}

#[test]
fn ownership_accepts_native_path_forms_and_trusted_workspace_root_aliases() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("workspace 中文 space");
    fs::create_dir_all(root.join("tools/existing-env")).unwrap();
    let alias = temp.path().join("workspace-alias");
    crate::path_safety::directory_link(&root, &alias);
    let roots = [
        root.clone(),
        root.canonicalize().unwrap(),
        canonical(&root).unwrap(),
        alias,
    ];
    for root in &roots {
        for prefix_root in &roots {
            for name in ["tools/existing-env", "new/nested/env"] {
                assert_eq!(owned(root, &prefix_root.join(name)).unwrap(), name);
            }
            assert!(
                owned(root, prefix_root).is_err(),
                "the workspace itself is not an environment"
            );
        }
        let args = private_conda_args(&["create".into(), "--name=business".into()], root).unwrap();
        assert_eq!(
            args,
            vec![
                "create".to_string(),
                "--prefix".into(),
                text(&root.join(".environments/business"))
            ]
        );
    }
}

#[test]
fn ownership_tries_the_next_root_only_for_non_membership() {
    let temp = tempfile::tempdir().unwrap();
    let project = temp.path().join("project");
    let state = temp.path().join("state");
    fs::create_dir(&state).unwrap();
    fs::create_dir(&project).unwrap();
    let prefix = state.join("env");
    assert_eq!(owned_any(&roots(&project, Some(&state)), &prefix).unwrap(), ("state".into(), "env".into()));

    let missing = temp.path().join("must belong to this workspace");
    let failure = owned(&missing, &prefix).unwrap_err();
    assert_eq!(owned_any(&roots(&missing, Some(&state)), &prefix), Err(failure));
}

#[test]
fn ownership_normalization_does_not_hide_traversal_child_links_or_excluded_scopes() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("workspace");
    let outside = temp.path().join("workspace-sibling");
    fs::create_dir(&root).unwrap();
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("marker"), "retained").unwrap();
    fs::write(root.join("not-a-directory"), "retained").unwrap();
    let alias = temp.path().join("workspace-alias");
    crate::path_safety::directory_link(&root, &alias);
    crate::path_safety::directory_link(&outside, &root.join("redirected"));
    crate::path_safety::directory_link(&root, &root.join("redirected-root"));
    for prefix_root in [&root, &alias] {
        for name in [
            "missing/../env",
            "redirected/env",
            "redirected-root/env",
            ".runtime-cache/env",
            ".agent-home/env",
            ".pi/env",
            "not-a-directory",
        ] {
            assert!(
                owned(&canonical(&root).unwrap(), &prefix_root.join(name)).is_err(),
                "{name}"
            );
        }
    }
    assert!(owned(&root, &outside.join("env"))
        .unwrap_err()
        .contains("workspace"));
    assert_eq!(
        fs::read_to_string(outside.join("marker")).unwrap(),
        "retained"
    );
}

fn python(launch: &LaunchConfig) -> String {
    for directory in &launch.path {
        let path = Path::new(directory).join(if cfg!(windows) {
            "python.exe"
        } else {
            "python3"
        });
        if path.is_file() {
            return text(&path);
        }
    }
    panic!("Native Python required for the focused discovery test");
}
fn create(root: &Path, session: &Path, launch: &LaunchConfig, name: &str) {
    let path = root.join(name);
    let observer = fs::read_dir(session)
        .unwrap()
        .filter_map(Result::ok)
        .find(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with("environment-observer-")
        })
        .unwrap()
        .path();
    assert_eq!(
        tool(vec![
            text(&observer),
            "python".into(),
            python(launch),
            "-m".into(),
            "venv".into(),
            text(&path)
        ])
        .unwrap(),
        0
    );
}
#[test]
fn best_effort_allows_ambient_tool_exploration_and_package_commands() {
    let (temp, root, _session, launch, generation) = setup();
    let session = temp.path().join("best-effort-session");
    let observer = context(&root, &generation, &launch, &session, true).unwrap();
    let python = python(&launch);
    assert_eq!(
        tool(vec![
            text(&observer),
            "python".into(),
            python.clone(),
            "--version".into(),
        ])
        .unwrap(),
        0
    );
    // Temporary per-command configuration is business state, not a change
    // to L. Observation must not reset it to the original launch values.
    assert_eq!(
        tool(vec![
            text(&observer),
            "python".into(),
            python.clone(),
            "-c".into(),
            "import json,os,sys; assert os.environ.get('HOME') == json.loads(sys.argv[1])".into(),
            serde_json::to_string(&std::env::var("HOME").ok()).unwrap(),
        ])
        .unwrap(),
        0
    );
    // The adapter must not reject an ambient interpreter merely because the
    // pip target is outside the managed workspace. pip itself may reject the
    // disposable dry-run request; that is business command status, not Runtime policy.
    assert!(tool(vec![
        text(&observer),
        "python".into(),
        python,
        "-m".into(),
        "pip".into(),
        "install".into(),
        "--dry-run".into(),
        "--no-index".into(),
        "--target".into(),
        temp.path().join("ambient-target").to_string_lossy().into(),
        "not-a-real-package".into(),
    ])
    .is_ok());
}
#[test]
fn empty_and_configuration_files_do_not_bind_or_create_an_environment() {
    let (_temp, root, session, launch, generation) = setup();
    fs::write(root.join(".env"), "NOT_AN_ENVIRONMENT=1").unwrap();
    fs::write(
        root.join("environment.yml"),
        "name: future\ndependencies: [python]",
    )
    .unwrap();
    let next = resolve(&root, &launch, &session, &generation).unwrap();
    assert!(next.environment.is_none());
    assert!(!root.join(".venv").exists());
}
#[test]
fn relative_conda_lookup_uses_the_business_workspace() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().join("workspace");
    fs::create_dir_all(workspace.join("tools")).unwrap();
    let name = if cfg!(windows) { "conda.exe" } else { "conda" };
    let tool = workspace.join("tools").join(name);
    fs::write(&tool, "not executed").unwrap();
    assert_eq!(
        find_conda(&["tools".into()], &workspace).unwrap(),
        text(&canonical(&tool).unwrap())
    );
    assert!(find_conda(&["missing".into()], &workspace).is_err());
    fs::write(workspace.join(name), "not executed").unwrap();
    assert_eq!(
        find_conda(&[String::new()], &workspace).unwrap(),
        text(&canonical(&workspace.join(name)).unwrap())
    );
}

#[test]
fn verified_private_switches_follow_the_used_root_without_external_fallback() {
    let (temp, workspace, _, mut launch, _) = setup();
    let bootstrap = python(&launch);
    let state = temp.path().join("state");
    fs::create_dir(&state).unwrap();
    for (label, root) in [("workspace", &workspace), ("state", &state)] {
        let prefix = root.join("same-env");
        let mut command = Command::new(&bootstrap);
        command.args(["-m", "venv", "--without-pip"]).arg(&prefix);
        environment::controlled_output(command).unwrap();
        fs::write(prefix.join("local-patch"), label).unwrap();
    }
    for label in ["workspace", "state", "workspace"] {
        let root = if label == "workspace" {
            &workspace
        } else {
            &state
        };
        let prefix = root.join("same-env");
        let generation = Uuid::new_v4().to_string();
        let session = temp.path().join(&generation);
        let observer = context_with_state(
            &workspace,
            Some(&state),
            &generation,
            &launch.expanded(&workspace),
            &session,
            true,
        )
        .unwrap();
        assert_eq!(tool(vec![text(&observer), "python".into(), text(&interpreter(&prefix, "venv")),
                "-I".into(), "-c".into(), "import pathlib,sys; p=pathlib.Path(sys.prefix); assert p.resolve()==pathlib.Path(sys.argv[1]).resolve(); assert (p/'local-patch').read_text()==sys.argv[2]".into(),
                text(&prefix), label.into()]).unwrap(), 0);
        launch = resolve_for_policy_with_state(
            &workspace,
            Some(&state),
            &launch,
            &session,
            &generation,
            false,
            true,
        )
        .unwrap();
        let binding = launch
            .environment
            .as_ref()
            .expect("unique verified private use must not be classified as an external switch");
        assert_eq!(binding.root.as_deref(), Some(label));
        assert_eq!(binding.prefix, "same-env");
        validate_launch_with_state(&workspace, Some(&state), &launch, false).unwrap();
        assert!(
            launch.ambient_hints.is_empty(),
            "a private interpreter symlink must not create a host-interpreter hint"
        );
        assert_eq!(launch.owned_scopes.as_ref().unwrap().len(), 2);
        for (name, root) in [("workspace", &workspace), ("state", &state)] {
            assert_eq!(
                fs::read_to_string(root.join("same-env/local-patch")).unwrap(),
                name,
                "switching does not copy or reset either private environment"
            );
        }
    }
    // A receipt alone is not proof: losing native metadata before drain
    // must still unbind rather than adopt the switched prefix.
    let generation = Uuid::new_v4().to_string();
    let session = temp.path().join(&generation);
    let observer = context_with_state(
        &workspace,
        Some(&state),
        &generation,
        &launch.expanded(&workspace),
        &session,
        true,
    )
    .unwrap();
    assert_eq!(
        tool(vec![
            text(&observer),
            "python".into(),
            text(&interpreter(&state.join("same-env"), "venv")),
            "-I".into(),
            "-c".into(),
            "pass".into()
        ])
        .unwrap(),
        0
    );
    let metadata = state.join("same-env/pyvenv.cfg");
    let original = fs::read(&metadata).unwrap();
    fs::remove_file(&metadata).unwrap();
    let unverified = resolve_for_policy_with_state(
        &workspace,
        Some(&state),
        &launch,
        &session,
        &generation,
        false,
        true,
    )
    .unwrap();
    assert!(unverified.environment.is_none());
    assert_eq!(unverified.owned_scopes, launch.owned_scopes);
    fs::write(&metadata, original).unwrap();

    for external in [false, true] {
        let generation = Uuid::new_v4().to_string();
        let session = temp.path().join(&generation);
        let observer = context_with_state(
            &workspace,
            Some(&state),
            &generation,
            &launch.expanded(&workspace),
            &session,
            true,
        )
        .unwrap();
        let programs = if external {
            vec![PathBuf::from(&bootstrap)]
        } else {
            vec![
                interpreter(&workspace.join("same-env"), "venv"),
                interpreter(&state.join("same-env"), "venv"),
            ]
        };
        for program in programs {
            assert_eq!(
                tool(vec![
                    text(&observer),
                    "python".into(),
                    text(&program),
                    "-I".into(),
                    "-c".into(),
                    "pass".into()
                ])
                .unwrap(),
                0
            );
        }
        let next = resolve_for_policy_with_state(
            &workspace,
            Some(&state),
            &launch,
            &session,
            &generation,
            false,
            true,
        )
        .unwrap();
        assert!(
            next.environment.is_none(),
            "external or ambiguous use must remain unbound"
        );
        assert_eq!(next.owned_scopes, launch.owned_scopes);
    }
}

#[test]
fn environment_switching_and_unbinding_preserve_project_and_relative_business_paths() {
    let (temp, root, _session, mut launch, _) = setup();
    let python = python(&launch);
    let mut business = vec![
        "{workspace}/tools".into(),
        "relative-bin".into(),
        String::new(),
    ];
    business.extend(launch.path.clone());
    launch.path = business.clone();
    launch.unbound_path = Some(business.clone());
    for name in ["first-env", "second-env"] {
        let session = temp.path().join(format!("session-{name}"));
        let generation = Uuid::new_v4().to_string();
        let observer =
            context(&root, &generation, &launch.expanded(&root), &session, true).unwrap();
        assert_eq!(
            tool(vec![
                text(&observer),
                "python".into(),
                python.clone(),
                "-m".into(),
                "venv".into(),
                "--without-pip".into(),
                text(&root.join(name))
            ])
            .unwrap(),
            0
        );
        let switching = launch.environment.is_some();
        launch = resolve_for_policy(&root, &launch, &session, &generation, false, true).unwrap();
        if switching {
            // Using another interpreter during a bound turn retains the
            // existing best-effort unbound decision, not automatic authority.
            assert!(launch.environment.is_none());
            assert_eq!(launch.path, business);
            let session = temp.path().join(format!("activate-{name}"));
            let generation = Uuid::new_v4().to_string();
            let observer =
                context(&root, &generation, &launch.expanded(&root), &session, true).unwrap();
            assert_eq!(
                tool(vec![
                    text(&observer),
                    "python".into(),
                    text(&interpreter(&root.join(name), "venv")),
                    "-c".into(),
                    "pass".into()
                ])
                .unwrap(),
                0
            );
            launch =
                resolve_for_policy(&root, &launch, &session, &generation, false, true).unwrap();
        }
        assert_eq!(launch.environment.as_ref().unwrap().prefix, name);
        assert!(launch.path[0].contains(name));
        assert_eq!(
            &launch.path[1..],
            business.as_slice(),
            "activation must not drop project tools or accumulate old prefixes"
        );
    }
    let unbound = unbound_launch(&launch).unwrap();
    assert!(unbound.environment.is_none());
    assert_eq!(unbound.path, business);
    assert_eq!(unbound.unbound_path, launch.unbound_path);
}

#[test]
fn business_created_custom_venv_binds_from_receipt_and_actual_native_prefix() {
    let (temp, root, session, launch, generation) = setup();
    let alias = temp.path().join("workspace-alias");
    crate::path_safety::directory_link(&root, &alias);
    create(&alias, &session, &launch, "business-env");
    let next = resolve(&root, &launch, &session, &generation).unwrap();
    assert_eq!(next.environment.as_ref().unwrap().prefix, "business-env");
    assert_eq!(next.environment.as_ref().unwrap().kind, "venv");
    assert!(next.entry.contains("business-env"));
    assert!(next.variables.contains_key("VIRTUAL_ENV"));
    assert_ne!(next, launch);
    validate_launch(&root, &next, true).unwrap();
    let mut damaged = next.clone();
    damaged.environment.as_mut().unwrap().abi = "a".repeat(40);
    assert!(validate_launch(&root, &damaged, true)
        .unwrap_err()
        .contains("unsafe startup"));
    let entry = interpreter(&root.join("business-env"), "venv");
    assert_eq!(tool(vec![text(&session.join(format!("environment-observer-{generation}.json"))), "python".into(), text(&entry), "-c".into(), "import sys,pathlib; assert pathlib.Path(sys.prefix).resolve()==pathlib.Path(sys.argv[1]).resolve()".into(), text(&root.join("business-env"))]).unwrap(), 0);
    let empty_session = session.join("followup");
    fs::create_dir(&empty_session).unwrap();
    let unchanged = resolve(&root, &next, &empty_session, &Uuid::new_v4().to_string()).unwrap();
    assert_eq!(next, unchanged, "No metadata-only version increment");
}
#[test]
fn ambiguous_creations_stale_receipts_and_unobserved_directories_fail_without_user_authority() {
    let (_temp, root, session, launch, generation) = setup();
    create(&root, &session, &launch, "first");
    let unknown = session.join("unknown");
    fs::create_dir(&unknown).unwrap();
    assert!(resolve(&root, &launch, &unknown, &generation)
        .unwrap_err()
        .contains("Unobserved"));
    let stale_generation = Uuid::new_v4().to_string();
    let stale = session
        .join("environment-observations")
        .join(&stale_generation);
    fs::create_dir_all(&stale).unwrap();
    let receipt = fs::read_dir(session.join("environment-observations").join(&generation))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    fs::copy(receipt, stale.join("stale.json")).unwrap();
    assert!(resolve(&root, &launch, &session, &stale_generation)
        .unwrap_err()
        .contains("Stale"));
    create(&root, &session, &launch, "second");
    assert!(resolve(&root, &launch, &session, &generation)
        .unwrap_err()
        .contains("Ambiguous"));
    let unbound = resolve_for_policy(&root, &launch, &session, &generation, false, true).unwrap();
    assert!(unbound.environment.is_none());
    assert_eq!(
        unbound.owned_scopes.unwrap(),
        vec![
            EnvironmentScope {
                root: "workspace".into(),
                path: "first".into()
            },
            EnvironmentScope {
                root: "workspace".into(),
                path: "second".into()
            },
        ],
        "ambiguity must not release either observed environment into project Git"
    );
}
#[test]
fn python_application_arguments_do_not_create_environment_authority() {
    let (temp, root, _, launch, _) = setup();
    let bootstrap = python(&launch);
    let inactive = root.join("inactive");
    let mut create = Command::new(&bootstrap);
    create.args(["-m", "venv", "--without-pip"]).arg(&inactive);
    environment::controlled_output(create).unwrap();
    let script = root.join("business.py");
    fs::write(
        &script,
        "import sys; assert sys.argv[1:3] == ['-m', 'venv']\n",
    )
    .unwrap();
    for mut args in [
        vec![
            "-c".into(),
            "import sys; assert sys.argv[1:3] == ['-m', 'venv']".into(),
        ],
        vec![text(&script)],
        vec!["--".into(), text(&script)],
    ] {
        args.extend(["-m".into(), "venv".into(), text(&inactive)]);
        let generation = Uuid::new_v4().to_string();
        let session = temp.path().join(&generation);
        let observer = context(&root, &generation, &launch, &session, true).unwrap();
        let mut invocation = vec![text(&observer), "python".into(), bootstrap.clone()];
        invocation.extend(args);
        assert_eq!(tool(invocation).unwrap(), 0);
        let next = resolve_for_policy(&root, &launch, &session, &generation, false, true).unwrap();
        assert!(
            next.environment.is_none(),
            "application argv must not manufacture a venv creation receipt"
        );
        assert!(next
            .owned_scopes
            .as_ref()
            .unwrap()
            .iter()
            .any(|scope| scope.root == "workspace" && scope.path == "inactive"));
    }
    // Real module invocation still records creation, including valued
    // interpreter options and compact/grouped short-option spelling.
    let generation = Uuid::new_v4().to_string();
    let session = temp.path().join(&generation);
    let observer = context(&root, &generation, &launch, &session, true).unwrap();
    let created = root.join("created-with-options");
    assert_eq!(
        tool(vec![
            text(&observer),
            "python".into(),
            bootstrap.clone(),
            "-W".into(),
            "ignore".into(),
            "-X".into(),
            "utf8".into(),
            "--check-hash-based-pycs".into(),
            "default".into(),
            "-IBmvenv".into(),
            "--without-pip".into(),
            text(&created)
        ])
        .unwrap(),
        0
    );
    let next = resolve_for_policy(&root, &launch, &session, &generation, false, true).unwrap();
    assert_eq!(next.environment.unwrap().prefix, "created-with-options");

    let generation = Uuid::new_v4().to_string();
    let session = temp.path().join(&generation);
    let observer = context(&root, &generation, &launch, &session, false).unwrap();
    assert_eq!(
        tool(vec![
            text(&observer),
            "python".into(),
            bootstrap.clone(),
            "-c".into(),
            "pass".into(),
            "-m".into(),
            "pip".into(),
            "install".into(),
            "business-argument".into()
        ])
        .unwrap(),
        0,
        "application arguments must not trigger legacy pip policy checks"
    );
    let error = tool(vec![
        text(&observer),
        "python".into(),
        bootstrap,
        "-mpip".into(),
        "install".into(),
        "--dry-run".into(),
        "--no-index".into(),
        "not-a-real-package".into(),
    ])
    .unwrap_err();
    assert!(
        error.contains("host interpreter"),
        "compact module spelling must retain the legacy host-write guard: {error}"
    );
}

#[test]
fn python_module_options_do_not_scan_option_values_or_application_argv() {
    let args = |values: &[&str]| {
        values
            .iter()
            .map(|value| (*value).to_string())
            .collect::<Vec<_>>()
    };
    for values in [
        vec!["-W", "-m", "venv", "target"],
        vec!["-X", "-m", "venv", "target"],
        vec!["-Icpass", "-m", "venv", "target"],
        vec!["-", "-m", "venv", "target"],
        vec!["--help", "-m", "venv", "target"],
        vec!["--unknown-option", "-m", "venv", "target"],
    ] {
        assert!(python_module(&args(&values)).is_none(), "{values:?}");
    }
    let application = args(&["-m", "business_module", "-m", "venv", "target"]);
    assert_eq!(
        python_module(&application),
        Some(("business_module", &application[2..]))
    );
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("workspace");
    fs::create_dir(&root).unwrap();
    let help = vec![
        "-mvenv".into(),
        text(&temp.path().join("outside")),
        "--help".into(),
    ];
    assert!(
        create_prefixes("python", &help, &root, None)
            .unwrap()
            .is_empty(),
        "help does not create an environment or request a write destination"
    );
}

#[test]
fn conda_run_application_options_are_not_manager_selectors() {
    let temp = tempfile::tempdir().unwrap();
    let cwd = temp.path();
    let args = |values: &[&str]| {
        values
            .iter()
            .map(|value| (*value).to_string())
            .collect::<Vec<_>>()
    };
    for invocation in [
        args(&[
            "run",
            "python",
            "business.py",
            "--prefix",
            "wrong",
            "--name",
            "wrong",
        ]),
        args(&[
            "run",
            "--cwd",
            "child-cwd",
            "python",
            "--prefix=wrong",
            "--name=wrong",
        ]),
        args(&[
            "--debug",
            "run",
            "--no-capture-output",
            "python",
            "--name",
            "wrong",
        ]),
        args(&["create", "--prefix", "existing", "--help"]),
    ] {
        assert!(
            conda_private_prefix(&invocation, cwd).is_none(),
            "child argv is not a prefix selector: {invocation:?}"
        );
        assert!(
            conda_environment_name(&invocation).is_none(),
            "child argv is not a name selector: {invocation:?}"
        );
    }
    let selected = args(&[
        "run",
        "--cwd",
        "child-cwd",
        "--prefix",
        "selected",
        "python",
        "--prefix",
        "wrong",
    ]);
    assert_eq!(
        conda_private_prefix(&selected, cwd),
        Some(cwd.join("selected"))
    );
    let named = args(&[
        "run", "--name", "selected", "python", "--prefix", "wrong", "--name", "wrong",
    ]);
    assert_eq!(conda_environment_name(&named), Some("selected"));
    assert!(conda_private_prefix(&named, cwd).is_none());
}

#[test]
fn conda_prefix_arguments_use_command_cwd_without_reinterpreting_environment_names() {
    let (temp, workspace, _, launch, _) = setup();
    let state = temp.path().join("state");
    let cwd = workspace.join("subproject");
    fs::create_dir(&state).unwrap();
    fs::create_dir(&cwd).unwrap();
    let arguments = |values: &[&str]| {
        values
            .iter()
            .map(|value| (*value).to_string())
            .collect::<Vec<_>>()
    };
    for args in [
        arguments(&["create", "--prefix", "env"]),
        arguments(&["install", "-p", "./env", "package"]),
        arguments(&["run", "--prefix=env", "--", "python"]),
        arguments(&["shell.bash", "activate", "./env"]),
    ] {
        let prefix = conda_private_prefix(&args, &cwd)
            .expect("explicit prefix is a path even without a slash");
        assert!(
            crate::path_identity::same_path(&prefix, &cwd.join("env")),
            "{prefix:?}"
        );
        let value = hint(
            "conda",
            Path::new(&python(&launch)),
            &args,
            &workspace,
            Some(&state),
            &cwd,
            &launch,
        )
        .unwrap();
        assert!(
            crate::path_identity::same_path(Path::new(&value.selector), &cwd.join("env")),
            "{}",
            value.selector
        );
    }
    for args in [
        arguments(&["create", "--name", "env"]),
        arguments(&["shell.bash", "activate", "env"]),
    ] {
        assert!(
            conda_private_prefix(&args, &cwd).is_none(),
            "a Conda name is not a cwd-relative prefix"
        );
    }
    let absolute = state.join("private-env");
    assert_eq!(
        conda_private_prefix(&["list".into(), "--prefix".into(), text(&absolute)], &cwd),
        Some(absolute)
    );
    assert!(conda_private_prefix(
        &arguments(&["run", "--", "python", "--prefix", "not-conda"]),
        &cwd
    )
    .is_none());
    assert!(
        conda_environment_name(&arguments(&["run", "--", "python", "--name", "not-conda"]))
            .is_none()
    );
}

#[test]
fn conda_prefix_receipt_uses_actual_cwd_not_a_same_named_state_scope() {
    const CHILD: &str = "PI_N_TEST_CONDA_PREFIX_OBSERVATION";
    if let Ok(args) = std::env::var(CHILD) {
        assert_eq!(tool(serde_json::from_str(&args).unwrap()).unwrap(), 0);
        return;
    }
    let (temp, workspace, session, launch, _) = setup();
    let state = temp.path().join("state");
    let cwd = workspace.join("subproject");
    fs::create_dir(&state).unwrap();
    fs::create_dir(&cwd).unwrap();
    let bootstrap = python(&launch);
    for (root, marker) in [(&cwd, "business cwd"), (&state, "not the selected prefix")] {
        let prefix = root.join("env");
        let mut create = Command::new(&bootstrap);
        create.args(["-m", "venv", "--without-pip"]).arg(&prefix);
        environment::controlled_output(create).unwrap();
        fs::write(prefix.join("marker"), marker).unwrap();
    }
    let generation = Uuid::new_v4().to_string();
    let context = context_with_state(
        &workspace,
        Some(&state),
        &generation,
        &launch,
        &session,
        true,
    )
    .unwrap();
    // A native Python command stands in for the package-manager invocation;
    // this exercises argv/cwd/receipt plumbing, NOT native Conda acceptance.
    // Both candidate prefixes are real, independently created Python venvs.
    let args = vec![text(&context), "conda".into(), bootstrap, "-c".into(),
            "import pathlib,sys; assert sys.argv[1]=='--prefix'; p=pathlib.Path(sys.argv[2]); assert (p/'marker').read_text()=='business cwd'".into(),
            "--prefix".into(), "./env".into()];
    let mut child = Command::new(std::env::current_exe().unwrap());
    child.current_dir(&cwd).env(CHILD, serde_json::to_string(&args).unwrap())
            .args(["--exact", "environment_discovery::tests::conda_prefix_receipt_uses_actual_cwd_not_a_same_named_state_scope", "--nocapture"]);
    environment::controlled_output(child).unwrap();
    let selected = resolve_for_policy_with_state(
        &workspace,
        Some(&state),
        &launch,
        &session,
        &generation,
        false,
        true,
    )
    .unwrap();
    let binding = selected.environment.unwrap();
    assert_eq!(binding.root.as_deref(), Some("workspace"));
    assert_eq!(binding.prefix, "subproject/env");
    assert_eq!(
        fs::read_to_string(state.join("env/marker")).unwrap(),
        "not the selected prefix"
    );
}

#[test]
fn native_conda_names_are_private_prefixes_and_never_host_base_or_a_name_search() {
    let (_temp, root, _session, _launch, _generation) = setup();
    let args = private_conda_args(
        &[
            "create".into(),
            "-n".into(),
            "business".into(),
            "--offline".into(),
        ],
        &root,
    )
    .unwrap();
    assert_eq!(
        args,
        vec![
            "create".to_string(),
            "--prefix".into(),
            text(&root.join(".environments/business")),
            "--offline".into()
        ]
    );
    for name in ["base", "root", "../shared", "other/shared", ""] {
        assert!(private_conda_args(&["install".into(), format!("--name={name}")], &root).is_err());
    }
    let nested = root.join("tools/unobserved");
    fs::create_dir_all(&nested).unwrap();
    fs::write(nested.join("pyvenv.cfg"), "home = unavailable").unwrap();
    let unknown = root.join("session");
    fs::create_dir(&unknown).unwrap();
    assert!(resolve(&root, &_launch, &unknown, &_generation)
        .unwrap_err()
        .contains("Unobserved"));
}

#[test]
fn shared_prefixes_and_host_package_mutation_are_refused_before_execution() {
    let (temp, _root, session, launch, _generation) = setup();
    let file = text(&session.join(format!("environment-observer-{}.json", _generation)));
    let python = python(&launch);
    let external = temp.path().join("shared");
    assert!(tool(vec![
        file.clone(),
        "python".into(),
        python.clone(),
        "-m".into(),
        "venv".into(),
        text(&external)
    ])
    .unwrap_err()
    .contains("workspace"));
    assert!(!external.exists());
    assert!(tool(vec![
        file.clone(),
        "python".into(),
        python.clone(),
        "-m".into(),
        "pip".into(),
        "--isolated".into(),
        "install".into(),
        "fake-no-network-package".into()
    ])
    .unwrap_err()
    .contains("host interpreter"));
    assert!(tool(vec![
        file.clone(),
        "python".into(),
        python.clone(),
        "-m".into(),
        "pip".into(),
        "install".into(),
        "--target".into(),
        text(&external),
        "fake-no-network-package".into()
    ])
    .unwrap_err()
    .contains("workspace"));
    assert!(tool(vec![
        file,
        "python".into(),
        python,
        "-m".into(),
        "pip".into(),
        "install".into(),
        "fake-no-network-package".into()
    ])
    .unwrap_err()
    .contains("host interpreter"));
}
