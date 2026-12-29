//! Publication is a driver-owned worker, not a blocking scheduler turn.
use super::*;

mod worker;
pub(super) use worker::PublicationTask;

/// Choose context by the purpose of this delivery, independently of its cwd.
/// Intermediate handoffs prepare downstream work; final publication keeps the
/// user's goal and prompt-eligible steers, including pending input.
pub(super) fn merger_query(state: &Snapshot) -> String {
    if let Some(objective) = handoff_merger_query(state) {
        return objective;
    }
    // Keep the original prompt here, not search's cleaned display text.
    let requests: Vec<&str> = state.prompt_submissions().filter_map(|event| {
        let instruction = match &event.kind {
            EventKind::MergerContinued { instruction, .. }
            | EventKind::Steered { instruction, .. }
            | EventKind::PlannerSteerSubmitted { instruction, .. } => instruction,
            _ => return None,
        };
        (!instruction.trim().is_empty()).then_some(instruction.as_str())
    }).collect();
    if requests.is_empty() {
        state.original_goal.clone()
    } else {
        format!(
            "{}\n\n<user further request>\n{}\n</user further request>",
            state.original_goal,
            requests.join("\n\n")
        )
    }
}

fn handoff_merger_query(state: &Snapshot) -> Option<String> {
    let consumers = &state.mode.compile_view().batch_handoff.as_ref()?.consumers;
    // Readers are pinned at dispatch. The current topology can include other
    // consumers that did not request this publication.
    (!consumers.is_empty())
        .then(|| handoff_objective(state, consumers.iter().map(String::as_str).collect()))
}

fn handoff_objective(state: &Snapshot, targets: BTreeSet<&str>) -> String {
    let tasks: Vec<_> = state
        .mode.compile_view().graph
        .nodes
        .iter()
        .filter(|node| targets.contains(node.id.as_str()))
        .map(|node| format!("Node {}:\n{}", node.id, node.task))
        .collect();
    let mut objective = "Integrate the completed upstream results into the source workspace so the remaining graph work can proceed.".to_string();
    if !tasks.is_empty() {
        objective.push_str("\n\nDownstream workspace objectives:\n\n");
        objective.push_str(&tasks.join("\n\n"));
    }
    objective
}

/// A missing saved prompt must use the execution's launch context, even after
/// its handoff clears, downstream tasks finish, or Planner revises the graph.
pub(super) fn merger_query_at_start(state: &Snapshot, execution_id: &str) -> String {
    let Some(start) = state.events.iter().position(|event| {
        matches!(&event.kind, EventKind::MergerStarted { execution } if execution.id == execution_id)
    }) else {
        return merger_query(state);
    };
    let mut historical = Snapshot::default();
    for event in &state.events[..=start] {
        // The objective needs prior requests, not per-event usage totals.
        crate::model::apply_without_metrics(&mut historical, event);
    }
    merger_query(&historical)
}

impl Runtime {
    // Startup and explicit takeover do not own a live input. A verified
    // installation alone needs the same transaction and seal as a live driver.
    pub(crate) fn commit_recovered_publication(&mut self, events: Vec<EventKind>) -> Result<(), String> {
        let temporary = self.store.producer.is_none();
        if temporary {
            self.store.producer = Some(Box::new(ambient_hooks::internal::Turns(self.root.clone())));
        }
        let result = self.emit_outputs(events);
        if temporary {
            self.store.producer = None;
        }
        result?;
        if !self.active() {
            if let Err(error) = ambient_hooks::internal::seal_turn(self) {
                eprintln!("Cannot seal recovered publication notification: {error}");
            }
        }
        Ok(())
    }
}

#[cfg(all(test, feature = "fixture"))]
#[path = "publication_http_tests.rs"]
mod publication_http_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Event, Graph};

    fn steer(execution: &str, node: &str, instruction: &str) -> EventKind {
        EventKind::Steered {
            identity: crate::model::InputIdentity::fixture(crate::model::InputAction::Steer),
            execution_id: execution.into(),
            node: node.into(),
            instruction: instruction.into(),
            request_id: format!("{execution}-{instruction}"),
            images: None,
        }
    }

    fn planner_steer(id: &str, instruction: &str) -> EventKind {
        EventKind::PlannerSteerSubmitted {
            identity: crate::model::InputIdentity::fixture(crate::model::InputAction::SteerPlanner),
            receipt_in_metadata: true,
            planning_id: "plan".into(),
            request_id: id.into(),
            instruction: instruction.into(),
            images: None,
        }
    }

    fn planner_status(id: &str, status: DeliveryStatus) -> EventKind {
        EventKind::PlannerSteerStatus {
            user_turn_offset: None,
            planning_id: "plan".into(),
            request_id: id.into(),
            status,
            error: None,
        }
    }

    fn state(events: Vec<EventKind>) -> Snapshot {
        Snapshot {
            mode: crate::model::CompileState {
                graph: Graph::default(),
                ..Default::default()
            }.into(),
            original_goal: "Refactor login".into(),
            events: events
                .into_iter()
                .enumerate()
                .map(|(index, kind)| Event {
                    sequence: index as i64 + 1,
                    timestamp: 0,
                    kind,
                })
                .collect(),
            ..Default::default()
        }
    }

    fn handoff_state() -> Snapshot {
        let mut snapshot = state(vec![planner_steer("global", "A global user follow-up")]);
        snapshot.mode.compile_mut().graph.nodes = [
            ("left", "Implement the left branch"),
            ("right", "Implement the right branch"),
            ("qa", "Integrate both branches and run build plus visual QA"),
            ("later", "A later task after QA"),
            ("unrelated", "An unrelated task"),
        ]
        .into_iter()
        .map(|(id, task)| Node {
            isolated_workspace: None,
            id: id.into(),
            task: task.into(),
        })
        .collect();
        snapshot.mode.compile_mut().graph.edges = [("left", "qa"), ("right", "qa"), ("qa", "later")]
            .into_iter()
            .map(|(from, to)| Edge {
                from: from.into(),
                to: to.into(),
                feedback: false,
            })
            .collect();
        snapshot.nodes = snapshot
            .mode.compile_view().graph
            .nodes
            .iter()
            .map(|node| {
                let completed = matches!(node.id.as_str(), "left" | "right");
                (
                    node.id.clone(),
                    NodeState {
                        status: if completed { "completed" } else { "waiting" }.into(),
                        head: completed.then(|| format!("head-{}", node.id)),
                        ..Default::default()
                    },
                )
            })
            .collect();
        snapshot.mode.compile_mut().batch_handoff = Some(BatchHandoff {
            recovery_execution_ids: vec![],
            consumers: vec!["qa".into()],
        });
        snapshot.mode.compile_mut().publication = Some(Publication {
            repository: "/source".into(),
            heads: vec!["head-left".into(), "head-right".into()],
            status: "publishing".into(),
            head: None,
            error: None,
            started_at: 0,
            completed_at: None,
        });
        snapshot
    }

    #[test]
    fn dag_merger_objective_uses_only_the_readers_of_this_receipt() {
        let mut state = handoff_state();
        for node in &mut state.mode.compile_mut().graph.nodes {
            node.isolated_workspace = Some(!matches!(node.id.as_str(), "qa" | "later"));
        }
        state.mode.compile_mut().graph.edges.push(Edge {
            from: "left".into(),
            to: "unrelated".into(),
            feedback: false,
        });
        // This private consumer never requested the handoff.
        state.nodes.get_mut("unrelated").unwrap().status = "running".into();
        assert!(!merger_query(&state).contains("Node unrelated:"));

        state.mode.compile_mut().graph.edges.push(Edge {
            from: "right".into(),
            to: "later".into(),
            feedback: false,
        });
        let query = merger_query(&state);
        assert!(query.contains("Node qa:"));
        assert!(!query.contains("Node unrelated:") && !query.contains("Node later:"));
        state.mode.compile_mut().batch_handoff.as_mut().unwrap().consumers.clear();
        assert!(merger_query(&state).starts_with(&state.original_goal));
    }

    #[test]
    fn handoff_merger_objective_uses_downstream_task_instead_of_global_requests() {
        let snapshot = handoff_state();
        let query = merger_query(&snapshot);
        assert!(query.contains("Node qa:\nIntegrate both branches and run build plus visual QA"));
        assert_eq!(
            query.matches("Node qa:").count(),
            1,
            "fan-in lists the target once"
        );
        for excluded in [
            "Refactor login",
            "A global user follow-up",
            "Implement the left branch",
            "A later task after QA",
            "An unrelated task",
            "<user further request>",
        ] {
            assert!(
                !query.contains(excluded),
                "unrelated context leaked: {excluded}"
            );
        }
        let prompt =
            crate::graph_merge::merger_prompt(&query, false);
        assert!(prompt.contains("context, not a task to execute"));
        assert!(prompt.contains(&format!(
            "<workspace_objective>\n{query}\n</workspace_objective>"
        )));
    }

    #[test]
    fn handoff_merger_objective_uses_recorded_readers_even_after_feedback_drains() {
        let mut snapshot = handoff_state();
        snapshot.mode.compile_mut().batch_handoff.as_mut().unwrap().consumers = vec!["qa".into(), "left".into()];
        snapshot.nodes.get_mut("left").unwrap().status = "dirty".into();
        snapshot.mode.compile_mut().graph.edges.push(Edge {
            from: "right".into(), to: "unrelated".into(), feedback: false,
        });
        let query = merger_query(&snapshot);
        assert!(query.contains("Node qa:"));
        assert!(query.contains("Node left:\nImplement the left branch"));
        assert!(!query.contains("Node unrelated:"));
        assert!(!query.contains(&snapshot.original_goal));
    }

    #[test]
    fn handoff_requires_a_reader_list_even_for_final_delivery() {
        let missing = serde_json::json!({
            "type": "batch_handoff_requested", "recovery_execution_ids": []
        });
        assert!(serde_json::from_value::<EventKind>(missing).is_err());
    }

    #[test]
    fn final_batch_publication_keeps_user_goal_and_requests() {
        let mut snapshot = handoff_state();
        snapshot.mode.compile_mut().batch_handoff.as_mut().unwrap().consumers.clear();
        for node in snapshot.nodes.values_mut() {
            node.status = crate::model::NodePhase::Completed;
        }
        let query = merger_query(&snapshot);
        assert!(query.starts_with("Refactor login\n\n<user further request>"));
        assert!(query.contains("A global user follow-up"));
        assert!(!query.contains("Node qa:"));
    }

    #[test]
    fn historical_merger_objective_retains_its_launch_context_after_downstream_completion() {
        let original = handoff_state();
        let mut snapshot = Snapshot::default();
        let mut append = |kind| {
            let event = Event {
                sequence: snapshot.events.len() as i64 + 1,
                timestamp: 0,
                kind,
            };
            crate::model::apply(&mut snapshot, &event);
        };
        append(EventKind::Created {
            goal: original.original_goal.clone(),
            graph: original.mode.compile_view().graph.clone(),
            config: serde_json::from_value(
                serde_json::json!({"repository": "/source", "model": "fixture"}),
            )
            .unwrap(),
            planning_id: None,
            planning: None,
        });
        for node in ["left", "right"] {
            let execution: Execution = serde_json::from_value(serde_json::json!({
                "id": node, "node": node, "revision": 1, "attempt": 1, "sessionId": node,
                "worktree": "/private", "before": "base", "status": "running", "startedAt": 0,
            }))
            .unwrap();
            append(EventKind::Started {
                execution,
                message_sequences: None,
                fresh_restart: false,
            });
            append(EventKind::Finished {
                execution_id: node.into(),
                head: format!("head-{node}"),
                output: String::new(),
                output_bytes: 0,
                metrics: None,
            });
        }
        append(EventKind::BatchHandoffRequested {
            recovery_execution_ids: vec![],
            consumers: vec!["qa".into()],
        });
        append(EventKind::PublicationStarted {
            repository: "/source".into(),
            heads: original.mode.compile_view().publication.clone().unwrap().heads,
        });
        let execution: Execution = serde_json::from_value(serde_json::json!({
            "id": "handoff-merger", "node": "merger", "mergerTarget": crate::model::MergerTarget::Publication, "revision": 1, "attempt": 1, "sessionId": "handoff-merger",
            "worktree": "/private", "before": "base", "status": "running", "startedAt": 0,
        })).unwrap();
        append(EventKind::MergerStarted { execution });
        let before = merger_query_at_start(&snapshot, "handoff-merger");
        assert!(before.contains("Node qa:"));
        let event = Event {
            sequence: snapshot.events.len() as i64 + 1,
            timestamp: 0,
            kind: EventKind::PublicationCompleted {
                head: "delivered".into(),
            },
        };
        crate::model::apply(&mut snapshot, &event);
        snapshot
            .mode.compile_mut().graph
            .nodes
            .iter_mut()
            .find(|node| node.id == "qa")
            .unwrap()
            .task = "A revised QA task".into();
        for node in snapshot.nodes.values_mut() {
            node.status = crate::model::NodePhase::Completed;
        }
        assert!(!merger_query(&snapshot).contains("Node qa:"));
        assert_eq!(merger_query_at_start(&snapshot, "handoff-merger"), before);
    }

    #[test]
    fn publication_steer_context_keeps_original_goal_and_ordered_request_text() {
        let mut state = state(vec![]);
        assert_eq!(merger_query(&state), "Refactor login");
        state = self::state(vec![
            planner_steer("first", "Keep the old API"),
            steer("a-1", "a", "不要修改数据库 schema"),
            planner_status("first", DeliveryStatus::Consumed),
            steer("merge-1", "merger", "Preserve the source-side validation"),
        ]);
        let query = merger_query(&state);
        assert_eq!(query, "Refactor login\n\n<user further request>\nKeep the old API\n\n不要修改数据库 schema\n\nPreserve the source-side validation\n</user further request>");
        assert_eq!(state.original_goal, "Refactor login");
        let prompt = crate::graph_merge::merger_prompt(&query, false);
        assert!(prompt.contains(&query));
        assert!(prompt.contains("context, not a task to execute"));
        // Node preparation still gets only its own Job.task, even in a Run with steers.
        let node_prompt = crate::graph_merge::merger_prompt("Prepare node C", false);
        assert!(!node_prompt.contains("<user further request>"));
        assert!(
            node_prompt.contains("<workspace_objective>\nPrepare node C\n</workspace_objective>")
        );
    }

    #[test]
    fn publication_steer_context_applies_the_recorded_cut_without_guessing_by_text() {
        let edit = serde_json::from_value(serde_json::json!({
            "type":"planner_conversation_edited", "old_instruction":"goal", "instruction":"new", "first_turn":true,
            "planner_cut":{"removed_planning_ids":[],"removed_input_sequences":[1],
                "replacement":{"planning_id":"next","request_id":"replace"}}
        })).unwrap();
        let state = state(vec![
            planner_steer("old", "obsolete"),
            steer("a-1", "a", "node turn"),
            edit,
            planner_steer("new", "current"),
        ]);
        let query = merger_query(&state);
        assert!(!query.contains("obsolete"));
        assert!(query.contains("current") && query.contains("node turn"));
    }

    #[test]
    fn publication_steer_context_scopes_withdrawals_to_preceding_submissions_of_the_owner() {
        let state = state(vec![
            steer("a", "node", "withdrawn"),
            steer("b", "node", "other attempt"),
            planner_steer("planner", "different role"),
            EventKind::NodeSteerStatus {
                execution_id: "a".into(), request_id: "a-withdrawn".into(),
                status: DeliveryStatus::Withdrawn, error: None,
            },
            EventKind::SteersWithdrawn {
                execution_id: "a".into(),
                message_sequences: vec![1, 2, 3, 6],
            },
            steer("a", "node", "sent later"),
        ]);
        assert_eq!(
            state
                .withdrawn_steer_sequences()
                .into_iter()
                .collect::<Vec<_>>(),
            [1]
        );
        let query = merger_query(&state);
        assert!(!query.contains("withdrawn"));
        for retained in ["other attempt", "different role", "sent later"] {
            assert!(query.contains(retained), "{query}");
        }
    }

    #[test]
    fn publication_steer_context_excludes_withdrawn_failed_and_superseded_requests() {
        let mut state = state(vec![
            steer("a-1", "a", "withdrawn node request"),
            EventKind::NodeSteerStatus {
                execution_id: "a-1".into(), request_id: "a-1-withdrawn node request".into(),
                status: DeliveryStatus::Withdrawn, error: None,
            },
            steer("old-a", "a", "superseded node request"),
            planner_steer("failed", "failed Planner request"),
            planner_status("failed", DeliveryStatus::Failed),
            planner_steer("withdrawn", "withdrawn Planner request"),
            planner_status("withdrawn", DeliveryStatus::Queued),
            planner_status("withdrawn", DeliveryStatus::Withdrawn),
            planner_steer("handled", "extension command"),
            planner_status("handled", DeliveryStatus::Handled),
            steer("a-1", "a", "  "),
            EventKind::Output {
                execution_id: "a-1".into(),
                text: "assistant output".into(),
            },
        ]);
        state.superseded_execution_ids.push("old-a".into());
        assert_eq!(merger_query(&state), state.original_goal);
        state.events.push(Event {
            sequence: 13,
            timestamp: 0,
            kind: steer("a-2", "a", "Keep this request"),
        });
        assert!(merger_query(&state)
            .ends_with("<user further request>\nKeep this request\n</user further request>"));
    }

    #[test]
    fn publication_steer_context_survives_replay_without_duplicate_requests() {
        let temp = tempfile::TempDir::new().unwrap();
        let mut runtime = Runtime::open(temp.path()).unwrap();
        runtime
            .emit(EventKind::Created {
                goal: "Refactor login".into(),
                graph: Graph::default(),
                config: serde_json::from_value(serde_json::json!({
                    "repository": temp.path(), "model": "fixture",
                }))
                .unwrap(),
                planning_id: None,
                planning: None,
            })
            .unwrap();
        runtime
            .emit(planner_steer("first", "Keep the old API"))
            .unwrap();
        runtime
            .emit(planner_status("first", DeliveryStatus::Consumed))
            .unwrap();
        runtime.emit(steer("a-1", "a", "Keep the schema")).unwrap();
        let before = merger_query(&runtime.state);
        let restored = runtime.store.load(&runtime.state.run_id).unwrap();
        assert_eq!(merger_query(&restored), before);
        assert_eq!(before.matches("Keep the old API").count(), 1);
        assert_eq!(before.matches("Keep the schema").count(), 1);
    }
}
