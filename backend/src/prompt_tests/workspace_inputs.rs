use super::*;

#[test]
fn list_files_and_list_skills_dispatch() {
    let temp = tempfile::TempDir::new().unwrap();
    let root = temp.path().join("runtime");
    let service = Arc::new(Service {
        runtime: Mutex::new(Runtime::open(&root).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });

    let repo = temp.path().join("repo");
    fs::create_dir_all(repo.join("src")).unwrap();
    fs::write(repo.join("src/main.rs"), "fn main() {}").unwrap();
    fs::write(repo.join("package.json"), "{}").unwrap();

    let skill_dir = repo.join(".agents").join("skills").join("my-skill");
    fs::create_dir_all(&skill_dir).unwrap();
    fs::write(
        skill_dir.join("SKILL.md"),
        "---\nname: my-skill\ndescription: Test skill description\n---\n# My Skill\n",
    )
    .unwrap();

    let files_res = dispatch(
        &service,
        "list_files",
        serde_json::json!({ "repository": repo.to_string_lossy() }),
    )
    .unwrap();
    let files: Vec<String> = serde_json::from_value(files_res["files"].clone()).unwrap();
    assert!(files.contains(&"package.json".to_string()));
    assert!(files.contains(&"src/main.rs".to_string()));

    let skills_res = dispatch(
        &service,
        "list_skills",
        serde_json::json!({ "repository": repo.to_string_lossy() }),
    )
    .unwrap();
    let skills: Vec<serde_json::Value> =
        serde_json::from_value(skills_res["skills"].clone()).unwrap();
    assert!(skills
        .iter()
        .any(|s| s["name"] == "my-skill" && s["scope"] == "workspace"));
}

#[test]
fn workspace_attachment_dispatch_preserves_originals() {
    let temp = tempfile::TempDir::new().unwrap();
    let root = temp.path().join("runtime");
    let service = Arc::new(Service {
        runtime: Mutex::new(Runtime::open(&root).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), std::sync::Condvar::new()),
        planning: AtomicBool::new(false),
        extension: temp.path().join("unused.ts"),
    });

    let repo = temp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();

    fs::write(repo.join("hello.txt"), "original unsaved work").unwrap();
    // Upload stores externally under runtime root and never touches the project directory.
    let write_res = dispatch(
        &service,
        "write_workspace_attachment",
        serde_json::json!({
            "repository": repo.to_string_lossy(),
            "filename": "hello.txt",
            "content": "aGVsbG8gd29ybGQ=",
        }),
    )
    .unwrap();
    assert_eq!(write_res["name"], "hello.txt");
    assert_eq!(write_res["external"], true);
    let uploaded = write_res["path"].as_str().unwrap();
    assert!(uploaded.contains("/attachment-inputs/"));
    assert_eq!(fs::read_to_string(uploaded).unwrap(), "hello world");
    assert!(!repo.join("pi-n-attachments").exists());
    assert_eq!(
        fs::read_to_string(repo.join("hello.txt")).unwrap(),
        "original unsaved work"
    );

    // A cross-platform basename is isolated below a new attachment ID outside the project.
    let traversal_res = dispatch(
        &service,
        "write_workspace_attachment",
        serde_json::json!({
            "repository": repo.to_string_lossy(),
            "filename": "../../sub/evil.py",
            "content": "cHJpbnQoIjEiKQ==",
        }),
    )
    .unwrap();
    assert_eq!(traversal_res["name"], "evil.py");
    let traversal_path = traversal_res["path"].as_str().unwrap();
    assert!(std::path::Path::new(traversal_path).is_file());
    assert!(!repo.join("evil.py").exists());
    assert!(!temp.path().join("evil.py").exists());

    // Deletion accepts only the returned managed path, not arbitrary project files.
    assert!(dispatch(
        &service,
        "delete_workspace_attachment",
        serde_json::json!({
            "repository": repo, "filename": "hello.txt",
        })
    )
    .is_err());
    let del_res = dispatch(
        &service,
        "delete_workspace_attachment",
        serde_json::json!({
            "repository": repo.to_string_lossy(),
            "filename": uploaded,
        }),
    )
    .unwrap();
    assert_eq!(del_res["success"], true);
    assert!(!std::path::Path::new(uploaded).exists());
    assert_eq!(
        fs::read_to_string(repo.join("hello.txt")).unwrap(),
        "original unsaved work"
    );

    // Run-scoped uploads live under <data_root>/attachment-inputs/<run_id>/...
    // and never touch either the source repo or the private worktree.
    let node_worktree = temp.path().join("worktrees/run-1/node-a");
    fs::create_dir_all(&node_worktree).unwrap();
    let run_id = Uuid::new_v4().to_string();
    {
        let mut runtime = service.runtime.lock().unwrap();
        runtime.state.run_id = run_id.clone();
        runtime.state.mode.compile_mut().config = Some(
            serde_json::from_value(serde_json::json!({
                "repository": repo, "model": "test/model", "maxParallel": 1,
            }))
            .unwrap(),
        );
        runtime.state.nodes.insert(
            "node-a".into(),
            NodeState {
                status: "running".into(),
                ..Default::default()
            },
        );
        runtime.state.executions.push(Execution {
            merger_target: None,
            id: "exec-1".to_string(),
            node: "node-a".to_string(),
            revision: 1,
            attempt: 1,
            session_id: "sess-1".to_string(),
            worktree: node_worktree.to_string_lossy().to_string(),
            before: "HEAD".to_string(),
            workspace_lineage: Default::default(),
            after: None,
            input: None,
            result: None,
            status: "running".to_string(),
            output: String::new(),
            output_bytes: 0,
            pid: None,
            started_at: 0,
            completed_at: None,
            metrics: None,
        });
    }

    let node_write_res = dispatch(
        &service,
        "write_workspace_attachment",
        serde_json::json!({
            "repository": repo.to_string_lossy(),
            "filename": "node_data.csv",
            "content": "MSwyLDM=", // "1,2,3"
            "runId": run_id,
            "node": "node-a",
        }),
    )
    .unwrap();
    assert_eq!(node_write_res["external"], true);
    let node_path = node_write_res["path"].as_str().unwrap();
    assert!(node_path.contains(&format!("/attachment-inputs/{run_id}/")));
    assert_eq!(fs::read_to_string(node_path).unwrap(), "1,2,3");
    assert!(!node_worktree.join("pi-n-attachments").exists());
    assert!(!repo.join("pi-n-attachments").exists());
    assert!(!repo.join("node_data.csv").exists());

    // Scoped deletion removes only the managed external file.
    let node_del_res = dispatch(
        &service,
        "delete_workspace_attachment",
        serde_json::json!({
            "repository": repo.to_string_lossy(),
            "filename": node_path,
            "runId": run_id,
            "node": "node-a",
        }),
    )
    .unwrap();
    assert_eq!(node_del_res["success"], true);
    assert!(!std::path::Path::new(node_path).exists());
    assert!(!repo.join("node_data.csv").exists());
}
