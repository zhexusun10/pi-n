//! Node transitions operate on a closed phase, delivery intent and recovery
//! choice. Only the V1 boundary encodes those choices as separate columns.
use super::{FeedbackContinuation, TurnIntent};
use serde::{Deserialize, Serialize};

wire_enum! {
    #[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case", try_from = "String")]
    pub enum NodePhase {
        #[default]
        Waiting,
        Running,
        Completed,
        Failed,
        Blocked,
        Dirty,
        Paused,
    }
}

// V1 accepts a string only. Serde's default unit enum decoder would also
// accept externally tagged objects such as {"running": null}.
impl TryFrom<String> for NodePhase {
    type Error = &'static str;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        Self::ALL
            .iter()
            .copied()
            .find(|phase| phase.as_str() == value)
            .ok_or("Unsupported node status")
    }
}

impl NodePhase {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Waiting => "waiting",
            Self::Running => "running",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Blocked => "blocked",
            Self::Dirty => "dirty",
            Self::Paused => "paused",
        }
    }

    pub(crate) fn ready(self) -> bool {
        matches!(self, Self::Waiting | Self::Dirty)
    }

    pub(crate) fn pending(self) -> bool {
        self.ready() || self == Self::Blocked
    }

    pub(crate) fn failed_or_blocked(self) -> bool {
        matches!(self, Self::Failed | Self::Blocked)
    }
}

impl std::fmt::Display for NodePhase {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

#[cfg(test)]
impl PartialEq<&str> for NodePhase {
    fn eq(&self, other: &&str) -> bool {
        self.as_str() == *other
    }
}

#[cfg(test)]
impl From<&str> for NodePhase {
    fn from(value: &str) -> Self {
        Self::try_from(value.to_owned()).expect("valid fixture node phase")
    }
}

/// Claiming an edit consumes the cut, while a feedback fork keeps its
/// original anchor until the recheck succeeds or another input replaces it.
#[derive(Clone, Debug, Default)]
pub(crate) enum RecoveryState {
    #[default]
    Task,
    Followup,
    Continue(InstructionSource),
    Edit {
        writer: String,
    },
    Feedback {
        notice: FeedbackContinuation,
        session: SessionMode,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum InstructionSource {
    Task,
    Conversation,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SessionMode {
    Prompt,
    Continue,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum FeedbackAnchor {
    #[default]
    None,
    Completed,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(try_from = "TurnRecord")]
pub struct NodeTurn {
    intent: TurnIntent,
    recovery: RecoveryState,
    // Invalidation and the corresponding recheck are separate events.
    // Retain the previous result across any checkpoint between them.
    anchor: FeedbackAnchor,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TurnRecord {
    #[serde(default)]
    human_instruction: bool,
    #[serde(default)]
    continuation: bool,
    #[serde(default)]
    source_direct_recovery: bool,
    edit_execution_id: Option<String>,
    #[serde(default)]
    feedback_was_completed: bool,
    feedback_continuation: Option<FeedbackContinuation>,
}

impl TryFrom<TurnRecord> for NodeTurn {
    type Error = &'static str;

    fn try_from(record: TurnRecord) -> Result<Self, Self::Error> {
        use RecoveryState::*;
        let recovery = match (record.edit_execution_id, record.feedback_continuation) {
            (Some(writer), None)
                if record.human_instruction
                    && !record.continuation
                    && !record.feedback_was_completed =>
            {
                Edit { writer }
            }
            (Some(_), _) => return Err("Conflicting pending edit and recovery directives"),
            (None, Some(notice)) => {
                if !record.human_instruction || (record.continuation && !notice.dispatched) {
                    return Err("Conflicting feedback continuation and recovery directives");
                }
                Feedback {
                    notice,
                    session: if record.continuation {
                        SessionMode::Continue
                    } else {
                        SessionMode::Prompt
                    },
                }
            }
            (None, None) if record.continuation => Continue(if record.human_instruction {
                InstructionSource::Conversation
            } else {
                InstructionSource::Task
            }),
            (None, None) if record.human_instruction => Followup,
            (None, None) => Task,
        };
        Ok(Self {
            intent: TurnIntent::from_standalone(record.source_direct_recovery),
            recovery,
            anchor: if record.feedback_was_completed {
                FeedbackAnchor::Completed
            } else {
                FeedbackAnchor::None
            },
        })
    }
}

impl Serialize for NodeTurn {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let mut map = serializer.serialize_map(None)?;
        if let Some(writer) = self.edit_execution_id() {
            map.serialize_entry("editExecutionId", writer)?;
        }
        map.serialize_entry("humanInstruction", &self.human_instruction())?;
        map.serialize_entry("continuation", &self.continuation())?;
        if self.intent == TurnIntent::Standalone {
            map.serialize_entry("sourceDirectRecovery", &true)?;
        }
        if self.anchor == FeedbackAnchor::Completed {
            map.serialize_entry("feedbackWasCompleted", &true)?;
        }
        if let Some(notice) = self.feedback_continuation() {
            map.serialize_entry("feedbackContinuation", notice)?;
        }
        map.end()
    }
}

impl NodeTurn {
    pub(crate) fn fresh_task(&self) -> bool {
        matches!(self.recovery, RecoveryState::Task)
    }

    /// History cuts and feedback rechecks own the input until dispatched.
    pub(crate) fn reserved_input(&self) -> bool {
        matches!(
            self.recovery,
            RecoveryState::Edit { .. } | RecoveryState::Feedback { .. }
        )
    }

    /// Replacing history or dispatching a new recheck cannot inherit an
    /// earlier failed preparation, even if its old workspace still exists.
    pub(crate) fn replaces_history(&self) -> bool {
        match &self.recovery {
            RecoveryState::Edit { .. } => true,
            RecoveryState::Feedback { notice, .. } => !notice.dispatched,
            _ => false,
        }
    }

    /// A retry always needs its own writer. A sealed repair already has
    /// the files for a fresh turn and can leave the failed writer alone.
    pub(crate) fn requires_writer(&self, sealed_feedback: bool) -> bool {
        match &self.recovery {
            RecoveryState::Task => false,
            RecoveryState::Continue(_) | RecoveryState::Edit { .. } => true,
            RecoveryState::Feedback { session, .. } => {
                *session == SessionMode::Continue || !sealed_feedback
            }
            RecoveryState::Followup => !sealed_feedback,
        }
    }

    pub(crate) fn recovery(&self) -> &RecoveryState {
        &self.recovery
    }

    pub(crate) fn intent(&self) -> TurnIntent {
        self.intent
    }

    pub(crate) fn standalone(&self) -> bool {
        self.intent == TurnIntent::Standalone
    }

    pub(crate) fn edit_execution_id(&self) -> Option<&str> {
        match &self.recovery {
            RecoveryState::Edit { writer } => Some(writer),
            _ => None,
        }
    }

    pub(crate) fn feedback_continuation(&self) -> Option<&FeedbackContinuation> {
        match &self.recovery {
            RecoveryState::Feedback { notice, .. } => Some(notice),
            _ => None,
        }
    }

    pub(crate) fn human_instruction(&self) -> bool {
        !matches!(
            self.recovery,
            RecoveryState::Task | RecoveryState::Continue(InstructionSource::Task)
        )
    }

    pub(crate) fn continuation(&self) -> bool {
        matches!(
            self.recovery,
            RecoveryState::Continue(_)
                | RecoveryState::Feedback {
                    session: SessionMode::Continue,
                    ..
                }
        )
    }

    pub(super) fn has_completed_anchor(&self) -> bool {
        self.anchor == FeedbackAnchor::Completed
    }

    pub(super) fn set_completed_anchor(&mut self, completed: bool) {
        self.anchor = if completed {
            FeedbackAnchor::Completed
        } else {
            FeedbackAnchor::None
        };
    }

    pub(super) fn followup(&mut self) {
        match &mut self.recovery {
            // Queued text can accompany a retained repair or a retry. The
            // existing writer still owns its notice and session choice.
            RecoveryState::Feedback { .. } => {}
            RecoveryState::Continue(source) => *source = InstructionSource::Conversation,
            _ => self.recovery = RecoveryState::Followup,
        }
    }

    pub(crate) fn edit(&mut self, writer: String, intent: TurnIntent) {
        *self = Self {
            recovery: RecoveryState::Edit { writer },
            intent,
            ..Default::default()
        };
    }

    pub(super) fn feedback(&mut self, notice: FeedbackContinuation) {
        self.intent = TurnIntent::Scheduled;
        self.recovery = RecoveryState::Feedback {
            notice,
            session: SessionMode::Prompt,
        };
    }

    pub(super) fn clear_feedback(&mut self) {
        if let RecoveryState::Feedback { session, .. } = self.recovery {
            self.recovery = if session == SessionMode::Continue {
                RecoveryState::Continue(InstructionSource::Conversation)
            } else {
                RecoveryState::Followup
            };
        }
    }

    pub(crate) fn retry(&mut self, intent: TurnIntent, mode: SessionMode) {
        if let RecoveryState::Edit { .. } = self.recovery {
            return;
        }
        self.intent = intent;
        if let RecoveryState::Feedback { notice, session } = &mut self.recovery {
            // Until first dispatch the notice owns the next input.
            if notice.dispatched {
                *session = mode;
            }
            return;
        }
        self.recovery = match (mode, self.human_instruction()) {
            (SessionMode::Continue, true) => {
                RecoveryState::Continue(InstructionSource::Conversation)
            }
            (SessionMode::Continue, false) => RecoveryState::Continue(InstructionSource::Task),
            (SessionMode::Prompt, true) => RecoveryState::Followup,
            (SessionMode::Prompt, false) => RecoveryState::Task,
        };
    }

    pub(crate) fn set_intent(&mut self, intent: TurnIntent) {
        self.intent = intent;
    }

    pub(super) fn claim(&mut self) -> TurnIntent {
        use RecoveryState::*;
        self.anchor = FeedbackAnchor::None;
        match &mut self.recovery {
            Feedback { notice, session } => {
                notice.dispatched = true;
                *session = SessionMode::Prompt;
            }
            Continue(InstructionSource::Task) => self.recovery = Task,
            Continue(InstructionSource::Conversation) | Edit { .. } => self.recovery = Followup,
            Task | Followup => {}
        }
        std::mem::take(&mut self.intent)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::NodeState;
    use serde_json::{json, Value};

    fn round_trip(node: &NodeState) -> NodeState {
        let value = serde_json::to_value(node).unwrap();
        assert!(value.get("turn").is_none());
        assert!(value.get("recovery").is_none());
        let restored: NodeState = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(serde_json::to_value(&restored).unwrap(), value);
        restored
    }

    fn feedback() -> FeedbackContinuation {
        FeedbackContinuation {
            anchor_execution_id: "prior".into(),
            target: "review".into(),
            sender: true,
            instruction: Some("check".into()),
            dispatched: false,
        }
    }

    #[test]
    fn node_phase_and_recovery_reject_invalid_v1_records() {
        let base = serde_json::to_value(NodeState::default()).unwrap();
        assert_eq!(base["status"], "waiting");
        assert_eq!(base["humanInstruction"], false);
        assert_eq!(base["continuation"], false);
        for invalid in [
            json!({"status":"done"}),
            json!({"status":"ready"}),
            json!({"status":{"waiting":null}}),
            json!({"status":["waiting"]}),
            json!({"unexpected":false}),
            json!({"turn":{}}),
            json!({"humanInstruction":0}),
            json!({"editExecutionId":"cut", "humanInstruction":false}),
            json!({"editExecutionId":"cut", "humanInstruction":true, "continuation":true}),
            json!({"editExecutionId":"cut", "humanInstruction":true, "feedbackWasCompleted":true}),
            json!({"editExecutionId":"cut", "humanInstruction":true, "feedbackContinuation":feedback()}),
            json!({"feedbackContinuation":feedback(), "humanInstruction":false}),
            json!({"feedbackContinuation":feedback(), "humanInstruction":true, "continuation":true}),
        ] {
            let mut candidate = base.clone();
            candidate
                .as_object_mut()
                .unwrap()
                .extend(invalid.as_object().unwrap().clone());
            assert!(
                serde_json::from_value::<NodeState>(candidate).is_err(),
                "{invalid}"
            );
        }
        for &phase in NodePhase::ALL {
            assert_eq!(
                serde_json::to_value(phase).unwrap(),
                Value::String(phase.as_str().into())
            );
            assert_eq!(
                round_trip(&NodeState {
                    status: phase,
                    ..Default::default()
                })
                .status,
                phase
            );
        }
    }

    #[test]
    fn pending_edit_is_exclusive_and_claim_retains_its_turn_scope() {
        let mut node = NodeState {
            status: NodePhase::Dirty,
            ..Default::default()
        };
        node.turn.edit("writer".into(), TurnIntent::Standalone);
        node.turn
            .retry(TurnIntent::Scheduled, SessionMode::Continue);
        let mut node = round_trip(&node);
        assert_eq!(node.turn.edit_execution_id(), Some("writer"));
        assert!(!node.turn.continuation());
        assert!(node.turn.human_instruction());
        assert_eq!(node.claim_turn(None, true), TurnIntent::Standalone);
        assert!(matches!(node.turn.recovery(), RecoveryState::Followup));
        assert_eq!(node.pending_intent(), TurnIntent::Scheduled);
        node.turn
            .retry(TurnIntent::Standalone, SessionMode::Continue);
        let node = round_trip(&node);
        assert!(node.turn.continuation() && node.turn.human_instruction());
        assert_eq!(node.pending_intent(), TurnIntent::Standalone);
    }

    #[test]
    fn feedback_anchor_survives_checkpoint_until_claim_then_retry_keeps_the_notice() {
        let mut node = NodeState {
            status: NodePhase::Dirty,
            ..Default::default()
        };
        node.turn.set_completed_anchor(true);
        let mut node = round_trip(&node);
        node.turn.feedback(feedback());
        node.turn
            .retry(TurnIntent::Scheduled, SessionMode::Continue);
        assert!(!node.turn.continuation());
        let mut node = round_trip(&node);
        assert!(node.turn.has_completed_anchor());
        assert_eq!(node.claim_turn(None, true), TurnIntent::Scheduled);
        assert!(!node.turn.has_completed_anchor());
        node.turn
            .retry(TurnIntent::Scheduled, SessionMode::Continue);
        let node = round_trip(&node);
        assert!(node.turn.continuation());
        let notice = node.turn.feedback_continuation().unwrap();
        assert_eq!(notice.anchor_execution_id, "prior");
        assert!(notice.dispatched);
    }
}
