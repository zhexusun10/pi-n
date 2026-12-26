//! Crash boundaries for saved edits. Do not launch a Pi process: preparation
//! must claim exactly once before the first callback or provider request.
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

#[test]
fn planner_replacement_survives_unclaimed_and_claimed_restarts() {
    for compiled in [false, true] {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("runtime");
        let repo = crate::fixture::repository(temp.path()).unwrap();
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
            json!({"type":"session", "version":3, "piNFormat":1, "piNRunId":run, "id":run, "cwd":repo}),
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
        assert_eq!(
            result["events"].as_array().unwrap().last().unwrap()["request_id"],
            request
        );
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
        let turn = Lifecycle::acquire(&owner, true).unwrap();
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
        let turn = Lifecycle::acquire(&owner, true).unwrap();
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
        let turn = Lifecycle::acquire(&owner, true).unwrap();
        assert!(admission::admit(&turn, revision(Some(seq))).is_err());
        let rt = owner.runtime.lock().unwrap();
        let final_plan = rt.state.planning.as_ref().unwrap();
        assert_eq!(final_plan.planning_id, reserved);
        assert_eq!(final_plan.status.as_deref(), Some("failed"));
        let meta = crate::snapshot_view::snapshot_metadata(&rt.state).unwrap();
        assert!(meta["plannerHistory"]["pendingEditSequence"].is_null());
        assert_eq!(
            meta["plannerHistory"]["replacements"],
            json!([{"sequence":seq,"planningId":reserved}])
        );
    }
}
