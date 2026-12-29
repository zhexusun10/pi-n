//! Crash boundaries for saved edits, from SQLite admission through Pi input.
use super::*;
use serde_json::json;

fn service(runtime: Runtime) -> Arc<Service> {
    Arc::new(Service {
        extension: runtime.root.join("unused"),
        runtime: Mutex::new(runtime),
        driving: AtomicBool::new(false),
        drive_signal: (Mutex::new(0), Condvar::new()),
        planning: AtomicBool::new(false),
    })
}

fn record_user(root: &std::path::Path, id: &str, message: serde_json::Value) {
    let directory = root.join("planning").join(id);
    fs::create_dir_all(&directory).unwrap();
    let frame = json!({"type":"message_start", "message":message});
    fs::write(directory.join("planner.jsonl"), format!("{frame}\n")).unwrap();
}

#[test]
fn planner_replacement_survives_unclaimed_and_claimed_restarts() {
    for compiled in [false, true] {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("runtime");
        let repo = crate::fixture::repository(temp.path()).unwrap();
        let cwd = crate::session_branch::session_cwd(&repo).unwrap();
        let config: Config = serde_json::from_value(json!({
            "repository": repo, "model": "mock/model", "engine": "pi", "piCommand": "node"
        }))
        .unwrap();
        let run = Uuid::new_v4().to_string();
        let mut rt = Runtime::open(&root).unwrap();
        rt.state.run_id = run.clone();
        let plan = PlanningSummary {
            planning_id: Uuid::new_v4().to_string(),
            run_id: Some(run.clone()),
            goal: Some("old".into()),
            plan_type: Some("graph".into()),
            status: Some(if compiled { "success" } else { "failed" }.into()),
            ..Default::default()
        };
        rt.emit(EventKind::PlanningStarted {
            goal: "old".into(),
            config: config.clone(),
            planning: plan.clone(),
            plan_type: Some("graph".into()),
        })
        .unwrap();
        record_user(&root, &plan.planning_id, json!({"role":"user","content":"old","timestamp":1}));
        rt.emit(if compiled {
            EventKind::Created {
                goal: "old".into(),
                graph: Graph::default(),
                config: config.clone(),
                planning_id: Some(plan.planning_id.clone()),
                planning: Some(plan),
            }
        } else {
            EventKind::PlanningFailed { planning: plan }
        })
        .unwrap();
        let session = root.join("planner-sessions").join(&run);
        fs::create_dir_all(&session).unwrap();
        let path = session.join(format!("session_{run}.jsonl"));
        let original = [
            json!({"type":"session", "version":3, "piNFormat":1, "piNRunId":run, "id":run, "cwd":cwd}),
            json!({"type":"message","id":"input","parentId":null,"message":{"role":"user","content":"old","timestamp":1}}),
            json!({"type":"message","id":"answer","parentId":"input","message":{"role":"assistant","content":[]}}),
        ].iter().map(|entry| format!("{entry}\n")).collect::<String>();
        fs::write(&path, &original).unwrap();
        let owner = service(rt);
        let branch = owner.runtime.lock().unwrap().state.event_cursor();
        let request = Uuid::new_v4().to_string();
        let data = "A".repeat(8192);
        let goal = if compiled { "/goal next" } else { "" };
        let mut input = json!({
            "runId":run, "requestId":request, "branchSequence":branch, "oldText":"old",
            "instruction":goal, "hasImages":true, "detail":"metadata", "compact":true,
        });
        assert!(dispatch(&owner, "edit_planner", input.clone()).is_err());
        input["images"] = json!([{"type":"image", "mimeType":"image/png", "data":data}]);
        let db = rusqlite::Connection::open(root.join("events.sqlite")).unwrap();
        db.execute_batch("CREATE TRIGGER fail_cut BEFORE INSERT ON events
            WHEN NEW.kind='planner_conversation_edited' BEGIN SELECT RAISE(ABORT,'cut rejected'); END;").unwrap();
        assert!(dispatch(&owner, "edit_planner", input.clone()).is_err());
        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            original,
            "no marker before a durable cut"
        );
        db.execute_batch("DROP TRIGGER fail_cut").unwrap();
        let result = dispatch(&owner, "edit_planner", input.clone()).unwrap();
        let seq = result["plannerHistory"]["pendingEditSequence"]
            .as_i64()
            .unwrap();
        let replacement = &result["events"].as_array().unwrap().last().unwrap()["planner_cut"]["replacement"];
        assert_eq!(replacement["request_id"], request);
        assert!(replacement["planning_id"].is_string());
        assert_eq!(replacement.as_object().unwrap().len(), 2);
        assert!(!result.to_string().contains(&data));
        assert!(dispatch(&owner, "edit_planner", input).is_err());
        let marker = fs::read(&path).unwrap();
        assert!(marker.len() > original.len());
        // Interrupt the JSONL append just after the SQLite transaction.
        let interrupted = if compiled {
            original.len()
        } else {
            original.len() + 4
        };
        fs::write(&path, &marker[..interrupted]).unwrap();
        let stored: String = db
            .query_row(
                "SELECT payload FROM events WHERE kind='planner_conversation_edited'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(stored.contains("piNImageBlob") && !stored.contains(&data));
        drop(owner);
        let reopen = || {
            let svc = service(Runtime::open_lazy(&root).unwrap());
            recover_plannings(&svc).unwrap();
            svc.runtime.lock().unwrap().load_run(&run).unwrap();
            svc
        };
        let revision = |sequence| TurnRequest {
            goal: goal.into(),
            literal_slash: false,
            config: config.clone(),
            images: None,
            target: match sequence {
                Some(sequence) => TurnTarget::Replacement {
                    run: run.clone(),
                    sequence,
                },
                None => TurnTarget::Revision(run.clone()),
            },
        };
        let owner = reopen();
        let turn = Lifecycle::acquire_revision(&owner, &run).unwrap();
        for sequence in [None, Some(seq - 1), Some(seq + 1)] {
            assert!(admission::admit(&turn, revision(sequence)).is_err());
        }
        let mut mismatch = revision(Some(seq));
        mismatch.goal = "different turn".into();
        assert!(admission::admit(&turn, mismatch).is_err());
        let mut changed = marker[..interrupted].to_vec();
        changed.push(b'!');
        fs::write(&path, &changed).unwrap();
        assert!(admission::admit(&turn, revision(Some(seq))).is_err());
        assert_eq!(
            fs::read(&path).unwrap(),
            changed,
            "never overwrite another writer"
        );
        fs::write(&path, &marker[..interrupted]).unwrap();
        let input = admission::admit(&turn, revision(Some(seq))).unwrap();
        assert_eq!(
            fs::read(&path).unwrap(),
            marker,
            "finish only our own incomplete marker"
        );
        assert_eq!(input.request.images.as_ref().unwrap()[0].data, data);
        assert_eq!(input.request.literal_slash, compiled);
        let reserved = input.replacement_id.clone().unwrap();
        // request.json and summary.json have been written, but publication
        // failed. Restart must leave the exact input available for retry.
        db.execute_batch(
            "CREATE TRIGGER fail_claim BEFORE INSERT ON events
            WHEN NEW.kind IN ('planning_started','planner_turn_progress')
            BEGIN SELECT RAISE(ABORT,'claim rejected'); END;",
        )
        .unwrap();
        assert!(preparation::prepare(&turn, input).is_err());
        db.execute_batch("DROP TRIGGER fail_claim").unwrap();
        drop(turn);
        drop(owner);
        let owner = reopen();
        let turn = Lifecycle::acquire_revision(&owner, &run).unwrap();
        let input = admission::admit(&turn, revision(Some(seq))).unwrap();
        assert_eq!(
            fs::read(&path).unwrap(),
            marker,
            "retry does not add a duplicate marker"
        );
        let claimed = preparation::prepare(&turn, input).unwrap();
        assert_eq!(claimed.running.planning_id, reserved);
        assert!(owner
            .runtime
            .lock()
            .unwrap()
            .state
            .pending_planner_edit()
            .is_none());
        drop(turn);
        drop(owner);
        // Once claimed, recover a failed attempt. Never issue a second model
        // request for the same edit, even after a crash before the callback.
        let owner = reopen();
        let turn = Lifecycle::acquire_revision(&owner, &run).unwrap();
        assert!(admission::admit(&turn, revision(Some(seq))).is_err());
        let rt = owner.runtime.lock().unwrap();
        let final_plan = rt.state.mode.compile_view().planning.as_ref().unwrap();
        assert_eq!(final_plan.planning_id, reserved);
        assert_eq!(final_plan.status.as_deref(), Some("failed"));
        let meta = crate::snapshot_view::snapshot_metadata(&rt.state).unwrap();
        assert!(meta["plannerHistory"]["pendingEditSequence"].is_null());
        assert_eq!(
            meta["plannerHistory"]["replacements"],
            json!([{"sequence":seq,"planningId":reserved}])
        );
        drop(rt);
        // This crash was after the claim but before session() or Pi. An
        // abandoned user before the marker is not a delivery of this edit.
        let retry = |id: &str| TurnRequest {
            goal: "untrusted retry text".into(),
            target: TurnTarget::Continue {
                run: run.clone(),
                planning: id.into(),
            },
            ..revision(None)
        };
        let admit = || admission::admit(&turn, retry(&reserved));
        let marker_row: serde_json::Value =
            serde_json::from_slice(marker.strip_prefix(original.as_bytes()).unwrap()).unwrap();
        let leaf = &marker_row["id"];
        let after = |rows: &[serde_json::Value]| {
            let mut bytes = marker.clone();
            for row in rows {
                bytes.extend(format!("{row}\n").as_bytes());
            }
            fs::write(&path, bytes).unwrap();
        };
        let startup = json!({"type":"thinking_level_change","id":"metadata","parentId":leaf});
        let changed = json!({"type":"message","id":"mistake","parentId":leaf,
            "message":{"role":"user","content":"different turn"}});
        let sibling = json!({"type":"message","id":"wrong","parentId":"answer",
            "message":{"role":"user","content":"old"}});
        let answer = json!({"type":"message","id":"assistant","parentId":leaf,
            "message":{"role":"assistant","content":[]}});
        let different_picture = json!({"type":"message","id":"different","parentId":leaf,
            "message":{"role":"user","content":[{"type":"text","text":goal},
                {"type":"image","data":"BBBB","mimeType":"image/png"}]}});
        for bad in [changed, sibling, answer, different_picture] {
            after(&[bad]);
            assert!(admit()
                .err()
                .unwrap()
                .message
                .contains("send a new Planner message"));
        }
        let mut rewrite = marker.clone();
        let at = original.find("old").unwrap();
        rewrite[at] = b'X';
        fs::write(&path, rewrite).unwrap();
        assert!(admit().is_err());
        after(std::slice::from_ref(&startup));
        let log = root.join("planning").join(&reserved).join("planner.jsonl");
        fs::write(&log, "{\"type\":\"tool_execution_start\"}\n").unwrap();
        assert!(
            admit().is_err(),
            "session alone cannot disprove a tool call"
        );
        fs::write(&log, "{\"type\":\"pi_n_process_started\"}\n").unwrap();
        let input = admit().unwrap();
        assert!(!input.continues_context());
        assert_eq!(input.request.goal, goal);
        assert_eq!(input.request.images.as_ref().unwrap()[0].data, data);
        assert_eq!(input.request.literal_slash, compiled);
        let mut replay = preparation::prepare(&turn, input).unwrap();
        let replay_task = replay.task(&turn).unwrap();
        let task::PlannerTask::User { text: task, literal_slash, .. } = &replay_task
            else { panic!("undelivered edit must prepare user input") };
        assert_eq!(*literal_slash, compiled);
        assert!(task.contains("attachment-inputs") && task.ends_with(goal));
        assert!(!task.contains("untrusted"));
        let retried = replay.running.planning_id.clone();
        assert_eq!(replay.running.continued_from.as_ref(), Some(&reserved));
        let delivered = json!({"type":"message","id":"sent","parentId":"metadata",
            "message":{"role":"user","piNTurnId":reserved,"content":[{"type":"text","text":task},
                {"type":"image","data":data,"mimeType":"image/png"}]}});
        after(&[startup.clone(), delivered.clone()]);
        assert!(replay.session(&turn).is_err(), "recheck before dispatch");
        after(std::slice::from_ref(&startup));
        replay.select_workspace(&turn).unwrap();
        let session = replay.session(&turn).unwrap();
        replay_task.bind_dispatch(&turn, &replay.input, &mut replay.running, session.session_bytes).unwrap();
        // This retry stops after Pi persisted its user. A second retry must
        // continue that turn rather than sending its text/images twice.
        after(&[startup, delivered]);
        recovery::record_failure(&turn, &replay, "interrupted");
        drop(turn);
        drop(owner);
        let owner = reopen();
        let turn = Lifecycle::acquire_revision(&owner, &run).unwrap();
        let resumed = admission::admit(&turn, retry(&retried)).unwrap();
        assert!(resumed.continues_context());
        assert!(resumed.request.images.is_none());
        let resumed = preparation::prepare(&turn, resumed).unwrap();
        assert!(matches!(resumed.task(&turn).unwrap(), task::PlannerTask::Continue));
        resumed.session(&turn).unwrap();
    }
}

#[test]
fn planner_replacement_retries_send_input_until_the_first_delivery_and_only_then_continue() {
    for opening in [true, false] {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("runtime");
        let repo = crate::fixture::repository(temp.path()).unwrap();
        let cwd = crate::session_branch::session_cwd(&repo).unwrap();
        let script = temp.path().join("planner.mjs");
        fs::write(&script, r#"
import fs from 'node:fs'; import path from 'node:path';
let input=''; for await (const chunk of process.stdin) input += chunk;
const arg = name => process.argv[process.argv.indexOf(name)+1];
const dir=arg('--session-dir'), id=arg('--session-id');
const session=path.join(dir, 'test_'+id+'.jsonl');
const records=path.join(dir,'calls');
fs.appendFileSync(records, JSON.stringify({input,continuing:process.env.PI_N_CONTINUE_INTERRUPTED})+'\n');
const n=fs.readFileSync(records,'utf8').trim().split('\n').length;
if (n < 3) process.exit(1);
if (n === 3) {
  const opening = !fs.existsSync(session);
  if (opening) fs.writeFileSync(session, JSON.stringify({type:'session',version:3,piNFormat:1,
    piNRunId:id,id,cwd:process.cwd()})+'\n');
  const parentId = opening ? null : JSON.parse(fs.readFileSync(session,'utf8').trim().split('\n').at(-1)).id;
  const content = opening ? [{type:'text',text:input},{type:'image',data:'AAAA',mimeType:'image/png'}] : input;
  const row = {type:'message',id:'delivered',parentId,message:{role:'user',piNTurnId:process.env.PI_N_FIXTURE_TURN_ID,content,timestamp:Date.now()}};
  fs.appendFileSync(session,JSON.stringify(row)+'\n');
  // The session stores an entry; the live transport publishes a turn.
  console.log(JSON.stringify({type:'message_start',message:{...row.message,id:row.id}}));
  process.exit(1);
}
console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'done'}]}}));
"#).unwrap();
        let config: Config = serde_json::from_value(json!({
            "repository": repo, "model": "mock/model", "engine": "pi", "piCommand": "node",
            "piArgs":[script], "postTaskReview":false, "autoApprove":false,
        }))
        .unwrap();
        let run = Uuid::new_v4().to_string();
        let mut rt = Runtime::open(&root).unwrap();
        rt.state.run_id = run.clone();
        let first = if opening { "old" } else { "first" };
        let plan = PlanningSummary {
            planning_id: Uuid::new_v4().to_string(),
            run_id: Some(run.clone()),
            goal: Some(first.into()),
            plan_type: Some("graph".into()),
            status: Some(if opening { "failed" } else { "success" }.into()),
            ..Default::default()
        };
        rt.emit(EventKind::PlanningStarted {
            goal: first.into(),
            config: config.clone(),
            planning: plan.clone(),
            plan_type: Some("graph".into()),
        })
        .unwrap();
        let session = root.join("planner-sessions").join(&run);
        let path = session.join(format!("test_{run}.jsonl"));
        if opening {
            rt.emit(EventKind::PlanningFailed { planning: plan })
                .unwrap();
        } else {
            rt.emit(EventKind::Created {
                goal: first.into(),
                graph: Graph::default(),
                config: config.clone(),
                planning_id: Some(plan.planning_id.clone()),
                planning: Some(plan.clone()),
            })
            .unwrap();
            let previous = Uuid::new_v4().to_string();
            record_user(&root, &previous, json!({"role":"user","content":"old"}));
            rt.emit(EventKind::PlannerTurnAborted {
                planning: PlanningSummary {
                    planning_id: previous,
                    goal: Some("old".into()),
                    status: Some("failed".into()),
                    ..plan
                },
            })
            .unwrap();
            fs::create_dir_all(&session).unwrap();
            fs::write(&path, [
                json!({"type":"session","version":3,"piNFormat":1,"piNRunId":run,"id":run,"cwd":cwd}),
                json!({"type":"message","id":"first","parentId":null,"message":{"role":"user","content":first}}),
                json!({"type":"message","id":"old","parentId":"first","message":{"role":"user","content":"old"}}),
            ].iter().map(|row| format!("{row}\n")).collect::<String>()).unwrap();
        }
        let branch = rt.state.event_cursor();
        let owner = service(rt);
        let goal = if opening { "" } else { "replacement" };
        let mut edit = json!({
            "runId":run,"branchSequence":branch,"requestId":Uuid::new_v4().to_string(),
            "oldText":"old","instruction":goal,"detail":"metadata","compact":true,
        });
        if opening {
            edit["images"] = json!([{"type":"image","mimeType":"image/png","data":"AAAA"}]);
        }
        let saved = dispatch(&owner, "edit_planner", edit).unwrap();
        let sequence = saved["plannerHistory"]["pendingEditSequence"]
            .as_i64()
            .unwrap();
        let request = TurnRequest::decode(&json!({
            "mode":"graph","config":config,"revisionRunId":run,"editSequence":sequence,"goal":goal
        }))
        .unwrap();
        let failed = request
            .submit(
                &owner,
                Callbacks {
                    started: &mut |_, _| {},
                    route: &mut |_| {},
                    preview: None,
                    line: &mut |_| {},
                },
            )
            .map_err(api_transport::planning_error)
            .unwrap_err()
            .1
            .unwrap();
        let retry = |id: &str| {
            fixture_graph("wrong".into(), config.clone())
                .revision(Some(run.clone()))
                .continuation(Some(id))
                .run(&owner)
        };
        let second = retry(&failed.planning_id).err().unwrap().1.unwrap();
        let third = retry(&second.planning_id).err().unwrap().1.unwrap();
        if opening {
            let sent = fs::read_to_string(&path).unwrap();
            assert!(sent.contains("AAAA"));
            fs::write(&path, sent.replace("AAAA", "BBBB")).unwrap();
            assert!(retry(&third.planning_id).err().unwrap().1.is_none());
            fs::write(&path, sent).unwrap();
        }
        retry(&third.planning_id).unwrap();
        let calls: Vec<serde_json::Value> = fs::read_to_string(session.join("calls"))
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(calls.len(), 4, "{calls:?}");
        for call in &calls[..3] {
            assert_eq!(call["continuing"], "false");
            let task = call["input"].as_str().unwrap();
            assert!(
                if opening {
                    task.contains("attachment-inputs")
                } else {
                    task.ends_with(goal)
                },
                "{task}"
            );
        }
        assert_eq!(
            calls[3],
            json!({"input":"\0pi-n-v1:{\"kind\":\"continue\"}","continuing":"true"})
        );
        if !opening {
            // Replacing the follow-up must preserve the distinct first turn.
            let seen = owner.runtime.lock().unwrap().state.event_cursor();
            let result = dispatch(&owner, "edit_planner", json!({
                "runId":run,"branchSequence":seen,"requestId":Uuid::new_v4().to_string(),
                "oldText":goal,"instruction":"new replacement","detail":"metadata","compact":true,
            })).unwrap();
            assert_eq!(result["plannerHistory"]["removedInputSequences"], json!([sequence]));
            let rt = owner.runtime.lock().unwrap();
            assert_eq!(rt.state.original_goal, "first");
            let branch = rt.state.planner_branch();
            assert_eq!(branch.followups().map(|(_, _, text)| text).collect::<Vec<_>>(),
                ["new replacement"]);
        }
    }
}
