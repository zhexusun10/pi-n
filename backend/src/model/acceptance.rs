//! A review belongs to one delivery. Input identities are event cursors and
//! UTF-8 spans in the user's original text, independent of graph or model IDs.
use super::{Event, EventKind, ImageAttachment, Snapshot};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum AcceptanceStatus {
    Pending,
    Passed,
    ChangesRequested,
    Unverified,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum Verdict {
    Passed,
    Failed,
    Unverified,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum RequirementSource {
    Goal,
    Followup,
    Steer,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct Requirement {
    pub id: String,
    pub source: RequirementSource,
    #[ts(type = "number")]
    pub sequence: i64,
    #[ts(type = "number")]
    pub offset: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(type = "number", optional)]
    pub image_index: Option<usize>,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub verdict: Option<Verdict>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub evidence: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct Acceptance {
    pub execution_id: String,
    pub status: AcceptanceStatus,
    pub items: Vec<Requirement>,
}

// Planner can supply observations only. It cannot replace the requirements,
// their provenance, or the aggregate status.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Observation {
    id: String,
    verdict: Verdict,
    evidence: String,
}

impl Acceptance {
    /// Never expose an inconsistent historical pass as current evidence.
    pub(crate) fn complete(&self) -> bool {
        !self.items.is_empty()
            && self.items.iter().all(|item| {
                item.verdict.is_some()
                    && (self.status != AcceptanceStatus::Passed
                        || item.verdict == Some(Verdict::Passed))
                    && item
                        .evidence
                        .as_ref()
                        .is_some_and(|e| !e.trim().is_empty() && e.len() <= 4096)
            })
    }

    pub(crate) fn for_delivery(state: &Snapshot, execution_id: &str) -> Self {
        let mut review = Self {
            execution_id: execution_id.to_owned(),
            status: AcceptanceStatus::Pending,
            items: Vec::new(),
        };
        let branch = state.planner_branch();
        let event_at = |sequence| {
            state
                .events
                .binary_search_by_key(&sequence, |event| event.sequence)
                .ok()
                .map(|index| &state.events[index])
        };
        let opening = branch.opening_sequence().and_then(event_at);
        review.include(
            RequirementSource::Goal,
            opening.map_or(0, |event| event.sequence),
            &state.original_goal,
            opening.map_or_else(Vec::new, |event| Self::images_for(state, event)),
        );
        for (sequence, _, prompt) in branch.followups() {
            if let Some(event) = event_at(sequence) {
                review.include(
                    RequirementSource::Followup,
                    sequence,
                    prompt,
                    Self::images_for(state, event),
                );
            }
        }
        for event in state.prompt_submissions() {
            if let EventKind::PlannerSteerSubmitted {
                instruction,
                images,
                ..
            } = &event.kind
            {
                review.include(
                    RequirementSource::Steer,
                    event.sequence,
                    instruction,
                    Self::image_names(images.as_deref()),
                );
            }
        }
        review
            .items
            .sort_by_key(|item| (item.sequence, item.offset));
        review
    }

    pub(crate) fn image_names(images: Option<&[ImageAttachment]>) -> Vec<String> {
        images
            .unwrap_or_default()
            .iter()
            .enumerate()
            .map(|(index, image)| image.safe_filename(index))
            .collect()
    }

    fn images_for(state: &Snapshot, event: &Event) -> Vec<String> {
        if let EventKind::PlannerConversationEdited {
            planner_cut: Some(cut),
            ..
        } = &event.kind
        {
            if let Some(input) = &cut.replacement {
                return Self::image_names(input.images.as_deref());
            }
        }
        event
            .planning_summary()
            .or_else(|| state.planning_turns.get(event.planner_id()?))
            .map(|summary| summary.goal_images.clone())
            .unwrap_or_default()
    }

    fn include(
        &mut self,
        source: RequirementSource,
        sequence: i64,
        input: &str,
        images: Vec<String>,
    ) {
        let kind = match source {
            RequirementSource::Goal => "goal",
            RequirementSource::Followup => "followup",
            RequirementSource::Steer => "steer",
        };
        // Keep the user's wording (including list markers). Never infer
        // acceptance criteria from the Planner's decomposition of the work.
        let mut offset = 0;
        for line in input.split_inclusive('\n') {
            let text = line.trim_end_matches(['\r', '\n']);
            if !text.trim().is_empty() {
                self.items.push(Requirement {
                    id: format!("{kind}-{sequence}-{offset}"),
                    source,
                    sequence,
                    offset,
                    text: text.to_owned(),
                    image_index: None,
                    verdict: None,
                    evidence: None,
                });
            }
            offset += line.len();
        }
        for (index, text) in images.into_iter().enumerate() {
            self.items.push(Requirement {
                id: format!("{kind}-{sequence}-image-{index}"),
                source,
                sequence,
                offset,
                image_index: Some(index),
                text,
                verdict: None,
                evidence: None,
            });
        }
    }

    pub(crate) fn record(&mut self, observations: Vec<Observation>) -> Result<(), String> {
        let mut checked = BTreeMap::new();
        for observation in observations {
            if observation.evidence.trim().is_empty() || observation.evidence.len() > 4096 {
                return Err(
                    "Each requirement needs concrete review evidence (1–4096 bytes).".into(),
                );
            }
            if checked
                .insert(observation.id, (observation.verdict, observation.evidence))
                .is_some()
            {
                return Err("Duplicate requirement in Planner review.".into());
            }
        }
        if self.items.is_empty()
            || checked.len() != self.items.len()
            || self
                .items
                .iter()
                .any(|item| !checked.contains_key(&item.id))
        {
            return Err("Planner must review every current requirement exactly once.".into());
        }
        for item in &mut self.items {
            let (verdict, evidence) = checked.remove(&item.id).expect("validated review coverage");
            item.verdict = Some(verdict);
            item.evidence = Some(evidence);
        }
        Ok(())
    }

    pub(crate) fn finish(&mut self, state: &Snapshot, rework: bool) -> Result<(), String> {
        let latest = Self::for_delivery(state, &self.execution_id);
        if latest.items.len() != self.items.len()
            || latest
                .items
                .iter()
                .zip(&self.items)
                .any(|(a, b)| a.id != b.id || a.text != b.text)
        {
            return Err(
                "Requirements changed during review. Continue to review the current request."
                    .into(),
            );
        }
        if !self.complete() {
            return Err("Planner review did not return evidence for every requirement.".into());
        }
        self.status = if rework {
            AcceptanceStatus::ChangesRequested
        } else if self
            .items
            .iter()
            .all(|item| item.verdict == Some(Verdict::Passed))
        {
            AcceptanceStatus::Passed
        } else {
            return Err(
                "Requirements remain unmet or unverified. Continue the review or request changes."
                    .into(),
            );
        };
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Event, PlanningSummary};

    #[test]
    fn original_text_has_distinct_byte_spans_and_retains_followup_provenance() {
        let mut state = Snapshot {
            original_goal: "  添加一项\r\n  添加一项\n\nFinal check".into(),
            ..Default::default()
        };
        let original = Acceptance::for_delivery(&state, "attempt");
        assert_eq!(original.items.len(), 3);
        assert_eq!(original.items[0].text, "  添加一项");
        assert_ne!(original.items[0].id, original.items[1].id);
        for item in &original.items {
            assert_eq!(
                &state.original_goal[item.offset..item.offset + item.text.len()],
                item.text
            );
        }
        state.events.push(Event {
            sequence: 9,
            timestamp: 0,
            kind: EventKind::PlannerWorkspaceSelected {
                planning: PlanningSummary {
                    planning_id: "follow".into(),
                    goal: Some("One more check".into()),
                    ..Default::default()
                },
            },
        });
        let next = Acceptance::for_delivery(&state, "later-attempt");
        assert_eq!(original.items, &next.items[..3]);
        assert_eq!(next.items[3].source, RequirementSource::Followup);
        assert_eq!(next.items[3].sequence, 9);
        assert_eq!(next.items[3].text, "One more check");
        let mut stale = original;
        assert!(stale.finish(&state, false).unwrap_err().contains("changed"));
    }

    #[test]
    fn image_only_goals_and_followups_must_be_reviewed_without_copying_image_data() {
        let image = |name: &str| ImageAttachment {
            r#type: "image".into(),
            mime_type: "image/png".into(),
            name: Some(name.into()),
            original_path: Some("/private/original.png".into()),
            data: "base64-image".into(),
        };
        let planner = |id: &str, images: &[ImageAttachment]| PlanningSummary {
            planning_id: id.into(),
            goal: Some(String::new()),
            goal_images: Acceptance::image_names(Some(images)),
            ..Default::default()
        };
        let mut state = Snapshot::default();
        state.events.push(Event {
            sequence: 1,
            timestamp: 0,
            kind: EventKind::Created {
                goal: "".into(),
                graph: Default::default(),
                config: serde_json::from_value(
                    serde_json::json!({"repository":"/tmp/project","model":"test"}),
                )
                .unwrap(),
                planning_id: Some("start".into()),
                planning: Some(planner("start", &[image("/private/mock.png")])),
            },
        });
        state.events.push(Event {
            sequence: 5,
            timestamp: 0,
            kind: EventKind::PlannerWorkspaceSelected {
                planning: planner("f", &[image("ref.png"), image("ref.png")]),
            },
        });
        let mut review = Acceptance::for_delivery(&state, "delivered");
        assert_eq!(review.items.len(), 3);
        assert_eq!(review.items[0].text, "mock.png");
        assert_eq!(review.items[1].source, RequirementSource::Followup);
        assert_ne!(review.items[1].id, review.items[2].id);
        assert_eq!(review.items[2].image_index, Some(1));
        let visible = serde_json::to_string(&review).unwrap();
        assert!(!visible.contains("/private") && !visible.contains("base64-image"));
        assert!(review.record(vec![]).is_err());
    }

    fn initial_history(turns: &[PlanningSummary], commit: bool) -> Snapshot {
        let mut state = Snapshot::default();
        let config: crate::model::Config =
            serde_json::from_value(serde_json::json!({"repository":"/tmp/project","model":"test"}))
                .unwrap();
        let goal = turns[0].goal.clone().unwrap();
        for (position, turn) in turns.iter().enumerate() {
            let start = EventKind::PlanningStarted {
                goal: goal.clone(),
                config: config.clone(),
                planning: turn.clone(),
                plan_type: Some("graph".into()),
            };
            let end = if commit && position + 1 == turns.len() {
                EventKind::Created {
                    goal: goal.clone(),
                    graph: Default::default(),
                    config: config.clone(),
                    planning_id: Some(turn.planning_id.clone()),
                    planning: Some(turn.clone()),
                }
            } else {
                EventKind::PlanningFailed {
                    planning: turn.clone(),
                }
            };
            for kind in [start, end] {
                let sequence = state.event_cursor() + 1;
                crate::model::apply(
                    &mut state,
                    &Event {
                        sequence,
                        timestamp: 1,
                        kind,
                    },
                );
            }
        }
        state
    }

    fn input(id: &str, goal: &str) -> PlanningSummary {
        PlanningSummary {
            planning_id: id.into(),
            goal: Some(goal.into()),
            ..Default::default()
        }
    }

    #[test]
    fn a_new_message_before_the_first_graph_requires_its_own_evidence() {
        for (text, image) in [
            ("new request", false),
            ("same", false),
            ("", true),
            ("same", true),
        ] {
            let mut next = input("next", text);
            if image {
                next.goal_images = vec!["example.png".into()];
            }
            let continued = PlanningSummary {
                continued_from: Some("next".into()),
                ..input("continue", text)
            };
            for resume in [false, true] {
                let mut turns = vec![input("first", "same"), next.clone()];
                if resume {
                    turns.push(continued.clone());
                }
                let state = initial_history(&turns, true);
                let mut review = Acceptance::for_delivery(&state, "delivery");
                let mut expected = vec![("goal-1-0", "same")];
                if !text.is_empty() {
                    expected.push(("followup-3-0", text));
                }
                if image {
                    expected.push(("followup-3-image-0", "example.png"));
                }
                assert_eq!(
                    review
                        .items
                        .iter()
                        .map(|r| (r.id.as_str(), r.text.as_str()))
                        .collect::<Vec<_>>(),
                    expected
                );
                assert!(review
                    .record(vec![Observation {
                        id: "goal-1-0".into(),
                        verdict: Verdict::Passed,
                        evidence: "original only".into(),
                    }])
                    .is_err());
            }
        }
    }

    #[test]
    fn editing_a_pre_graph_input_keeps_one_replacement_and_retires_the_suffix() {
        use crate::model::{apply, PlannerEditTarget};
        for opening in [false, true] {
            let mut state = initial_history(
                &[
                    input("initial", "A"),
                    input("retry", "B"),
                    input("later", "C"),
                ],
                false,
            );
            let target = if opening {
                PlannerEditTarget::Opening
            } else {
                PlannerEditTarget::Attempt("retry")
            };
            let mut cut = state.planner_branch().cut(&state.events, target).unwrap();
            let image = ImageAttachment {
                r#type: "image".into(),
                mime_type: "image/png".into(),
                name: Some("new.png".into()),
                original_path: None,
                data: "not in review".into(),
            };
            cut.reserve_replacement("request".into(), Some(vec![image]), None);
            let mut replacement = input(&cut.replacement.as_ref().unwrap().planning_id, "new");
            replacement.goal_images = vec!["new.png".into()];
            let edit = EventKind::PlannerConversationEdited {
                first_turn: opening,
                old_instruction: if opening { "A" } else { "B" }.into(),
                instruction: "new".into(),
                literal_slash: false,
                selected_version: None,
                from_message_timestamp: None,
                from_occurrence: None,
                planner_cut: Some(cut),
            };
            apply(
                &mut state,
                &Event {
                    sequence: 7,
                    timestamp: 1,
                    kind: edit,
                },
            );
            let start = EventKind::PlanningStarted {
                goal: state.original_goal.clone(),
                config: state.config.clone().unwrap(),
                planning: replacement,
                plan_type: Some("graph".into()),
            };
            apply(
                &mut state,
                &Event {
                    sequence: 8,
                    timestamp: 1,
                    kind: start,
                },
            );
            let review = Acceptance::for_delivery(&state, "delivery");
            let items = review
                .items
                .iter()
                .map(|r| (r.id.as_str(), r.text.as_str()))
                .collect::<Vec<_>>();
            if opening {
                assert_eq!(items, [("goal-7-0", "new"), ("goal-7-image-0", "new.png")]);
            } else {
                assert_eq!(
                    items,
                    [
                        ("goal-1-0", "A"),
                        ("followup-7-0", "new"),
                        ("followup-7-image-0", "new.png")
                    ]
                );
            }
        }
    }

    #[test]
    fn goal_review_rejects_incomplete_forged_or_unverifiable_reports() {
        let state = Snapshot {
            original_goal: "first\nsecond".into(),
            ..Default::default()
        };
        let mut pending = Acceptance::for_delivery(&state, "delivered");
        let result = |id: &str, evidence: &str| Observation {
            id: id.into(),
            verdict: Verdict::Passed,
            evidence: evidence.into(),
        };
        for invalid in [
            vec![],
            vec![result("goal-0-0", "one result")],
            vec![result("goal-0-0", "a"), result("goal-0-0", "b")],
            vec![result("goal-0-0", "a"), result("unknown", "b")],
            vec![result("goal-0-0", "a"), result("goal-0-6", "  ")],
            vec![
                result("goal-0-0", "a"),
                result("goal-0-6", &"x".repeat(4097)),
            ],
        ] {
            assert!(pending.record(invalid).is_err());
            assert!(pending.items.iter().all(|item| item.verdict.is_none()));
        }
        pending
            .record(vec![
                result("goal-0-6", "second.txt"),
                result("goal-0-0", "first.txt"),
            ])
            .unwrap();
        pending.finish(&state, false).unwrap();
        assert_eq!(pending.status, AcceptanceStatus::Passed);
        assert_eq!(pending.items[0].evidence.as_deref(), Some("first.txt"));
        let serial = serde_json::to_value(PlanningSummary::default()).unwrap();
        assert!(serial.get("acceptance").is_none());
        assert!(serde_json::from_value::<PlanningSummary>(serial)
            .unwrap()
            .acceptance
            .is_none());
    }
}
