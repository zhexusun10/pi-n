use super::*;
use crate::model::{Actor, MergerTarget};

// Other tests deliberately hold the process-wide display cache. Like the UI,
// retry only its explicit contention response, not validation or routing errors.
pub(super) fn read_changes(
    mut query: impl FnMut() -> ApiResult<serde_json::Value>,
) -> serde_json::Value {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        match query() {
            Ok(value) => return value,
            Err(error) => {
                assert_eq!(error.message, "File-change cache is busy; retry the read");
                assert!(
                    std::time::Instant::now() < deadline,
                    "file-change cache stayed busy"
                );
                std::thread::sleep(std::time::Duration::from_millis(1));
            }
        }
    }
}

#[test]
fn local_file_changes_use_the_card_checkout_without_a_run_or_index_writes() {
    use serde_json::json;

    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("source");
    fs::create_dir(&repo).unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(Runtime::open_lazy(temp.path()).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: PathBuf::new(),
    });
    let git = |args: &[&str]| crate::workspace::git(&repo, args).unwrap();
    let changes = |limit: usize| {
        dispatch(
            &service,
            "get_local_file_changes",
            json!({ "repository": repo, "limit": limit }),
        )
        .unwrap()
    };
    let diff = |path: &str, staged: bool| {
        dispatch(
            &service,
            "get_local_file_diff",
            json!({ "repository": repo, "path": path, "staged": staged }),
        )
        .unwrap()
    };

    let menu_count = || {
        dispatch(
            &service,
            "repository_status",
            json!({ "repository": repo, "includeLocalChangeCount": true }),
        )
        .unwrap()["localChangeCount"]
            .clone()
    };
    assert!(changes(60).is_null());
    assert!(menu_count().is_null());
    git(&["init", "-b", "topic"]);
    git(&["config", "core.autocrlf", "false"]);
    fs::write(repo.join(".gitignore"), "ignored\n").unwrap();
    fs::write(repo.join("both.txt"), "original\n").unwrap();
    fs::write(repo.join("delete"), "gone\n").unwrap();
    fs::write(repo.join("old"), "moved\n").unwrap();
    git(&["add", "."]);
    assert_eq!(changes(60)["staged"]["totalFiles"], 4);
    assert_eq!(menu_count(), 4);
    assert_eq!(diff("both.txt", true)["lines"][1]["text"], "original");
    git(&["commit", "-qm", "base"]);
    assert_eq!(changes(60)["unstaged"]["totalFiles"], 0);
    assert_eq!(menu_count(), 0);
    let binding = dispatch(&service, "repository_status", json!({ "repository": repo })).unwrap();
    assert!(binding.get("localChangeCount").is_none());

    fs::write(repo.join("both.txt"), "index\n").unwrap();
    git(&["add", "both.txt"]);
    git(&["mv", "old", "new name"]);
    fs::write(repo.join("both.txt"), "working\n").unwrap();
    fs::remove_file(repo.join("delete")).unwrap();
    fs::write(repo.join(" 新 文件.txt"), "first\nsecond").unwrap();
    fs::write(repo.join("binary"), b"\0data").unwrap();
    fs::write(repo.join("ignored"), "ignored\n").unwrap();
    fs::write(repo.join(".pi-n-test"), "internal\n").unwrap();
    let index = fs::read(repo.join(".git/index")).unwrap();
    let page = changes(1);
    assert_eq!(page["staged"]["files"].as_array().unwrap().len(), 1);
    assert_eq!(page["staged"]["totalFiles"], 2);
    assert_eq!(page["unstaged"]["totalFiles"], 4);
    assert_eq!(page["totalFiles"], 5, "count overlap before capping either group");
    // The staged rename counts once, as does both.txt across the two groups.
    assert_eq!(menu_count(), 5);
    let all = changes(60);
    assert_eq!(all["repository"], json!(repo));
    assert_eq!(all["branch"], "topic");
    assert_eq!(all["staged"]["files"][1]["oldPath"], "old");
    assert_eq!(all["staged"]["files"][1]["status"], "renamed");
    assert_eq!(all["unstaged"]["files"][0]["source"], "untracked");
    assert_eq!(all["unstaged"]["totalAdditions"], 3);
    assert_eq!(all["unstaged"]["totalDeletions"], 2);
    assert_eq!(diff(" 新 文件.txt", false)["lines"][1]["text"], "second");
    assert_eq!(diff("binary", false)["binary"], true);
    assert_eq!(diff("delete", false)["lines"][1]["kind"], "removed");
    let staged = diff("both.txt", true);
    let working = diff("both.txt", false);
    assert_eq!(staged["lines"][1]["text"], "original");
    assert_eq!(staged["lines"][2]["text"], "index");
    assert_eq!(working["lines"][1]["text"], "index");
    assert_eq!(working["lines"][2]["text"], "working");
    let renamed =
        json!({ "repository": repo, "path": "new name", "oldPath": "old", "staged": true });
    assert_eq!(
        dispatch(&service, "get_local_file_diff", renamed.clone()).unwrap()["oldPath"],
        "old"
    );
    assert_eq!(
        local_change(&renamed).unwrap().open_target().unwrap(),
        repo.join("new name").canonicalize().unwrap()
    );

    fs::write(repo.join("both.txt"), "changed\n").unwrap();
    let updated = changes(60);
    assert_ne!(
        all["unstaged"]["files"][2]["contentVersion"],
        updated["unstaged"]["files"][2]["contentVersion"]
    );
    assert_eq!(all["staged"], updated["staged"]);
    assert_eq!(index, fs::read(repo.join(".git/index")).unwrap());
    git(&["add", "-u", "--", "delete"]);
    fs::write(repo.join("delete"), "recreated\n").unwrap();
    assert_eq!(menu_count(), 5);
    assert_eq!(changes(1)["totalFiles"], 5, "a recreated deletion counts once");
}

#[test]
fn local_file_changes_prioritize_documents_before_capping_each_git_group() {
    use crate::file_changes::local::changes;
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path();
    let git = |args: &[&str]| crate::workspace::git(repo, args).unwrap();
    git(&["init", "-q"]);
    for name in [
        "0.rs",
        "1.rs",
        "2.rs",
        "z.markdown",
        "README.zh-CN.md",
        "Changelog.md",
        "readme.MD",
    ] {
        fs::write(repo.join(name), "staged\n").unwrap();
    }
    git(&["add", "."]);
    fs::write(repo.join("0.rs"), "modified\n").unwrap();
    fs::create_dir(repo.join("docs")).unwrap();
    for name in [
        "3.rs",
        "4.rs",
        "5.rs",
        "6.rs",
        "docs/CHANGELOG",
        "docs/README.md",
        "notes.mdx",
    ] {
        fs::write(repo.join(name), "untracked\n").unwrap();
    }
    let read = |limit| serde_json::to_value(changes(repo.into(), Some(limit)).unwrap()).unwrap();
    let page = read(3);
    let paths = |group: &serde_json::Value| {
        group["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["path"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    assert_eq!(
        paths(&page["staged"]),
        ["readme.MD", "Changelog.md", "README.zh-CN.md"]
    );
    assert_eq!(
        paths(&page["unstaged"]),
        ["docs/README.md", "docs/CHANGELOG", "notes.mdx"]
    );
    assert_eq!(page["unstaged"]["totalFiles"], 8);
    let next = read(4);
    assert_eq!(next["staged"]["files"][3]["path"], "z.markdown");
    assert_eq!(next["unstaged"]["files"][3]["path"], "0.rs");
}

#[test]
fn local_file_changes_reject_non_members_and_do_not_follow_links_or_search_parents() {
    use crate::file_changes::local::{changes, file};
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().to_owned();
    crate::workspace::git(&repo, &["init", "-q"]).unwrap();
    let dir = repo.join("sub");
    fs::create_dir(&dir).unwrap();
    fs::write(repo.join(".gitignore"), "ignored\n").unwrap();
    fs::write(repo.join("ignored"), "secret\n").unwrap();
    fs::write(dir.join("ok"), "changed\n").unwrap();
    assert!(changes(dir, None).unwrap().is_none());
    assert!(changes(PathBuf::from("."), None).is_err());
    for path in [
        "ignored",
        "../outside",
        ".git/HEAD",
        ".pi-n/data",
        "sub",
        ":(glob)**",
        "*",
    ] {
        assert!(
            file(repo.clone(), path.into(), None, false).is_err(),
            "{path}"
        );
    }
    assert!(file(
        repo.clone(),
        "sub/ok".into(),
        Some("../outside".into()),
        false
    )
    .is_err());
    assert!(file(repo.clone(), "sub/ok".into(), None, true).is_err());
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink("ignored", repo.join("link")).unwrap();
        let link = file(repo, "link".into(), None, false).unwrap();
        assert!(link.open_target().is_err());
        assert!(link
            .diff()
            .unwrap()
            .lines
            .iter()
            .any(|line| line.text == "ignored"));
    }
}

#[test]
fn local_file_changes_keep_linked_worktree_paths_literal_and_previews_bounded() {
    use crate::file_changes::{
        file_diff::MAX_DIFF_LINES_PER_FILE,
        local::{changes, file},
    };
    let temp = tempfile::tempdir().unwrap();
    let main = temp.path().join("main");
    let linked = temp.path().join("linked");
    fs::create_dir(&main).unwrap();
    let git = |args: &[&str]| crate::workspace::git(&main, args).unwrap();
    git(&["init", "-q"]);
    fs::write(main.join("file[1].txt"), "before\n").unwrap();
    fs::write(main.join("file1.txt"), "other\n").unwrap();
    git(&["add", "."]);
    git(&["commit", "-qm", "base"]);
    git(&["worktree", "add", "-b", "review", linked.to_str().unwrap()]);
    fs::write(linked.join("file[1].txt"), "after\n").unwrap();
    fs::write(linked.join("file1.txt"), "do not include this line\n").unwrap();
    fs::write(
        linked.join("new.txt"),
        "x\n".repeat(MAX_DIFF_LINES_PER_FILE + 1),
    )
    .unwrap();
    let read = |repo| serde_json::to_value(changes(repo, None).unwrap()).unwrap();
    assert_eq!(read(main)["unstaged"]["totalFiles"], 0);
    assert_eq!(read(linked.clone())["unstaged"]["totalFiles"], 3);
    let diff = file(linked.clone(), "file[1].txt".into(), None, false)
        .unwrap()
        .diff()
        .unwrap();
    assert_eq!(diff.lines.len(), 3);
    assert_eq!(diff.lines[2].text, "after");
    let new = file(linked, "new.txt".into(), None, false)
        .unwrap()
        .diff()
        .unwrap();
    assert_eq!(new.lines.len(), MAX_DIFF_LINES_PER_FILE);
    assert!(new.truncated);
    assert_eq!(new.hidden_lines, 1);
}

#[test]
fn file_changes_api_unions_scoped_paths_before_capping_and_preserves_empty_scope() {
    let temp = tempfile::TempDir::new().unwrap();
    let source = temp.path().join("source");
    fs::create_dir_all(&source).unwrap();
    let mut runtime = Runtime::open(temp.path()).unwrap();
    let run = Uuid::new_v4().to_string();
    runtime.state.run_id = run.clone();
    runtime
        .emit(EventKind::Created {
            goal: "file change aggregation".into(),
            graph: Graph {
                nodes: vec![Node {
                    isolated_workspace: None,
                    id: "task".into(),
                    task: "test".into(),
                }],
                edges: vec![],
            },
            config: serde_json::from_value(
                serde_json::json!({ "repository": source, "model": "test", "maxParallel": 1 }),
            )
            .unwrap(),
            planning_id: None,
            planning: None,
        })
        .unwrap();
    for (id, start, end, merger) in [
        ("first", 0, 90, false),
        ("second", 30, 120, true),
        ("other", 1000, 1001, false),
    ] {
        let execution = Execution {
            merger_target: merger.then_some(crate::model::MergerTarget::Publication),
            id: id.into(),
            node: if merger { "merger" } else { "task" }.into(),
            revision: 1,
            attempt: 1,
            session_id: id.into(),
            worktree: source.to_string_lossy().into(),
            before: String::new(),
            workspace_lineage: vec![],
            after: None,
            input: None,
            result: None,
            status: "running".into(),
            output: String::new(),
            output_bytes: 0,
            pid: None,
            started_at: now(),
            completed_at: None,
            metrics: None,
        };
        runtime
            .emit(if merger {
                EventKind::MergerStarted { execution }
            } else {
                EventKind::Started {
                    execution,
                    message_sequences: None,
                    fresh_restart: false,
                }
            })
            .unwrap();
        let mut text = String::new();
        for index in start..end {
            text.push_str(&serde_json::json!({
                "type":"tool_execution_start", "toolCallId":format!("{id}-{index}"), "toolName":"write",
                "args":{"path":format!("src/file-{index:04}.ts"),"content":"line\n"},
            }).to_string());
            text.push('\n');
            text.push_str(&serde_json::json!({
                "type":"tool_execution_end", "toolCallId":format!("{id}-{index}"), "toolName":"write", "isError":false,
            }).to_string());
            text.push('\n');
        }
        runtime
            .emit(EventKind::Output {
                execution_id: id.into(),
                text,
            })
            .unwrap();
        runtime
            .emit(if merger {
                EventKind::MergerFinished {
                    execution_id: id.into(),
                    head: String::new(),
                    output_bytes: 0,
                    metrics: None,
                }
            } else {
                EventKind::Finished {
                    execution_id: id.into(),
                    head: String::new(),
                    output: String::new(),
                    output_bytes: 0,
                    metrics: None,
                }
            })
            .unwrap();
    }
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: PathBuf::new(),
    });
    let query = |fields: serde_json::Value| {
        let mut body = fields;
        body["runId"] = serde_json::json!(run);
        read_changes(|| get_file_changes(&body, &service))
    };
    let scoped = query(serde_json::json!({ "executionIds": ["first", "second", "first"] }));
    assert_eq!(
        scoped["summary"]["totalFiles"], 120,
        "overlapping attempts count each path once"
    );
    assert_eq!(
        scoped["summary"]["files"].as_array().unwrap().len(),
        crate::file_changes::MAX_DISPLAYED_FILE_CHANGES
    );
    assert!(scoped["summary"]["files"]
        .as_array()
        .unwrap()
        .iter()
        .all(|file| file["path"] != "src/file-1000.ts"));
    assert_eq!(
        query(serde_json::json!({ "executionId": "first" }))["summary"]["totalFiles"],
        90
    );
    assert_eq!(query(serde_json::json!({}))["summary"]["totalFiles"], 121);
    for ids in [serde_json::json!([]), serde_json::json!(["unknown"])] {
        let empty = query(serde_json::json!({ "executionIds": ids }));
        assert_eq!(empty["summary"]["totalFiles"], 0);
        assert!(empty["summary"]["files"].as_array().unwrap().is_empty());
    }
    assert!(get_file_changes(&serde_json::json!({ "executionIds": "invalid" }), &service).is_err());
    assert!(get_file_changes(
        &serde_json::json!({ "executionId": "first", "executionIds": [] }),
        &service
    )
    .is_err());
}

#[test]
fn planner_changes_and_diffs_follow_the_active_branch_across_review_and_reload() {
    use crate::file_changes as changes;
    use serde_json::json;

    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("source");
    fs::create_dir(&repo).unwrap();
    let run = Uuid::new_v4().to_string();
    let id = Uuid::new_v4().to_string();
    let mut runtime = Runtime::open(temp.path()).unwrap();
    runtime.state.run_id = run.clone();
    let planning = PlanningSummary {
        planning_id: id.clone(),
        plan_type: Some("graph".into()),
        run_id: Some(run.clone()),
        status: Some("success".into()),
        ..Default::default()
    };
    runtime
        .emit(EventKind::Created {
            goal: "write a plan".into(),
            graph: Graph::default(),
            config: serde_json::from_value(json!({"repository": repo, "model": "test/model"}))
                .unwrap(),
            planning_id: Some(id.clone()),
            planning: Some(planning.clone()),
        })
        .unwrap();
    runtime.set_route("graph").unwrap();
    let write = |call: &str, name: &str, content: &str| {
        format!(
            "{}\n{}\n",
            json!({"type":"tool_execution_start","toolCallId":call,"toolName":"write",
            "args":{"path":name,"content":content}}),
            json!({"type":"tool_execution_end","toolCallId":call,"toolName":"write","isError":false})
        )
    };
    let first = write("opening", "plan.md", "recorded");
    let suffix = write("rewrite", "plan.md", "abandoned\nrewrite");
    let later = write("later", "later.md", "recorded");
    let log = format!("{first}{suffix}{later}");
    let directory = temp.path().join("planning").join(&id);
    fs::create_dir_all(&directory).unwrap();
    fs::write(directory.join("planner.jsonl"), &log).unwrap();
    let path = repo.to_str().unwrap();
    changes::update_planning_from_log_chunk(&run, &id, path, path, &log);
    changes::settle_planning(&run, &id);
    let review = PlanningSummary {
        planning_id: Uuid::new_v4().to_string(),
        review: Some(crate::model::ReviewDelivery { execution_id: "delivery".into() }),
        ..planning
    };
    runtime
        .emit(EventKind::PlannerReviewStarted {
            planning: review.clone(),
        })
        .unwrap();
    runtime
        .emit(EventKind::PlannerReviewFinished {
            planning: review,
            approval_required: false,
        })
        .unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: PathBuf::new(),
    });
    let list = || read_changes(|| get_file_changes(&json!({"runId":run}), &service));
    let diff = |name: &str| {
        get_file_diff(
            &json!({"runId":run,"path":name,"owners": [Actor::Planner],"status":"added"}),
            &service,
        )
        .unwrap()
    };
    assert_eq!(list()["summary"]["totalFiles"], 2);
    let check_plan = |count: usize, last: &str| {
        let page = list();
        let row = page["summary"]["files"].as_array().unwrap().iter()
            .find(|row| row["path"] == "plan.md").unwrap();
        assert_eq!(row["additions"], count);
        let preview = diff("plan.md");
        let lines: Vec<_> = preview["lines"].as_array().unwrap().iter()
            .filter(|line| line["kind"] == "added").collect();
        assert_eq!(lines.len(), count);
        assert_eq!(lines.last().unwrap()["text"], last);
    };
    check_plan(2, "rewrite");
    // Recover just from the branch and its original logs, without live rows.
    changes::invalidate_run(&run);
    {
        let mut runtime = service.runtime.lock().unwrap();
        runtime.load_run(&run).unwrap();
    }
    assert_eq!(list()["summary"]["totalFiles"], 2);
    check_plan(2, "rewrite");

    service
        .runtime
        .lock()
        .unwrap()
        .emit(EventKind::PlannerConversationEdited {
            first_turn: false,
            instruction: "replacement".into(),
            old_instruction: "old".into(),
            literal_slash: false,
            selected_version: None,
            from_message_timestamp: None,
            from_occurrence: None,
            planner_cut: PlannerCut {
                prefix: Some(PlannerPrefix {
                    planning_id: id,
                    request_id: None,
                    end_offset: Some(first.len() as u64),
                }),
                ..Default::default()
            }.for_attempt("replacement"),
        })
        .unwrap();
    let cut = list();
    assert_eq!(cut["summary"]["totalFiles"], 1);
    assert_eq!(cut["summary"]["files"][0]["path"], "plan.md");
    // The cut applies to the transcript, not to the checkout. A file on disk
    // may still contain abandoned changes or unrelated edits after the Run.
    fs::write(repo.join("plan.md"), "later manual edit").unwrap();
    check_plan(1, "recorded");
    fs::write(repo.join("later.md"), "abandoned suffix").unwrap();
    assert!(diff("later.md")["lines"].as_array().unwrap().is_empty());
    fs::write(directory.join("planner.jsonl"), "truncated").unwrap();
    changes::invalidate_run(&run);
    service.runtime.lock().unwrap().load_run(&run).unwrap();
    let unavailable = list();
    assert_eq!(unavailable["summary"]["incomplete"], true, "{unavailable}");
    assert_eq!(unavailable["summary"]["totalFiles"], 0);
    assert!(diff("plan.md")["lines"].as_array().unwrap().is_empty());
    changes::invalidate_run(&run);
}

#[test]
fn edited_attempt_windows_match_lists_and_previews_across_cold_reads() {
    use crate::file_changes as changes;
    use serde_json::json;

    let write = |id: &str, path: &str, text: &str| {
        format!(
            "{}\n{}\n",
            json!({"type":"tool_execution_start","toolCallId":id,"toolName":"write",
                "args":{"path":path,"content":text}}),
            json!({"type":"tool_execution_end","toolCallId":id,"toolName":"write","isError":false})
        )
    };
    let prefix = write("first", "kept.txt", "保留");
    let whole = prefix.clone()
        + &write("last", "kept.txt", "discarded\nsuffix")
        + &write("other", "discarded.txt", "discarded");

    for (route, cut, first_turn) in [
        ("serial", Some(prefix.len()), false),
        ("graph", Some(prefix.len()), false),
        ("serial", None, false),
        ("graph", Some(prefix.len()), true),
        ("serial", Some(0), false),
        ("serial", Some(whole.len() + 20), false),
        ("serial", Some(4 * 1024 * 1024 + 1), false),
        ("serial", Some(prefix.find('保').unwrap() + 1), false),
    ] {
        let direct = route == "serial";
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path().join("source");
        fs::create_dir(&repo).unwrap();
        let mut runtime = Runtime::open(temp.path()).unwrap();
        let run = Uuid::new_v4().to_string();
        runtime.state.run_id = run.clone();
        let config = open_file_state(&repo).mode.compile_view().config.clone().unwrap();
        if direct {
            runtime.open_direct_fixture("work".into(), config, None).unwrap();
        } else {
            runtime.emit(EventKind::Created {
                goal: "work".into(),
                graph: Graph {
                    nodes: vec![Node {
                        id: "task".into(),
                        task: "work".into(),
                        isolated_workspace: Some(true),
                    }],
                    edges: vec![],
                },
                config,
                planning_id: None,
                planning: None,
            }).unwrap();
            runtime.set_route("graph").unwrap();
        }
        let mut execution = open_file_execution("old", &repo, 100);
        execution.status = "running".into();
        execution.completed_at = None;
        if !direct {
            execution.before = crate::workspace::snapshot_repository(&repo).unwrap();
            runtime.emit(EventKind::Approved { base: execution.before.clone() }).unwrap();
        }
        runtime.emit(EventKind::Started {
            execution,
            message_sequences: None,
            fresh_restart: false,
        }).unwrap();
        let started = runtime.state.events.last().unwrap().sequence;
        runtime.emit(EventKind::Output {
            execution_id: "old".into(),
            text: whole.clone(),
        }).unwrap();
        fs::write(repo.join("kept.txt"), "discarded\nsuffix").unwrap();
        fs::write(repo.join("discarded.txt"), "discarded").unwrap();
        let head = if direct { String::new() } else { crate::workspace::snapshot_repository(&repo).unwrap() };
        runtime.emit(EventKind::Finished {
            execution_id: "old".into(),
            head: head.clone(),
            output: String::new(),
            output_bytes: whole.len(),
            metrics: None,
        }).unwrap();
        if !direct {
            runtime.emit(EventKind::PublicationStarted {
                repository: repo.to_string_lossy().into_owned(),
                heads: vec![head.clone()],
            }).unwrap();
            runtime.emit(EventKind::PublicationCompleted { head }).unwrap();
        }
        let service = Arc::new(Service {
            runtime: Mutex::new(runtime),
            driving: AtomicBool::new(false),
            drive_signal: (Mutex::new(0), Condvar::new()),
            planning: AtomicBool::new(false),
            extension: PathBuf::new(),
        });
        let list = |body| read_changes(|| get_file_changes(&body, &service))["summary"].clone();
        let lines = |path: &str, scoped| {
            let mut query = json!({"runId":run,"path":path,"status":"added"});
            if scoped {
                query["executionId"] = json!("old");
            }
            get_file_diff(&query, &service).unwrap()["lines"]
                .as_array().unwrap().iter()
                .filter(|line| line["kind"] == "added")
                .map(|line| line["text"].as_str().unwrap().to_owned())
                .collect::<Vec<_>>()
        };
        // Force the whole-attempt preview and publication into the hot caches.
        assert_eq!(list(json!({"runId":run}))["totalFiles"], 2);
        let mut runtime = service.runtime.lock().unwrap();
        runtime.emit(EventKind::ConversationEdited {
            literal_slash: false,
            nodes: vec!["task".into()],
            target: "task".into(),
            instruction: "replacement".into(),
            images: None,
            writer_execution_id: None,
            session_cut: None,
            from_execution_id: "old".into(),
            from_event_sequence: started,
            from_output_offset: cut,
            retained_steer_sequences: vec![],
            old_instruction: "work".into(),
            first_turn,
            selected_version: None,
            source_direct: direct,
        }).unwrap();
        assert!(runtime.state.superseded_execution_ids.iter().any(|id| id == "old"));
        drop(runtime);

        for cold in [false, true] {
            let case = format!("{route} cut={cut:?} first={first_turn} cold={cold}");
            if cold {
                changes::invalidate_run(&run);
                let path = temp.path().join("file-changes").join(&run).join("changes.json");
                if path.exists() {
                    fs::remove_file(path).unwrap();
                }
                service.runtime.lock().unwrap().load_run(&run).unwrap();
            }
            // The archived attempt is addressable in either explicit scope.
            let archived = list(json!({"runId":run,"executionId":"old"}));
            assert_eq!(archived["totalFiles"], 2, "{case} {archived}");
            assert!(lines("kept.txt", true).iter().any(|text| text == "suffix"), "{case}");
            let summary = list(json!({"runId":run}));
            if !first_turn && cut == Some(prefix.len()) {
                assert_eq!(summary["totalFiles"], 1, "{case} {summary}");
                let row = &summary["files"][0];
                assert_eq!(row["path"], "kept.txt", "{case}");
                assert_eq!(row["additions"], 1, "{case}");
                assert_eq!(lines("kept.txt", false), ["保留"], "{case}");
                fs::write(repo.join("kept.txt"), "later manual edit").unwrap();
                assert_eq!(list(json!({"runId":run})), summary, "{case}");
                fs::write(repo.join("kept.txt"), "discarded\nsuffix").unwrap();
            } else {
                assert_eq!(summary["totalFiles"], 0, "{case} {summary}");
                if !first_turn && cut.is_some_and(|end| end > 0) {
                    assert_eq!(summary["incomplete"], true, "{case} {summary}");
                }
                assert!(lines("kept.txt", false).is_empty(), "{case}");
            }
            assert!(lines("discarded.txt", false).is_empty(), "{case}");
            assert_eq!(list(json!({"runId":run,"executionIds":["old"]})), archived, "{case}");
        }
        if !direct && !first_turn {
            // A subsequent private attempt supersedes the retained prefix
            // for this path, even after the original publication was retired.
            let mut runtime = service.runtime.lock().unwrap();
            let mut execution = open_file_execution("replacement", &repo, 200);
            execution.revision = runtime.state.nodes["task"].revision;
            execution.before = runtime.state.executions[0].before.clone();
            execution.status = "running".into();
            execution.completed_at = None;
            runtime.emit(EventKind::Started {
                execution, message_sequences: None, fresh_restart: false,
            }).unwrap();
            fs::remove_file(repo.join("discarded.txt")).unwrap();
            fs::write(repo.join("kept.txt"), "new\nversion").unwrap();
            runtime.emit(EventKind::Finished {
                execution_id: "replacement".into(),
                head: crate::workspace::snapshot_repository(&repo).unwrap(),
                output: String::new(), output_bytes: 0, metrics: None,
            }).unwrap();
            assert_eq!(runtime.state.superseded_execution_ids, ["old"]);
            drop(runtime);
            let summary = list(json!({"runId":run}));
            assert_eq!(summary["totalFiles"], 1, "{summary}");
            assert_eq!(summary["files"][0]["additions"], 2, "{summary}");
            assert_eq!(lines("kept.txt", false), ["new", "version"]);
        }
        changes::invalidate_run(&run);
    }
}

#[test]
fn mixed_planner_writes_follow_dispatch_order_in_the_list_and_diff() {
    use crate::file_changes as changes;
    use changes::operations::{ToolEvidence, FIELD};
    use serde_json::json;
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("source");
    fs::create_dir(&repo).unwrap();
    let mut runtime = Runtime::open(temp.path()).unwrap();
    let run = Uuid::new_v4().to_string();
    runtime.state.run_id = run.clone();
    let write = |file: &str, content: &str| {
        format!(
            "{}\n{}\n",
            json!({"type":"tool_execution_start","toolCallId":file,"toolName":"write",
                "args":{"path":file,"content":content}}),
            json!({"type":"tool_execution_end","toolCallId":file,"toolName":"write","isError":false})
        )
    };
    let planner = |log: String| {
        let id = Uuid::new_v4().to_string();
        let directory = temp.path().join("planning").join(&id);
        fs::create_dir_all(&directory).unwrap();
        fs::write(directory.join("planner.jsonl"), log).unwrap();
        PlanningSummary {
            planning_id: id,
            run_id: Some(run.clone()),
            plan_type: Some("graph".into()),
            ..Default::default()
        }
    };
    let opening = planner(write("first.txt", "obsolete\ntext"));
    runtime
        .emit(EventKind::Created {
            goal: "plan".into(),
            graph: Graph {
                nodes: vec![Node {
                    id: "task".into(),
                    task: "write".into(),
                    isolated_workspace: Some(false),
                }],
                edges: vec![],
            },
            config: open_file_state(&repo).mode.compile_view().config.clone().unwrap(),
            planning_id: Some(opening.planning_id.clone()),
            planning: Some(opening),
        })
        .unwrap();
    runtime.set_route("graph").unwrap();
    let mut execution = open_file_execution("worker", &repo, 100);
    execution.status = "running".into();
    execution.completed_at = None;
    runtime
        .emit(EventKind::Started {
            execution,
            message_sequences: None,
            fresh_restart: false,
        })
        .unwrap();
    // A source-native Graph node also records the measured per-tool patch.
    let mut evidence = ToolEvidence::default();
    let args = json!({"path":"measured.txt","content":"obsolete"});
    evidence.begin(&repo, "measured", "write", &args);
    fs::write(repo.join("measured.txt"), "obsolete").unwrap();
    evidence.finish(&repo, "measured");
    let start = json!({"type":"tool_execution_start","toolCallId":"measured","toolName":"write","args":args});
    let end = json!({"type":"tool_execution_end","toolCallId":"measured","toolName":"write",
        (FIELD):evidence.take("measured").unwrap()});
    runtime
        .emit(EventKind::Output {
            execution_id: "worker".into(),
            text: write("first.txt", "worker") + &write("last.txt", "old") + &format!("{start}\n{end}\n"),
        })
        .unwrap();
    runtime
        .emit(EventKind::Finished {
            execution_id: "worker".into(),
            head: String::new(),
            output: String::new(),
            output_bytes: 0,
            metrics: None,
        })
        .unwrap();
    let follow = planner(write("last.txt", "one\ntwo\nthree") + &write("measured.txt", "new"));
    runtime
        .emit(EventKind::PlannerWorkspaceSelected {
            planning: follow.clone(),
        })
        .unwrap();
    runtime
        .emit(EventKind::PlannerTurnAborted { planning: follow })
        .unwrap();
    changes::invalidate_run(&run);
    runtime.load_run(&run).unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: PathBuf::new(),
    });
    let list = read_changes(|| get_file_changes(&json!({"runId":run}), &service));
    let rows = list["summary"]["files"].as_array().unwrap();
    assert_eq!(rows.len(), 3, "{list}");
    let lines = |query| {
        get_file_diff(&query, &service).unwrap()["lines"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|line| line["kind"] == "added")
            .map(|line| line["text"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    for (path, expected) in [
        ("first.txt", vec!["worker"]),
        ("last.txt", vec!["one", "two", "three"]),
        ("measured.txt", vec!["new"]),
    ] {
        let row = rows.iter().find(|row| row["path"] == path).unwrap();
        assert_eq!(row["additions"], expected.len());
        assert_eq!(
            lines(json!({"runId":run,"path":path,"owners":row["owners"]})),
            expected
        );
    }
    assert_eq!(
        lines(json!({"runId":run,"path":"last.txt","executionId":"worker"})),
        ["old"]
    );
    assert_eq!(
        lines(json!({"runId":run,"path":"measured.txt","executionId":"worker"})),
        ["obsolete"]
    );
    changes::invalidate_run(&run);
}

/// A named file read never borrows the active Run on invalid input.
#[test]
fn file_changes_require_the_explicit_owner_even_when_active() {
    let temp = tempfile::tempdir().unwrap();
    let source = temp.path().join("source");
    fs::create_dir_all(&source).unwrap();
    let active = Uuid::new_v4().to_string();
    let mut runtime = Runtime::open(temp.path()).unwrap();
    runtime.state.run_id = active.clone();
    runtime
        .emit(EventKind::Created {
            goal: "active".into(),
            graph: Graph {
                nodes: vec![Node {
                    isolated_workspace: None,
                    id: "task".into(),
                    task: "t".into(),
                }],
                edges: vec![],
            },
            config: serde_json::from_value(serde_json::json!({
                "repository": source, "model": "test", "maxParallel": 1
            }))
            .unwrap(),
            planning_id: None,
            planning: None,
        })
        .unwrap();
    runtime
        .emit(EventKind::Started {
            execution: Execution {
                merger_target: None,
                id: "active-exec".into(),
                node: "task".into(),
                revision: 1,
                attempt: 1,
                session_id: "s".into(),
                worktree: source.to_string_lossy().into(),
                before: String::new(),
                workspace_lineage: vec![],
                after: None,
                input: None,
                result: None,
                status: "running".into(),
                output: String::new(),
                output_bytes: 0,
                pid: None,
                started_at: now(),
                completed_at: None,
                metrics: None,
            },
            message_sequences: None,
            fresh_restart: false,
        })
        .unwrap();
    let text = serde_json::json!({
        "type":"tool_execution_start", "toolCallId":"w", "toolName":"write",
        "args":{"path":"active.ts","content":"x"}
    })
    .to_string()
        + "\n"
        + &serde_json::json!({
            "type":"tool_execution_end", "toolCallId":"w", "toolName":"write", "isError":false
        })
        .to_string()
        + "\n";
    runtime
        .emit(EventKind::Output {
            execution_id: "active-exec".into(),
            text,
        })
        .unwrap();
    let primary = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: PathBuf::new(),
    });
    for invalid in [serde_json::json!({}), serde_json::json!({"runId":""}), serde_json::json!({"runId":null})] {
        assert!(dispatch(&primary, "get_file_changes", invalid).is_err());
    }
    let body = serde_json::json!({"runId":active});
    let scoped = api_service(&primary, "get_file_changes", &body).unwrap();
    let value = read_changes(|| dispatch(&scoped, "get_file_changes", body.clone()));
    assert_eq!(value["runId"], active);
    assert_eq!(value["summary"]["totalFiles"], 1);
}

/// A viewed conversation may be a historical Run while another Run holds the
/// primary writer. Reading the historical summary must route to its own Run and
/// return that Run's projection rather than the active/empty one.
#[test]
fn historical_run_routes_to_its_own_projection_while_the_active_run_is_busy() {
    let temp = tempfile::tempdir().unwrap();
    let source = temp.path().join("source");
    fs::create_dir_all(&source).unwrap();
    let primary = Arc::new(Service {
        runtime: Mutex::new(Runtime::open_lazy(temp.path()).unwrap()),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: PathBuf::new(),
    });
    // Build the historical Run before locking the active one: service lookup
    // serializes on the primary and must not wait for a busy Run.
    let historical_id = Uuid::new_v4().to_string();
    let historical = service_for_run(&primary, &historical_id, true).unwrap();
    {
        let mut runtime = historical.runtime.lock().unwrap();
        runtime
            .emit(EventKind::Created {
                goal: "historical".into(),
                graph: Graph {
                    nodes: vec![Node {
                        isolated_workspace: None,
                        id: "task".into(),
                        task: "t".into(),
                    }],
                    edges: vec![],
                },
                config: serde_json::from_value(serde_json::json!({
                    "repository": source, "model": "test", "maxParallel": 1
                }))
                .unwrap(),
                planning_id: None,
                planning: None,
            })
            .unwrap();
        runtime
            .emit(EventKind::Started {
                execution: Execution {
                    merger_target: None,
                    id: "hist-exec".into(),
                    node: "task".into(),
                    revision: 1,
                    attempt: 1,
                    session_id: "s".into(),
                    worktree: source.to_string_lossy().into(),
                    before: String::new(),
                    workspace_lineage: vec![],
                    after: None,
                    input: None,
                    result: None,
                    status: "running".into(),
                    output: String::new(),
                    output_bytes: 0,
                    pid: None,
                    started_at: now(),
                    completed_at: None,
                    metrics: None,
                },
                message_sequences: None,
                fresh_restart: false,
            })
            .unwrap();
        let text =
            serde_json::json!({
                "type":"tool_execution_start", "toolCallId":"w", "toolName":"write",
                "args":{"path":"hist.ts","content":"x"}
            })
            .to_string()
                + "\n" + &serde_json::json!({
                "type":"tool_execution_end", "toolCallId":"w", "toolName":"write", "isError":false
            })
            .to_string() + "\n";
        runtime
            .emit(EventKind::Output {
                execution_id: "hist-exec".into(),
                text,
            })
            .unwrap();
        runtime
            .emit(EventKind::Finished {
                execution_id: "hist-exec".into(),
                head: String::new(),
                output: String::new(),
                output_bytes: 0,
                metrics: None,
            })
            .unwrap();
    }
    // An unrelated active Run holds its writer lock for the whole read.
    let active = service_for_run(&primary, &Uuid::new_v4().to_string(), true).unwrap();
    let active_guard = active.runtime.lock().unwrap();
    let scoped = api_service(
        &primary,
        "get_file_changes",
        &serde_json::json!({ "runId": historical_id }),
    )
    .unwrap();
    let value = read_changes(|| {
        dispatch(
            &scoped,
            "get_file_changes",
            serde_json::json!({ "runId": historical_id }),
        )
    });
    drop(active_guard);
    invalidate_service_cache(temp.path(), None);
    assert_eq!(value["runId"], historical_id);
    assert_eq!(
        value["summary"]["totalFiles"], 1,
        "historical read returned the active or empty Run"
    );
}

fn open_file_state(repository: &std::path::Path) -> Snapshot {
    Snapshot {
        mode: crate::model::CompileState {
            config: Some(
                serde_json::from_value(serde_json::json!({
                    "repository": repository.to_string_lossy(), "model": "test", "maxParallel": 1
                }))
                .unwrap(),
            ),
            ..Default::default()
        }.into(),
        ..Snapshot::default()
    }
}

fn open_file_execution(id: &str, worktree: &std::path::Path, started_at: u64) -> Execution {
    Execution {
        merger_target: None,
        id: id.into(),
        node: "task".into(),
        revision: 1,
        attempt: 1,
        session_id: id.into(),
        worktree: worktree.to_string_lossy().into(),
        before: String::new(),
        workspace_lineage: vec![],
        after: None,
        input: None,
        result: None,
        status: "completed".into(),
        output: String::new(),
        output_bytes: 0,
        pid: None,
        started_at,
        completed_at: Some(started_at + 1),
        metrics: None,
    }
}

fn write_open_file(root: &std::path::Path, relative: &str, text: &str) -> PathBuf {
    let path = root.join(relative);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, text).unwrap();
    path
}

fn assert_open_target(
    state: &Snapshot,
    execution_ids: Option<&[String]>,
    owners: &[Actor],
    expected: &std::path::Path,
) {
    let context = open_file_context(state);
    let roots = open_file_roots(&context, execution_ids, owners).unwrap();
    assert_eq!(
        resolve_open_file_target(&roots, "src/lib.rs").unwrap(),
        expected.canonicalize().unwrap()
    );
}

#[test]
fn file_open_resolution_uses_newest_attempt_then_repository_fallback() {
    let temp = tempfile::tempdir().unwrap();
    let repository = temp.path().join("repository");
    let first = temp.path().join("first");
    let second = temp.path().join("second");
    let repo_file = write_open_file(&repository, "src/lib.rs", "repository");
    let first_file = write_open_file(&first, "src/lib.rs", "first");
    let second_file = write_open_file(&second, "src/lib.rs", "second");

    let mut state = open_file_state(&repository);
    state.executions = vec![
        open_file_execution("first", &first, 1),
        open_file_execution("second", &second, 2),
    ];
    assert_open_target(
        &state,
        Some(&["first".into(), "second".into()]),
        &[],
        &second_file,
    );
    assert_open_target(&state, None, &[], &second_file);

    // A cleaned newest attempt falls through to the next retained workspace.
    fs::remove_dir_all(&second).unwrap();
    assert_open_target(
        &state,
        Some(&["first".into(), "second".into()]),
        &[],
        &first_file,
    );
    // A node view whose workspaces no longer exist reads the published/source
    // file instead of failing.
    fs::remove_dir_all(&first).unwrap();
    assert_open_target(
        &state,
        Some(&["first".into(), "second".into()]),
        &[],
        &repo_file,
    );

    let context = open_file_context(&state);
    assert!(open_file_roots(&context, Some(&["unknown".into()]), &[]).is_err());
    assert!(resolve_open_file_target(&[repository], "missing.rs").is_err());
}

#[test]
fn file_open_resolution_prefers_the_repository_after_publication() {
    let temp = tempfile::tempdir().unwrap();
    let repository = temp.path().join("repository");
    let workspace = temp.path().join("workspace");
    let repo_file = write_open_file(&repository, "src/lib.rs", "published");
    write_open_file(&workspace, "src/lib.rs", "workspace");

    let mut state = open_file_state(&repository);
    state.executions = vec![open_file_execution("execution", &workspace, 1)];
    state.mode.compile_mut().publication = Some(Publication {
        repository: repository.to_string_lossy().into(),
        heads: vec![],
        status: "completed".into(),
        head: None,
        error: None,
        started_at: 1,
        completed_at: Some(2),
    });
    assert_open_target(&state, None, &[], &repo_file);

    // An explicit node view still prefers its own execution while it exists.
    assert_open_target(
        &state,
        Some(&["execution".into()]),
        &[],
        &workspace.join("src/lib.rs"),
    );
}

#[test]
fn file_open_resolution_prefers_a_planner_only_workspace() {
    let temp = tempfile::tempdir().unwrap();
    let repository = temp.path().join("repository");
    let planning = temp.path().join("planning");
    let workspace = temp.path().join("workspace");
    write_open_file(&repository, "src/lib.rs", "base");
    let planning_file = write_open_file(&planning, "src/lib.rs", "planned");
    let workspace_file = write_open_file(&workspace, "src/lib.rs", "base copy");

    let mut state = open_file_state(&repository);
    state.executions = vec![open_file_execution("execution", &workspace, 1)];
    state.executions[0].node = "worker".into();
    state.mode.compile_mut().planning = Some(PlanningSummary {
        planning_id: "planning".into(),
        worktree: Some(planning.to_string_lossy().into()),
        ..Default::default()
    });
    assert_open_target(&state, None, &[Actor::Planner], &planning_file);
    assert_open_target(&state, None, &[Actor::Task("worker".into())], &workspace_file);
    assert_open_target(
        &state,
        None,
        &[Actor::Planner, Actor::Task("worker".into())],
        &workspace_file,
    );
}

#[test]
fn file_commands_require_explicit_actor_shapes_before_opening_a_workspace() {
    use serde_json::json;

    for name in ["open_workspace_file", "get_file_diff"] {
        let command = commands::lookup(name).unwrap();
        let validate = |body| command.validate_request(&body, |_| Ok(()));
        for owner in [
            Actor::Planner, Actor::Task("planner".into()), Actor::Task("merger".into()),
            Actor::Merger(MergerTarget::Publication), Actor::Merger(MergerTarget::Node("merge:build".into())),
        ] {
            validate(json!({"runId":"run","path":"source.txt","owners":[owner]})).unwrap();
        }
        for malformed in [
            json!("planner"),
            json!({"kind":"task","value":""}),
            json!({"kind":"merger","value":"merge:build"}),
            json!({"kind":"merger","value":{"kind":"node","value":""}}),
            json!({"kind":"planner","node":"planner"}),
        ] {
            assert!(validate(json!({"runId":"run","path":"source.txt","owners":[malformed]})).is_err());
        }
        assert!(validate(json!({"runId":"run","path":"source.txt","nodes":["planner"]})).is_err());
    }
}

#[test]
fn file_open_actor_scope_never_crosses_task_planner_or_merger_names() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let repository = root.join("repository");
    let source_file = write_open_file(&repository, "src/lib.rs", "source");
    let planning = root.join("planning");
    let planner_file = write_open_file(&planning, "src/lib.rs", "plan");
    let mut state = open_file_state(&repository);
    state.mode.compile_mut().planning = Some(PlanningSummary {
        planning_id: "plan".into(),
        worktree: Some(planning.to_string_lossy().into()),
        ..Default::default()
    });
    for (index, node) in ["planner", "merger", "merge:build"].into_iter().enumerate() {
        let dir = root.join(format!("task-{index}"));
        let file = write_open_file(&dir, "src/lib.rs", node);
        let mut execution = open_file_execution(node, &dir, index as u64);
        execution.node = node.into();
        state.executions.push(execution);
        if index > 0 {
            let target = if index == 1 { MergerTarget::Publication } else { MergerTarget::Node("build".into()) };
            let dir = root.join(format!("merge-{index}"));
            let merged = write_open_file(&dir, "src/lib.rs", "helper");
            let mut helper = open_file_execution(&format!("helper{index}"), &dir, 10 + index as u64);
            helper.node = node.into();
            helper.merger_target = Some(target.clone());
            state.mode.compile_mut().mergers.push(helper);
            assert_open_target(&state, None, &[Actor::Merger(target)], &merged);
        }
        let owners = [Actor::Task(node.into())];
        assert_open_target(&state, None, &owners, &file);
        assert_open_target(&state, None, &[Actor::Planner], &planner_file);
        fs::remove_file(&file).unwrap();
        // A reclaimed task must never resolve to the identically named helper.
        assert_open_target(&state, None, &owners, &source_file);
    }
    let context = open_file_context(&state);
    assert!(open_file_roots(&context, Some(&["helper1".into()]), &[Actor::Task("merger".into())]).is_err());
}

#[test]
fn file_open_resolution_rejects_traversal_absolute_paths_and_missing_files() {
    let temp = tempfile::tempdir().unwrap();
    let repository = temp.path().join("repository");
    write_open_file(&repository, "src/lib.rs", "content");
    let roots = vec![repository.clone()];

    for trusted in [&repository, &repository.canonicalize().unwrap()] {
        let roots = std::slice::from_ref(trusted);
        for input in [repository.join("src/lib.rs"), PathBuf::from("src/../src/lib.rs")] {
            assert!(resolve_open_file_target(roots, input.to_str().unwrap()).is_err());
        }
    }
    for unsafe_path in ["../outside.rs", "/etc/passwd", "src/../lib.rs", ""] {
        assert!(
            resolve_open_file_target(&roots, unsafe_path).is_err(),
            "open target must reject {unsafe_path:?}"
        );
    }
    assert!(resolve_open_file_target(&roots, "src/missing.rs").is_err());
    assert_eq!(
        resolve_open_file_target(&roots, "src/lib.rs").unwrap(),
        repository.join("src/lib.rs").canonicalize().unwrap()
    );
}

#[test]
fn open_workspace_file_rejects_missing_files_and_unknown_executions_without_launching() {
    let temp = tempfile::tempdir().unwrap();
    let source = temp.path().join("source");
    fs::create_dir_all(&source).unwrap();
    let mut runtime = Runtime::open(temp.path()).unwrap();
    let run = Uuid::new_v4().to_string();
    runtime.state.run_id = run.clone();
    runtime
        .emit(EventKind::Created {
            goal: "open file".into(),
            graph: Graph {
                nodes: vec![Node {
                    isolated_workspace: None,
                    id: "task".into(),
                    task: "test".into(),
                }],
                edges: vec![],
            },
            config: serde_json::from_value(serde_json::json!({
                "repository": source, "model": "test", "maxParallel": 1
            }))
            .unwrap(),
            planning_id: None,
            planning: None,
        })
        .unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: PathBuf::new(),
    });

    let missing = open_workspace_file(
        &serde_json::json!({ "runId": run, "path": "missing.rs" }),
        &service,
    )
    .unwrap_err();
    assert_eq!(missing.message, "文件或许已不在当前的工作区或仓库中。");
    let unknown = open_workspace_file(
        &serde_json::json!({ "runId": run, "path": "missing.rs", "executionIds": ["unknown"] }),
        &service,
    )
    .unwrap_err();
    assert!(unknown.message.contains("找不到所选执行"));
    assert!(open_workspace_file(
        &serde_json::json!({ "runId": run, "path": "missing.rs", "executionId": "a", "executionIds": ["a"] }),
        &service,
    )
    .is_err());
}

#[test]
fn workspace_file_preview_keeps_relative_paths_scoped_and_reads_external_absolute_paths() {
    let temp = tempfile::tempdir().unwrap();
    let source = temp.path().join("source");
    let worktree = temp.path().join("worktree");
    let outside = temp.path().join("outside");
    let absolute = write_open_file(&source, "src/lib.rs", "source");
    write_open_file(&worktree, "src/lib.rs", "first\nsecond\n");
    write_open_file(&worktree, "src/中文 guide.md", "hello");
    write_open_file(&worktree, "src/file.bin", "\0data");
    write_open_file(&worktree, ".git/config", "secret");
    write_open_file(&worktree, ".pi-n/state", "secret");
    let report = write_open_file(&outside, "report.md", "external report");
    write_open_file(&worktree, "report.md", "local report");
    fs::File::create(worktree.join("large.txt"))
        .unwrap()
        .set_len(2 * 1024 * 1024 + 1)
        .unwrap();
    let mut runtime = Runtime::open(&temp.path().join("data")).unwrap();
    runtime.state = open_file_state(&source);
    runtime.state.run_id = "preview-run".into();
    runtime.state.executions = vec![
        open_file_execution("first", &worktree, 1),
        open_file_execution("second", &source, 2),
    ];
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: PathBuf::new(),
    });
    let read = |path: &str| {
        get_workspace_file_preview(
            &serde_json::json!({"runId":"preview-run", "executionId":"first", "path":path}),
            &service,
        )
    };
    for path in ["src/lib.rs", "./src/lib.rs", "lib.rs", absolute.to_str().unwrap()] {
        assert_eq!(
            read(path).unwrap(),
            serde_json::json!({"path":"src/lib.rs", "content":"first\nsecond\n"})
        );
    }
    #[cfg(windows)]
    if let Some((drive, tail)) = absolute.to_string_lossy().replace('\\', "/").split_once(":/") {
        for prefix in ["/", "/cygdrive/", "/mnt/"] {
            let alias = format!("{prefix}{drive}/{tail}");
            assert_eq!(read(&alias).unwrap(), read("src/lib.rs").unwrap(), "{alias}");
        }
    }
    write_open_file(&source, "README.md", "source readme");
    write_open_file(&worktree, "README.zh-CN.md", "translation");
    write_open_file(&worktree, "docs/README.md", "nested");
    assert_eq!(
        read("README").unwrap(),
        serde_json::json!({"path":"README.md", "content":"source readme"})
    );
    write_open_file(&worktree, "README.md", "workspace readme");
    assert_eq!(read("README").unwrap()["content"], "workspace readme");
    write_open_file(&worktree, "README", "exact");
    assert_eq!(read("README").unwrap()["content"], "exact");
    write_open_file(&worktree, "CHANGELOG.md", "changes");
    assert_eq!(read("CHANGELOG").unwrap()["path"], "CHANGELOG.md");
    let error = read("docs/README").unwrap_err();
    assert_eq!(error.code, crate::api_contract::ErrorCode::NotFound);
    assert_eq!(error.message, "文件或许已不在当前的工作区或仓库中。");

    let report_path = report.to_str().unwrap().replace('\\', "/");
    assert_eq!(
        read(&report_path).unwrap(),
        serde_json::json!({"path": report_path, "content": "external report"})
    );
    assert_eq!(read("report.md").unwrap()["content"], "local report");
    #[cfg(unix)]
    {
        let tmp = tempfile::tempdir_in("/tmp").unwrap();
        let output = write_open_file(tmp.path(), "输出 file.txt", "temporary output");
        assert_eq!(
            read(output.to_str().unwrap()).unwrap()["content"],
            "temporary output"
        );
        #[cfg(target_os = "macos")]
        assert_eq!(
            read(output.canonicalize().unwrap().to_str().unwrap()).unwrap()["content"],
            "temporary output"
        );
    }
    write_open_file(&outside, ".git/config", "secret");
    write_open_file(&outside, ".pi-n/state", "secret");
    crate::path_safety::directory_link(&source, &outside.join("linked"));
    for path in [
        outside.clone(),
        outside.join("missing.md"),
        outside.join(".git/config"),
        outside.join(".pi-n/state"),
        outside.join("linked/src/lib.rs"),
        outside.join("../worktree/report.md"),
    ] {
        assert!(read(path.to_str().unwrap()).is_err(), "{}", path.display());
    }
    assert_eq!(read("src/中文 guide.md").unwrap()["content"], "hello");
    assert!(read("src/file.bin").unwrap()["content"].is_null());
    write_open_file(&worktree, "other/lib.rs", "ambiguous");
    assert!(read("lib.rs").is_err());
    crate::path_safety::directory_link(&outside, &worktree.join("linked"));
    for path in [
        "../outside/report.md", "src/../src/lib.rs", ".git/config", ".pi-n/state",
        "linked/report.md", "large.txt", "missing/file.ts", "//server/share/report.md",
        "~/../report.md", "~//tmp/report.md",
    ] {
        assert!(read(path).is_err(), "{path}");
    }
    for body in [
        serde_json::json!({"runId":"wrong", "path":report_path}),
        serde_json::json!({"runId":"preview-run", "executionId":"unknown", "path":report_path}),
        serde_json::json!({"runId":"preview-run", "executionId":"second", "path":"src/中文 guide.md"}),
    ] {
        assert!(get_workspace_file_preview(&body, &service).is_err());
    }
}

#[test]
fn get_file_diff_returns_unified_hunks_untracked_files_and_rejects_traversal() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    fs::create_dir_all(repo.join("src")).unwrap();
    crate::workspace::git(&repo, &["init"]).unwrap();
    crate::workspace::git(&repo, &["config", "user.email", "test@example.com"]).unwrap();
    crate::workspace::git(&repo, &["config", "user.name", "Tester"]).unwrap();
    fs::write(repo.join("src/ledger.rs"), "fn apply() {\n    let a = 1;\n}\n").unwrap();
    crate::workspace::git(&repo, &["add", "."]).unwrap();
    crate::workspace::git(&repo, &["commit", "-m", "initial"]).unwrap();
    let before = crate::workspace::git(&repo, &["rev-parse", "HEAD"])
        .unwrap()
        .trim()
        .to_string();

    fs::write(
        repo.join("src/ledger.rs"),
        "fn apply() {\n    let b = 2;\n    let c = 3;\n}\n",
    )
    .unwrap();
    fs::write(repo.join("src/added.rs"), "pub fn extra() {}\n").unwrap();
    fs::write(repo.join("src/blob.bin"), [0u8, 1, 2, 3]).unwrap();

    let mut runtime = Runtime::open(temp.path()).unwrap();
    let run = Uuid::new_v4().to_string();
    runtime.state.run_id = run.clone();
    runtime.state.mode.compile_mut().base = before.clone();
    runtime
        .emit(EventKind::Created {
            goal: "diff test".into(),
            graph: Graph {
                nodes: vec![Node {
                    isolated_workspace: None,
                    id: "worker".into(),
                    task: "edit ledger".into(),
                }],
                edges: vec![],
            },
            config: serde_json::from_value(serde_json::json!({
                "repository": repo, "model": "test", "maxParallel": 1
            }))
            .unwrap(),
            planning_id: None,
            planning: None,
        })
        .unwrap();
    runtime.state.executions.push(Execution {
        merger_target: None,
        id: "exec-1".into(),
        node: "worker".into(),
        revision: 1,
        attempt: 1,
        session_id: "s1".into(),
        worktree: repo.to_string_lossy().into_owned(),
        before,
        after: None,
        workspace_lineage: vec![],
        input: None,
        result: None,
        status: "running".into(),
        started_at: 1,
        completed_at: None,
        output: String::new(),
        output_bytes: 0,
        pid: None,
        metrics: None,
    });
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: PathBuf::new(),
    });

    let modified = get_file_diff(
        &serde_json::json!({ "runId": run, "path": "src/ledger.rs", "executionIds": ["exec-1"] }),
        &service,
    )
    .unwrap();
    assert_eq!(modified["binary"], false);
    let lines = modified["lines"].as_array().unwrap();
    assert!(lines.iter().any(|line| line["kind"] == "hunk"));
    assert!(lines
        .iter()
        .any(|line| line["kind"] == "removed" && line["text"] == "    let a = 1;"));
    assert!(lines
        .iter()
        .any(|line| line["kind"] == "added" && line["text"] == "    let b = 2;"));

    let added = get_file_diff(
        &serde_json::json!({ "runId": run, "path": "src/added.rs", "status": "added", "executionIds": ["exec-1"] }),
        &service,
    )
    .unwrap();
    assert_eq!(added["binary"], false);
    assert_eq!(added["lines"].as_array().unwrap().len(), 1);
    assert_eq!(added["lines"][0]["kind"], "added");
    assert_eq!(added["lines"][0]["text"], "pub fn extra() {}");

    #[cfg(unix)]
    for name in ["src\\added.rs", "src/added.rs "] {
        fs::write(repo.join(name), "literal filename\n").unwrap();
        let diff = get_file_diff(
            &serde_json::json!({"runId": run, "path": name, "status": "added", "executionIds": ["exec-1"]}),
            &service,
        )
        .unwrap();
        assert_eq!(diff["lines"][0]["text"], "literal filename", "{name:?}");
        assert_eq!(diff["path"], name);
        assert_eq!(resolve_open_file_target(std::slice::from_ref(&repo), name).unwrap(), repo.join(name).canonicalize().unwrap());
    }

    let binary = get_file_diff(
        &serde_json::json!({ "runId": run, "path": "src/blob.bin", "status": "added", "executionIds": ["exec-1"] }),
        &service,
    )
    .unwrap();
    assert_eq!(binary["binary"], true);

    assert!(get_file_diff(
        &serde_json::json!({ "runId": run, "path": "../outside.txt" }),
        &service,
    )
    .is_err());
    assert!(get_file_diff(
        &serde_json::json!({ "runId": run, "path": ".git/config" }),
        &service,
    )
    .is_err());
}

#[test]
fn get_file_diff_falls_back_to_transcript_when_serial_changes_are_committed_or_non_git() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    fs::create_dir_all(repo.join("src")).unwrap();
    crate::workspace::git(&repo, &["init", "-q"]).unwrap();
    crate::workspace::git(&repo, &["config", "user.email", "test@example.com"]).unwrap();
    crate::workspace::git(&repo, &["config", "user.name", "Tester"]).unwrap();
    fs::write(repo.join("src/main.rs"), "fn main() {\n    println!(\"old\");\n}\n").unwrap();
    crate::workspace::git(&repo, &["add", "."]).unwrap();
    crate::workspace::git(&repo, &["commit", "-qm", "initial"]).unwrap();

    let mut runtime = Runtime::open(temp.path()).unwrap();
    let run = Uuid::new_v4().to_string();
    runtime.state.run_id = run.clone();
    runtime.open_direct_fixture(
        "serial committed diff".into(),
        serde_json::from_value(serde_json::json!({
            "repository": repo, "model": "test", "maxParallel": 1
        }))
        .unwrap(),
        None,
    ).unwrap();
    runtime
        .emit(EventKind::Started {
            execution: Execution {
                merger_target: None,
                id: "serial-exec".into(),
                node: "task".into(),
                revision: 1,
                attempt: 1,
                session_id: "s1".into(),
                worktree: repo.to_string_lossy().into_owned(),
                before: String::new(),
                workspace_lineage: vec![],
                after: None,
                input: None,
                result: None,
                status: "running".into(),
                output: String::new(),
                output_bytes: 0,
                pid: None,
                started_at: now(),
                completed_at: None,
                metrics: None,
            },
            message_sequences: None,
            fresh_restart: false,
        })
        .unwrap();
    // Lose the in-memory start capture as on a restart; a settled snapshot
    // would otherwise correctly take precedence over transcript reconstruction.
    crate::file_changes::invalidate_run(&run);
    fs::write(repo.join("src/main.rs"), "fn main() {\n    println!(\"new\");\n}\n").unwrap();
    crate::workspace::git(&repo, &["add", "."]).unwrap();
    crate::workspace::git(&repo, &["commit", "-qm", "agent commit"]).unwrap();

    let transcript = [
        serde_json::json!({
            "type": "tool_execution_start",
            "toolCallId": "e1",
            "toolName": "edit",
            "args": {
                "path": "src/main.rs",
                "edits": [{
                    "oldText": "    println!(\"old\");",
                    "newText": "    println!(\"new\");"
                }]
            }
        })
        .to_string(),
        serde_json::json!({
            "type": "tool_execution_end",
            "toolCallId": "e1",
            "toolName": "edit",
            "isError": false
        })
        .to_string(),
    ]
    .join("\n")
        + "\n";
    runtime
        .emit(EventKind::Output {
            execution_id: "serial-exec".into(),
            text: transcript,
        })
        .unwrap();
    runtime
        .emit(EventKind::Finished {
            execution_id: "serial-exec".into(),
            head: String::new(),
            output: String::new(),
            output_bytes: 0,
            metrics: None,
        })
        .unwrap();

    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: PathBuf::new(),
    });

    let diff = get_file_diff(
        &serde_json::json!({
            "runId": run,
            "path": "src/main.rs",
            "status": "modified",
            "owners": [Actor::Task("task".into())]
        }),
        &service,
    )
    .unwrap();
    let lines = diff["lines"].as_array().unwrap();
    assert!(
        lines
            .iter()
            .any(|line| line["kind"] == "removed" && line["text"] == "    println!(\"old\");"),
        "expected removed line from transcript fallback, got: {diff:?}"
    );
    assert!(
        lines
            .iter()
            .any(|line| line["kind"] == "added" && line["text"] == "    println!(\"new\");"),
        "expected added line from transcript fallback, got: {diff:?}"
    );

    // Also verify a plain non-git folder modified file returns the targeted edit
    // diff from transcript instead of dumping the whole file as added lines.
    let plain_temp = tempfile::tempdir().unwrap();
    let plain = plain_temp.path().join("plain");
    fs::create_dir_all(&plain).unwrap();
    fs::write(plain.join("notes.txt"), "unchanged 1\nchanged\nunchanged 2\n").unwrap();
    let mut plain_runtime = Runtime::open(plain_temp.path()).unwrap();
    let plain_run = Uuid::new_v4().to_string();
    plain_runtime.state.run_id = plain_run.clone();
    plain_runtime.open_direct_fixture(
        "plain folder edit".into(),
        serde_json::from_value(serde_json::json!({
            "repository": plain, "model": "test", "maxParallel": 1
        })).unwrap(),
        None,
    ).unwrap();
    plain_runtime
        .emit(EventKind::Started {
            execution: Execution {
                merger_target: None,
                id: "plain-exec".into(),
                node: "task".into(),
                revision: 1,
                attempt: 1,
                session_id: "s1".into(),
                worktree: plain.to_string_lossy().into_owned(),
                before: String::new(),
                workspace_lineage: vec![],
                after: None,
                input: None,
                result: None,
                status: "running".into(),
                output: String::new(),
                output_bytes: 0,
                pid: None,
                started_at: now(),
                completed_at: None,
                metrics: None,
            },
            message_sequences: None,
            fresh_restart: false,
        })
        .unwrap();
    let plain_log = [
        serde_json::json!({
            "type": "tool_execution_start",
            "toolCallId": "p1",
            "toolName": "edit",
            "args": {
                "path": "notes.txt",
                "edits": [{ "oldText": "original", "newText": "changed" }]
            }
        })
        .to_string(),
        serde_json::json!({
            "type": "tool_execution_end",
            "toolCallId": "p1",
            "toolName": "edit",
            "isError": false
        })
        .to_string(),
    ]
    .join("\n")
        + "\n";
    plain_runtime
        .emit(EventKind::Output {
            execution_id: "plain-exec".into(),
            text: plain_log,
        })
        .unwrap();
    plain_runtime
        .emit(EventKind::Finished {
            execution_id: "plain-exec".into(),
            head: String::new(),
            output: String::new(),
            output_bytes: 0,
            metrics: None,
        })
        .unwrap();
    let plain_service = Arc::new(Service {
        runtime: Mutex::new(plain_runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: PathBuf::new(),
    });
    let plain_diff = get_file_diff(
        &serde_json::json!({
            "runId": plain_run,
            "path": "notes.txt",
            "status": "modified",
            "owners": [Actor::Task("task".into())]
        }),
        &plain_service,
    )
    .unwrap();
    let plain_lines = plain_diff["lines"].as_array().unwrap();
    assert!(plain_lines
        .iter()
        .any(|line| line["kind"] == "removed" && line["text"] == "original"));
    assert!(plain_lines
        .iter()
        .any(|line| line["kind"] == "added" && line["text"] == "changed"));
    assert!(!plain_lines
        .iter()
        .any(|line| line["text"] == "unchanged 1"));
}

#[test]
fn get_file_diff_reads_live_worktree_for_failed_execution_without_after_commit() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    crate::workspace::git(&repo, &["init", "-q"]).unwrap();
    crate::workspace::git(&repo, &["config", "user.email", "test@example.com"]).unwrap();
    crate::workspace::git(&repo, &["config", "user.name", "Tester"]).unwrap();
    fs::write(repo.join("item.txt"), "before\n").unwrap();
    crate::workspace::git(&repo, &["add", "."]).unwrap();
    crate::workspace::git(&repo, &["commit", "-qm", "base"]).unwrap();
    let before = crate::workspace::git(&repo, &["rev-parse", "HEAD"])
        .unwrap()
        .trim()
        .to_string();

    fs::write(repo.join("item.txt"), "partial edit\n").unwrap();

    let mut runtime = Runtime::open(temp.path()).unwrap();
    let run = Uuid::new_v4().to_string();
    runtime.state.run_id = run.clone();
    runtime
        .emit(EventKind::Created {
            goal: "failed worktree diff".into(),
            graph: Graph {
                nodes: vec![Node {
                    isolated_workspace: None,
                    id: "worker".into(),
                    task: "edit item".into(),
                }],
                edges: vec![],
            },
            config: serde_json::from_value(serde_json::json!({
                "repository": repo, "model": "test", "maxParallel": 1
            }))
            .unwrap(),
            planning_id: None,
            planning: None,
        })
        .unwrap();
    runtime.state.executions.push(Execution {
        merger_target: None,
        id: "failed-exec".into(),
        node: "worker".into(),
        revision: 1,
        attempt: 1,
        session_id: "s1".into(),
        worktree: repo.to_string_lossy().into_owned(),
        before,
        after: None,
        workspace_lineage: vec![],
        input: None,
        result: None,
        status: "failed".into(),
        started_at: 1,
        completed_at: Some(2),
        output: String::new(),
        output_bytes: 0,
        pid: None,
        metrics: None,
    });
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: PathBuf::new(),
    });

    let diff = get_file_diff(
        &serde_json::json!({ "runId": run, "path": "item.txt", "executionIds": ["failed-exec"] }),
        &service,
    )
    .unwrap();
    let lines = diff["lines"].as_array().unwrap();
    assert!(lines
        .iter()
        .any(|line| line["kind"] == "removed" && line["text"] == "before"));
    assert!(lines
        .iter()
        .any(|line| line["kind"] == "added" && line["text"] == "partial edit"));
}

/// A settled Direct snapshot shows net workspace changes from its execution
/// window. A later user commit must not change those rows or their previews.
#[test]
fn direct_snapshot_workspace_changes_open_to_content_and_survive_a_commit() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    fs::create_dir_all(repo.join("src")).unwrap();
    crate::workspace::git(&repo, &["init", "-q"]).unwrap();
    crate::workspace::git(&repo, &["config", "user.email", "test@example.com"]).unwrap();
    crate::workspace::git(&repo, &["config", "user.name", "Tester"]).unwrap();
    fs::write(repo.join(".gitignore"), "node_modules/\n").unwrap();
    fs::write(repo.join("src/main.rs"), "fn main() {\n    println!(\"old\");\n}\n").unwrap();
    fs::write(repo.join("src/gone.rs"), "one\ntwo\nthree\n").unwrap();
    fs::write(repo.join("src/other.rs"), "someone else's file\n").unwrap();
    crate::workspace::git(&repo, &["add", "."]).unwrap();
    crate::workspace::git(&repo, &["commit", "-qm", "initial"]).unwrap();

    let work = repo.to_string_lossy().to_string();
    let command = format!(
        "cd {work} && python3 - <<'EOF'\np='src/main.rs'\nopen(p,'w').write('x')\nEOF\nrm src/gone.rs; cat > notes.md <<'EOF'\nhello\nEOF\nrm scripts/_scratch.mjs; rm -rf node_modules/.vite-shot"
    );

    let mut runtime = Runtime::open(temp.path()).unwrap();
    let run = Uuid::new_v4().to_string();
    runtime.state.run_id = run.clone();
    runtime.open_direct_fixture(
        "bash only".into(),
        serde_json::from_value(serde_json::json!({
            "repository": repo, "model": "test", "maxParallel": 1
        }))
        .unwrap(),
        None,
    ).unwrap();
    runtime
        .emit(EventKind::Started {
            execution: Execution {
                merger_target: None,
                id: "bash-exec".into(),
                node: "task".into(),
                revision: 1,
                attempt: 1,
                session_id: "s1".into(),
                worktree: work.clone(),
                before: String::new(),
                workspace_lineage: vec![],
                after: None,
                input: None,
                result: None,
                status: "running".into(),
                output: String::new(),
                output_bytes: 0,
                pid: None,
                started_at: now(),
                completed_at: None,
                metrics: None,
            },
            message_sequences: None,
            fresh_restart: false,
        })
        .unwrap();
    // Apply the shell changes after the execution captures its starting state.
    fs::write(repo.join("src/main.rs"), "fn main() {\n    println!(\"new\");\n}\n").unwrap();
    fs::remove_file(repo.join("src/gone.rs")).unwrap();
    fs::write(repo.join("notes.md"), "hello\n").unwrap();
    fs::write(repo.join("src/other.rs"), "edited by a parallel agent\n").unwrap();
    let transcript = [
        serde_json::json!({
            "type": "tool_execution_start", "toolCallId": "b1", "toolName": "bash",
            "args": { "command": command }
        })
        .to_string(),
        serde_json::json!({
            "type": "tool_execution_end", "toolCallId": "b1", "toolName": "bash",
            "isError": false, "result": { "details": { "exitCode": 0 } }
        })
        .to_string(),
    ]
    .join("\n")
        + "\n";
    runtime
        .emit(EventKind::Output {
            execution_id: "bash-exec".into(),
            text: transcript,
        })
        .unwrap();
    runtime
        .emit(EventKind::Finished {
            execution_id: "bash-exec".into(),
            head: String::new(),
            output: String::new(),
            output_bytes: 0,
            metrics: None,
        })
        .unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: PathBuf::new(),
    });
    let list = || {
        let value = read_changes(|| {
            get_file_changes(&serde_json::json!({ "runId": run }), &service)
        });
        let mut rows = value["summary"]["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|file| {
                assert_eq!(file["source"], "workspace-snapshot");
                (
                    file["path"].as_str().unwrap().to_string(),
                    file["status"].as_str().unwrap().to_string(),
                    file["additions"].as_u64().unwrap(),
                    file["deletions"].as_u64().unwrap(),
                )
            })
            .collect::<Vec<_>>();
        rows.sort_unstable();
        rows
    };
    let expected = vec![
        ("notes.md".to_string(), "added".to_string(), 1, 0),
        ("src/gone.rs".to_string(), "deleted".to_string(), 0, 3),
        ("src/main.rs".to_string(), "modified".to_string(), 1, 1),
        ("src/other.rs".to_string(), "modified".to_string(), 1, 1),
    ];
    assert_eq!(list(), expected);

    for (path, status, _, _) in &expected {
        let diff = get_file_diff(
            &serde_json::json!({
                "runId": run, "path": path, "status": status, "owners": [Actor::Task("task".into())]
            }),
            &service,
        )
        .unwrap();
        assert!(
            !diff["lines"].as_array().unwrap().is_empty(),
            "{path} must open to real content, got {diff:?}"
        );
    }

    crate::workspace::git(&repo, &["add", "."]).unwrap();
    crate::workspace::git(&repo, &["commit", "-qm", "user commits everything"]).unwrap();
    assert_eq!(list(), expected, "a later commit must not rewrite the history");
    crate::file_changes::invalidate_run(&run);
}

#[test]
fn direct_preview_large_new_file_beside_an_untracked_sibling_remains_visible() {
    use crate::file_changes::operations::{ToolEvidence, FIELD};

    let temp = tempfile::TempDir::new().unwrap();
    let repo = temp.path().join("repo");
    fs::create_dir_all(repo.join("notes")).unwrap();
    crate::workspace::git(&repo, &["init", "-q"]).unwrap();
    crate::workspace::git(
        &repo,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "--allow-empty",
            "-qm",
            "base",
        ],
    )
    .unwrap();
    fs::write(repo.join("notes/user.txt"), "user file\n").unwrap();
    let work = repo.to_str().unwrap();
    let run = Uuid::new_v4().to_string();
    let mut runtime = Runtime::open(temp.path()).unwrap();
    runtime.state.run_id = run.clone();
    runtime.open_direct_fixture(
        "write the file".into(),
        serde_json::from_value(
            serde_json::json!({ "repository": work, "model":"test" }),
        )
        .unwrap(),
        None,
    ).unwrap();
    let execution = serde_json::from_value(serde_json::json!({
        "id":"exec", "node":"task", "revision":1, "attempt":1, "sessionId":"s",
        "startedAt":1, "worktree":work, "before":"", "status":"running"
    }))
    .unwrap();
    runtime
        .emit(EventKind::Started {
            execution,
            message_sequences: None,
            fresh_restart: false,
        })
        .unwrap();
    let mut evidence = ToolEvidence::default();
    let args = serde_json::json!({ "command":"tee notes/agent.txt notes/user.txt" });
    evidence.begin(&repo, "call", "bash", &args);
    fs::write(repo.join("notes/agent.txt"), "agent file\n".repeat(60_000)).unwrap();
    evidence.finish(&repo, "call");
    let start = serde_json::json!({ "type":"tool_execution_start", "toolCallId":"call", "toolName":"bash", "args":args });
    let end = serde_json::json!({ "type":"tool_execution_end", "toolCallId":"call", "toolName":"bash", (FIELD):evidence.take("call").unwrap() });
    runtime
        .emit(EventKind::Output {
            execution_id: "exec".into(),
            text: format!("{start}\n{end}\n"),
        })
        .unwrap();
    runtime
        .emit(EventKind::Finished {
            execution_id: "exec".into(),
            head: String::new(),
            output: String::new(),
            output_bytes: 0,
            metrics: None,
        })
        .unwrap();
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: PathBuf::new(),
    });
    let value = read_changes(|| get_file_changes(&serde_json::json!({ "runId": run }), &service));
    assert_eq!(value["summary"]["totalFiles"], 1);
    assert_eq!(value["summary"]["files"][0]["path"], "notes/agent.txt");
    assert_eq!(value["summary"]["files"][0]["status"], "added");
    assert_eq!(value["summary"]["files"][0]["additions"], 60_000);
    let diff = get_file_diff(
        &serde_json::json!({ "runId":run, "path":"notes/agent.txt", "status":"added" }),
        &service,
    )
    .unwrap();
    assert_ne!(diff["snapshotUnavailable"], true);
    assert_eq!(diff["binary"], false);
    assert_eq!(diff["truncated"], true);
    assert!(diff["lines"].as_array().unwrap().iter().any(|line| {
        line["kind"] == "added" && line["text"] == "agent file"
    }));
    crate::file_changes::invalidate_run(&run);
}

#[test]
fn file_changes_api_hides_untracked_gitignored_build_outputs_while_keeping_source_edits() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    fs::create_dir_all(repo.join("src")).unwrap();
    crate::workspace::git(&repo, &["init", "-q"]).unwrap();
    crate::workspace::git(&repo, &["config", "user.email", "test@example.com"]).unwrap();
    crate::workspace::git(&repo, &["config", "user.name", "Tester"]).unwrap();
    fs::write(
        repo.join(".gitignore"),
        "backend/target*/\nsrc-tauri/target*/\nsrc-tauri/gen/\n",
    )
    .unwrap();
    fs::write(repo.join("src/app.rs"), "pub fn a() {}\n").unwrap();
    crate::workspace::git(&repo, &["add", "."]).unwrap();
    crate::workspace::git(&repo, &["commit", "-qm", "base"]).unwrap();

    let base = crate::workspace::snapshot_repository(&repo).unwrap();
    let run = Uuid::new_v4().to_string();
    let worktree = temp
        .path()
        .join(".pi-n-worktrees")
        .join(&run)
        .join("worker");
    crate::workspace::prepare(&repo, &worktree, &base, &[]).unwrap();
    fs::write(worktree.join("src/app.rs"), "pub fn b() {}\n").unwrap();
    fs::create_dir_all(worktree.join("backend/target/debug/deps")).unwrap();
    fs::write(worktree.join("backend/target/debug/pi-n"), "binary\n").unwrap();
    fs::write(
        worktree.join("backend/target/debug/deps/libfoo.rmeta"),
        "meta\n",
    )
    .unwrap();
    fs::create_dir_all(worktree.join("src-tauri/gen/schemas")).unwrap();
    fs::write(
        worktree.join("src-tauri/gen/schemas/desktop-schema.json"),
        "{}\n",
    )
    .unwrap();
    let after = crate::workspace::snapshot_node(&worktree, &repo, "worker").unwrap();

    // Snapshot contract: untracked `.gitignore`-matched Cargo `target/` outputs
    // (including debug binaries) are excluded at snapshot time, while other
    // `.gitignore`-matched outputs such as `src-tauri/gen/` stay in the
    // snapshot and are filtered only in UI file-changes display.
    let tree_files = crate::workspace::repository_git(
        &repo,
        &["ls-tree", "-r", "--name-only", "-z", &after],
    )
    .unwrap();
    assert!(!tree_files.split('\0').any(|p| p == "backend/target/debug/pi-n"));
    assert!(!tree_files
        .split('\0')
        .any(|p| p == "backend/target/debug/deps/libfoo.rmeta"));
    assert!(tree_files
        .split('\0')
        .any(|p| p == "src-tauri/gen/schemas/desktop-schema.json"));

    let mut runtime = Runtime::open(temp.path()).unwrap();
    runtime.state.run_id = run.clone();
    runtime
        .emit(EventKind::Created {
            goal: "build and test".into(),
            graph: Graph {
                nodes: vec![Node {
                    isolated_workspace: None,
                    id: "worker".into(),
                    task: "edit and test".into(),
                }],
                edges: vec![],
            },
            config: serde_json::from_value(serde_json::json!({
                "repository": repo, "model": "test", "maxParallel": 1
            }))
            .unwrap(),
            planning_id: None,
            planning: None,
        })
        .unwrap();
    runtime
        .emit(EventKind::Started {
            execution: Execution {
                merger_target: None,
                id: "exec-1".into(),
                node: "worker".into(),
                revision: 1,
                attempt: 1,
                session_id: "s1".into(),
                worktree: worktree.to_string_lossy().into_owned(),
                before: base.clone(),
                workspace_lineage: vec![],
                after: Some(after.clone()),
                input: None,
                result: None,
                status: "completed".into(),
                output: String::new(),
                output_bytes: 0,
                pid: None,
                started_at: now(),
                completed_at: Some(now()),
                metrics: None,
            },
            message_sequences: None,
            fresh_restart: false,
        })
        .unwrap();

    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: PathBuf::new(),
    });
    let value = read_changes(|| {
        get_file_changes(
            &serde_json::json!({ "runId": run, "executionId": "exec-1" }),
            &service,
        )
    });
    let paths: Vec<&str> = value["summary"]["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| f["path"].as_str().unwrap())
        .collect();
    assert_eq!(paths, vec!["src/app.rs"]);
    assert_eq!(value["summary"]["totalFiles"].as_u64(), Some(1));
    crate::file_changes::invalidate_run(&run);
}

#[test]
fn lazy_snapshot_run_hydrates_publication_file_changes_when_state_base_is_empty() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    fs::create_dir_all(repo.join("src")).unwrap();
    crate::workspace::git(&repo, &["init", "-q"]).unwrap();
    crate::workspace::git(&repo, &["config", "user.email", "test@example.com"]).unwrap();
    crate::workspace::git(&repo, &["config", "user.name", "Tester"]).unwrap();
    fs::write(repo.join("src/lib.rs"), "pub fn v1() {}\n").unwrap();
    crate::workspace::git(&repo, &["add", "."]).unwrap();
    crate::workspace::git(&repo, &["commit", "-qm", "base"]).unwrap();

    let source_head = crate::workspace::snapshot_repository(&repo).unwrap();
    let run = Uuid::new_v4().to_string();
    let worktree = temp.path().join(".pi-n-worktrees").join(&run).join("worker");
    crate::workspace::prepare(&repo, &worktree, &source_head, &[]).unwrap();
    fs::write(worktree.join("src/lib.rs"), "pub fn v2() {}\n").unwrap();
    let node_head = crate::workspace::snapshot_node(&worktree, &repo, "worker").unwrap();
    let published_head =
        crate::graph_merge::merge_graph(&repo, &[node_head], || panic!("no conflict")).unwrap();

    let mut runtime = Runtime::open(temp.path()).unwrap();
    runtime.state.run_id = run.clone();
    runtime
        .emit(EventKind::Created {
            goal: "lazy snapshot pub".into(),
            graph: Graph {
                nodes: vec![Node {
                    isolated_workspace: None,
                    id: "worker".into(),
                    task: "edit".into(),
                }],
                edges: vec![],
            },
            config: serde_json::from_value(serde_json::json!({
                "repository": repo, "model": "test", "maxParallel": 1
            }))
            .unwrap(),
            planning_id: None,
            planning: None,
        })
        .unwrap();
    runtime
        .emit(EventKind::Approved {
            base: String::new(),
        })
        .unwrap();
    runtime
        .emit(EventKind::SourceSnapshotted {
            head: source_head.clone(),
        })
        .unwrap();
    runtime
        .emit(EventKind::PublicationStarted {
            repository: repo.to_string_lossy().into_owned(),
            heads: vec![published_head.clone()],
        })
        .unwrap();
    runtime
        .emit(EventKind::PublicationCompleted {
            head: published_head.clone(),
        })
        .unwrap();

    assert_eq!(runtime.state.mode.compile_view().base, "");
    assert_eq!(runtime.state.publication_base(), source_head);

    crate::file_changes::invalidate_run(&run);
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: PathBuf::new(),
    });
    let value = read_changes(|| get_file_changes(&serde_json::json!({ "runId": run }), &service));
    let paths: Vec<&str> = value["summary"]["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| f["path"].as_str().unwrap())
        .collect();
    assert_eq!(paths, vec!["src/lib.rs"]);

    let query = serde_json::json!({"runId": run, "path": "src/lib.rs"});
    fs::write(repo.join("src/lib.rs"), "later manual edit\n").unwrap();
    let diff = get_file_diff(&query, &service).unwrap();
    assert!(diff["lines"].as_array().unwrap().iter().any(|line| line["text"] == "pub fn v2() {}"));
    crate::workspace::remove_shadow_repo(&repo).unwrap();
    let reclaimed = get_file_diff(&query, &service).unwrap();
    assert_eq!(reclaimed["snapshotUnavailable"], true);
    assert!(reclaimed["lines"].as_array().unwrap().is_empty());

    // A subsequent Planner rewrite supersedes the previous publication,
    // even after its Git objects are gone. Never substitute the live file.
    let id = Uuid::new_v4().to_string();
    let directory = temp.path().join("planning").join(&id);
    fs::create_dir_all(&directory).unwrap();
    fs::write(directory.join("planner.jsonl"), concat!(
        "{\"type\":\"tool_execution_start\",\"toolCallId\":\"p\",\"toolName\":\"write\",",
        "\"args\":{\"path\":\"src/lib.rs\",\"content\":\"first\\nsecond\\nthird\"}}\n",
        "{\"type\":\"tool_execution_end\",\"toolCallId\":\"p\",\"toolName\":\"write\",\"isError\":false}\n"
    )).unwrap();
    service.runtime.lock().unwrap().emit(EventKind::PlannerTurnAborted {
        planning: PlanningSummary { planning_id: id, ..Default::default() },
    }).unwrap();
    let updated = read_changes(|| get_file_changes(&serde_json::json!({ "runId": run }), &service));
    assert_eq!(updated["summary"]["files"][0]["additions"], 3);
    let diff = get_file_diff(&query, &service).unwrap();
    assert_eq!(diff["lines"].as_array().unwrap().last().unwrap()["text"], "third");
    crate::file_changes::invalidate_run(&run);
}

#[test]
fn merger_file_changes_attribute_only_conflict_resolutions_not_clean_incoming_files() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    fs::create_dir(&repo).unwrap();
    crate::workspace::git(&repo, &["init", "-q"]).unwrap();
    crate::workspace::git(&repo, &["config", "user.email", "test@example.com"]).unwrap();
    crate::workspace::git(&repo, &["config", "user.name", "Tester"]).unwrap();
    fs::write(repo.join("shared.txt"), "base\n").unwrap();
    fs::write(repo.join("incoming_only.txt"), "base\n").unwrap();
    crate::workspace::git(&repo, &["add", "."]).unwrap();
    crate::workspace::git(&repo, &["commit", "-qm", "base"]).unwrap();
    let base_sha = crate::workspace::git(&repo, &["rev-parse", "HEAD"]).unwrap();

    // Branch A modifies `shared.txt`.
    fs::write(repo.join("shared.txt"), "left\n").unwrap();
    crate::workspace::git(&repo, &["commit", "-qam", "left"]).unwrap();
    let left_sha = crate::workspace::git(&repo, &["rev-parse", "HEAD"]).unwrap();

    // Branch B modifies both `shared.txt` (conflict) and `incoming_only.txt` (clean).
    crate::workspace::git(&repo, &["checkout", "-q", "-b", "incoming", &base_sha]).unwrap();
    fs::write(repo.join("shared.txt"), "right\n").unwrap();
    fs::write(repo.join("incoming_only.txt"), "right-clean\n").unwrap();
    crate::workspace::git(&repo, &["commit", "-qam", "right"]).unwrap();
    let right_sha = crate::workspace::git(&repo, &["rev-parse", "HEAD"]).unwrap();

    // Merge incoming into left, resolving `shared.txt` and leaving `incoming_only.txt` untouched.
    crate::workspace::git(&repo, &["checkout", "-q", &left_sha]).unwrap();
    assert!(crate::workspace::git(&repo, &["merge", "--no-commit", &right_sha]).is_err());
    fs::write(repo.join("shared.txt"), "merged\n").unwrap();
    crate::workspace::git(&repo, &["add", "shared.txt"]).unwrap();
    crate::workspace::git(&repo, &["commit", "-qm", "resolve merge"]).unwrap();
    let merged_sha = crate::workspace::git(&repo, &["rev-parse", "HEAD"]).unwrap();

    let run = Uuid::new_v4().to_string();
    let merger_id = Uuid::new_v4().to_string();
    let mut runtime = Runtime::open(temp.path()).unwrap();
    runtime.state.run_id = run.clone();
    runtime
        .emit(EventKind::Created {
            goal: "merger attribution".into(),
            graph: Graph {
                nodes: vec![Node {
                    isolated_workspace: None,
                    id: "worker".into(),
                    task: "edit".into(),
                }],
                edges: vec![],
            },
            config: serde_json::from_value(serde_json::json!({
                "repository": repo, "model": "test", "maxParallel": 1
            }))
            .unwrap(),
            planning_id: None,
            planning: None,
        })
        .unwrap();
    runtime
        .emit(EventKind::MergerStarted {
            execution: Execution {
                merger_target: Some(crate::model::MergerTarget::Publication),
                id: merger_id.clone(),
                node: "merger".into(),
                revision: 1,
                attempt: 1,
                session_id: merger_id.clone(),
                worktree: repo.to_string_lossy().into_owned(),
                before: left_sha,
                workspace_lineage: vec![],
                after: None,
                input: None,
                result: None,
                status: "running".into(),
                output: String::new(),
                output_bytes: 0,
                pid: None,
                started_at: now(),
                completed_at: None,
                metrics: None,
            },
        })
        .unwrap();
    runtime
        .emit(EventKind::MergerFinished {
            execution_id: merger_id.clone(),
            head: merged_sha,
            output_bytes: 0,
            metrics: None,
        })
        .unwrap();

    crate::file_changes::invalidate_run(&run);
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: PathBuf::new(),
    });
    let value = read_changes(|| {
        get_file_changes(
            &serde_json::json!({ "runId": run, "executionIds": [merger_id] }),
            &service,
        )
    });
    let paths: Vec<&str> = value["summary"]["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| f["path"].as_str().unwrap())
        .collect();
    assert_eq!(paths, vec!["shared.txt"]);
    crate::file_changes::invalidate_run(&run);
}

#[test]
fn file_changes_content_version_changes_when_line_counts_stay_equal() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    let run_git = |args: &[&str]| crate::workspace::git(&repo, args).unwrap();
    run_git(&["init", "-q"]);
    run_git(&["config", "user.name", "Pi^n Test"]);
    run_git(&["config", "user.email", "test@pi-n.invalid"]);
    fs::write(repo.join("note.txt"), "base\n").unwrap();
    run_git(&["add", "note.txt"]);
    run_git(&["commit", "-qm", "base"]);
    let base = run_git(&["rev-parse", "HEAD"]);

    let mut versions = Vec::new();
    for content in ["first\n", "second\n", "third\n"] {
        fs::write(repo.join("note.txt"), content).unwrap();
        let summary =
            crate::file_changes::compute_git_changes(&repo, &base, None, Some(&Actor::Task("worker".into())), "exec").unwrap();
        assert_eq!(summary.files.len(), 1);
        let item = &summary.files[0];
        assert_eq!((item.additions, item.deletions), (1, 1));
        versions.push(item.content_version.clone().expect("content_version"));
    }
    assert_ne!(versions[0], versions[1]);
    assert_ne!(versions[1], versions[2]);
    assert_ne!(versions[0], versions[2]);

    let run = format!("content-version-{}", Uuid::new_v4());
    let completed_exec = Execution {
        merger_target: None,
        id: "exec".into(),
        node: "worker".into(),
        revision: 1,
        attempt: 1,
        session_id: String::new(),
        worktree: repo.to_string_lossy().into(),
        before: String::new(),
        after: None,
        workspace_lineage: vec![],
        input: None,
        result: None,
        status: "completed".into(),
        output: String::new(),
        output_bytes: 0,
        pid: None,
        started_at: now(),
        completed_at: Some(now()),
        metrics: None,
    };
    let log_for = |content: &str| {
        format!(
            "{}\n{}\n",
            serde_json::json!({
                "type": "tool_execution_start",
                "toolCallId": "call-1",
                "toolName": "write",
                "args": { "path": "note.txt", "content": content }
            }),
            serde_json::json!({
                "type": "tool_execution_end",
                "toolCallId": "call-1",
                "isError": false
            }),
        )
    };
    crate::file_changes::update_from_log_text(
        &run,
        "exec",
        Some(&Actor::Task("worker".into())),
        &repo.to_string_lossy(),
        &repo.to_string_lossy(),
        &log_for("first\n"),
        false,
        true,
    );
    let first = crate::file_changes::get_cached_execution_changes(&run, &completed_exec).unwrap();
    crate::file_changes::update_from_log_text(
        &run,
        "exec",
        Some(&Actor::Task("worker".into())),
        &repo.to_string_lossy(),
        &repo.to_string_lossy(),
        &log_for("second\n"),
        false,
        true,
    );
    let second = crate::file_changes::get_cached_execution_changes(&run, &completed_exec).unwrap();
    assert_eq!(first.files[0].additions, second.files[0].additions);
    assert_ne!(
        first.files[0].content_version,
        second.files[0].content_version
    );
    crate::file_changes::invalidate_run(&run);
}

#[test]
fn file_changes_api_paginates_all_files_deterministically() {
    let temp = tempfile::tempdir().unwrap();
    let source = temp.path().join("source");
    let data = temp.path().join("data");
    fs::create_dir_all(&source).unwrap();
    let mut runtime = Runtime::open(&data).unwrap();
    runtime.state.mode.compile_mut().config = Some(
        serde_json::from_value(serde_json::json!({
            "repository": source.to_string_lossy(),
            "model": "test/model",
        }))
        .unwrap(),
    );
    let run = format!("paginate-{}", Uuid::new_v4());
    runtime.state.run_id = run.clone();
    runtime.state.executions.push(Execution {
        merger_target: None,
        id: "exec-1".into(),
        node: "worker".into(),
        revision: 1,
        attempt: 1,
        session_id: String::new(),
        worktree: source.to_string_lossy().into(),
        before: String::new(),
        after: None,
        workspace_lineage: vec![],
        input: None,
        result: None,
        status: "completed".into(),
        output: String::new(),
        output_bytes: 0,
        pid: None,
        started_at: now(),
        completed_at: Some(now()),
        metrics: None,
    });
    let mut log = String::new();
    for i in 0..85 {
        log.push_str(&format!(
            "{}\n{}\n",
            serde_json::json!({
                "type": "tool_execution_start",
                "toolCallId": format!("call-{i}"),
                "toolName": "write",
                "args": { "path": format!("src/file-{i:03}.ts"), "content": "line\n".repeat(1 + i % 3) }
            }),
            serde_json::json!({
                "type": "tool_execution_end",
                "toolCallId": format!("call-{i}"),
                "isError": false
            }),
        ));
    }
    crate::file_changes::update_from_log_text(
        &run,
        "exec-1",
        Some(&Actor::Task("worker".into())),
        &source.to_string_lossy(),
        &source.to_string_lossy(),
        &log,
        false,
        true,
    );
    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: PathBuf::new(),
    });
    let page1 = read_changes(|| {
        get_file_changes(
            &serde_json::json!({ "runId": run, "offset": 0, "limit": 60 }),
            &service,
        )
    });
    let page2 = read_changes(|| {
        get_file_changes(
            &serde_json::json!({ "runId": run, "offset": 60, "limit": 60 }),
            &service,
        )
    });
    let full = read_changes(|| {
        get_file_changes(&serde_json::json!({ "runId": run, "limit": 85 }), &service)
    });
    assert_eq!(page1["summary"]["totalFiles"], 85);
    assert_eq!(page2["summary"]["totalFiles"], 85);
    assert_eq!(page1["orderVersion"], full["orderVersion"]);
    assert_eq!(page2["orderVersion"], full["orderVersion"]);
    let rows = full["summary"]["files"].as_array().unwrap();
    assert_eq!(page1["summary"]["files"].as_array().unwrap(), &rows[..60]);
    assert_eq!(page2["summary"]["files"].as_array().unwrap(), &rows[60..]);

    crate::file_changes::update_from_log_text(
        &run,
        "exec-1",
        Some(&Actor::Task("worker".into())),
        &source.to_string_lossy(),
        &source.to_string_lossy(),
        &log.replace("file-084.ts", "file-085.ts"),
        false,
        true,
    );
    let updated = read_changes(|| get_file_changes(&serde_json::json!({ "runId": run }), &service));
    assert_eq!(updated["summary"]["totalFiles"], full["summary"]["totalFiles"]);
    assert_ne!(updated["orderVersion"], full["orderVersion"]);
    crate::file_changes::invalidate_run(&run);
}

#[test]
fn multi_batch_published_run_file_diff_resolves_earlier_publication_and_direct_batches() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("plain-repo");
    fs::create_dir_all(repo.join("src")).unwrap();
    fs::write(repo.join("src/prep.rs"), "pub fn prep_v0() {}\n").unwrap();
    fs::write(repo.join("src/batch1.rs"), "pub fn b1_v0() {}\n").unwrap();
    fs::write(repo.join("src/batch2.rs"), "pub fn b2_v0() {}\n").unwrap();
    fs::write(repo.join("shared.txt"), "before").unwrap();

    // Batch 1 (shared-source): `prep` modifies `src/prep.rs`.
    fs::write(repo.join("src/prep.rs"), "pub fn prep_v1() {}\n").unwrap();
    // Batch 2 (private publication 1): `s1 -> pub1` modifies `src/batch1.rs`.
    let s1 = crate::workspace::snapshot_repository(&repo).unwrap();
    fs::write(repo.join("src/batch1.rs"), "pub fn b1_v1() {}\n").unwrap();
    fs::write(repo.join("shared.txt"), "first batch").unwrap();
    let pub1 = crate::workspace::snapshot_repository(&repo).unwrap();
    // A Planner rewrite between publications is already in the next base.
    for path in ["shared.txt", "src/batch2.rs"] {
        fs::write(repo.join(path), "planner rewrite").unwrap();
    }
    // Batch 3 (private publication 2): `s2 -> pub2` modifies `src/batch2.rs`.
    let s2 = crate::workspace::snapshot_repository(&repo).unwrap();
    fs::write(repo.join("src/batch2.rs"), "pub fn b2_v1() {}\n// delivered\n").unwrap();
    let pub2 = crate::workspace::snapshot_repository(&repo).unwrap();

    let run = Uuid::new_v4().to_string();
    let mut runtime = Runtime::open(temp.path()).unwrap();
    runtime.state.run_id = run.clone();
    runtime
        .emit(EventKind::Created {
            goal: "multi-batch diff".into(),
            graph: Graph {
                nodes: vec![
                    Node { isolated_workspace: None, id: "prep".into(), task: "prep".into() },
                    Node { isolated_workspace: None, id: "b1".into(), task: "b1".into() },
                    Node { isolated_workspace: None, id: "b2".into(), task: "b2".into() },
                ],
                edges: vec![],
            },
            config: serde_json::from_value(serde_json::json!({
                "repository": repo, "model": "test", "maxParallel": 2
            }))
            .unwrap(),
            planning_id: None,
            planning: None,
        })
        .unwrap();
    runtime.emit(EventKind::Approved { base: String::new() }).unwrap();

    // Shared-source Batch 1 execution (`before == ""`) with transcript diff.
    let prep_output = format!(
        "{}\n{}\n",
        serde_json::json!({
            "type": "tool_execution_start",
            "toolCallId": "prep-edit",
            "toolName": "edit",
            "args": {
                "path": "src/prep.rs",
                "oldText": "pub fn prep_v0() {}",
                "newText": "pub fn prep_v1() {}"
            }
        }),
        serde_json::json!({
            "type": "tool_execution_end",
            "toolCallId": "prep-edit",
            "isError": false
        }),
    );
    let prep_exec = Execution {
        merger_target: None,
        id: "exec-prep".into(),
        node: "prep".into(),
        attempt: 1,
        session_id: "sess-prep".into(),
        worktree: repo.to_string_lossy().into_owned(),
        before: String::new(),
        after: None,
        status: "running".into(),
        started_at: 1,
        completed_at: None,
        output: String::new(),
        output_bytes: 0,
        revision: 1,
        pid: None,
        input: None,
        result: None,
        metrics: None,
        workspace_lineage: vec![],
    };
    runtime
        .emit(EventKind::Started {
            execution: prep_exec.clone(),
            fresh_restart: false,
            message_sequences: None,
        })
        .unwrap();
    runtime
        .emit(EventKind::Output {
            execution_id: prep_exec.id.clone(),
            text: prep_output.clone(),
        })
        .unwrap();
    runtime
        .emit(EventKind::Finished {
            execution_id: prep_exec.id.clone(),
            head: String::new(),
            output: String::new(),
            output_bytes: prep_output.len(),
            metrics: None,
        })
        .unwrap();

    // Private Batch 2 publication (`s1..pub1`).
    runtime
        .emit(EventKind::SourceSnapshotted { head: s1 })
        .unwrap();
    runtime
        .emit(EventKind::PublicationStarted {
            repository: repo.to_string_lossy().into_owned(),
            heads: vec![pub1.clone()],
        })
        .unwrap();
    runtime
        .emit(EventKind::PublicationCompleted { head: pub1 })
        .unwrap();

    let id = Uuid::new_v4().to_string();
    let directory = temp.path().join("planning").join(&id);
    fs::create_dir_all(&directory).unwrap();
    let mut log = String::new();
    for path in ["shared.txt", "src/batch2.rs"] {
        log.push_str(&format!("{}\n{}\n",
            serde_json::json!({"type":"tool_execution_start","toolCallId":path,"toolName":"write",
                "args":{"path":path,"content":"planner rewrite"}}),
            serde_json::json!({"type":"tool_execution_end","toolCallId":path,"toolName":"write","isError":false})));
    }
    fs::write(directory.join("planner.jsonl"), log).unwrap();
    runtime.emit(EventKind::PlannerTurnAborted {
        planning: PlanningSummary { planning_id: id, ..Default::default() },
    }).unwrap();

    // Private Batch 3 publication (`s2..pub2`).
    let saved = crate::file_changes::compute_git_changes(&repo, &s2, Some(&pub2), None, "").unwrap();
    runtime
        .emit(EventKind::SourceSnapshotted { head: s2 })
        .unwrap();
    runtime
        .emit(EventKind::PublicationStarted {
            repository: repo.to_string_lossy().into_owned(),
            heads: vec![pub2.clone()],
        })
        .unwrap();
    crate::file_changes::persist_publication_changes(temp.path(), &run, saved).unwrap();
    runtime
        .emit(EventKind::PublicationCompleted { head: pub2 })
        .unwrap();

    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: PathBuf::new(),
    });

    // The second publication leaves shared.txt alone, but supersedes the
    // same Planner turn's other rewrite. Neither diff may use live contents.
    fs::write(repo.join("shared.txt"), "later manual edit").unwrap();
    let check_history = |reclaimed: bool| {
        use serde_json::json;
        let page = read_changes(|| get_file_changes(&json!({ "runId":run }), &service));
        let rows = page["summary"]["files"].as_array().unwrap();
        for (path, source, count) in [("shared.txt", "write", 1), ("src/batch2.rs", "git", 2)] {
            let row = rows.iter().find(|row| row["path"] == path).unwrap();
            // Git itself supplies no node IDs. Use exactly the ownership the
            // list supplied, even when it only mentions the earlier Planner.
            assert_eq!(row["owners"], json!([Actor::Planner]));
            assert_eq!(row["source"], source);
            assert_eq!(row["additions"], count);
            let preview = get_file_diff(&json!({
                "runId": run, "path": path, "owners": row["owners"], "status": row["status"],
            }), &service).unwrap();
            let lines = preview["lines"].as_array().unwrap();
            if reclaimed && source == "git" {
                assert_eq!(preview["snapshotUnavailable"], true, "{preview}");
                assert!(lines.is_empty());
            } else {
                assert_eq!(lines.iter().filter(|line| line["kind"] == "added").count(), count);
            }
        }
    };
    check_history(false);
    let shared = get_file_diff(
        &serde_json::json!({"runId": run, "path": "shared.txt", "owners": [Actor::Task("b1".into()), Actor::Planner]}),
        &service,
    ).unwrap();
    assert_eq!(shared["lines"].as_array().unwrap().last().unwrap()["text"], "planner rewrite");

    // Latest publication diff (`s2..pub2`).
    let diff_b2 = get_file_diff(
        &serde_json::json!({"runId": run, "path": "src/batch2.rs", "owners": [Actor::Task("b2".into()), Actor::Planner]}),
        &service,
    )
    .unwrap();
    assert!(
        diff_b2["lines"].as_array().unwrap().iter().any(|l| l["text"] == "pub fn b2_v1() {}"),
        "expected batch2 diff, got {diff_b2}"
    );

    // Earlier private publication diff (`s1..pub1`).
    let diff_b1 = get_file_diff(
        &serde_json::json!({"runId": run, "path": "src/batch1.rs", "owners": [Actor::Task("b1".into())]}),
        &service,
    )
    .unwrap();
    assert!(
        diff_b1["lines"].as_array().unwrap().iter().any(|l| l["text"] == "pub fn b1_v1() {}"),
        "expected batch1 diff from earlier publication, got {diff_b1}"
    );

    // Earlier shared-source batch diff (`prep`).
    let diff_prep = get_file_diff(
        &serde_json::json!({"runId": run, "path": "src/prep.rs", "owners": [Actor::Task("prep".into())]}),
        &service,
    )
    .unwrap();
    assert!(
        diff_prep["lines"].as_array().unwrap().iter().any(|l| l["text"] == "pub fn prep_v1() {}"),
        "expected prep diff from earlier direct batch, got {diff_prep}"
    );

    // After shadow reclamation, private batch diffs report snapshotUnavailable
    // without leaking later manual edits, while earlier direct-batch diffs stay
    // readable from recorded transcript/preview evidence.
    fs::write(repo.join("src/batch2.rs"), "pub fn later_manual() {}\n").unwrap();
    crate::workspace::remove_shadow_repo(&repo).unwrap();
    crate::file_changes::invalidate_run(&run);
    check_history(true);
    for owners in [vec![Actor::Task("b2".into())], vec![Actor::Task("b2".into()), Actor::Planner], vec![]] {
        let reclaimed_b2 = get_file_diff(
            &serde_json::json!({"runId": run, "path": "src/batch2.rs", "owners": owners}),
            &service,
        )
        .unwrap();
        assert_eq!(reclaimed_b2["snapshotUnavailable"], true, "{owners:?}: {reclaimed_b2}");
        assert!(reclaimed_b2["lines"].as_array().unwrap().is_empty());
    }
    let persisted_prep = get_file_diff(
        &serde_json::json!({"runId": run, "path": "src/prep.rs", "owners": [Actor::Task("prep".into())]}),
        &service,
    )
    .unwrap();
    assert!(
        persisted_prep["lines"].as_array().unwrap().iter().any(|l| l["text"] == "pub fn prep_v1() {}"),
        "expected prep diff to survive shadow reclamation, got {persisted_prep}"
    );
    crate::file_changes::invalidate_run(&run);
}

#[test]
fn file_diff_tracks_prior_publication_base_from_graph_revision_source_head() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    fs::create_dir_all(repo.join("src")).unwrap();
    fs::write(repo.join("src/a.rs"), "pub fn a0() {}\n").unwrap();
    fs::write(repo.join("src/b.rs"), "pub fn b0() {}\n").unwrap();

    let s1 = crate::workspace::snapshot_repository(&repo).unwrap();
    fs::write(repo.join("src/a.rs"), "pub fn a1() {}\n").unwrap();
    let pub1 = crate::workspace::snapshot_repository(&repo).unwrap();

    let s2 = pub1.clone();
    fs::write(repo.join("src/b.rs"), "pub fn b1() {}\n").unwrap();
    let pub2 = crate::workspace::snapshot_repository(&repo).unwrap();

    let graph = Graph {
        nodes: vec![
            Node { isolated_workspace: None, id: "a".into(), task: "edit a".into() },
            Node { isolated_workspace: None, id: "b".into(), task: "edit b".into() },
        ],
        edges: vec![],
    };
    let mut runtime = Runtime::open(temp.path()).unwrap();
    let run = Uuid::new_v4().to_string();
    runtime.state.run_id = run.clone();
    runtime
        .emit(EventKind::Created {
            goal: String::new(),
            graph: graph.clone(),
            config: serde_json::from_value(serde_json::json!({
                "repository": repo, "model": "test", "maxParallel": 4
            }))
            .unwrap(),
            planning_id: None,
            planning: None,
        })
        .unwrap();
    runtime.emit(EventKind::Approved { base: String::new() }).unwrap();
    // Batch 1 baseline comes from ManualGraphRevised.source_head rather than SourceSnapshotted.
    runtime
        .emit(EventKind::ManualGraphRevised {
            graph,
            invalidated: vec![],
            source_head: Some(s1),
        })
        .unwrap();
    runtime
        .emit(EventKind::PublicationStarted {
            repository: repo.to_string_lossy().into_owned(),
            heads: vec![pub1.clone()],
        })
        .unwrap();
    runtime.emit(EventKind::PublicationCompleted { head: pub1 }).unwrap();

    runtime.emit(EventKind::SourceSnapshotted { head: s2 }).unwrap();
    runtime
        .emit(EventKind::PublicationStarted {
            repository: repo.to_string_lossy().into_owned(),
            heads: vec![pub2.clone()],
        })
        .unwrap();
    runtime.emit(EventKind::PublicationCompleted { head: pub2 }).unwrap();

    let service = Arc::new(Service {
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
        extension: PathBuf::new(),
    });
    let diff_a = get_file_diff(
        &serde_json::json!({"runId": run, "path": "src/a.rs", "owners": [Actor::Task("a".into())]}),
        &service,
    )
    .unwrap();
    assert!(
        diff_a["lines"].as_array().unwrap().iter().any(|l| l["text"] == "pub fn a1() {}"),
        "expected earlier publication diff using ManualGraphRevised source_head, got {diff_a}"
    );
    crate::file_changes::invalidate_run(&run);
}
