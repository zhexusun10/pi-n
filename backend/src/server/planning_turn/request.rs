//! Parse transport data once. Routing, preflight and admission use the same
//! target. Only the driver can construct an automatic review.
use super::*;
use crate::api_contract::{PlannerRequest, WorkbenchSessionRef, WorkbenchTurn};
use serde_json::Value;

pub(in crate::server) enum TurnTarget {
    New {
        mode: &'static str,
        workbench: Option<WorkbenchTurn>,
    },
    Revision(String),
    CommandRevision { run: String, instance: String, ticket: String },
    Continue {
        run: String,
        planning: String,
    },
    // Internal only. Once selection resolves a review, no subsequent lock
    // acquisition may reinterpret its ID as a normal Planner continuation.
    ContinueReview {
        run: String,
        planning: String,
        seen: i64,
    },
    Replacement {
        run: String,
        sequence: i64,
    },
    Review(String),
}

impl TurnTarget {
    pub(in crate::server) fn run_id(&self) -> Option<&str> {
        self.revision().map(|(run, _)| run)
    }

    pub(in crate::server) fn mode(&self) -> &'static str {
        match self {
            Self::New { mode, .. } => mode,
            _ => "graph",
        }
    }

    pub(super) fn continuation(&self) -> Option<&str> {
        if let Self::Continue { planning, .. } | Self::ContinueReview { planning, .. } = self {
            Some(planning)
        } else {
            None
        }
    }

    pub(in crate::server) fn pin_review(&mut self, seen: i64) {
        if let Self::Continue { run, planning } = self {
            *self = Self::ContinueReview {
                run: std::mem::take(run),
                planning: std::mem::take(planning),
                seen,
            };
        }
    }

    pub(super) fn edit_sequence(&self) -> Option<i64> {
        if let Self::Replacement { sequence, .. } = self {
            Some(*sequence)
        } else {
            None
        }
    }

    pub(super) fn revision(&self) -> Option<(&str, crate::runtime::PlannerIntent<'_>)> {
        use crate::runtime::PlannerIntent;
        Some(match self {
            Self::New { .. } => return None,
            Self::Review(run) => (run, PlannerIntent::Review),
            Self::Continue { run, planning } => (run, PlannerIntent::Continue { planning, review_at: None }),
            Self::ContinueReview { run, planning, seen } =>
                (run, PlannerIntent::Continue { planning, review_at: Some(*seen) }),
            Self::Revision(run) | Self::CommandRevision { run, .. } | Self::Replacement { run, .. } =>
                (run, PlannerIntent::Revision),
        })
    }
}

pub(in crate::server) struct TurnRequest {
    pub goal: String,
    pub literal_slash: bool,
    pub config: Config,
    pub images: Option<Vec<ImageAttachment>>,
    pub target: TurnTarget,
}

pub(in crate::server) struct Callbacks<'a> {
    pub started: &'a mut dyn FnMut(&str, &str),
    pub route: &'a mut dyn FnMut(&Route),
    pub line: &'a mut dyn FnMut(&str),
    pub preview: Option<GraphPreviewCallback>,
}

pub(super) fn bounded_config(mut config: Config) -> Config {
    config.max_feedback = config.max_feedback.min(MAX_FEEDBACK);
    config.max_parallel = config.max_parallel.min(MAX_GRAPH_NODE_WORKERS);
    config
}

impl TryFrom<PlannerRequest> for TurnRequest {
    type Error = String;

    fn try_from(input: PlannerRequest) -> Result<Self, String> {
        let PlannerRequest {
            goal,
            config,
            images,
            mode,
            revision_run_id,
            continue_planning_id,
            workbench_session_id,
            session_binding,
            opening_ticket,
            command_instance,
            request_id,
            edit_sequence,
            literal_slash,
        } = input;
        let workbench = match (workbench_session_id, session_binding, opening_ticket) {
            (None, None, None) => None,
            (Some(workbench_session_id), Some(session_binding), opening_ticket)
                if mode.is_some()
                    && commands::input::workbench_id(&workbench_session_id)
                    && commands::input::canonical_uuid(&session_binding)
                    && opening_ticket.as_deref().is_none_or(commands::input::canonical_uuid) =>
                Some(WorkbenchTurn {
                    session: WorkbenchSessionRef { workbench_session_id, session_binding },
                    opening_ticket,
                }),
            _ => return Err("Expected a bound workbench session and mode for a first turn".into()),
        };
        let mode = resolve_plan_mode(mode.as_deref())?;
        let target = match (
            revision_run_id,
            continue_planning_id,
            edit_sequence,
            workbench,
        ) {
            (None, None, None, workbench) => TurnTarget::New { mode, workbench },
            (Some(run), continuation, edit, None)
                if mode == "graph" && is_valid_planning_id(&run) =>
            {
                match (continuation, edit) {
                    (Some(planning), None)
                        if is_valid_planning_id(&planning)
                            && images.as_ref().is_none_or(Vec::is_empty) =>
                    {
                        TurnTarget::Continue { run, planning }
                    }
                    (None, Some(sequence)) if sequence > 0 && images.is_none() => {
                        TurnTarget::Replacement { run, sequence }
                    }
                    (None, None) => TurnTarget::Revision(run),
                    _ => {
                        return Err(
                            "Invalid or conflicting Planner continuation, edit or images".into(),
                        )
                    }
                }
            }
            _ => {
                return Err(
                    "Select exactly one Planner target and use graph mode for revisions".into(),
                )
            }
        };
        let target = match (target, command_instance, request_id) {
            (target, None, None) => target,
            (TurnTarget::Revision(run), Some(instance), Some(ticket))
                if instance.starts_with("resident:") && commands::input::canonical_uuid(&ticket) =>
                TurnTarget::CommandRevision { run, instance, ticket },
            _ => return Err("A suspended Planner command requires its own revision and ticket".into()),
        };
        Self::for_target(goal, config, images, literal_slash.unwrap_or_default(), target)
    }
}

impl TurnRequest {
    /// Headless integrations can send a literal message to a new Run or
    /// an existing Compile Run. Neither needs browser-only selectors.
    pub(in crate::server) fn literal_message(
        goal: String, config: Config, images: Option<Vec<ImageAttachment>>,
        mode: &'static str, revision: Option<String>,
    ) -> Result<Self, String> {
        let target = match (mode, revision) {
            ("graph", Some(run)) if is_valid_planning_id(&run) => TurnTarget::Revision(run),
            ("graph" | "serial", None) => TurnTarget::New { mode, workbench: None },
            _ => return Err("Select exactly one Planner target and use graph mode for revisions".into()),
        };
        Self::for_target(goal, config, images, true, target)
    }

    fn for_target(
        goal: String, config: Config, images: Option<Vec<ImageAttachment>>,
        literal_slash: bool, target: TurnTarget,
    ) -> Result<Self, String> {
        if matches!(target, TurnTarget::New { .. } | TurnTarget::Revision(_) | TurnTarget::CommandRevision { .. })
            && !crate::model::has_message_content(&goal, images.as_deref())
        {
            return Err("Enter a goal".into());
        }
        Ok(Self {
            literal_slash: literal_slash && goal.starts_with('/'),
            goal,
            config: bounded_config(config),
            images,
            target,
        })
    }

    pub(in crate::server) fn decode(body: &Value) -> Result<Self, String> {
        commands::decode_request::<PlannerRequest>(body)
            .map_err(|err| {
                // Keep the name of a malformed selector in the diagnostic.
                for key in ["revisionRunId", "continuePlanningId", "workbenchSessionId", "sessionBinding", "openingTicket"] {
                    if !body[key].is_null() && !body[key].is_string() {
                        return format!("Invalid {key}: expected a string");
                    }
                }
                format!("Invalid Planner request: {err}")
            })?
            .try_into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn input(selectors: Value) -> Value {
        let mut wire = json!({
            "goal":"review", "mode":"graph",
            "config":{"repository":"project", "model":"mock/model"}
        });
        wire.as_object_mut()
            .unwrap()
            .extend(selectors.as_object().unwrap().clone());
        wire
    }

    #[test]
    fn planner_target_is_decided_before_routing_or_fallible_preflight() {
        for (selectors, run, attempt, sequence) in [
            (json!({}), None, None, None),
            (json!({"revisionRunId":"r"}), Some("r"), None, None),
            (
                json!({"revisionRunId":"r","goal":"","continuePlanningId":"p"}),
                Some("r"),
                Some("p"),
                None,
            ),
            (
                json!({"revisionRunId":"r","goal":"","editSequence":5}),
                Some("r"),
                None,
                Some(5),
            ),
        ] {
            let target = TurnRequest::decode(&input(selectors)).unwrap().target;
            assert_eq!(target.run_id(), run);
            assert_eq!(target.continuation(), attempt);
            assert_eq!(target.edit_sequence(), sequence);
            assert!(!matches!(target, TurnTarget::Review(_)));
        }
    }

    #[test]
    fn literal_turns_share_message_checks_without_browser_selectors() {
        let config = || TurnRequest::decode(&input(json!({}))).unwrap().config;
        let message = |goal: &str, mode, run: Option<&str>| TurnRequest::literal_message(
            goal.into(), config(), None, mode, run.map(str::to_owned),
        );
        let direct = message("/build", "serial", None).unwrap();
        assert!(direct.literal_slash);
        assert!(matches!(direct.target, TurnTarget::New { workbench: None, .. }));
        let revision = message("more", "graph", Some("run")).unwrap();
        assert!(!revision.literal_slash);
        assert_eq!(revision.target.run_id(), Some("run"));
        assert!(message("more", "serial", Some("run")).is_err());
        assert!(message("more", "graph", Some("../foreign")).is_err());
        assert!(message("", "graph", None).is_err());
    }

    #[test]
    fn workbench_turn_requires_an_exact_owner_and_an_independent_optional_ticket() {
        let id = format!("home:{}", Uuid::new_v4());
        let binding = Uuid::new_v4().to_string();
        let ticket = Uuid::new_v4().to_string();
        let mut selectors = json!({"workbenchSessionId":id, "sessionBinding":binding});
        for opening in [None, Some(ticket.as_str())] {
            if let Some(ticket) = opening { selectors["openingTicket"] = json!(ticket); }
            let wire = input(selectors.clone());
            let request = TurnRequest::decode(&wire).unwrap();
            let TurnTarget::New { workbench: Some(target), mode: "graph" } = request.target else {
                panic!("missing workbench target");
            };
            assert_eq!(target.session.workbench_session_id, id);
            assert_eq!(target.session.session_binding, binding);
            assert_eq!(target.opening_ticket.as_deref(), opening);
            for field in ["mode", "workbenchSessionId", "sessionBinding"] {
                let mut incomplete = wire.clone();
                incomplete.as_object_mut().unwrap().remove(field);
                assert!(TurnRequest::decode(&incomplete).is_err(), "{field}");
            }
        }
        for conflict in [
            json!({"revisionRunId":"r"}), json!({"continuePlanningId":"p"}), json!({"editSequence":1}),
            json!({"commandInstance":"resident:foreign","requestId":ticket}),
            json!({"workbenchSessionId":ticket}), json!({"sessionBinding":"stale"}),
            json!({"openingTicket":format!("{id}/{ticket}")}), json!({"openingTicket":null}),
        ] {
            let mut wire = input(selectors.clone());
            wire.as_object_mut().unwrap().extend(conflict.as_object().unwrap().clone());
            assert!(TurnRequest::decode(&wire).is_err(), "{conflict}");
        }
    }

    #[test]
    fn suspended_input_is_exclusive_to_its_planner_revision() {
        let ticket = Uuid::new_v4().to_string();
        let mut selectors = json!({"revisionRunId":"r", "commandInstance":"resident:test", "requestId":ticket});
        let request = TurnRequest::decode(&input(selectors.clone())).unwrap();
        assert!(matches!(request.target, TurnTarget::CommandRevision { run, instance, ticket: id }
            if run == "r" && instance == "resident:test" && id == ticket));
        for key in ["revisionRunId", "commandInstance", "requestId"] {
            let mut incomplete = selectors.clone();
            incomplete.as_object_mut().unwrap().remove(key);
            assert!(TurnRequest::decode(&input(incomplete)).is_err());
        }
        selectors["continuePlanningId"] = json!("p");
        assert!(TurnRequest::decode(&input(selectors)).is_err());
    }

    #[test]
    fn planner_targets_can_never_fall_back_to_an_opening_or_conflict() {
        for selectors in [
            json!({"mode":"other"}),
            json!({"revision_run_id":"r"}),
            json!({"editSequnce":4}),
            json!({"revisionRunId":null}),
            json!({"revisionRunId":"r","continuePlanningId":null}),
            json!({"revisionRunId":"r","editSequence":null}),
            json!({"workbenchSessionId":null}),
            json!({"openingTicket":Uuid::new_v4()}),
            json!({"revisionRunId":""}),
            json!({"revisionRunId":[]}),
            json!({"runId":"r"}),
            json!({"revisionRunId":"r","mode":"serial"}),
            json!({"continuePlanningId":"p"}),
            json!({"editSequence":4}),
            json!({"revisionRunId":"r","editSequence":4,"continuePlanningId":"p"}),
            json!({"revisionRunId":"r","editSequence":4,"images":[]}),
            json!({"revisionRunId":"r","editSequence":0}),
            json!({"extensionDraftId":"draft"}),
            json!({"revisionRunId":"r","continuePlanningId":"../p"}),
            json!({"revisionRunId":"r","backgroundReview":true}),
            json!({"revisionRunId":"r","continuePlanningId":"p","images":[{"mimeType":"image/png","data":"x"}]}),
        ] {
            assert!(
                TurnRequest::decode(&input(selectors.clone())).is_err(),
                "{selectors}"
            );
        }
    }
}
