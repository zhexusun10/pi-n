use super::*;
use crate::{model::EventKind, store::Store};

struct Sessions {
    root: tempfile::TempDir,
    state: Snapshot,
    paths: [PathBuf; 3],
}

fn append(path: &Path, value: Value) {
    writeln!(OpenOptions::new().append(true).open(path).unwrap(), "{value}").unwrap();
}

fn replace_header(path: &Path, key: &str, value: Value) {
    let contents = fs::read_to_string(path).unwrap();
    let (first, rest) = contents.split_once('\n').unwrap();
    let mut header: Value = serde_json::from_str(first).unwrap();
    header[key] = value;
    fs::write(path, format!("{header}\n{rest}")).unwrap();
}

fn user(id: &str, parent: &str) -> Value {
    json!({"type":"message","id":id,"parentId":parent,
        "message":{"role":"user","content":"again","timestamp":10}})
}

impl Sessions {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let store = Store::open(&root.path().join("events.sqlite")).unwrap();
        let mut state = Snapshot {
            run_id: Uuid::new_v4().to_string(),
            ..Default::default()
        };
        state.nodes.insert("review".into(), Default::default());
        // Two attempts per session. The resumed attempt owns the turn,
        // but Pi keeps the file in the first attempt's directory.
        for i in 0..3 {
            let session = Uuid::new_v4().to_string();
            for attempt in 1..=2 {
                let execution = serde_json::from_value(json!({
                    "id":Uuid::new_v4(),"node":"review","revision":1,"attempt":attempt,
                    "sessionId":session,"worktree":root.path().join(format!("private-{i}")),
                    "before":"","status":"completed","startedAt":if attempt == 1 {1} else {10},
                    "completedAt":if attempt == 1 {9} else {11}
                }))
                .unwrap();
                store
                    .append(
                        &mut state,
                        EventKind::Started {
                            execution,
                            message_sequences: None,
                            fresh_restart: false,
                        },
                    )
                    .unwrap();
            }
        }
        let slots = [&state.executions[0], &state.executions[2], &state.executions[4]];
        let dirs = slots.map(|e| root.path().join("sessions").join(&e.id));
        let paths = std::array::from_fn(|i| dirs[i].join(format!("pi_n_{}.jsonl", slots[i].session_id)));
        fs::create_dir_all(&dirs[0]).unwrap();
        let header = json!({"type":"session","version":3,"piNFormat":1,"piNRunId":state.run_id,
            "id":slots[0].session_id,"cwd":session_cwd(Path::new(&slots[0].worktree)).unwrap()});
        let mut opening = user("opening", "system");
        opening["message"]["timestamp"] = json!(5);
        let history = [
            header,
            json!({"type":"message","id":"system","parentId":null,"message":{"role":"system","content":"policy"}}),
            opening,
            user("original", "opening"),
            json!({"type":"message","id":"reply","parentId":"original","message":{"role":"assistant","content":"before"}}),
        ].iter().map(|entry| format!("{entry}\n")).collect::<String>();
        fs::write(&paths[0], history).unwrap();
        for i in 1..3 {
            fork_session(
                &dirs[i - 1],
                &slots[i - 1].session_id,
                Path::new(&slots[i - 1].worktree),
                &dirs[i],
                &slots[i].session_id,
                Path::new(&slots[i].worktree),
            )
            .unwrap();
            append(
                &paths[i],
                if i == 1 {
                    user("middle", "reply")
                } else {
                    user("current", "middle")
                },
            );
        }
        Self { root, state, paths }
    }

    fn prepare(&self) -> Result<UserBranch, String> {
        let row = json!({"type":"message_start","message":user("ignored", "ignored")["message"]});
        let selector = output_user_turn(&row.to_string(), 0, "again")?;
        prepare_execution_user_branch(
            self.root.path(),
            &self.state,
            &self.state.executions[1],
            &self.state.executions[5],
            "again",
            Some(&selector),
        )
    }
}

#[test]
fn multi_fork_pins_the_delivery_despite_equal_text_and_time_and_rolls_back_only_the_writer() {
    let sessions = Sessions::new();
    let [origin, middle, writer] = &sessions.paths;
    let history = [origin, middle].map(|p| fs::read(p).unwrap());
    let pending = sessions.prepare().unwrap();
    assert_eq!(pending.selected_id, "original");
    assert!(pending.first_in_execution && !pending.first_user_turn);
    append(
        writer,
        json!({"type":"custom","id":"progress","parentId":"current"}),
    );
    let before = fs::read_to_string(writer).unwrap();
    let branch = pending.commit().unwrap();
    let current = fs::read_to_string(writer).unwrap();
    let marker: Value = serde_json::from_str(current.strip_prefix(&before).unwrap()).unwrap();
    assert_eq!(marker["customType"], "pi-n-edit");
    assert_eq!(marker["parentId"], "opening");
    assert_eq!(marker["data"]["fromId"], "progress");
    assert_eq!([origin, middle].map(|p| fs::read(p).unwrap()), history);
    branch.rollback().unwrap();
    assert_eq!(fs::read_to_string(writer).unwrap(), before);
    assert_eq!([origin, middle].map(|p| fs::read(p).unwrap()), history);
}

#[test]
fn same_session_preserves_saved_versions_and_delivery_window_after_private_cleanup() {
    let sessions = Sessions::new();
    let state = &sessions.state;
    let path = &sessions.paths[0];
    assert!(!Path::new(&state.executions[1].worktree).exists());
    append(path, json!({"type":"custom","id":"drop","parentId":"opening"}));
    let pending = prepare_execution_user_branch(
        sessions.root.path(),
        state,
        &state.executions[1],
        &state.executions[1],
        "again",
        None,
    )
    .unwrap();
    assert!(!pending.active);
    assert_eq!(pending.selected_id, "original");
    pending.commit().unwrap().rollback().unwrap();
    let saved = prepare_execution_user_branch(
        sessions.root.path(), state, &state.executions[1], &state.executions[1], "again", None,
    ).unwrap();
    append(path, json!({"type":"custom","id":"earlier","parentId":"system"}));
    let before = fs::read(path).unwrap();
    assert!(saved.commit().is_err());
    assert_eq!(fs::read(path).unwrap(), before);
    assert!(prepare_execution_user_branch(
        sessions.root.path(),
        state,
        &state.executions[1],
        &state.executions[5],
        "again",
        None
    )
    .is_err());
}

#[test]
fn forged_or_unproven_links_and_sibling_forks_are_not_ancestors() {
    let sessions = Sessions::new();
    let [origin, middle, writer] = &sessions.paths;
    let original = fs::read(middle).unwrap();
    let outside = sessions
        .root
        .path()
        .join("outside")
        .join(origin.parent().unwrap().file_name().unwrap())
        .join(origin.file_name().unwrap());
    fs::create_dir_all(outside.parent().unwrap()).unwrap();
    fs::copy(origin, &outside).unwrap();
    let alias = format!(
        "{}/./{}",
        origin.parent().unwrap().display(),
        origin.file_name().unwrap().to_str().unwrap()
    );
    for (key, value) in [
        ("parentSession", Value::Null),
        ("parentSession", json!(outside)),
        ("parentSession", json!(alias)),
        ("parentSession", json!(writer)),
        ("parentSession", json!(middle)),
        ("piNInheritedEntries", json!(2)),
        ("piNInheritedEntries", json!(3)),
        ("piNInheritedEntries", json!(6)),
        ("piNInheritedEntries", json!("4")),
        ("piNRunId", json!(Uuid::new_v4())),
        ("id", json!(Uuid::new_v4())),
        ("cwd", json!(sessions.root.path())),
    ] {
        replace_header(middle, key, value.clone());
        assert!(sessions.prepare().is_err(), "accepted {key}: {value}");
        fs::write(middle, &original).unwrap();
    }
    // Fork C directly from A and independently append B's visible turn.
    // Even identical IDs and bytes cannot make B its parent.
    let state = &sessions.state;
    fs::remove_file(writer).unwrap();
    fork_session(
        origin.parent().unwrap(),
        &state.executions[1].session_id,
        Path::new(&state.executions[1].worktree),
        writer.parent().unwrap(),
        &state.executions[5].session_id,
        Path::new(&state.executions[5].worktree),
    )
    .unwrap();
    append(writer, user("middle", "reply"));
    sessions.prepare().unwrap();
    let selector = output_user_turn(&user("middle", "reply").to_string(), 0, "again").unwrap();
    assert!(prepare_execution_user_branch(
        sessions.root.path(),
        state,
        &state.executions[3],
        &state.executions[5],
        "again",
        Some(&selector)
    )
    .is_err());
}

#[test]
fn only_earlier_same_node_owners_in_this_run_can_prove_a_hop() {
    let mut sessions = Sessions::new();
    let previous_run = std::mem::replace(&mut sessions.state.run_id, Uuid::new_v4().to_string());
    assert!(sessions.prepare().is_err());
    sessions.state.run_id = previous_run;
    sessions.state.executions[2].node = "unrelated".into();
    assert!(sessions.prepare().is_err());
    sessions.state.executions[2].node = "review".into();
    sessions.state.executions[2..=4].rotate_right(1);
    assert!(
        sessions.prepare().is_err(),
        "a later session cannot be an earlier parent"
    );
    sessions.state.executions[2..=4].rotate_left(1);

    let [origin, middle, writer] = &sessions.paths;
    let owner = middle.parent().unwrap();
    let alias = sessions.root.path().join("elsewhere");
    fs::rename(owner, &alias).unwrap();
    crate::path_safety::directory_link(&alias, owner);
    assert!(sessions.prepare().is_err());
    crate::path_safety::remove_directory_link(owner);
    fs::rename(&alias, owner).unwrap();
    sessions.prepare().unwrap();
    replace_header(origin, "parentSession", json!(crate::native::host_path(writer)));
    assert!(sessions.prepare().is_err(), "back-edge at the delivery origin");
}

#[test]
fn inherited_history_requires_every_record_and_an_active_selection_at_every_hop() {
    let sessions = Sessions::new();
    let [_, middle, writer] = &sessions.paths;
    let contents = fs::read_to_string(middle).unwrap();
    for (from, to) in [
        ("policy", "other policy"),
        ("before", "altered response"),
        (r#""parentId":"opening""#, r#""parentId":"system""#),
        (r#""parentId":"opening""#, r#""parentId":"reply""#),
        (r#""parentId":"opening""#, r#""parentId":42"#),
    ] {
        fs::write(middle, contents.replace(from, to)).unwrap();
        assert!(sessions.prepare().is_err(), "accepted {to}");
    }
    // A later writer can point back into the dropped branch. The
    // intermediate file really was copied, but it had abandoned the turn.
    for path in [middle, writer] {
        let raw = if path == middle {
            contents.clone()
        } else {
            fs::read_to_string(path).unwrap()
        };
        fs::write(
            path,
            raw.replace(r#""parentId":"reply""#, r#""parentId":"opening""#),
        )
        .unwrap();
    }
    append(
        writer,
        json!({"type":"custom","id":"revive","parentId":"original"}),
    );
    assert!(sessions.prepare().is_err());
}

#[test]
fn commit_rechecks_managed_files_lineage_and_active_writer_after_drain() {
    for change in [
        "duplicate",
        "replace",
        "drop",
        "rewrite",
        "spelling",
        "ancestor",
        "content",
        "missing",
        "alias",
    ] {
        let sessions = Sessions::new();
        let [origin, middle, writer] = &sessions.paths;
        let pending = sessions.prepare().unwrap();
        match change {
            "duplicate" => {
                fs::copy(
                    writer,
                    writer.with_file_name(format!("other_{}.jsonl", sessions.state.executions[5].session_id)),
                )
                .unwrap();
            }
            "replace" => {
                let old = writer.with_extension("old");
                fs::rename(writer, &old).unwrap();
                fs::copy(old, writer).unwrap();
            }
            "drop" => append(writer, json!({"type":"custom","id":"cut","parentId":"opening"})),
            "rewrite" => replace_header(writer, "parentSession", json!(origin)),
            "spelling" => {
                let bytes = fs::read_to_string(middle).unwrap();
                // The fork header reserves trailing spaces. Equal-length JSON
                // with exactly the same fields still isn't the pinned header.
                let changed = bytes.replacen(" \n", "\t\n", 1);
                assert_ne!(changed, bytes);
                fs::write(middle, changed).unwrap();
            }
            "ancestor" => replace_header(middle, "parentSession", json!(writer)),
            "content" => fs::write(
                origin,
                fs::read_to_string(origin).unwrap().replace("policy", "other"),
            )
            .unwrap(),
            "missing" => fs::remove_file(middle).unwrap(),
            "alias" => fs::hard_link(writer, writer.with_extension("alias")).unwrap(),
            _ => unreachable!(),
        }
        let before = fs::read(writer).unwrap();
        assert!(pending.commit().is_err(), "accepted {change}");
        assert_eq!(fs::read(writer).unwrap(), before);
    }
}

#[test]
fn large_escaped_rows_share_one_active_path_but_seal_even_ignored_bytes() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let id = "00000000-0000-4000-8000-000000000001";
    let path = dir.join(format!("pi_n_{id}.jsonl"));
    let header = json!({"type":"session","version":3,"piNFormat":1,"piNRunId":id,"id":id,"cwd":dir});
    let blob = "A".repeat(128 * 1024);
    let raw = [
        header.to_string(),
        r#"{"type":"custom","id":"Root","parentId":null}"#.into(),
        r#"{"type":"message","id":"caps","parentId":"Root","message":{"role":"User","timestamp":10,"content":"猫🚀"}}"#.into(),
        r#"{"type":"message","id":"old","parentId":"Root","message":{"role":"user","timestamp":10,"content":"猫🚀"}}"#.into(),
        r#"{"mess\u0061ge":{"cont\u0065nt":[{"t\u0065xt":"\u732b","type":"te\u0078t"},{"type":"image","data":"BLOB"},{"type":"text","text":"\ud83d\ude80"}],"timestamp":10,"piNGoal":true,"r\u006fle":"u\u0073er"},"i\u0064":"u\u0031","type":"mess\u0061ge","parent\u0049d":"R\u006fot"}"#.replace("BLOB", &blob),
        r#"{"type":"message","id":"call","parentId":"u1","message":{"role":"assistant","stopReason":"toolUse","content":[{"type":"toolCall","arguments":{"input":"BLOB"}}]}}"#.replace("BLOB", &blob),
        r#"{"type":"message","id":"tool","parentId":"call","message":{"content":[{"type":"text","text":"BLOB"},{"type":"image","data":"BLOB"}],"role":"toolResult","toolCallId":"t","isError":false}}"#.replace("BLOB", &blob),
        r#"{"type":"message","id":"a\u0031","parentId":"tool","message":{"role":"assist\u0061nt","stopReason":"stop","timestamp":11}}"#.into(),
        r#"{"type":"compaction","id":"c","parentId":"a1","firstKeptEntryId":"u1"}"#.into(),
    ].join("\r\n") + "\r\n";
    fs::write(&path, &raw).unwrap();
    let prefix = conversation::parse_prefix(&raw, &path, id, id, None, &[]).unwrap();
    assert_eq!(prefix.lineage[0].entry_id, "a1");
    let tree = EditTree::read(dir, id, dir, ReadFor::Selection("猫🚀", false)).unwrap();
    assert_eq!(tree.users.len(), 2);
    assert!(tree.users.values().all(|u| u.matched && u.planner.is_none()));
    assert!(EditTree::read(dir, id, dir, ReadFor::Fork).unwrap().users.is_empty());
    let select = || prepare_node_user_branch(dir, id, dir, "猫🚀", 10, 10, None).unwrap();
    let pending = select();
    assert_eq!(pending.selected_id, "u1");
    assert_eq!(pending.selected_occurrence, 1);
    assert!(pending.selected_task.is_some() && pending.first_user_turn);
    let changed = raw.replacen(r#""input":"A"#, r#""input":"B"#, 1);
    assert!(changed != raw && changed.len() == raw.len());
    fs::write(&path, &changed).unwrap();
    assert!(pending.commit().is_err());
    fs::write(&path, &raw).unwrap();
    let pending = select();
    append(&path, json!({"type":"label","id":"label","parentId":"c","timestamp":"later"}));
    let branch = pending.commit().unwrap();
    let saved = fs::read_to_string(&path).unwrap();
    assert!(saved.starts_with(&raw));
    let marker: Value = serde_json::from_str(saved.lines().last().unwrap()).unwrap();
    assert_eq!(marker["data"]["fromId"], "label");
    assert_eq!(marker["parentId"], "Root");
    assert_eq!(marker["timestamp"], "later");
    verify_edited_session(dir, id, dir, &branch.session_cut.writer_seal).unwrap();
}

#[test]
fn edits_cannot_bypass_the_header_bounds_or_a_malformed_transfer_boundary() {
    let sessions = Sessions::new();
    let writer = &sessions.state.executions[5];
    let path = &sessions.paths[2];
    let dir = path.parent().unwrap();
    let body = fs::read_to_string(path).unwrap();
    for (key, value) in [
        ("extra", json!("x".repeat(1024 * 1024))),
        ("piNInheritedEntries", Value::Null),
        ("piNInheritedEntries", json!("0")),
        ("parentSession", json!("")),
    ] {
        fs::write(path, &body).unwrap();
        replace_header(path, key, value);
        assert!(session_file(dir, &writer.session_id).is_err());
        assert!(prepare_node_user_branch(
            dir, &writer.session_id, Path::new(&writer.worktree), "again", 10, 10, None,
        ).is_err());
    }
}

#[test]
fn retry_requires_the_exact_active_marker_in_the_writer_or_its_fork() {
    let mut sessions = Sessions::new();
    let writer = &sessions.state.executions[5].clone_without_output();
    let path = &sessions.paths[2];
    let edit = sessions.prepare().unwrap().commit().unwrap();
    let body = fs::read_to_string(path).unwrap();
    let marker: Value = serde_json::from_str(body.lines().last().unwrap()).unwrap();
    let dir = path.parent().unwrap();
    let retry = || verify_edit_retry(dir, writer, &edit.session_cut, None);
    assert_eq!(retry().unwrap(), edit.session_cut.writer_seal);
    for parent in [json!("current"), json!("opening"), Value::Null, json!("unknown")] {
        fs::write(path, &body).unwrap();
        append(path, json!({"type":"session_info","id":"startup","parentId":parent}));
        assert!(retry().is_err(), "accepted startup on {parent}");
    }
    fs::write(path, format!("{body}{{")).unwrap();
    assert!(retry().is_err());
    fs::write(path, &body).unwrap();
    append(path, json!({"type":"session_info","id":"startup","parentId":marker["id"]}));
    let seal = retry().unwrap();
    assert_ne!(seal, edit.session_cut.writer_seal);
    verify_edited_session(dir, &writer.session_id, Path::new(&writer.worktree), &seal).unwrap();

    fs::write(path, &body).unwrap();
    let mut next = writer.clone_without_output();
    next.id = Uuid::new_v4().to_string();
    next.session_id = Uuid::new_v4().to_string();
    let root = sessions.root.path();
    Store::open(&root.join("events.sqlite")).unwrap().append(
        &mut sessions.state,
        EventKind::Started {
            execution: next.clone_without_output(),
            message_sequences: None,
            fresh_restart: false,
        },
    ).unwrap();
    let cwd = Path::new(&writer.worktree);
    let fork = &files::node_directory(root, &next.id).unwrap();
    fork_session(dir, &writer.session_id, cwd, fork, &next.session_id, cwd).unwrap();
    let child = fork.join(format!("pi_n_{}.jsonl", next.session_id));
    let retry_child = || verify_edit_retry(dir, writer, &edit.session_cut, Some((fork, &next)));
    retry_child().unwrap();
    append(&child, json!({"type":"session_info","id":"startup","parentId":"current"}));
    assert!(retry_child().is_err());
}

#[test]
fn malformed_rows_fail_before_selection_and_in_the_drained_suffix_without_echoing_data() {
    let sessions = Sessions::new();
    let path = &sessions.paths[0];
    let dir = path.parent().unwrap();
    let source = &sessions.state.executions[1];
    let id = &source.session_id;
    let cwd = Path::new(&source.worktree);
    let raw = fs::read_to_string(path).unwrap();
    let select = || prepare_node_user_branch(dir, id, cwd, "again", 10, 10, None);
    let nested = format!("{}0{}", "[".repeat(128), "]".repeat(128));
    let invalid = |data: &str| format!(r#"{{"type":"message","id":"t","parentId":"reply","message":{{"role":"toolResult","private":{data}}}}}"#);
    for tail in [
        r#"{"type":"custom","id":"missing"}"#.to_owned(),
        r#"{"type":"custom","parentId":"reply"}"#.into(),
        r#"{"type":"custom","id":"re\u0070ly","parentId":"original"}"#.into(),
        r#"{"type":"label","id":"x","i\u0064":"y","parentId":"reply"}"#.into(),
        r#"{"type":"label","id":"x","parentId":null,"parent\u0049d":"reply"}"#.into(),
        r#"{"type":"label","id":"x","parentId":"Reply"}"#.into(),
        r#"{"type":"label","id":"x","parentId":"x"}"#.into(),
        r#"{"type":"label","id":"x","parentId":"reply"} {}"#.into(),
        invalid(r#""private\ud800""#),
        invalid("1e9999"),
        invalid(&nested),
        invalid("[1,]"),
    ]
    .into_iter()
    .map(|line| line + "\n")
    .chain([r#"{"type":"label","id":"x","parentId":"reply"}"#.to_owned()])
    {
        fs::write(path, &raw).unwrap();
        let pending = select().unwrap();
        let damaged = format!("{raw}{tail}");
        fs::write(path, &damaged).unwrap();
        for error in [
            select().err(),
            pending.commit().err(),
            EditTree::read(dir, id, cwd, ReadFor::Fork).err(),
        ] {
            assert!(!error.expect("malformed entry accepted").contains("private"));
        }
        assert_eq!(fs::read_to_string(path).unwrap(), damaged);
    }
}
