//! Run phase and scheduling authority move together. The four fields on
//! the wire are a read-only view. Only a transition can produce a new view.
use super::{RunActivityFacts, Snapshot};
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

/// A Stop is a separate request: it can precede Direct approval and arrive
/// during a non-interruptible publication. Neither interval is a paused Run.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunView {
    pub approved: bool,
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
        self.plan_type.as_deref() == Some("graph") && self.scheduling_in_progress()
    }

    pub(crate) fn topology_active(&self, facts: RunActivityFacts) -> bool {
        self.phase.owns_publication() || self.graph_scheduling() || facts.has_active_executions()
            || (self.approved && self.nodes.values().any(|n| n.status == "dirty"))
    }

    pub(crate) fn turn_live(&self, facts: RunActivityFacts) -> bool {
        if facts.planner_running || facts.has_active_executions() || facts.publishing
            || matches!(self.phase, RunPhase::Planning | RunPhase::LaunchingResult)
        {
            return true;
        }
        if self.plan_type.as_deref() == Some("serial") && self.phase == RunPhase::Running {
            return self.nodes.is_empty() || self.nodes.values().any(|n|
                matches!(n.status.as_str(), "running" | "dirty" | "waiting"));
        }
        self.scheduling_in_progress()
    }
}

// Checkpoints may come from an older writer. A syntactically valid phase
// with contradictory authority must be discarded and rebuilt from events.
impl<'de> Deserialize<'de> for RunState {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        use RunPhase::*;
        let view = RunView::deserialize(deserializer)?;
        let valid = match view.phase {
            Paused | PublicationFailed => view.paused,
            AwaitingApproval | Rejected | PlanningFailed => !view.approved && !view.paused,
            // A failed native result is a hold, a failed node need not be.
            NeedsAttention | Draft | Failed => true,
            Empty => !view.approved && !view.paused,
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
            approved,
            ..Default::default()
        })
    }
}

/// Explicit authority changes are separate from worker progress. A late
/// worker can never approve a draft, resume a hold or retire a handoff.
pub(super) enum Transition {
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
    Approve {
        direct: bool,
    },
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
        let (phase, approved) = match transition {
            Plan => (P::Planning, false),
            PlanFailed => (P::PlanningFailed, false),
            Review => (P::Planning, current.approved),
            Reviewed {
                approval_required: true,
                ..
            } => (P::AwaitingApproval, false),
            Reviewed { .. } if stopped || current.paused => (P::Paused, current.approved),
            Reviewed { complete, .. } => (
                if complete { P::Completed } else { P::Running },
                current.approved,
            ),
            Draft { empty } => (
                if empty {
                    P::Completed
                } else {
                    P::AwaitingApproval
                },
                false,
            ),
            // An early Stop must survive Direct's automatic approval.
            Approve { direct: true } if stopped => (P::Paused, true),
            Approve { .. } => {
                stopped = false;
                (P::Running, true)
            }
            Reject => (P::Rejected, false),
            Stop | ClearStop => {
                self.0.stop_requested = matches!(transition, Stop);
                return;
            }
            Pause => (P::Paused, current.approved),
            Resume => {
                stopped = false;
                (P::Running, current.approved)
            }
            Schedule { .. } | Recover { .. } | Settle { .. }
                if current.phase.owns_publication() || current.phase == P::LaunchingResult =>
            {
                return
            }
            Recover { .. } if !matches!(current.phase, P::NeedsAttention | P::Failed) => return,
            Schedule { .. } | Recover { .. } | Settle { .. } if current.paused || stopped => {
                (P::Paused, current.approved)
            }
            Schedule { standalone } | Recover { standalone } => {
                (scheduled(standalone), current.approved)
            }
            Publish => (P::Publishing, current.approved),
            Merge => (P::Merging, current.approved),
            Published { handoff: true } if stopped => (P::Paused, current.approved),
            Published { handoff: true } => (P::Running, current.approved),
            Published { handoff: false } => (P::Completed, current.approved),
            PublicationFailed => (P::PublicationFailed, current.approved),
            LaunchResult => (P::LaunchingResult, current.approved),
            ResultFailed => (P::NeedsAttention, current.approved),
            ResultFinished if stopped => (P::Paused, current.approved),
            ResultFinished => (P::Running, current.approved),
            Settle { complete } => (
                if complete {
                    P::Completed
                } else {
                    P::NeedsAttention
                },
                current.approved,
            ),
        };
        self.0 = RunView {
            phase,
            approved,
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
            state.approved = matches!(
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
            state.paused = matches!(phase, Paused | PublicationFailed);
            state.stop_requested = phase == Paused;
            let mut wire = serde_json::to_value(&state).unwrap();
            assert_eq!(wire["phase"], phase.as_str());
            assert_eq!(wire["paused"], state.paused);
            assert_eq!(wire["approved"], state.approved);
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
    fn approval_and_worker_progress_cannot_override_the_wrong_scheduling_owner() {
        use Transition::*;
        for direct in [true, false] {
            let mut state = Snapshot::default();
            state.lifecycle.advance(Plan);
            state.lifecycle.advance(Stop);
            state.lifecycle.advance(Draft { empty: false });
            state.lifecycle.advance(Approve { direct });
            assert!(state.approved);
            assert_eq!(state.paused, direct);
            assert_eq!(state.stop_requested, direct);
            assert_eq!(
                state.phase,
                if direct {
                    RunPhase::Paused
                } else {
                    RunPhase::Running
                }
            );
        }
        for transition in [Pause, Publish, Merge, PublicationFailed, LaunchResult] {
            let mut state = Snapshot::default();
            state.lifecycle.advance(Approve { direct: false });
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
