//! Publication is a driver-owned worker, not a blocking scheduler turn.
use crate::model::RunPhase;
use super::*;
use std::path::Path;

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
    let consumers = &state.batch_handoff.as_ref()?.consumers;
    // Readers are pinned at dispatch. The current topology can include other
    // consumers that did not request this publication.
    (!consumers.is_empty())
        .then(|| handoff_objective(state, consumers.iter().map(String::as_str).collect()))
}

fn handoff_objective(state: &Snapshot, targets: BTreeSet<&str>) -> String {
    let tasks: Vec<_> = state
        .graph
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

/// Capture attempt identity before spawning. A later retry may use exactly
/// the same heads and even the same timestamp, never the same event sequence.
pub(super) struct PublicationTask {
    pub(super) start: i64,
    config: Config,
    query: String,
    publication: crate::model::Publication,
}

impl PublicationTask {
    pub(super) fn capture(runtime: &Runtime, run: &str) -> Result<Self, String> {
        let state = &runtime.state;
        let publication = state.publication.as_ref().ok_or("Missing publication state")?;
        Ok(Self {
            start: runtime.publication_start(run, publication)?,
            config: state.effective_config().ok_or("Missing config")?,
            query: merger_query(state),
            publication: publication.clone(),
        })
    }
}

#[derive(Debug)]
pub(super) enum PublicationCommit {
    Saved,
    Pending(String),
}

impl Runtime {
    // Cold owner construction recovers before run_services::attach installs
    // the producer. Use the same turn transaction and seal as a live driver.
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

pub(super) fn publish_batch(
    service: &Arc<Service>,
    root: &Path,
    run_id: &str,
    task: PublicationTask,
) -> Result<PublicationCommit, String> {
    let PublicationTask { start, config, query, publication } = task;
    let repository = PathBuf::from(&publication.repository);
    let (preflight, base_commit, fallback_base, source_binding) = {
        let runtime = service.runtime.lock().map_err(|e| e.to_string())?;
        if runtime.publication_start(run_id, &publication)? != start {
            return Err("Stale publication worker cannot start another receipt".into());
        }
        // Recovery captures belonged to an older scheduler. New handoffs publish
        // completed inputs only and retain unfinished writers in their own slots.
        if runtime
            .state
            .batch_handoff
            .as_ref()
            .is_some_and(|handoff| !handoff.recovery_execution_ids.is_empty())
        {
            return Err("Unsupported batch recovery handoff format".into());
        }
        if let Some(layout) = runtime.publication_live_writer()? {
            return Err(format!("Cannot publish over a live writer: {layout}"));
        }
        let latest = runtime.latest_source_head().to_owned();
        let base = if !runtime.state.base.is_empty() {
            runtime.state.base.clone()
        } else if !latest.is_empty() {
            latest.clone()
        } else {
            runtime.state.publication_base().to_owned()
        };
        (
            runtime.publication_environment_input(),
            base,
            latest,
            runtime.source_binding().ok_or("Missing original source binding")?,
        )
    };
    let delivery = crate::graph_merge::RunDelivery::new(root, run_id, start, &publication)?;
    let source_branch = source_binding.resolve(&repository)?;
    let (head, descriptor) =
        crate::process_control::with_owner(&crate::process_control::publication_owner(run_id), || {
        let exclusions = service
            .runtime
            .lock()
            .map_err(|e| e.to_string())?
            .exclusions()?;
        let head = crate::graph_merge::merge_graph_scoped_at(
            &repository,
            &publication.heads,
            &exclusions,
            &delivery.path,
            source_branch.as_deref(),
            |publication_workspace| {
                let attempt = service
                    .runtime
                    .lock()
                    .map_err(|e| e.to_string())?
                    .state
                    .mergers
                    .iter()
                    .filter(|merger| merger.node == "merger")
                    .count()
                    + 1;
                crate::graph_merge::resolve_with_merger_scoped(
                    publication_workspace,
                    &query,
                    &config,
                    root,
                    attempt,
                    &exclusions,
                    |event| service.commit_worker(|runtime| {
                        if runtime.publication_start(run_id, &publication)? != start {
                            return Err("Stale publication Merger".into());
                        }
                        runtime.emit(event)
                    }),
                )
            },
        )
        .map_err(|error| super::annotate_concurrent_source_writer_error(&repository, run_id, error))?;
        let descriptor = match preflight {
            Ok(Some(job)) => match job.validate().and_then(|_| job.descriptor(&head)) {
                Ok(descriptor) => Some(descriptor),
                Err(error) => {
                    eprintln!("[Pi^n] Result descriptor unavailable; publishing code without it: {error}");
                    None
                }
            },
            Ok(None) => None,
            Err(error) => {
                eprintln!("[Pi^n] Environment preflight unavailable; publishing code without it: {error}");
                None
            }
        };
        Ok::<_, String>((head, descriptor))
    })?;
    // Read immutable objects outside the Run mutex while publication still owns them.
    // A plain folder's earlier base commit may have been reclaimed after a prior
    // publication; fall back to the latest source snapshot when available.
    let summary = crate::file_changes::compute_git_changes(&repository, &base_commit, Some(&head), "", "")
        .or_else(|| {
            (!fallback_base.is_empty() && fallback_base != base_commit).then(|| {
                crate::file_changes::compute_git_changes(
                    &repository,
                    &fallback_base,
                    Some(&head),
                    "",
                    "",
                )
            })?
        })
        .ok_or("Files delivered. Could not read the publication diff. Retry publication to finish saving the change summary.")?;
    let mut runtime = service.runtime.lock().map_err(|e| e.to_string())?;
    if runtime.publication_start(run_id, &publication)? != start {
        return Err("Stale publication worker cannot commit to this Run".into());
    }
    eprintln!("[Pi^n] [Publication] Files installed for Run {run_id}; result {head} awaits event commit");
    // PublicationCompleted makes the shadow eligible for every GC path. On a
    // save error the retained journal can finish an already installed delivery.
    crate::file_changes::persist_publication_changes(root, run_id, summary)
        .map_err(|error| format!("Files delivered. Could not save the publication change summary. Retry publication after resolving the storage error: {error}"))?;
    let mut events = Vec::new();
    if let Some(descriptor) = descriptor {
        // Git evidence alone cannot authorize native launch metadata.
        events.push(EventKind::ResultPublished { descriptor });
    } else {
        delivery.ready(&publication, &head)?;
    }
    events.push(EventKind::PublicationCompleted { head });
    if let Err(error) = runtime.emit_outputs(events) {
        return Ok(PublicationCommit::Pending(format!(
            "Run {run_id}: files installed; publication commit unknown. Restart to verify: {error}"
        )));
    }
    if let Err(error) = runtime.defer_cleanup_worktrees() {
        eprintln!("Cannot retire completed run worktrees: {error}");
    }
    if runtime.batch_workspaces() && runtime.state.phase != RunPhase::Completed {
        if let Err(error) = runtime.retire_idle_workspace_slots() {
            eprintln!("Cannot retire idle batch workspace slots: {error}");
        }
    }
    let env_prune_plan = if runtime.state.phase == RunPhase::Completed {
        runtime.plan_stale_environment_snapshot_prune()
    } else {
        None
    };
    drop(runtime);
    RunLifecycle::prune_snapshots(env_prune_plan);
    reclaim_source_snapshot(service, &repository);
    Ok(PublicationCommit::Saved)
}

#[cfg(all(test, feature = "fixture"))]
#[path = "server/publication_http_tests.rs"]
mod publication_http_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Event, Graph};

    fn steer(execution: &str, node: &str, instruction: &str) -> EventKind {
        EventKind::Steered {
            execution_id: execution.into(),
            node: node.into(),
            instruction: instruction.into(),
            request_id: format!("{execution}-{instruction}"),
            images: None,
        }
    }

    fn planner_steer(id: &str, instruction: &str) -> EventKind {
        EventKind::PlannerSteerSubmitted {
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
            original_goal: "Refactor login".into(),
            graph: Graph::default(),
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
        snapshot.graph.nodes = [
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
        snapshot.graph.edges = [("left", "qa"), ("right", "qa"), ("qa", "later")]
            .into_iter()
            .map(|(from, to)| Edge {
                from: from.into(),
                to: to.into(),
                feedback: false,
            })
            .collect();
        snapshot.nodes = snapshot
            .graph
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
        snapshot.batch_handoff = Some(BatchHandoff {
            recovery_execution_ids: vec![],
            consumers: vec!["qa".into()],
        });
        snapshot.publication = Some(Publication {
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
        for node in &mut state.graph.nodes {
            node.isolated_workspace = Some(!matches!(node.id.as_str(), "qa" | "later"));
        }
        state.graph.edges.push(Edge {
            from: "left".into(),
            to: "unrelated".into(),
            feedback: false,
        });
        // This private consumer never requested the handoff.
        state.nodes.get_mut("unrelated").unwrap().status = "running".into();
        assert!(!merger_query(&state).contains("Node unrelated:"));

        state.graph.edges.push(Edge {
            from: "right".into(),
            to: "later".into(),
            feedback: false,
        });
        let query = merger_query(&state);
        assert!(query.contains("Node qa:"));
        assert!(!query.contains("Node unrelated:") && !query.contains("Node later:"));
        state.batch_handoff.as_mut().unwrap().consumers.clear();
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
            crate::graph_merge::merger_prompt(&query, crate::graph_merge::MergerConflicts::GIT);
        assert!(prompt.contains("context, not a task to execute"));
        assert!(prompt.contains(&format!(
            "<workspace_objective>\n{query}\n</workspace_objective>"
        )));
    }

    #[test]
    fn handoff_merger_objective_uses_recorded_readers_even_after_feedback_drains() {
        let mut snapshot = handoff_state();
        snapshot.batch_handoff.as_mut().unwrap().consumers = vec!["qa".into(), "left".into()];
        snapshot.nodes.get_mut("left").unwrap().status = "dirty".into();
        snapshot.graph.edges.push(Edge {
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
        snapshot.batch_handoff.as_mut().unwrap().consumers.clear();
        for node in snapshot.nodes.values_mut() {
            node.status = "completed".into();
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
            graph: original.graph.clone(),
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
            heads: original.publication.unwrap().heads,
        });
        let execution: Execution = serde_json::from_value(serde_json::json!({
            "id": "handoff-merger", "node": "merger", "revision": 1, "attempt": 1, "sessionId": "handoff-merger",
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
            .graph
            .nodes
            .iter_mut()
            .find(|node| node.id == "qa")
            .unwrap()
            .task = "A revised QA task".into();
        for node in snapshot.nodes.values_mut() {
            node.status = "completed".into();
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
        let prompt =
            crate::graph_merge::merger_prompt(&query, crate::graph_merge::MergerConflicts::GIT);
        assert!(prompt.contains(&query));
        assert!(prompt.contains("context, not a task to execute"));
        // Node preparation still gets only its own Job.task, even in a Run with steers.
        let node_prompt = crate::graph_merge::merger_prompt(
            "Prepare node C",
            crate::graph_merge::MergerConflicts::GIT,
        );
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
