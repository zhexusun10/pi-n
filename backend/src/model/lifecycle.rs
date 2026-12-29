//! Run phase and admission move together. A transition is the only writer.
use super::{DirectOrigin, RunActivityFacts, RunEntry, Snapshot};
use serde::{Deserialize, Serialize};
use std::ops::Deref;

// The same vocabulary drives durable events, the client union and validation.
macro_rules! phases {
    ($first:ident => $empty:literal, $($phase:ident => $wire:literal),+ $(,)?) => {
        #[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
        pub enum RunPhase {
            #[default]
            #[serde(rename = $empty)]
            $first,
            $(#[serde(rename = $wire)] $phase,)+
        }

        impl RunPhase {
            pub const ALL: &'static [Self] = &[Self::$first, $(Self::$phase,)+];

            pub const fn as_str(self) -> &'static str {
                match self {
                    Self::$first => $empty,
                    $(Self::$phase => $wire,)+
                }
            }
        }
    }
}

phases! {
    Empty => "",
    Planning => "planning",
    PlanningFailed => "planning_failed",
    AwaitingApproval => "awaiting_approval",
    Rejected => "rejected",
    Running => "running",
    Followup => "followup",
    Paused => "paused",
    Publishing => "publishing",
    Merging => "merging",
    PublicationFailed => "publication_failed",
    LaunchingResult => "launching_result",
    NeedsAttention => "needs_attention",
    Completed => "completed",
    // Read-only historical checkpoint values.
    Draft => "draft",
    Failed => "failed",
}

impl RunPhase {
    pub(crate) fn publishing(self) -> bool {
        matches!(self, Self::Publishing | Self::Merging)
    }

    pub(crate) fn owns_publication(self) -> bool {
        self.publishing() || self == Self::PublicationFailed
    }
}

#[cfg(test)]
impl Deref for RunPhase {
    type Target = str;
    fn deref(&self) -> &str {
        self.as_str()
    }
}

impl std::fmt::Display for RunPhase {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

#[cfg(test)]
impl PartialEq<&str> for RunPhase {
    fn eq(&self, other: &&str) -> bool {
        self.as_str() == *other
    }
}

#[cfg(test)]
impl PartialEq<RunPhase> for String {
    fn eq(&self, other: &RunPhase) -> bool {
        self == other.as_str()
    }
}

/// A Stop can arrive during a non-interruptible publication. Recording
/// the intent and pausing the scheduler are separate transitions.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunView {
    pub entry: RunEntry,
    pub paused: bool,
    #[serde(default)]
    pub stop_requested: bool,
    pub phase: RunPhase,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct RunState(RunView);

impl Snapshot {
    /// Topology protection and polling are different decisions. A paused
    /// dirty node protects the graph without keeping a poller awake. Direct
    /// can drain its sole writer one commit before the scheduler settles.
    pub(crate) fn graph_scheduling(&self) -> bool {
        self.plan_type() == Some("graph") && self.scheduling_in_progress()
    }

    pub(crate) fn topology_active(&self, facts: RunActivityFacts) -> bool {
        self.phase.owns_publication() || self.graph_scheduling() || facts.has_active_executions()
            || (self.execution_admitted() && self.nodes.values().any(|n| n.status == crate::model::NodePhase::Dirty))
    }

    pub(crate) fn turn_live(&self, facts: RunActivityFacts) -> bool {
        if facts.planner_running || facts.has_active_executions() || facts.publishing
            || matches!(self.phase, RunPhase::Planning | RunPhase::LaunchingResult)
        {
            return true;
        }
        if self.is_direct() && matches!(self.phase, RunPhase::Running | RunPhase::Followup) {
            return self.nodes.is_empty() || self.nodes.values().any(|n|
                matches!(n.status, crate::model::NodePhase::Running | crate::model::NodePhase::Dirty | crate::model::NodePhase::Waiting));
        }
        self.scheduling_in_progress()
    }
}

impl<'de> Deserialize<'de> for RunState {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        use RunPhase::*;
        let view = RunView::deserialize(deserializer)?;
        // Checkpoints never grant a phase that the entry cannot own.
        let valid_entry = match view.entry {
            RunEntry::Empty => view.phase == Empty && !view.stop_requested,
            RunEntry::Direct { .. } => {
                matches!(view.phase, Running | Followup | Paused | NeedsAttention | Completed)
            }
            RunEntry::Compile { approved } => match view.phase {
                Empty => false,
                Running | Followup | Publishing | Merging | PublicationFailed | LaunchingResult => approved,
                AwaitingApproval | Rejected | PlanningFailed => !approved,
                // A background review keeps the committed graph's approval.
                // A newly created, empty graph can already be complete.
                _ => true,
            },
        };
        let valid = valid_entry && match view.phase {
            Paused | PublicationFailed => view.paused,
            AwaitingApproval | Rejected | PlanningFailed => !view.paused,
            // A failed native result is a hold, a failed node need not be.
            NeedsAttention | Draft | Failed => true,
            Empty => !view.paused,
            Planning | Running | Followup | Publishing | Merging | LaunchingResult | Completed => {
                !view.paused
            }
        };
        if !valid {
            return Err(serde::de::Error::custom(format!(
                "Inconsistent Run authority for phase '{}'",
                view.phase
            )));
        }
        Ok(Self(view))
    }
}

impl Deref for Snapshot {
    type Target = RunView;
    fn deref(&self) -> &RunView {
        &self.lifecycle.0
    }
}

// There is no mutable view or string constructor in production.
#[cfg(test)]
impl std::ops::DerefMut for Snapshot {
    fn deref_mut(&mut self) -> &mut RunView {
        &mut self.lifecycle.0
    }
}

#[cfg(test)]
impl From<&str> for RunPhase {
    fn from(phase: &str) -> Self {
        serde_json::from_value(serde_json::json!(phase)).expect("unknown fixture Run phase")
    }
}

#[cfg(test)]
impl RunState {
    pub(crate) fn fixture(phase: &str, approved: bool) -> Self {
        Self(RunView {
            phase: phase.into(),
            entry: RunEntry::Compile { approved },
            ..Default::default()
        })
    }

    pub(crate) fn direct_fixture(phase: &str) -> Self {
        Self(RunView {
            phase: phase.into(),
            entry: RunEntry::Direct { origin: DirectOrigin::Standalone },
            paused: phase == "paused",
            ..Default::default()
        })
    }
}

/// Explicit authority changes are separate from worker progress. A late
/// worker can never approve a draft, resume a hold or retire a handoff.
pub(super) enum Transition {
    OpenDirect(DirectOrigin),
    Plan,
    PlanFailed,
    Review,
    Reviewed {
        approval_required: bool,
        complete: bool,
    },
    Draft {
        empty: bool,
    },
    Approve,
    Reject,
    Stop,
    ClearStop,
    Pause,
    Resume,
    Schedule {
        standalone: bool,
    },
    Recover {
        standalone: bool,
    },
    Publish,
    Merge,
    Published {
        handoff: bool,
    },
    PublicationFailed,
    LaunchResult,
    ResultFailed,
    ResultFinished,
    Settle {
        complete: bool,
    },
}

impl RunState {
    pub(super) fn advance(&mut self, transition: Transition) {
        use RunPhase as P;
        use Transition::*;
        let current = self.0;
        let mut stopped = current.stop_requested;
        let scheduled = |standalone| if standalone { P::Followup } else { P::Running };
        let draft = RunEntry::Compile { approved: false };
        let mut entry = current.entry;
        let phase = match transition {
            OpenDirect(origin) if entry == RunEntry::Empty => {
                entry = RunEntry::Direct { origin };
                P::Running
            }
            OpenDirect(_) => return,
            Plan | PlanFailed | Review | Reviewed { .. } | Draft { .. } | Approve | Reject
                if current.is_direct() => return,
            Plan => {
                entry = draft;
                P::Planning
            }
            PlanFailed => {
                entry = draft;
                P::PlanningFailed
            }
            Review => P::Planning,
            Reviewed { approval_required: true, .. } => {
                entry = draft;
                P::AwaitingApproval
            }
            Reviewed { .. } if stopped || current.paused => P::Paused,
            Reviewed { complete, .. } => if complete { P::Completed } else { P::Running },
            Draft { empty } => {
                entry = draft;
                if empty { P::Completed } else { P::AwaitingApproval }
            }
            Approve | Reject if entry != draft || current.phase != P::AwaitingApproval => return,
            Approve => {
                stopped = false;
                entry = RunEntry::Compile { approved: true };
                P::Running
            }
            Reject => P::Rejected,
            Stop | ClearStop => {
                self.0.stop_requested = matches!(transition, Stop);
                return;
            }
            Pause => P::Paused,
            Resume => {
                stopped = false;
                P::Running
            }
            Schedule { .. } | Recover { .. } | Settle { .. }
                if current.phase.owns_publication() || current.phase == P::LaunchingResult =>
            {
                return
            }
            Recover { .. } if !matches!(current.phase, P::NeedsAttention | P::Failed) => return,
            Schedule { .. } | Recover { .. } | Settle { .. } if current.paused || stopped => P::Paused,
            Schedule { standalone } | Recover { standalone } => scheduled(standalone),
            Publish => P::Publishing,
            Merge => P::Merging,
            Published { handoff: true } if stopped => P::Paused,
            Published { handoff: true } => P::Running,
            Published { handoff: false } => P::Completed,
            PublicationFailed => P::PublicationFailed,
            LaunchResult => P::LaunchingResult,
            ResultFailed => P::NeedsAttention,
            ResultFinished if stopped => P::Paused,
            ResultFinished => P::Running,
            Settle { complete } => if complete { P::Completed } else { P::NeedsAttention },
        };
        self.0 = RunView {
            phase,
            entry,
            stop_requested: stopped,
            paused: matches!(phase, P::Paused | P::PublicationFailed)
                || matches!(transition, ResultFailed),
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn phase_round_trip_keeps_the_flat_fields_and_rejects_unknown_values() {
        use RunPhase::*;
        for &phase in RunPhase::ALL {
            let mut state = Snapshot::default();
            state.phase = phase;
            let approved = matches!(
                phase,
                Running
                    | Followup
                    | Paused
                    | Publishing
                    | Merging
                    | PublicationFailed
                    | LaunchingResult
                    | NeedsAttention
                    | Completed
            );
            if phase != Empty {
                state.entry = RunEntry::Compile { approved };
            }
            state.paused = matches!(phase, Paused | PublicationFailed);
            state.stop_requested = phase == Paused;
            let mut wire = serde_json::to_value(&state).unwrap();
            assert_eq!(wire["phase"], phase.as_str());
            assert_eq!(wire["paused"], state.paused);
            assert_eq!(wire["entry"], json!(state.entry));
            assert_eq!(state.approved(), approved);
            assert!(wire.get("approved").is_none());
            assert_eq!(wire["stopRequested"], state.stop_requested);
            assert!(wire.get("lifecycle").is_none());
            let round_trip: Snapshot = serde_json::from_value(wire.clone()).unwrap();
            assert_eq!(round_trip.lifecycle, state.lifecycle);
            wire["phase"] = json!("unrecognized_phase");
            let error = serde_json::from_value::<Snapshot>(wire).unwrap_err();
            assert!(error.to_string().contains("unrecognized_phase"));
        }
    }

    #[test]
    fn direct_checkpoints_cannot_gain_planning_authority() {
        let state = RunState::direct_fixture("running");
        let mut wire = json!(state);
        assert_eq!(serde_json::from_value::<RunState>(wire.clone()).unwrap(), state);
        for phase in ["planning", "planning_failed", "awaiting_approval", "rejected", "publishing"] {
            wire["phase"] = json!(phase);
            assert!(serde_json::from_value::<RunState>(wire.clone()).is_err());
        }
        assert!(serde_json::from_value::<RunState>(json!(RunState::fixture("running", false))).is_err());
    }

    #[test]
    fn approval_and_worker_progress_cannot_override_the_wrong_scheduling_owner() {
        use Transition::*;
        let mut direct = Snapshot::default();
        assert!(!direct.execution_admitted());
        direct.lifecycle.advance(Approve);
        assert!(!direct.execution_admitted());
        direct.lifecycle.advance(OpenDirect(DirectOrigin::HomePrompt));
        assert!(direct.execution_admitted());
        direct.lifecycle.advance(Stop);
        direct.lifecycle.advance(Pause);
        for invalid in [Plan, PlanFailed, Review, Approve, Reject, Draft { empty: false },
            OpenDirect(DirectOrigin::Standalone)] {
            direct.lifecycle.advance(invalid);
            assert!(direct.execution_admitted() && !direct.approved());
            assert_eq!(direct.direct_origin(), Some(DirectOrigin::HomePrompt));
            assert!(direct.paused && direct.stop_requested);
            assert_eq!(direct.phase, RunPhase::Paused);
        }

        for transition in [Pause, Publish, Merge, PublicationFailed, LaunchResult] {
            let mut state = Snapshot::default();
            state.lifecycle.advance(Plan);
            state.lifecycle.advance(Stop);
            state.lifecycle.advance(Draft { empty: false });
            state.lifecycle.advance(OpenDirect(DirectOrigin::Standalone));
            assert!(!state.execution_admitted());
            state.lifecycle.advance(Approve);
            assert!(state.approved() && state.execution_admitted());
            assert!(!state.paused && !state.stop_requested);
            assert_eq!(state.phase, RunPhase::Running);
            state.lifecycle.advance(transition);
            let owner = state.lifecycle;
            for progress in [
                Schedule { standalone: true },
                Recover { standalone: false },
                Settle { complete: true },
            ] {
                state.lifecycle.advance(progress);
                assert_eq!(state.lifecycle, owner);
            }
        }
    }
}
