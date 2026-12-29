use super::*;

fn row<'a>(inventory: &'a Value, name: &str, operation: &str) -> &'a Value {
    inventory["commands"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["command"] == name && entry["operation"] == operation)
        .unwrap_or_else(|| panic!("missing {name}.{operation}"))
}

const SAMPLE: Command = json("sample", Primary, WRITE, Input::Empty, Shape::Null, |_| Ok(Value::Null));

#[test]
#[should_panic(expected = "duplicate command: sample")]
fn duplicate_command_is_not_overwritten() {
    registrations(&[SAMPLE, SAMPLE]);
}

#[test]
#[should_panic(expected = "duplicate operation: sample.poll")]
fn inherited_operation_cannot_shadow_an_override() {
    const DUPLICATE: Command = SAMPLE.operations(&[
        operation("poll", READ, Input::Empty, Shape::CommandEvents),
        inherit("poll", Input::Empty, Shape::Null),
    ]);
    registrations(&[DUPLICATE]);
}

#[test]
#[should_panic(expected = "duplicate operation: sample.")]
fn operation_cannot_replace_the_default() {
    const DUPLICATE: Command = SAMPLE.operations(&[inherit("", Input::Empty, Shape::Null)]);
    registrations(&[DUPLICATE]);
}

#[test]
fn sorted_inventory_covers_every_registration_and_matches_dispatch() {
    let inventory = command_inventory();
    assert_eq!(inventory, command_inventory());
    let rows = inventory["commands"].as_array().unwrap();
    let keys: Vec<_> = rows
        .iter()
        .map(|r| (r["command"].as_str().unwrap(), r["operation"].as_str().unwrap()))
        .collect();
    assert!(keys.windows(2).all(|pair| pair[0] < pair[1]));
    let expected: usize = COMMANDS.iter().map(|cmd| 1 + cmd.operations.len()).sum();
    assert_eq!(rows.len(), expected);

    let browser = contracts();
    for cmd in COMMANDS {
        let operations = std::iter::once("").chain(cmd.operations.iter().map(|op| op.name));
        for op in operations {
            let r = row(&inventory, cmd.name, op);
            let body = if op.is_empty() { json!({}) } else { json!({"operation":op}) };
            let generated = &browser[cmd.name];
            assert_eq!(r["callable"], generated.contains_key(op));
            assert_eq!(r["callable"], cmd.contract(&body).is_ok());
            if op.is_empty() && !cmd.operations.is_empty() {
                assert_eq!(r["result"], "RequiresOperation");
                assert!(!generated.contains_key(op));
                assert!(cmd.contract(&body).is_err());
                continue;
            }
            let effective = cmd.contract(&body).unwrap();
            let policy = effective.policy;
            assert_eq!(json!(effective), json!(generated[op]));
            assert_ne!(r["input"], "RequiresOperation");
            assert_ne!(r["result"], "RequiresOperation");
            if r["view"] != "None" && policy.identity != RequestIdentity::Read {
                assert!(policy.mutates_snapshot, "missing history fence for {}.{op}", cmd.name);
            }
            if r["handler"] == "Image" {
                assert_eq!(policy.identity, RequestIdentity::Read);
                assert_eq!(r["retry"], "Read");
            }
            for (field, expected) in json!(effective).as_object().unwrap() {
                assert_eq!(r[field], *expected, "{}.{op} {field}", cmd.name);
            }
            assert_eq!(r["route"], json!(cmd.route));
            assert_eq!(r["httpIdentity"], r["policy"]["identity"]);
            assert_eq!(r["httpRetention"].is_string(), cmd.needs_receipt(&body));
            assert_eq!(r["businessReceipt"].is_string(), policy.identity == RequestIdentity::BusinessRequestId);
            assert!(r["result"].is_string());
            let retry = &inventory["retry"][r["retry"].as_str().unwrap()];
            assert!(retry["action"].is_string());
            if policy.identity == RequestIdentity::ConnectionToken {
                assert_eq!(retry["action"], "LookupOnly");
            }
            if policy.identity == RequestIdentity::Read {
                assert_eq!(r["httpIdentity"], "read");
                assert_eq!(r["httpRetention"], Value::Null);
                assert_eq!(r["compactProjection"], Value::Null);
            }
        }
    }
}

#[test]
fn every_callable_input_is_closed_before_routing() {
    let inventory = command_inventory();
    let mut used = std::collections::BTreeSet::new();
    for row in inventory["commands"].as_array().unwrap().iter().filter(|r| r["callable"] == true) {
        let name = row["command"].as_str().unwrap();
        let operation = row["operation"].as_str().unwrap();
        let input = row["input"].as_str().unwrap();
        used.insert(input);
        let mut body = json!({"run_id":"misaddressed", "requestId":Uuid::new_v4()});
        if !operation.is_empty() {
            body["operation"] = json!(operation);
        }
        let error = lookup(name).unwrap().validate_request(&body, |_| Ok(())).unwrap_err();
        assert!(error.contains("unexpected"), "{name}.{operation}: {error}");
        let fields = inventory["inputs"][input].as_array().unwrap();
        let keys: std::collections::BTreeSet<_> = fields.iter().map(|f| f["name"].as_str().unwrap()).collect();
        assert_eq!(keys.len(), fields.len(), "duplicate field on {input}");
        assert!(keys.iter().all(|k| !matches!(*k, "operation" | "compact" | "detail")));
    }
    assert_eq!(used.len(), inventory["inputs"].as_object().unwrap().len());
}

#[test]
fn identity_rejects_unregistered_operations_before_admission() {
    for cmd in COMMANDS {
        assert!(cmd.identity(&json!(null)).is_err(), "{}", cmd.name);
        for operation in [json!(""), json!("unknown"), json!(null), json!(["poll"])] {
            assert!(cmd.identity(&json!({"operation":operation})).is_err(), "{}", cmd.name);
        }
        if !cmd.operations.is_empty() {
            assert!(cmd.identity(&json!({})).is_err(), "{}", cmd.name);
        }
    }
}

#[test]
fn inherited_operations_share_the_policy_but_the_default_is_not_callable() {
    let inventory = command_inventory();
    // Include actual dispatch branches even if none override the policy.
    for (name, count, inherited) in [
        ("composer_command", 8, "respond"),
        ("extension_command", 6, "poll"),
        ("workbench_session", 5, "select"),
        ("pi_extensions", 6, "configure_web_search"),
        ("provider_auth", 17, "configure_acp"),
        ("sync_workspace_branch", 2, "pull"),
    ] {
        let cmd = lookup(name).unwrap();
        assert_eq!(cmd.operations.len(), count, "{name}");
        let default = row(&inventory, name, "");
        assert_eq!(default["result"], "RequiresOperation");
        assert_eq!(default["policy"]["identity"], "connectionToken");
        assert!(cmd.identity(&json!({"operation":["catalog"]})).is_err());
        let variant = row(&inventory, name, inherited);
        assert_eq!(variant["policySource"], "inherited");
        assert_eq!(variant["policy"], default["policy"]);
        assert_ne!(variant["result"], default["result"]);
    }
    assert_eq!(row(&inventory, "composer_command", "poll")["retry"], "Read");
    assert_eq!(row(&inventory, "provider_auth", "poll")["retry"], "Read");
    assert_eq!(row(&inventory, "provider_auth", "radius_settings")["retry"], "Read");
    assert_eq!(row(&inventory, "provider_auth", "configure_radius")["policy"],
        row(&inventory, "provider_auth", "")["policy"]);
    assert_eq!(row(&inventory, "extension_command", "poll")["retry"], "StatusOnly");
    assert_eq!(row(&inventory, "extension_command", "pending_opening")["retry"], "Read");
}

#[test]
fn workbench_operations_are_writes_and_never_catalog_side_effects() {
    let inventory = command_inventory();
    let session = lookup("workbench_session").unwrap();
    let commands = lookup("extension_command").unwrap();
    for op in ["open", "prepare", "select", "release", "abandon"] {
        let entry = row(&inventory, session.name, op);
        assert_eq!(entry["httpIdentity"], "connectionToken");
        assert_eq!(entry["httpRetention"], "MemoryOnly");
        assert_eq!(entry["retry"], "StatusOnly");
        assert_eq!(entry["view"], "None");
    }
    assert_eq!(row(&inventory, commands.name, "catalog")["result"], "CommandCatalog");
    let id = format!("home:{}", Uuid::new_v4());
    let binding = Uuid::new_v4();
    let valid = |command: &Command, body: Value| command.validate_request(&body, |_| Ok(())).is_ok();
    assert!(valid(session, json!({"operation":"open","leaseId":binding})));
    assert!(valid(session, json!({"operation":"abandon","leaseIds":[binding]})));
    assert!(valid(session, json!({"operation":"prepare", "workbenchSessionId":id,
        "sessionBinding":binding, "mode":"graph", "model":"provider/model"})));
    assert!(!valid(session, json!({"operation":"prepare", "workbenchSessionId":id,
        "sessionBinding":binding, "mode":"serial", "refresh":true})));
    assert!(valid(session, json!({"operation":"select", "workbenchSessionId":id,
        "sessionBinding":binding, "mode":"graph", "refresh":true, "model":"provider/model"})));
    assert!(valid(session, json!({"operation":"release","workbenchSessionId":id,"sessionBinding":binding})));
    for invalid in [
        json!({"operation":"open"}),
        json!({"operation":"open","leaseId":binding,"workbenchSessionId":id}),
        json!({"operation":"abandon","leaseIds":[]}),
        json!({"operation":"abandon","leaseIds":[id]}),
        json!({"operation":"abandon","leaseIds":vec![binding; 257]}),
        json!({"operation":"select","mode":"graph","workbenchSessionId":id}),
        json!({"operation":"select","mode":"serial","sessionBinding":binding}),
        json!({"operation":"release","workbenchSessionId":id,"sessionBinding":null}),
    ] {
        assert!(!valid(session, invalid));
    }
    for op in ["catalog", "pending_opening"] {
        let input = json!({"operation":op,"workbenchSessionId":id,"sessionBinding":binding,"mode":"serial"});
        assert!(valid(commands, input.clone()));
        for (field, value) in [("sessionId", json!("pi")), ("sessionRunId", json!("run")),
            ("refresh", json!(true)), ("model", json!("provider/other")), ("nodeScope", json!(true))] {
            let mut ambiguous = input.clone();
            ambiguous[field] = value;
            assert!(!valid(commands, ambiguous), "{op}.{field}");
        }
    }
    for invalid in [
        json!({"operation":"release","instance":id}),
        json!({"operation":"catalog","home":true}),
        json!({"operation":"catalog","workbenchSessionId":id,"mode":"serial"}),
        json!({"operation":"catalog","sessionBinding":binding}),
        json!({"operation":"pending_opening","mode":"serial"}),
        json!({"operation":"poll","instance":id,"commandId":"cmd"}),
        json!({"operation":"cancel","sessionBinding":binding,"instance":"resident:other","commandId":"cmd"}),
        json!({"operation":"execute","instance":id,"sessionBinding":binding,"text":"/x","commandId":"cmd"}),
    ] {
        assert!(!valid(commands, invalid));
    }
    assert!(valid(commands, json!({"operation":"poll","instance":id,"sessionBinding":binding,"commandId":"cmd"})));
    assert!(valid(commands, json!({"operation":"pending_opening","repository":"repo","mode":"graph","sessionRunId":"run"})));
    let fast = lookup("pi_extensions").unwrap();
    assert!(!valid(fast, json!({"version":1,"operation":"fast_status","runId":"run",
        "workbenchSessionId":id,"sessionBinding":binding})));
}

#[test]
fn provider_transport_cannot_bypass_extension_admission() {
    let wrapped = json!({"version":1, "operation":"extension_command",
        "command":{"operation":"catalog", "repository":"relative"}});
    assert!(lookup("provider_auth").unwrap().contract(&wrapped).is_err());
    assert!(contracts()["provider_auth"].get("extension_command").is_none());
}

#[test]
fn settings_replacements_require_explicit_choices_before_admission() {
    let cmd = lookup("save_config").unwrap();
    let complete = json!({"config": Config::default()});
    cmd.validate_request(&complete, |_| Ok(())).unwrap();
    for name in ["repository", "model", "thinkingLevel", "maxParallel", "maxFeedback", "autoApprove"] {
        let mut incomplete = complete.clone();
        incomplete["config"].as_object_mut().unwrap().remove(name);
        assert!(cmd.validate_request(&incomplete, |_| Ok(())).is_err(), "{name}");
    }
    for invalid in [Value::Null, json!("false"), json!(1)] {
        let mut body = complete.clone();
        body["config"]["autoApprove"] = invalid;
        assert!(cmd.validate_request(&body, |_| Ok(())).is_err());
    }
}

#[test]
fn queue_identity_requires_canonical_uuid_and_only_final_receipts_are_replayable() {
    let inventory = command_inventory();
    let cmd = lookup("composer_command").unwrap();
    let id = "12345678-1234-4123-8123-123456789abc";
    for (op, retry) in [
        ("withdraw", "RecoverWithdrawalOnly"),
        ("recover_withdrawal", "SameWithdrawalLookup"),
        ("recover_stopped", "SameStoppedQueuePoll"),
    ] {
        let r = row(&inventory, cmd.name, op);
        assert_eq!(r["httpIdentity"], "businessRequestId");
        assert_eq!(r["httpRetention"], Value::Null);
        assert_eq!(r["businessReceipt"], "QueueWithdrawalRecorded");
        assert_eq!(r["retry"], retry);
        assert!(cmd.identity(&json!({"operation":op})).is_err());
        for invalid in [json!("invalid"), json!(id.to_uppercase()), json!([id])] {
            assert!(cmd.identity(&json!({"operation":op,"requestId":invalid})).is_err());
        }
        let valid = json!({"operation":op,"requestId":id});
        assert_eq!(cmd.identity(&valid), Ok(RequestIdentity::BusinessRequestId));
        assert!(!cmd.needs_receipt(&valid));
    }
    assert_eq!(inventory["identity"]["businessRequestId"]["cachePending"], false);
    assert_eq!(inventory["retry"]["SameStoppedQueuePoll"]["sameRequestIdAndScope"], true);
    assert_eq!(row(&inventory, cmd.name, "recover_stopped")["result"], "PendingOrStoppedQueue");
    let send = row(&inventory, cmd.name, "send_queued");
    assert_eq!(send["httpIdentity"], "connectionToken");
    assert_eq!(send["businessReceipt"], Value::Null);
    assert!(cmd.needs_receipt(&json!({"operation":"send_queued","requestId":id})));
}

#[test]
fn compact_projections_match_transport_not_the_mutation_flag() {
    let inventory = command_inventory();
    let snapshot = json!({"runId":"run","graph":{},"nodes":{}});
    for (name, op, result) in [
        ("control", "", snapshot.clone()),
        ("branch_conversation", "", snapshot.clone()),
        ("plan_goal_stream", "", json!({"snapshot":snapshot})),
        ("save_config", "", json!({"snapshot":snapshot,"config":{},"dataPath":"/data"})),
        ("reset_workspace", "", json!({"runId":"","graph":{},"nodes":{}})),
        ("composer_command", "send_queued", json!({"snapshot":snapshot,"messages":[]})),
        ("delete_run", "", Value::Null),
    ] {
        let r = row(&inventory, name, op);
        let input = if op.is_empty() { json!({}) } else { json!({"operation":op}) };
        let contract = lookup(name).unwrap().contract(&input).unwrap();
        let actual = api_transport::compact_outcome(contract.compact_projection, 200, &json!({"result":result}));
        assert_eq!(r["policy"]["mutatesSnapshot"], true);
        assert_eq!(r["compactProjection"], json!(actual.projection), "{name}.{op}");
    }
}

#[test]
fn streams_reads_and_retention_are_independent() {
    let inventory = command_inventory();
    let get = |name| row(&inventory, name, "");
    let planner = get("plan_goal_stream");
    assert_eq!(planner["route"], "NewRun");
    assert_eq!(planner["target"], "PlannerTurn");
    assert_eq!(planner["handler"], "PlanStream");
    assert_eq!(planner["httpIdentity"], "connectionToken");
    assert_eq!(planner["httpRetention"], "Journal");
    assert_eq!(planner["retry"], "PlannerStatusOnly");
    assert_eq!(inventory["retry"]["PlannerStatusOnly"]["followPending"], true);
    assert_eq!(inventory["retry"]["PlannerStatusOnly"]["stopOnInterrupted"], true);
    assert_eq!(inventory["plannerTurn"]["admission"], json!(["runId", "planningId"]));
    assert_eq!(get("terminal_stream")["retry"], "ResumeFromCursors");
    assert_eq!(get("terminal_stream")["policy"]["bounded"], false);
    assert_eq!(get("operation_status")["retry"], "ReceiptRead");
    assert_eq!(get("operation_epoch")["retry"], "EpochProbe");
    assert_eq!(get("snapshot_if_changed")["result"], "SnapshotPoll");
    assert_eq!(get("get_workspace_image")["result"], "ImageBytes");
    assert_eq!(get("get_planning_snapshot")["result"], "Snapshot");
    for (name, retention) in [
        ("terminal_resize", "MemoryOnly"),
        ("terminal_write", "MemoryOnly"),
        ("terminal_kill", "Journal"),
        ("delete_workspace", "Cleanup"),
    ] {
        assert_eq!(get(name)["httpIdentity"], "connectionToken");
        assert_eq!(get(name)["httpRetention"], retention);
    }
}
