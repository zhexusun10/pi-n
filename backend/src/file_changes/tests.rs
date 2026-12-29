use super::*;

#[test]
fn file_change_ownership_is_typed_across_merge_and_persistence() {
    use crate::model::MergerTarget;
    let owners = [
        Actor::Task("planner".into()),
        Actor::Planner,
        Actor::Task("merger".into()),
        Actor::Merger(MergerTarget::Publication),
        Actor::Task("merge:build".into()),
        Actor::Merger(MergerTarget::Node("build".into())),
    ];
    let mut files = BTreeMap::new();
    for (index, owner) in owners.iter().chain(&owners).enumerate() {
        let change = path_change_item("shared.rs".into(), None, "modified", Some(owner), &index.to_string());
        merge_file_item_into(&mut files, change);
    }
    let merged = &files["shared.rs"];
    assert_eq!(merged.owners, owners);
    assert_eq!(merged.execution_ids.len(), owners.len() * 2);
    let mut encoded = serde_json::to_value(merged).unwrap();
    assert_eq!(encoded["owners"][0], serde_json::json!({"kind":"task","value":"planner"}));
    assert_eq!(encoded["owners"][1], serde_json::json!({"kind":"planner"}));
    assert_eq!(serde_json::from_value::<FileChangeItem>(encoded.clone()).unwrap(), *merged);
    encoded["owners"][0]["value"] = serde_json::json!("");
    assert!(serde_json::from_value::<FileChangeItem>(encoded.clone()).is_err());
    encoded.as_object_mut().unwrap().remove("owners");
    encoded["nodes"] = serde_json::json!(["planner"]);
    assert!(serde_json::from_value::<FileChangeItem>(encoded).is_err());
}

#[test]
fn direct_baselines_require_explicit_volume_and_dirty_evidence() {
    let head = "0123456789abcdef0123456789abcdef01234567";
    for invalid in [
        serde_json::json!(head),
        serde_json::json!({"head":head,"dirty":["README.md"]}),
        serde_json::json!({"head":head,"fold":false}),
    ] {
        assert!(serde_json::from_value::<DirectBaseline>(invalid).is_err());
    }
    for fold in [false, true] {
        let dirty = crate::path_identity::fold_relative_path("README.md", fold);
        let baseline: DirectBaseline = serde_json::from_value(
            serde_json::json!({"head":head,"dirty":[dirty],"fold":fold})
        ).unwrap();
        let alias = crate::path_identity::fold_relative_path("readme.md", fold);
        assert_eq!(baseline.can_verify("readme.md"), alias != dirty);
        assert!(!baseline.can_verify("README.md"));
        assert!(baseline.can_verify("clean.txt"));
    }
    let unknown: DirectBaseline = serde_json::from_value(
        serde_json::json!({"head":head,"dirty":null,"fold":false})
    ).unwrap();
    assert!(!unknown.can_verify("clean.txt"));
}

#[cfg(target_os = "macos")]
#[test]
fn normalizes_workspace_paths_through_macos_root_aliases() {
    let temp = tempfile::tempdir().unwrap();
    let repository = temp.path().join("Repository");
    fs::create_dir(&repository).unwrap();
    fs::write(repository.join("file.txt"), "project").unwrap();
    let alias = temp.path().join("repository-alias");
    std::os::unix::fs::symlink(&repository, &alias).unwrap();

    assert_eq!(
        normalize_workspace_path(
            &alias.join("file.txt").to_string_lossy(),
            &repository.to_string_lossy(),
            &repository.to_string_lossy()
        ),
        Some("file.txt".into())
    );
    assert_eq!(
        strip_root_prefix(
            &alias.join("deleted.txt").to_string_lossy(),
            &repository.to_string_lossy()
        ),
        Some("deleted.txt".into())
    );
    // An inner symlink pointing back to the repository root must not swallow the prefix.
    std::os::unix::fs::symlink(&repository, repository.join("self-loop")).unwrap();
    assert_eq!(
        strip_root_prefix(
            &alias.join("self-loop/file.txt").to_string_lossy(),
            &repository.to_string_lossy()
        ),
        Some("self-loop/file.txt".into())
    );
    // NFD vs NFC root prefix strips lexically even for uncreated paths.
    let nfc_root = temp.path().join("Caf\u{00e9}Repo");
    let nfd_file = temp.path().join("Cafe\u{0301}Repo/sub/new.rs");
    assert_eq!(
        strip_root_prefix(&nfd_file.to_string_lossy(), &nfc_root.to_string_lossy()),
        Some("sub/new.rs".into())
    );
}

#[cfg(unix)]
#[test]
fn literal_change_paths_from_tool_logs() {
    let root = tempfile::tempdir().unwrap();
    let repo = root.path().to_str().unwrap();
    let name = " 'a\\b.txt' ";
    let write = serde_json::json!({"type":"tool_execution_start", "toolCallId":"w", "toolName":"write",
            "args":{"path":root.path().join(name), "content":"written"}});
    let log = format!(
        "{write}\n{}",
        r#"{"type":"tool_execution_end","toolCallId":"w","isError":false}"#
    );
    let summary = parse_jsonl_file_changes(&log, Some(&Actor::Task("node".into())), "exec", repo, repo, false);
    assert_eq!(summary.files[0].path, name);
    for (command, expected) in [
        (r#"rm " 'a\b.txt' ""#, name),
        (r"rm a\\b.txt", r"a\b.txt"),
        (r"rm escaped\ space.txt", "escaped space.txt"),
    ] {
        let items = parse_bash_command_changes(command, repo, repo, Some(&Actor::Task("node".into())), "exec").items;
        assert_eq!(items[0].path, expected);
    }
}

#[test]
fn normalizes_paths_and_strips_worktrees() {
    assert_eq!(
        normalize_workspace_path(
            "/Users/test/repo/src/App.tsx",
            "/Users/test/repo",
            "/Users/test/repo"
        ),
        Some("src/App.tsx".into())
    );
    assert_eq!(
        normalize_workspace_path(
            "C:\\Users\\test\\ cache\\.pi-n-worktrees\\run-1\\node-1\\src\\lib\\util.ts",
            r"C:\Users\test\ cache\.pi-n-worktrees\run-1\node-1",
            "C:\\Users\\test\\repo"
        ),
        Some("src/lib/util.ts".into())
    );
    assert_eq!(
        normalize_workspace_path("C:/outside/.pi-n-worktrees/run/slot/code.rs", "", "C:/repo"),
        None,
        "a worktree-like suffix alone is not evidence this Run owns the path"
    );
    assert_eq!(
        normalize_workspace_path(".git/config", "/repo", "/repo"),
        None
    );
    assert_eq!(
        normalize_workspace_path(".pi-n/events.sqlite", "/repo", "/repo"),
        None
    );
}

#[cfg(windows)]
#[test]
fn windows_tool_drive_aliases_keep_one_history_row_and_preview() {
    let root = r"\\?\C:\项目 folder";
    let mut log = String::new();
    for (index, path) in [
        "/c/项目 folder/doc.md",
        "/cygdrive/C/项目 folder/doc.md",
        "/mnt/c/项目 folder/doc.md",
        "file:///C:/项目%20folder/doc.md",
    ]
    .into_iter()
    .enumerate()
    {
        let end = serde_json::json!({
            "type": "tool_execution_end", "toolCallId": index.to_string(), "toolName": "write",
            "args": { "path": path, "content": format!("version {index}\n") },
        });
        log.push_str(&format!("{end}\n"));
        let summary = parse_jsonl_file_changes(&log, Some(&Actor::Task("worker".into())), "exec", root, root, false);
        assert_eq!(summary.total_files, 1, "{path}");
        assert_eq!(summary.files[0].path, "doc.md");
        let diff =
            file_diff::compute_transcript_file_diff(&log, "doc.md", root, root, false, 10).unwrap();
        let added: Vec<_> = diff.lines.iter()
            .filter(|line| line.kind == file_diff::DiffLineKind::Added)
            .map(|line| &line.text)
            .collect();
        assert_eq!(added, [&format!("version {index}")]);
    }
    for path in ["/c/项目 folder/doc.md", "C:/项目 folder/doc.md"] {
        assert_eq!(
            normalize_workspace_path(path, "/c/项目 folder", "").as_deref(),
            Some("doc.md")
        );
    }
    for path in [
        "/mnt/d/项目 folder/doc.md",
        "/c/项目 folder/../doc.md",
        "file://server/项目%20folder/doc.md",
        "file:///C:/项目%20folder/%00",
        "file:///C:/项目%20folder/sub%2Fdoc.md",
        "file:///C:/项目%20folder/sub%5cdoc.md",
        "file:///C:/项目%20folder/.git/config",
    ] {
        assert_eq!(normalize_workspace_path(path, root, root), None, "{path}");
    }
}

#[cfg(windows)]
#[test]
fn normalizes_unicode_root_without_using_case_folded_byte_offsets() {
    for (path, root, expected) in [
        ("/repo/İ/文件.txt", "/repo/İ", "文件.txt"),
        ("/repo/K/文件.txt", "/repo/K", "文件.txt"),
        ("/REPO/İ/file.txt", "/repo/i\u{307}", "file.txt"),
        ("/repo/i\u{307}/file.txt", "/REPO/İ", "file.txt"),
        ("/repo/İ", "/repo/İ", ""),
    ] {
        assert_eq!(
            strip_root_prefix(path, root).as_deref(),
            Some(expected),
            "{path}"
        );
    }
    assert_eq!(strip_root_prefix("/repo/İ-other/file.txt", "/repo/İ"), None);
}

#[cfg(target_os = "macos")]
#[test]
fn macos_root_prefix_case_rules_follow_the_actual_volume() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("MixedCase");
    fs::create_dir(&root).unwrap();
    let lower = temp.path().join("mixedcase");
    let insensitive = crate::path_identity::case_insensitive_volume(&root);
    assert_eq!(
        normalize_workspace_path(
            &lower.join("missing.txt").to_string_lossy(),
            &root.to_string_lossy(),
            &root.to_string_lossy(),
        ),
        insensitive.then(|| "missing.txt".into())
    );

    let unicode_root = temp.path().join("İ");
    fs::create_dir(&unicode_root).unwrap();
    let unicode_path = temp.path().join("i\u{307}/文件.txt");
    assert_eq!(
        strip_root_prefix(
            &unicode_path.to_string_lossy(),
            &unicode_root.to_string_lossy()
        )
        .as_deref(),
        crate::path_identity::case_insensitive_volume(&unicode_root).then_some("文件.txt")
    );
}

#[test]
fn tool_changes_only_report_paths_inside_the_workspace() {
    let mut log = String::new();
    for (index, path) in [
        "/elsewhere/secret.txt",
        "../outside.txt",
        "/repo/../outside.txt",
        "nested/../../outside.txt",
        "C:/elsewhere/secret.txt",
        "C:secret.txt",
        "tmp/result.txt",
        "dev/config.txt",
        "proc/output.txt",
        "src/../inside.txt",
        "/repo/nested/../absolute.txt",
    ]
    .into_iter()
    .enumerate()
    {
        let tool = if index % 2 == 0 { "write" } else { "edit" };
        log.push_str(
            &serde_json::json!({
                "type": "tool_execution_start", "toolCallId": index.to_string(), "toolName": tool,
                "args": {"path": path, "content": "new", "oldText": "old", "newText": "new"},
            })
            .to_string(),
        );
        log.push('\n');
        log.push_str(
            &serde_json::json!({
                "type": "tool_execution_end", "toolCallId": index.to_string(), "toolName": tool,
                "isError": false,
            })
            .to_string(),
        );
        log.push('\n');
    }
    let summary = parse_jsonl_file_changes(&log, Some(&Actor::Task("worker".into())), "exec", "/repo", "/repo", false);
    assert_eq!(
        summary
            .files
            .iter()
            .map(|file| file.path.as_str())
            .collect::<Vec<_>>(),
        [
            "absolute.txt",
            "dev/config.txt",
            "inside.txt",
            "proc/output.txt",
            "tmp/result.txt"
        ]
    );
    assert!(summary
        .files
        .iter()
        .all(|file| file.owners == [Actor::Task("worker".into())] && file.execution_ids == ["exec"]));
}

#[test]
fn parses_write_edit_and_bash_tool_calls_from_jsonl() {
    let jsonl = [
            r#"{"type":"tool_execution_start","toolCallId":"t1","toolName":"read","args":{"path":"existing.ts"}}"#,
            r#"{"type":"tool_execution_end","toolCallId":"t1","toolName":"read","isError":false,"result":{"content":"const a = 1;\n"}}"#,
            r#"{"type":"tool_execution_start","toolCallId":"t2","toolName":"write","args":{"path":"new_file.ts","content":"export const x = 1;\nexport const y = 2;\n"}}"#,
            r#"{"type":"tool_execution_end","toolCallId":"t2","toolName":"write","isError":false}"#,
            r#"{"type":"tool_execution_start","toolCallId":"t3","toolName":"edit","args":{"path":"existing.ts","edits":[{"oldText":"const a = 1;","newText":"const a = 2;\nconst b = 3;"}]}}"#,
            r#"{"type":"tool_execution_end","toolCallId":"t3","toolName":"edit","isError":false}"#,
            r#"{"type":"tool_execution_start","toolCallId":"t4","toolName":"bash","args":{"command":"rm old_unused.ts"}}"#,
            r#"{"type":"tool_execution_end","toolCallId":"t4","toolName":"bash","isError":false,"result":{"details":{"exitCode":0}}}"#,
        ]
        .join("\n");

    let summary = parse_jsonl_file_changes(&jsonl, Some(&Actor::Task("frontend".into())), "exec-1", "/repo", "/repo", false);
    assert_eq!(summary.total_files, 3);
    assert_eq!(summary.added_count, 1);
    assert_eq!(summary.modified_count, 1);
    assert_eq!(summary.deleted_count, 1);

    let added = summary
        .files
        .iter()
        .find(|f| f.path == "new_file.ts")
        .unwrap();
    assert_eq!(added.status, "added");
    assert_eq!(added.additions, 2);

    let modified = summary
        .files
        .iter()
        .find(|f| f.path == "existing.ts")
        .unwrap();
    assert_eq!(modified.status, "modified");
    assert_eq!(modified.additions, 2);
    assert_eq!(modified.deletions, 1);
    assert_eq!(modified.additions, 2);
    assert_eq!(modified.deletions, 1);

    let deleted = summary
        .files
        .iter()
        .find(|f| f.path == "old_unused.ts")
        .unwrap();
    assert_eq!(deleted.status, "deleted");
}

#[test]
fn live_bash_counts_only_the_delta_inside_each_command() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let path = root.join("shared.txt");
    fs::write(&path, "base\n").unwrap();
    let worktree = root.to_string_lossy().to_string();
    let run_a = uuid::Uuid::new_v4().to_string();
    let run_b = uuid::Uuid::new_v4().to_string();
    let run_c = uuid::Uuid::new_v4().to_string();

    let feed = |run: &str, execution: &str, event: serde_json::Value, running: bool| {
        update_from_log_chunk(
            run,
            execution,
            Some(&Actor::Task("task".into())),
            &worktree,
            &worktree,
            &(event.to_string() + "\n"),
            running,
        );
    };
    let start = |id: &str, command: &str| {
        serde_json::json!({
            "type": "tool_execution_start",
            "toolCallId": id,
            "toolName": "bash",
            "args": { "command": command }
        })
    };
    let end = |id: &str| {
        serde_json::json!({
            "type": "tool_execution_end",
            "toolCallId": id,
            "toolName": "bash",
            "isError": false,
            "result": { "details": { "exitCode": 0 } }
        })
    };
    let write_start = |id: &str, content: &str| {
        serde_json::json!({
            "type": "tool_execution_start",
            "toolCallId": id,
            "toolName": "write",
            "args": { "path": "shared.txt", "content": content }
        })
    };

    feed(&run_a, "exec-a", start("a", "cat > shared.txt"), true);
    fs::write(&path, "base\nfirst\n").unwrap();
    feed(&run_a, "exec-a", end("a"), false);
    settle(&run_a, "exec-a");

    feed(
        &run_b,
        "exec-b",
        start("b", "echo second >> shared.txt"),
        true,
    );
    fs::write(&path, "base\nfirst\nsecond\n").unwrap();
    feed(&run_b, "exec-b", end("b"), true);
    feed(
        &run_b,
        "exec-b",
        start("b2", "touch shared.txt && echo third >> shared.txt"),
        true,
    );
    fs::write(&path, "base\nfirst\nsecond\nthird\n").unwrap();
    feed(&run_b, "exec-b", end("b2"), false);
    settle(&run_b, "exec-b");

    feed(&run_c, "exec-c", write_start("c", "replacement\n"), true);
    fs::write(&path, "replacement\n").unwrap();
    feed(&run_c, "exec-c", end("c"), true);
    let appended = "replacement\nextra\n";
    feed(&run_c, "exec-c", write_start("c2", appended), true);
    fs::write(&path, appended).unwrap();
    feed(&run_c, "exec-c", end("c2"), false);
    settle(&run_c, "exec-c");
    persist_run(root, &run_c).unwrap();

    let read = |run: &str, execution: &str| {
        cache()
            .lock()
            .unwrap()
            .execution_log_view(&(run.to_string(), execution.to_string()))
            .unwrap()
    };
    let first = read(&run_a, "exec-a");
    let second = read(&run_b, "exec-b");
    let saved = read_persisted(&persisted_path(root, &run_c).unwrap())
        .unwrap()
        .unwrap();
    let third = &saved.executions["exec-c"];
    assert_eq!((first.total_additions, first.total_deletions), (1, 0));
    assert_eq!((second.total_additions, second.total_deletions), (2, 0));
    assert_eq!((third.total_additions, third.total_deletions), (2, 4));

    invalidate_run(&run_a);
    invalidate_run(&run_b);
    invalidate_run(&run_c);
}

#[test]
fn bash_deletions_outside_the_workspace_are_not_reported() {
    let jsonl = [
            r#"{"type":"tool_execution_start","toolCallId":"t1","toolName":"bash","args":{"command":"cd /tmp && rm -rf pkgcheck && mkdir pkgcheck && cd pkgcheck && curl -fsSL https://example.invalid/continuity.tgz -o continuity.tgz"}}"#,
            r#"{"type":"tool_execution_end","toolCallId":"t1","toolName":"bash","isError":false,"result":{"details":{"exitCode":0}}}"#,
            r#"{"type":"tool_execution_start","toolCallId":"t2","toolName":"bash","args":{"command":"cd /tmp/pkgcheck && rm -rf continuity websearch && mkdir continuity websearch && tar -xzf continuity.tgz -C continuity"}}"#,
            r#"{"type":"tool_execution_end","toolCallId":"t2","toolName":"bash","isError":false,"result":{"details":{"exitCode":0}}}"#,
            r#"{"type":"tool_execution_start","toolCallId":"t3","toolName":"bash","args":{"command":"rm -rf /tmp/unrelated && rm -- /var/tmp/other"}}"#,
            r#"{"type":"tool_execution_end","toolCallId":"t3","toolName":"bash","isError":false,"result":{"details":{"exitCode":0}}}"#,
        ]
        .join("\n");

    let summary = parse_jsonl_file_changes(&jsonl, Some(&Actor::Task("foundation".into())), "exec-1", "/repo", "/repo", false);
    assert!(
        summary.files.is_empty(),
        "rm targets outside the workspace must not be reported: {:?}",
        summary.files
    );
}

#[test]
fn bash_deletions_resolve_relative_to_the_command_directory() {
    let jsonl = [
            r#"{"type":"tool_execution_start","toolCallId":"t1","toolName":"bash","args":{"command":"cd src && rm old.ts"}}"#,
            r#"{"type":"tool_execution_end","toolCallId":"t1","toolName":"bash","isError":false,"result":{"details":{"exitCode":0}}}"#,
            r#"{"type":"tool_execution_start","toolCallId":"t2","toolName":"bash","args":{"command":"cd \"docs\" && rm -rf draft.md"}}"#,
            r#"{"type":"tool_execution_end","toolCallId":"t2","toolName":"bash","isError":false,"result":{"details":{"exitCode":0}}}"#,
            r#"{"type":"tool_execution_start","toolCallId":"t3","toolName":"bash","args":{"command":"rm keep.ts"}}"#,
            r#"{"type":"tool_execution_end","toolCallId":"t3","toolName":"bash","isError":false,"result":{"details":{"exitCode":0}}}"#,
        ]
        .join("\n");

    let summary = parse_jsonl_file_changes(&jsonl, Some(&Actor::Task("foundation".into())), "exec-1", "/repo", "/repo", false);
    let paths: Vec<&str> = summary
        .files
        .iter()
        .map(|file| file.path.as_str())
        .collect();
    assert!(paths.contains(&"src/old.ts"), "paths: {paths:?}");
    assert!(paths.contains(&"docs/draft.md"), "paths: {paths:?}");
    assert!(paths.contains(&"keep.ts"), "paths: {paths:?}");
    assert_eq!(summary.total_files, 3);
}

#[test]
fn tracks_in_flight_tool_calls_while_running() {
    let jsonl = r#"{"type":"tool_execution_start","toolCallId":"t1","toolName":"edit","args":{"path":"src/live.ts","edits":[{"oldText":"a","newText":"b"}]}}"#;
    let running = parse_jsonl_file_changes(jsonl, Some(&Actor::Task("task".into())), "exec-1", "/repo", "/repo", true);
    assert!(running.is_running);
    assert_eq!(running.active_file_path.as_deref(), Some("src/live.ts"));
    assert!(running.files[0].is_running);

    let settled = parse_jsonl_file_changes(jsonl, Some(&Actor::Task("task".into())), "exec-1", "/repo", "/repo", false);
    assert!(!settled.is_running);
    assert_eq!(settled.active_file_path, None);
}

#[test]
fn chunked_stream_keeps_pending_calls_and_settles_on_the_next_chunk() {
    let start = r#"{"type":"tool_execution_start","toolCallId":"t1","toolName":"edit","args":{"path":"src/a.ts","edits":[{"oldText":"old line","newText":"new line"}]}}"#;
    let end =
        r#"{"type":"tool_execution_end","toolCallId":"t1","toolName":"edit","isError":false}"#;
    let mut acc = ChangeAccumulator {
        process_alive: true,
        ..Default::default()
    };
    apply_jsonl(&mut acc, start, Some(&Actor::Task("worker".into())), "exec-1", "/repo", "/repo", true);
    let live = accumulator_summary(&acc);
    assert!(live.is_running, "a started tool is in flight");
    assert_eq!(live.active_file_path.as_deref(), Some("src/a.ts"));

    apply_jsonl(&mut acc, end, Some(&Actor::Task("worker".into())), "exec-1", "/repo", "/repo", true);
    let settled = accumulator_summary(&acc);
    assert!(!settled.is_running, "the completion chunk settles the call");
    assert_eq!(settled.active_file_path, None);
    assert_eq!(settled.total_files, 1);
    assert_eq!(settled.files[0].status, "modified");
    assert_eq!(settled.files[0].additions, 1);
    assert_eq!(settled.files[0].deletions, 1);
}

#[test]
fn file_activity_ignores_streamed_calls_removed_before_dispatch() {
    let events = [
        r#"{"type":"message_update","assistantMessageEvent":{"type":"toolcall_end","toolCall":{"id":"dup","name":"write","arguments":{"path":"removed.txt","content":"old"}}}}"#,
        r#"{"type":"message_update","assistantMessageEvent":{"type":"toolcall_end","toolCall":{"id":"repaired","name":"write","arguments":{"path":"kept.txt","content":"new"}}}}"#,
        r#"{"type":"message_end","message":{"role":"assistant","content":[{"type":"toolCall","id":"repaired","name":"write","arguments":{"path":"kept.txt","content":"new"}}]}}"#,
        r#"{"type":"tool_execution_end","toolName":"write","toolCallId":"repaired","isError":false}"#,
        r#"{"type":"message_update","assistantMessageEvent":{"type":"toolcall_end","toolCall":{"id":"last","name":"write","arguments":{"path":"last.txt","content":"old"}}}}"#,
        r#"{"type":"message_end","message":{"role":"assistant","content":[]}}"#,
    ];
    let mut acc = ChangeAccumulator {
        process_alive: true,
        ..Default::default()
    };
    for (i, line) in events.iter().enumerate() {
        apply_jsonl(&mut acc, line, Some(&Actor::Task("worker".into())), "exec", "/repo", "/repo", true);
        if i == 2 {
            let pending = accumulator_summary(&acc);
            assert_eq!(pending.total_files, 1);
            assert_eq!(pending.active_file_path.as_deref(), Some("kept.txt"));
        }
    }
    let log = events.join("\n");
    let summary = accumulator_summary(&acc);
    assert!(!summary.is_running);
    assert_eq!(summary.total_files, 1);
    assert_eq!(summary.files[0].path, "kept.txt");
    for path in ["removed.txt", "kept.txt", "last.txt"] {
        let diff = file_diff::compute_transcript_file_diff(&log, path, "/repo", "/repo", true, 100);
        assert_eq!(diff.is_some(), path == "kept.txt", "{path}");
    }
}

#[test]
fn bash_reuses_pending_scan_across_chunks_and_invalidates_on_command_change() {
    use serde_json::json;

    let mut acc = ChangeAccumulator { process_alive: true, ..Default::default() };
    let feed = |acc: &mut ChangeAccumulator, event: serde_json::Value| {
        apply_jsonl(acc, &event.to_string(), Some(&Actor::Task("worker".into())), "exec", "/repo", "/repo", true);
    };
    let call = json!({"type":"toolCall","id":"b","name":"bash","arguments":{"command":"rm old"}});
    feed(&mut acc, json!({"type":"message_update","assistantMessageEvent":{
        "type":"toolcall_end","toolCall":call
    }}));
    feed(&mut acc, json!({"type":"message_end","message":{"role":"assistant","content":[call]}}));
    let event = |kind: &str, command: &str| json!({
        "type":kind, "toolName":"bash", "toolCallId":"b", "args":{"command":command}
    });
    feed(&mut acc, event("tool_execution_start", "rm old"));
    feed(&mut acc, event("tool_execution_update", "rm old"));
    feed(&mut acc, json!({"type":"tool_execution_update","toolName":"bash","toolCallId":"b"}));
    assert_eq!(acc.bash_scans, 1);
    assert_eq!(accumulator_summary(&acc).active_file_path.as_deref(), Some("old"));

    // The actual command can differ from the assistant's proposed arguments.
    for _ in 0..2 {
        feed(&mut acc, event("tool_execution_update", "pwd"));
    }
    assert_eq!(acc.bash_scans, 2);
    assert!(accumulator_summary(&acc).is_empty());
    assert!(acc.pending_overlay_base().is_none());

    feed(&mut acc, event("tool_execution_end", "rm final"));
    feed(&mut acc, event("tool_execution_update", "rm stale"));
    assert_eq!(acc.bash_scans, 3);
    assert!(acc.pending.is_empty());
    let summary = acc.into_settled_summary();
    assert_eq!(summary.total_files, 1);
    assert_eq!(summary.files[0].path, "final");
}

#[test]
fn bash_reuses_pending_snapshot_only_for_the_same_command() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_str().unwrap();
    let path = dir.path().join("notes");
    let mut acc = ChangeAccumulator { track_operation_snapshots: true, ..Default::default() };
    let feed = |acc: &mut ChangeAccumulator, event: &str| {
        apply_jsonl(acc, event, Some(&Actor::Task("worker".into())), "exec", root, root, true);
    };
    feed(&mut acc, r#"{"type":"tool_execution_start","toolName":"bash","toolCallId":"a","args":{"command":"echo proposed >> notes"}}"#);
    fs::write(&path, "intervening edit\n").unwrap();
    feed(&mut acc, r#"{"type":"tool_execution_update","toolName":"bash","toolCallId":"a","args":{"command":"echo actual >> notes"}}"#);
    fs::write(&path, "intervening edit\nactual\n").unwrap();
    feed(&mut acc, r#"{"type":"tool_execution_end","toolName":"bash","toolCallId":"a"}"#);
    assert_eq!(acc.into_settled_summary().total_additions, 1);
}

#[test]
fn bash_reuses_pending_leads_without_counting_overlapping_writers_twice() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_str().unwrap();
    let mut acc = ChangeAccumulator { track_operation_snapshots: true, ..Default::default() };
    let feed = |acc: &mut ChangeAccumulator, event: &str| {
        apply_jsonl(acc, event, Some(&Actor::Task("worker".into())), "exec", root, root, true);
    };
    feed(&mut acc, r#"{"type":"tool_execution_start","toolName":"bash","toolCallId":"bg","args":{"command":"echo bg >> notes","background":true}}
{"type":"tool_execution_start","toolName":"bash","toolCallId":"fg","args":{"command":"echo fg >> notes"}}"#);
    fs::write(dir.path().join("notes"), "fg\n").unwrap();
    feed(&mut acc, r#"{"type":"tool_execution_end","toolName":"bash","toolCallId":"fg","piNFileCoverageIncomplete":true}"#);
    fs::write(dir.path().join("notes"), "fg\nbg\n").unwrap();
    feed(&mut acc, r#"{"type":"tool_execution_end","toolName":"bash","toolCallId":"bg","piNFileCoverageIncomplete":true}"#);
    assert!(acc.incomplete);
    assert!(is_candidate(&acc.committed["notes"]));
    assert_eq!(acc.into_settled_summary().total_additions, 0);
}

#[cfg(windows)]
#[test]
fn overlapping_tools_cannot_claim_the_same_windows_file_under_different_case() {
    use serde_json::json;

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir(root.join("Docs")).unwrap();
    fs::write(root.join("Docs/Notes.md"), "base\n").unwrap();
    if !root.join("docs/notes.md").exists() {
        return; // This directory opted into case-sensitive names.
    }

    for existing in [true, false] {
        if !existing {
            fs::remove_file(root.join("Docs/Notes.md")).unwrap();
        }
        let mut evidence = operations::ToolEvidence::default();
        let args = json!({"command": "echo late >> docs/notes.md", "background": true});
        evidence.begin(root, "bg", "bash", &args);
        evidence.begin(root, "fg", "write", &json!({"path": r"Docs\Notes.md"}));
        fs::write(root.join("Docs/Notes.md"), "foreground\n").unwrap();
        evidence.finish(root, "fg");
        fs::write(root.join("docs/notes.md"), "foreground\nlate\n").unwrap();
        evidence.finish(root, "bg");

        // Replay suppresses the original tool arguments by their exact normalized spelling.
        for (id, path) in [("bg", "docs/notes.md"), ("fg", "Docs/Notes.md")] {
            let observed = evidence.take(id).unwrap();
            assert_eq!(observed, json!({ (path): null }), "{id}, existing={existing}");
            assert!(!evidence.take_complete(id));
        }
    }
}

#[test]
fn background_bash_releases_pending_paths_on_process_restart() {
    let mut acc = ChangeAccumulator::default();
    let feed = |acc: &mut ChangeAccumulator, events: &str| {
        apply_jsonl(acc, events, Some(&Actor::Task("worker".into())), "exec", "/repo", "/repo", true);
    };
    feed(&mut acc, r#"{"type":"pi_n_process_started"}
{"type":"tool_execution_start","toolName":"bash","toolCallId":"bg","args":{"command":"echo bg >> notes","background":true}}
{"type":"agent_settled"}"#);
    assert!(accumulator_summary(&acc).is_running);
    feed(&mut acc, r#"{"type":"pi_n_process_started"}"#);
    assert!(acc.pending.is_empty());
    assert!(accumulator_summary(&acc).is_empty());
}

#[test]
fn finishing_an_execution_drops_an_unfinished_tool_call() {
    let start = r#"{"type":"tool_execution_start","toolCallId":"t1","toolName":"write","args":{"path":"src/new.ts","content":"export const x = 1;"}}"#;
    let mut acc = ChangeAccumulator {
        process_alive: true,
        ..Default::default()
    };
    apply_jsonl(&mut acc, start, Some(&Actor::Task("worker".into())), "exec-1", "/repo", "/repo", true);
    assert!(accumulator_summary(&acc).files[0].is_running);
    let done = acc.into_settled_summary();
    assert!(!done.is_running);
    assert!(done.files.is_empty());
}

#[test]
fn planning_chunks_reach_the_run_summary() {
    invalidate_run("planning-run");
    reset_planning("planning-run", "planning-1");
    let start = r##"{"type":"tool_execution_start","toolCallId":"p1","toolName":"write","args":{"path":"docs/plan.md","content":"# Plan"}}"##;
    let end =
        r#"{"type":"tool_execution_end","toolCallId":"p1","toolName":"write","isError":false}"#;
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().to_str().unwrap();
    fs::create_dir(temp.path().join("docs")).unwrap();
    fs::write(temp.path().join("docs/plan.md"), "# Plan").unwrap();
    update_planning_from_log_chunk("planning-run", "planning-1", root, root, start);
    let state = Snapshot {
        mode: crate::model::CompileState {
            planning_id: Some("planning-1".into()),
            ..Default::default()
        }.into(),
        run_id: "planning-run".into(),
        events: vec![crate::model::Event {
            sequence: 1, timestamp: 1,
            kind: crate::model::EventKind::PlannerWorkspaceSelected {
                planning: crate::model::PlanningSummary { planning_id: "planning-1".into(), ..Default::default() },
            },
        }],
        ..Snapshot::default()
    };
    let live = get_cached_run_changes(&state).unwrap();
    assert!(live.is_running && live.files[0].is_running);
    assert_eq!(live.active_file_path.as_deref(), Some("docs/plan.md"));
    update_planning_from_log_chunk("planning-run", "planning-1", root, root, end);
    settle_planning("planning-run", "planning-1");
    let summary = get_cached_run_changes(&state).unwrap();
    assert!(!summary.is_running && !summary.files[0].is_running);
    assert_eq!(summary.active_file_path, None);
    assert_eq!(summary.files[0].path, "docs/plan.md");
    assert_eq!(summary.files[0].owners, vec![Actor::Planner]);
    invalidate_run("planning-run");
}

#[test]
fn persisted_summary_survives_a_cache_reset() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let run = "persisted-run";
    invalidate_run(run);
    let jsonl = [
            r#"{"type":"tool_execution_start","toolCallId":"t","toolName":"edit","args":{"path":"src/a.ts","edits":[{"oldText":"old","newText":"new"}]}}"#,
            r#"{"type":"tool_execution_end","toolCallId":"t","toolName":"edit","isError":false}"#,
        ].join("
");
    update_from_log_text(run, "exec", Some(&Actor::Task("worker".into())), "/repo", "/repo", &jsonl, false, true);
    persist_run(root, run).unwrap();

    let path = root.join("file-changes").join(run).join("changes.json");
    assert!(path.is_file(), "counts are persisted next to runtime data");
    assert!(
        std::fs::metadata(&path).unwrap().len() < 4096,
        "summary stays tiny"
    );

    invalidate_run(run);
    hydrate_run(root, run).unwrap();
    let state = Snapshot {
        run_id: run.into(),
        ..Default::default()
    };
    let execution = Execution {
        merger_target: None,
        id: "exec".into(),
        node: "worker".into(),
        revision: 1,
        attempt: 1,
        session_id: "session".into(),
        worktree: "/repo".into(),
        before: String::new(),
        workspace_lineage: vec![],
        after: None,
        input: None,
        result: None,
        status: "completed".into(),
        output: String::new(),
        output_bytes: 0,
        pid: None,
        started_at: 1,
        completed_at: Some(2),
        metrics: None,
    };
    let summary = get_cached_execution_changes(&state.run_id, &execution)
        .expect("hydrated summary is available without reading logs");
    assert_eq!(summary.total_files, 1);
    assert_eq!(summary.files[0].path, "src/a.ts");
    assert_eq!(summary.files[0].additions, 1);
    invalidate_run(run);
}

#[test]
fn unsupported_sidecars_report_errors_and_never_overwrite_originals() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let run = "unsupported-sidecar-run";
    let path = persisted_path(root, run).unwrap();
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let head = "0123456789abcdef0123456789abcdef01234567";
    for (version, baseline) in [
        (PERSISTED_CHANGES_VERSION - 1, serde_json::json!({"head":head,"dirty":[],"fold":true})),
        (PERSISTED_CHANGES_VERSION, serde_json::json!(head)),
        (PERSISTED_CHANGES_VERSION, serde_json::json!({"head":head,"dirty":[]})),
        (PERSISTED_CHANGES_VERSION, serde_json::json!({"head":"invalid","dirty":[],"fold":false})),
    ] {
        let bytes = serde_json::to_vec(&serde_json::json!({
            "version":version, "executions":{}, "planning":{}, "publication":null,
            "directBaselines":{"exec":baseline}
        })).unwrap();
        fs::write(&path, &bytes).unwrap();
        invalidate_run(run);
        assert!(hydrate_run(root, run).unwrap_err().contains("Unsupported file-change data"));
        assert!(direct_baseline(run, "exec").is_none());
        cache().lock().unwrap().publication_changes.insert(run.into(), FileChangeSummary::default());
        assert!(persist_run(root, run).unwrap_err().contains("Unsupported file-change data"));
        assert_eq!(fs::read(&path).unwrap(), bytes);
    }
    invalidate_run(run);
}

#[test]
fn persisting_over_a_sidecar_keeps_untouched_executions() {
    let summary = |path: &str| {
        FileChangeSummary::from_files(
            vec![FileChangeItem {
                path: path.into(),
                old_path: None,
                status: "added".into(),
                additions: 1,
                deletions: 0,
                is_running: false,
                owners: vec![Actor::Task("worker".into())],
                execution_ids: vec![],
                source: Some("git".into()),
                content_version: None,
            }],
            false,
            None,
        )
    };
    let mut persisted = PersistedRunChanges {
        version: PERSISTED_CHANGES_VERSION,
        ..Default::default()
    };
    persisted
        .executions
        .insert("exec-old".into(), summary("src/old.ts"));

    // The current session only derived a different execution. The earlier
    // terminal summary must survive the overlay.
    let mut per_execution = BTreeMap::new();
    per_execution.insert("exec-new".to_string(), vec![summary("src/new.ts")]);
    let merged = merge_persisted_executions(persisted, per_execution);

    assert!(merged.executions.contains_key("exec-old"));
    assert!(merged.executions.contains_key("exec-new"));
    assert_eq!(merged.executions["exec-old"].files[0].path, "src/old.ts");
}

#[test]
fn computes_git_commit_and_working_tree_file_changes_and_diffs() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    fs::create_dir(&repo).unwrap();
    crate::workspace::git(&repo, &["init", "-q"]).unwrap();
    crate::workspace::git(&repo, &["config", "user.email", "test@example.com"]).unwrap();
    crate::workspace::git(&repo, &["config", "user.name", "Test"]).unwrap();

    fs::write(repo.join("keep.txt"), "line1\nline2\n").unwrap();
    fs::write(repo.join("remove.txt"), "bye\n").unwrap();
    crate::workspace::git(&repo, &["add", "-A"]).unwrap();
    crate::workspace::git(&repo, &["commit", "-q", "-m", "base"]).unwrap();
    let before = crate::workspace::git(&repo, &["rev-parse", "HEAD"]).unwrap();

    // Modify keep.txt, delete remove.txt, add added.txt
    fs::write(repo.join("keep.txt"), "line1\nline2_modified\nline3\n").unwrap();
    fs::remove_file(repo.join("remove.txt")).unwrap();
    fs::write(repo.join("added.txt"), "new1\nnew2\n").unwrap();

    // Working tree changes (before commit)
    let live_summary = compute_git_changes(&repo, &before, None, Some(&Actor::Task("worker".into())), "exec-live").unwrap();
    assert_eq!(live_summary.total_files, 3);
    assert_eq!(live_summary.added_count, 1);
    assert_eq!(live_summary.modified_count, 1);
    assert_eq!(live_summary.deleted_count, 1);

    // Commit and check before..after
    crate::workspace::git(&repo, &["add", "-A"]).unwrap();
    crate::workspace::git(&repo, &["commit", "-q", "-m", "after"]).unwrap();
    let after = crate::workspace::git(&repo, &["rev-parse", "HEAD"]).unwrap();

    let committed_summary =
        compute_git_changes(&repo, &before, Some(&after), Some(&Actor::Task("worker".into())), "exec-1").unwrap();
    assert_eq!(committed_summary.total_files, 3);
    assert_eq!(committed_summary.added_count, 1);
    assert_eq!(committed_summary.modified_count, 1);
    assert_eq!(committed_summary.deleted_count, 1);
}

#[test]
fn live_changes_keep_dependencies_and_runnable_artifacts_but_drop_rebuildable_caches() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    fs::create_dir(&repo).unwrap();
    crate::workspace::git(&repo, &["init", "-q"]).unwrap();
    crate::workspace::git(&repo, &["config", "user.email", "test@example.com"]).unwrap();
    crate::workspace::git(&repo, &["config", "user.name", "Test"]).unwrap();

    fs::write(
        repo.join(".gitignore"),
        "dist/\nnode_modules/\n.next/\n__pycache__/\n",
    )
    .unwrap();
    fs::write(repo.join("kept.txt"), "base\n").unwrap();
    crate::workspace::git(&repo, &["add", "-A"]).unwrap();
    crate::workspace::git(&repo, &["commit", "-q", "-m", "base"]).unwrap();
    let before = crate::workspace::git(&repo, &["rev-parse", "HEAD"]).unwrap();

    // Ignored dependency bytes and runnable artifacts are real changes;
    // rebuildable caches stay excluded whether ignored or untracked.
    fs::create_dir_all(repo.join("dist")).unwrap();
    fs::write(repo.join("dist/bundle.js"), "generated\n").unwrap();
    fs::create_dir_all(repo.join("node_modules/pkg")).unwrap();
    fs::write(repo.join("node_modules/pkg/index.js"), "dependency\n").unwrap();
    fs::create_dir(repo.join(".next")).unwrap();
    fs::write(repo.join(".next/server.js"), "runnable\n").unwrap();
    fs::write(repo.join("module.pyc"), [0_u8, 1, 2]).unwrap();
    fs::write(repo.join("module.pyo"), [0_u8, 3, 4]).unwrap();
    for cache in ["__pycache__", ".pytest_cache"] {
        fs::create_dir(repo.join(cache)).unwrap();
        fs::write(repo.join(cache).join("cache"), "rebuildable\n").unwrap();
    }
    fs::write(repo.join("build.tsbuildinfo"), "incremental\n").unwrap();
    fs::write(repo.join("src.ts"), "export const value = 1;\n").unwrap();

    let live = compute_git_changes(&repo, &before, None, Some(&Actor::Task("worker".into())), "exec-live").unwrap();
    let paths: Vec<&str> = live.files.iter().map(|file| file.path.as_str()).collect();
    assert_eq!(
        paths,
        vec![
            ".next/server.js",
            "dist/bundle.js",
            "module.pyc",
            "module.pyo",
            "node_modules/pkg/index.js",
            "src.ts"
        ],
        "project artifacts stay: {paths:?}"
    );
    assert_eq!(live.added_count, 6);
}

#[test]
fn committed_git_changes_drop_cargo_intermediates_and_display_filter_hides_gitignored_outputs() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    fs::create_dir_all(repo.join("src")).unwrap();
    crate::workspace::git(&repo, &["init", "-q"]).unwrap();
    crate::workspace::git(&repo, &["config", "user.email", "test@example.com"]).unwrap();
    crate::workspace::git(&repo, &["config", "user.name", "Test"]).unwrap();

    fs::write(
        repo.join(".gitignore"),
        "backend/target*/\nsrc-tauri/gen/\ndist/\n.env*\n!.env.example\n",
    )
    .unwrap();
    fs::create_dir_all(repo.join("dist")).unwrap();
    fs::write(repo.join("dist/tracked.js"), "tracked-v1\n").unwrap();
    fs::write(repo.join("src/lib.rs"), "pub fn v1() {}\n").unwrap();
    crate::workspace::git(
        &repo,
        &["add", "-f", ".gitignore", "dist/tracked.js", "src/lib.rs"],
    )
    .unwrap();
    crate::workspace::git(&repo, &["commit", "-q", "-m", "base"]).unwrap();
    let before = crate::workspace::git(&repo, &["rev-parse", "HEAD"]).unwrap();

    // Simulate a node that edited source + tracked dist file and ran cargo/build.
    fs::write(repo.join("src/lib.rs"), "pub fn v2() {}\n").unwrap();
    fs::write(repo.join("dist/tracked.js"), "tracked-v2\n").unwrap();
    fs::write(repo.join(".env.example"), "KEY=placeholder\n").unwrap();
    fs::write(repo.join(".env.local"), "SECRET=1\n").unwrap();
    fs::create_dir_all(repo.join("dist")).unwrap();
    fs::write(repo.join("dist/untracked.js"), "built\n").unwrap();
    fs::create_dir_all(repo.join("src-tauri/gen/schemas")).unwrap();
    fs::write(repo.join("src-tauri/gen/schemas/desktop.json"), "{}\n").unwrap();
    fs::create_dir_all(repo.join("backend/target/debug/deps")).unwrap();
    fs::create_dir_all(repo.join("backend/target/debug/build/anyhow-1")).unwrap();
    fs::write(repo.join("backend/target/CACHEDIR.TAG"), "tag\n").unwrap();
    fs::write(repo.join("backend/target/debug/pi-n"), "binary\n").unwrap();
    fs::write(repo.join("backend/target/debug/pi-n.d"), "deps\n").unwrap();
    fs::write(
        repo.join("backend/target/debug/deps/libfoo.rmeta"),
        "meta\n",
    )
    .unwrap();
    fs::write(
        repo.join("backend/target/debug/build/anyhow-1/root-output"),
        "out\n",
    )
    .unwrap();

    // Even if an older snapshot commit force-added gitignored Cargo target
    // outputs, `compute_git_changes` drops them while keeping non-target
    // untracked build artifacts until the display filter runs.
    crate::workspace::git(&repo, &["add", "-f", "-A"]).unwrap();
    // Reset project index back to tracked-only so `project_tracked_paths`
    // reflects real project tracking (as in a private graph shadow commit).
    crate::workspace::git(&repo, &["commit", "-q", "-m", "snapshot"]).unwrap();
    let after = crate::workspace::git(&repo, &["rev-parse", "HEAD"]).unwrap();
    crate::workspace::git(&repo, &["reset", "-q", "--mixed", &before]).unwrap();

    let committed = compute_git_changes(&repo, &before, Some(&after), Some(&Actor::Task("worker".into())), "exec-1").unwrap();
    let committed_paths: Vec<&str> = committed.files.iter().map(|f| f.path.as_str()).collect();
    for kept in [
        ".env.local",
        "dist/untracked.js",
        "src-tauri/gen/schemas/desktop.json",
    ] {
        assert!(
            committed_paths.contains(&kept),
            "non-target build output {kept} stays in raw git diff: {committed_paths:?}"
        );
    }
    for dropped in [
        "backend/target/CACHEDIR.TAG",
        "backend/target/debug/pi-n",
        "backend/target/debug/pi-n.d",
        "backend/target/debug/deps/libfoo.rmeta",
        "backend/target/debug/build/anyhow-1/root-output",
    ] {
        assert!(
                !committed_paths.contains(&dropped),
                "gitignored Cargo target output {dropped} must be dropped from git changes: {committed_paths:?}"
            );
    }

    // Display layer additionally hides untracked `.gitignore`d artifacts
    // while keeping tracked files and negated ignore entries.
    let mut state = Snapshot::default();
    state.mode.compile_mut().config = Some(
        serde_json::from_value(serde_json::json!({
            "repository": repo, "model": "test", "maxParallel": 1
        }))
        .unwrap(),
    );
    let displayed = filter_display_ignored(committed, &state);
    let displayed_paths: Vec<&str> = displayed.files.iter().map(|f| f.path.as_str()).collect();
    assert_eq!(
        displayed_paths,
        vec![".env.example", "dist/tracked.js", "src/lib.rs"],
        "display filter must hide untracked gitignored build artifacts: {displayed_paths:?}"
    );
    assert_eq!(displayed.total_files, 3);
}

#[test]
fn parse_bash_interpreter_leads_use_active_cwd_before_subsequent_cd() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    fs::create_dir_all(repo.join("sub")).unwrap();
    let repo_str = repo.to_string_lossy().to_string();

    // 1. Heredoc write followed by `cd /tmp` must still resolve against workspace root.
    let cmd1 = "python3 - <<'EOF'\np = 'src/a.ts'\nopen(p, 'w').write('x')\nEOF\ncd /tmp && ls";
    let items1 = parse_bash_command_changes(cmd1, &repo_str, &repo_str, Some(&Actor::Task("n".into())), "e1").items;
    let paths1: Vec<&str> = items1.iter().map(|i| i.path.as_str()).collect();
    assert_eq!(paths1, vec!["src/a.ts"]);

    // 2. Inline write inside `cd sub && ... && cd ..` must resolve under `sub/`.
    let cmd2 = "cd sub && python3 -c \"open('b.ts','w').write('x')\" && cd ..";
    let items2 = parse_bash_command_changes(cmd2, &repo_str, &repo_str, Some(&Actor::Task("n".into())), "e2").items;
    let paths2: Vec<&str> = items2.iter().map(|i| i.path.as_str()).collect();
    assert_eq!(paths2, vec!["sub/b.ts"]);

    // 3. Multi-line inline script inside `cd sub` before `cd /tmp` keeps `sub/` cwd.
    let cmd3 = "cd sub && node -e \"\nconst f = 'c.ts';\nfs.writeFileSync(f, 'x');\n\"\ncd /tmp";
    let items3 = parse_bash_command_changes(cmd3, &repo_str, &repo_str, Some(&Actor::Task("n".into())), "e3").items;
    let paths3: Vec<&str> = items3.iter().map(|i| i.path.as_str()).collect();
    assert_eq!(paths3, vec!["sub/c.ts"]);
}

#[test]
fn normalizes_windows_extended_unc_paths_without_leaking_external_roots() {
    for raw in [
        r"\\?\Volume{abc}\file",
        r"\\?\GLOBALROOT\Device\file",
        r"\\?\UNC\server",
        r"\\?\Volume{abc}\.pi-n-worktrees\run\slot\file",
        r"\\.\C:\.pi-n-worktrees\run\slot\file",
        r"C:relative\.pi-n-worktrees\run\slot\file",
        r"C:\other\not.pi-n-worktrees\run\slot\file",
    ] {
        assert_eq!(normalize_workspace_path(raw, "C:/repo", "C:/repo"), None);
    }
    assert_eq!(
        normalize_workspace_path(r"/Repo/资料 [A]/Raw\name.txt", "/Repo", "/Repo"),
        Some(r"资料 [A]/Raw\name.txt".into())
    );
    assert_eq!(
        normalize_workspace_path(
            r"\\?\UNC\server\share\repo\src\app.ts",
            r"\\server\share\repo",
            r"\\server\share\repo"
        ),
        Some("src/app.ts".into())
    );
    assert_eq!(
        normalize_workspace_path(
            r"\\?\UNC\other\share\secret.txt",
            r"\\server\share\repo",
            r"\\server\share\repo"
        ),
        None
    );
}
