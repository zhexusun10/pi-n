//! One V1 journal. The domain family, serde tag and indexed SQL name
//! are declared together so adding a variant always selects a lifecycle.
use super::*;

macro_rules! run_events {
    ($( $family:ident { $(
        $(#[$attr:meta])* $variant:ident = $name:literal $( { $($fields:tt)* } )?,
    )+ } )+) => {
        #[derive(Clone, Copy, Debug, PartialEq, Eq)]
        pub(crate) enum EventFamily { $( $family, )+ }

        #[derive(Clone, Debug, Serialize, Deserialize)]
        #[serde(tag = "type")]
        pub enum EventKind {
            $($( $(#[$attr])* #[serde(rename = $name)]
                $variant $( { $($fields)* } )?,
            )+)+
        }

        impl EventKind {
            pub(crate) fn name(&self) -> &'static str {
                match self { $($( Self::$variant { .. } => $name, )+)+ }
            }

            pub(crate) fn family(&self) -> EventFamily {
                match self { $( $( Self::$variant { .. } )|+ => EventFamily::$family, )+ }
            }
        }
    };
}

run_events! {
    Direct {
        /// Complete opening input. The host requirement is durable, its live
        /// reservation and the private payload of a prepared call never are.
        DirectOpened = "direct_opened" {
            goal: String,
            config: DirectConfig,
            #[serde(skip_serializing_if = "Option::is_none")]
            images: Option<Vec<ImageAttachment>>,
            literal_slash: bool,
            origin: DirectOrigin,
        },
    }
    Conversation {
        /// Imported Direct history, not a new agent run.
        ConversationBranched = "conversation_branched" {
            execution_id: String,
            /// Compile keeps this immutable log without a task execution or Finished event.
            #[serde(default, skip_serializing_if = "Option::is_none")]
            planner_history_bytes: Option<usize>,
            lineage: Vec<BranchPoint>,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            opening_timestamp: Option<u64>,
            base_title: String,
        },
        /// User-assigned display title for the sidebar conversation card.
        ConversationRenamed = "conversation_renamed" {
            title: String,
        },
        NodeModelOverrideUpdated = "node_model_override_updated" {
            node: String,
            settings: RoleModelConfig,
        },
        /// Conversation-scoped settings save. `nodes` receive Node Agent overrides;
        /// the full selection governs nodes this conversation creates later.
        ConversationModelsUpdated = "conversation_models_updated" {
            settings: RunModelConfig,
            nodes: Vec<String>,
        },
        /// Move Pi's active leaf before an earlier user turn. Old executions stay
        /// durable; only their prefix before the selected log cursor belongs to
        /// this branch, and retained prefixes are not runnable executions.
        ConversationEdited = "conversation_edited" {
            #[serde(default, skip_serializing_if = "std::ops::Not::not")]
            literal_slash: bool,
            nodes: Vec<String>,
            target: String,
            instruction: String,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            images: Option<Vec<ImageAttachment>>,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            writer_execution_id: Option<String>,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            session_cut: Option<NodeSessionCut>,
            /// Historical log and input claim to cut, even for an inherited turn.
            from_execution_id: String,
            from_event_sequence: i64,
            /// Exclusive execution-log cursor of the retained transcript prefix.
            #[serde(default, skip_serializing_if = "Option::is_none")]
            from_output_offset: Option<usize>,
            /// Authoritative ordered receipts for the retained transcript, including an empty cut.
            retained_steer_sequences: Vec<i64>,
            old_instruction: String,
            first_turn: bool,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            selected_version: Option<usize>,
            #[serde(default, skip_serializing_if = "std::ops::Not::not")]
            source_direct: bool,
        },
    }
    Input {
        /// One immutable batch. The first worker and the turn have distinct IDs.
        NodeInputBound = "node_input_bound" {
            node: String,
            turn_id: uuid::Uuid,
            channel: NodeChannel,
            execution_id: String,
            /// Previous dispatch whose unread input this attempt reuses. Started
            /// claims only the new queue suffix; this edge preserves the owner
            /// of the original message without claiming it a second time.
            #[serde(default, skip_serializing_if = "Option::is_none")]
            replay_of: Option<String>,
            /// Body cursor excluding the header rewritten on fork/rebind.
            /// An absent writer is explicit null. Read errors abort admission.
            #[serde(deserialize_with = "Option::deserialize")]
            session_bytes: Option<u64>,
            #[serde(default, skip_serializing_if = "std::ops::Not::not")]
            literal_slash: bool,
            instruction: String,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            images: Option<Vec<ImageAttachment>>,
        },
        /// A retry references the original payload. No second copy of the
        /// instruction or attachments and no new claim on the queue.
        NodeInputRetried = "node_input_retried" {
            node: String,
            turn_id: uuid::Uuid,
            execution_id: String,
            replay_of: String,
            #[serde(deserialize_with = "Option::deserialize")]
            session_bytes: Option<u64>,
        },
        /// The first sign that Pi may have acted. Never a consumption receipt.
        NodeInputObserved = "node_input_observed" {
            execution_id: String,
        },
        Steered = "steered" {
            identity: InputIdentity,
            #[serde(deserialize_with = "delivery_identity")]
            execution_id: String,
            node: String,
            instruction: String,
            /// Every Piⁿ admission owns an ID, even when Pi rewrites its input.
            #[serde(deserialize_with = "delivery_identity")]
            request_id: String,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            images: Option<Vec<ImageAttachment>>,
        },
        NodeSteerStatus = "node_steer_status" {
            #[serde(deserialize_with = "delivery_identity")]
            execution_id: String,
            #[serde(deserialize_with = "delivery_identity")]
            request_id: String,
            status: DeliveryStatus,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            error: Option<String>,
        },
        /// Audit references for a batch of NodeSteerStatus::Withdrawn receipts.
        /// References alone cannot change delivery state.
        SteersWithdrawn = "steers_withdrawn" {
            execution_id: String,
            message_sequences: Vec<i64>,
        },
        /// Retryable acknowledgement: removal and the returned draft commit together.
        QueueWithdrawalRecorded = "queue_withdrawal_recorded" {
            request_id: String,
            node: Option<String>,
            scope: WithdrawalScope,
            messages: Vec<RecalledMessage>,
        },
        /// An intervention queued for the next normal dispatch.
        NodeMessaged = "node_messaged" {
            #[serde(skip_serializing_if = "Option::is_none")]
            identity: Option<InputIdentity>,
            node: String,
            #[serde(default, skip_serializing_if = "std::ops::Not::not")]
            literal_slash: bool,
            instruction: String,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            images: Option<Vec<ImageAttachment>>,
            #[serde(deserialize_with = "require_queued_input")]
            queued: bool,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            request_id: Option<String>,
        },
        /// Committed with a failed attempt, independently of its diagnosis.
        /// No seal means the input needs reconciliation, not permission to edit.
        NodeInputDeferred = "node_input_deferred" {
            execution_id: String,
            writer_seal: Option<[u8; 20]>,
        },
        /// A delivered turn no longer owns pending claims. Late receipts can
        /// supersede a deferred decision before the next admission.
        NodeInputDelivered = "node_input_delivered" {
            execution_id: String,
        },
    }
    Execution {
        Paused = "paused" {
            paused: bool,
        },
        /// Dispatch halted before a node could own the error. Resume retries
        /// admission without discarding the pending turn.
        DispatchPaused = "dispatch_paused" {
            error: String,
        },
        /// No worker was started for the deferred copy. Continue re-probes both
        /// destinations instead of replaying a stale space measurement.
        WorkspaceDiskPaused = "workspace_disk_paused" {
            path: String,
            required_bytes: u64,
            available_bytes: Option<u64>,
        },
        /// Marks failed/blocked work eligible for explicit recovery as ready
        /// for a new Execution Instance. This is deliberately separate from a
        /// human invalidation: it keeps the recovery decision in the Runtime and
        /// makes restart recovery append-only and replayable.
        RecoveryQueued = "recovery_queued" {
            nodes: Vec<String>,
            #[serde(default)]
            continuation_nodes: Vec<String>,
            /// Explicitly records which failed attempts may continue.
            resume_failed: bool,
            #[serde(default, skip_serializing_if = "Vec::is_empty")]
            source_direct_nodes: Vec<String>,
        },
        StopRequested = "stop_requested",
        /// Explicit user interruption, pinned to attempts rather than a whole Run.
        ExecutionStopRequested = "execution_stop_requested" {
            execution_ids: Vec<String>,
        },
        Started = "started" {
            execution: Execution,
            /// Atomically claim exactly these queued turns for this execution.
            #[serde(default, skip_serializing_if = "Option::is_none")]
            message_sequences: Option<Vec<i64>>,
            /// This execution starts the node's conversation from zero (no session
            /// fork or resume), so prior attempts are superseded dead history.
            #[serde(default, skip_serializing_if = "std::ops::Not::not")]
            fresh_restart: bool,
        },
        Prepared = "prepared" {
            execution_id: String,
            head: String,
        },
        Output = "output" {
            execution_id: String,
            #[cfg_attr(
                feature = "acceptance",
                serde(deserialize_with = "count_log_deserialization")
            )]
            text: String,
        },
        Finished = "finished" {
            execution_id: String,
            head: String,
            #[serde(default)]
            #[cfg_attr(
                feature = "acceptance",
                serde(deserialize_with = "count_log_deserialization")
            )]
            output: String,
            #[serde(default)]
            output_bytes: usize,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            metrics: Option<ExecutionMetrics>,
        },
        Failed = "failed" {
            node: String,
            execution_id: Option<String>,
            #[serde(flatten)]
            error: ExecutionFailure,
            #[serde(default)]
            output_bytes: usize,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            metrics: Option<ExecutionMetrics>,
        },
        Blocked = "blocked" {
            node: String,
            #[serde(flatten)]
            error: ExecutionFailure,
        },
        Invalidated = "invalidated" {
            #[serde(skip_serializing_if = "Option::is_none")]
            identity: Option<InputIdentity>,
            nodes: Vec<String>,
            #[serde(default, skip_serializing_if = "std::ops::Not::not")]
            literal_slash: bool,
            target: String,
            instruction: String,
            human: bool,
            /// A replacement of the sole unclaimed follow-up. No Pi leaf moves.
            #[serde(skip_serializing_if = "Option::is_none")]
            replaces_sequence: Option<i64>,
            /// A saved Pi invocation is not a replayable prompt. Its request_id
            /// identifies the call; this identifies the only eligible writer.
            #[serde(skip_serializing_if = "Option::is_none")]
            prepared_session: Option<String>,
            /// Idempotency receipt for an accepted human follow-up, before dispatch.
            #[serde(default, skip_serializing_if = "Option::is_none")]
            request_id: Option<String>,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            images: Option<Vec<ImageAttachment>>,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            workspace: Option<FeedbackWorkspace>,
            /// Standalone post-publication turn. A DAG still uses the node's
            /// planned workspace, but never reruns its dependency descendants.
            #[serde(default)]
            source_direct: bool,
        },
        Settled = "settled",
    }
    Planner {
        /// A conversation exists before its graph has been compiled.
        PlanningStarted = "planning_started" {
            goal: String,
            config: Config,
            planning: PlanningSummary,
            plan_type: Option<String>,
        },
        PlanningFailed = "planning_failed" {
            planning: PlanningSummary,
        },
        /// A Planner steer has been accepted by Pi^n, but not necessarily by Pi.
        PlannerSteerSubmitted = "planner_steer_submitted" {
            identity: InputIdentity,
            #[serde(deserialize_with = "require_planner_metadata")]
            receipt_in_metadata: bool,
            #[serde(deserialize_with = "delivery_identity")]
            planning_id: String,
            #[serde(deserialize_with = "delivery_identity")]
            request_id: String,
            instruction: String,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            images: Option<Vec<ImageAttachment>>,
        },
        /// RPC acknowledgement and consumption are separate, append-only evidence.
        PlannerSteerStatus = "planner_steer_status" {
            #[serde(deserialize_with = "delivery_identity")]
            planning_id: String,
            #[serde(deserialize_with = "delivery_identity")]
            request_id: String,
            status: DeliveryStatus,
            /// Original byte position of the confirmed message_start in planner.jsonl.
            #[serde(default, skip_serializing_if = "Option::is_none")]
            user_turn_offset: Option<u64>,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            error: Option<String>,
        },
        /// Per-turn cwd evidence; does not replace the committed graph/planning ID.
        PlannerWorkspaceSelected = "planner_workspace_selected" {
            planning: PlanningSummary,
        },
        /// A source-published phase may append one background Planner turn.
        PlannerReviewStarted = "planner_review_started" {
            #[serde(deserialize_with = "current_review")]
            planning: PlanningSummary,
        },
        /// Display-only candidate; execution keeps using the committed graph.
        PlannerReviewProgress = "planner_review_progress" {
            graph: Graph,
        },
        /// An accepted foreground Planner graph edit before the turn commits.
        /// Display-only like a review candidate, but owned by the foreground turn:
        /// a reload replays it so the draft topology keeps growing card by card.
        PlannerPreviewProgress = "planner_preview_progress" {
            graph: Graph,
        },
        /// Live counter update for an in-flight Planner turn. History/display only:
        /// the committed summary replaces it when the turn settles, so a resumed
        /// turn's totals stay authoritative.
        PlannerTurnProgress = "planner_turn_progress" {
            planning: PlanningSummary,
        },
        PlannerReviewFinished = "planner_review_finished" {
            #[serde(deserialize_with = "current_review")]
            planning: PlanningSummary,
            approval_required: bool,
        },
        /// One-shot marker for the rework explanation. The first Planner follow-up
        /// consumes it; the explanation itself is included only when that follow-up
        /// also carries transport context. Workspace and node-status context remains
        /// dynamic.
        PlannerReworkNoteInjected = "planner_rework_note_injected",
        /// A revision Planner turn (follow-up or stopped/interrupted attempt) ended
        /// without committing a graph. History only: the durable planner.jsonl stays
        /// part of the Run conversation, but the compiled graph and phase are kept.
        PlannerTurnAborted = "planner_turn_aborted" {
            planning: PlanningSummary,
        },
        /// The Planner shares a Pi session across revisions. Preserve the old
        /// branch while replaying a replacement turn in the same Run.
        PlannerConversationEdited = "planner_conversation_edited" {
            // Return explicit false too: the replacement is sent in a second request.
            #[serde(default)]
            literal_slash: bool,
            old_instruction: String,
            instruction: String,
            first_turn: bool,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            selected_version: Option<usize>,
            /// Pi message timestamp of the abandoned user turn. The replayed
            /// transcript row carries the same value, so it identifies the turn
            /// even when its text repeats.
            #[serde(default, skip_serializing_if = "Option::is_none")]
            from_message_timestamp: Option<u64>,
            /// Chronological position of the abandoned turn among equal-text user
            /// turns of the whole session tree; a fallback when no timestamp exists.
            #[serde(default, skip_serializing_if = "Option::is_none")]
            from_occurrence: Option<usize>,
            /// A log reader must never reconstruct a cut from display text or clocks.
            planner_cut: ReservedPlannerCut,
        },
    }
    Graph {
        /// The first private Git input fixes the checkout for all of this Run's
        /// publications, including retries. A detached checkout uses its commit.
        SourceBranchBound = "source_branch_bound" {
            branch: String,
        },
        /// Native Planner writes survive a failed/cancelled revision too.
        SourceSnapshotted = "source_snapshotted" {
            head: String,
        },
        Created = "created" {
            goal: String,
            graph: Graph,
            config: Config,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            planning_id: Option<String>,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            planning: Option<PlanningSummary>,
        },
        /// Persist routing independently of graph shape.
        Routed = "routed" {
            plan_type: String,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            images: Option<Vec<ImageAttachment>>,
        },
        Approved = "approved" {
            base: String,
        },
        /// Every graph Run records its initial workspace policy.
        WorkspaceIsolationSelected = "workspace_isolation_selected" {
            isolated: bool,
        },
        /// Records a slot-capped ready group, including shared-source replenishment.
        /// This is a dispatch receipt only. Each Started event
        /// binds the actual workspace; there is no batch delivery barrier.
        ExecutionBatchStarted = "execution_batch_started" {
            nodes: Vec<String>,
            isolated: bool,
            /// Reuse an already sealed source baseline.
            resumed: bool,
        },
        SharedWorkspaceReviewRequested = "shared_workspace_review_requested" {
            execution_id: String,
        },
        /// New Runs request admission before initializing native environments.
        EnvironmentPolicyRequested = "environment_policy_requested",
        EnvironmentPolicyResolved = "environment_policy_resolved" {
            environment: Option<EnvironmentConfig>,
            reason: String,
        },
        EnvironmentInitialized = "environment_initialized" {
            result: CompositeResult,
        },
        ExecutionInputRecorded = "execution_input_recorded" {
            execution_id: String,
            input: CompositeResult,
        },
        ExecutionResultRecorded = "execution_result_recorded" {
            execution_id: String,
            result: CompositeResult,
        },
        GraphRevised = "graph_revised" {
            /// Omitted when a review or follow-up Planner turn leaves the compiled
            /// graph unchanged, avoiding repeated multi-kilobyte graph copies in
            /// `events.sqlite`.
            #[serde(default, skip_serializing_if = "Option::is_none")]
            graph: Option<Graph>,
            planning_id: String,
            planning: PlanningSummary,
            invalidated: Vec<String>,
            /// Captured source head, only for Git projects.
            #[serde(default, skip_serializing_if = "Option::is_none")]
            source_head: Option<String>,
        },
        /// A user-added node in an approved graph, without a synthetic Planner turn.
        ManualGraphRevised = "manual_graph_revised" {
            graph: Graph,
            invalidated: Vec<String>,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            source_head: Option<String>,
        },
        /// Replace an unstarted node's task without changing execution state.
        NodeTaskUpdated = "node_task_updated" {
            node: String,
            task: String,
        },
        /// A manual edit of an unapproved draft. Keep its Run and Planner history.
        DraftEdited = "draft_edited" {
            graph: Graph,
            config: Config,
            #[serde(deserialize_with = "draft_invalidations")]
            invalidated: Option<Vec<String>>,
        },
        Rejected = "rejected",
        /// Human committed a conflicted Git preparation.
        WorkspaceResolved = "workspace_resolved" {
            execution_id: String,
            head: String,
            nodes: Vec<String>,
        },
    }
    Feedback {
        FeedbackContinuationQueued = "feedback_continuation_queued" {
            node: String,
            continuation: FeedbackContinuation,
        },
        FeedbackQueued = "feedback_queued" {
            feedback: PendingFeedback,
        },
        FeedbackResolved = "feedback_resolved" {
            execution_id: String,
            disposition: String,
        },
        Feedback = "feedback" {
            from: String,
            to: String,
            accepted: bool,
        },
        /// Warning metadata only: no rework, failure, or downstream text injection.
        FeedbackExhausted = "feedback_exhausted" {
            from: String,
            to: String,
            execution_id: String,
            count: usize,
            limit: usize,
        },
    }
    Publication {
        /// Pin the readers with the publication inputs. An empty list means settlement.
        BatchHandoffRequested = "batch_handoff_requested" {
            #[serde(deserialize_with = "current_handoff_recoveries")]
            recovery_execution_ids: Vec<String>,
            consumers: Vec<String>,
        },
        ResultPublished = "result_published" {
            descriptor: ResultDescriptor,
        },
        ResultExecutionStarted = "result_execution_started" {
            input: CompositeResult,
            #[serde(default, skip_serializing_if = "Vec::is_empty")]
            args: Vec<String>,
        },
        ResultExecutionPrepared = "result_execution_prepared" {
            input: CompositeResult,
        },
        ResultExecutionFinished = "result_execution_finished" {
            descriptor: ResultDescriptor,
        },
        ResultExecutionFailed = "result_execution_failed" {
            generation: String,
            error: String,
        },
        PublicationStarted = "publication_started" {
            repository: String,
            heads: Vec<String>,
        },
        PublicationCompleted = "publication_completed" {
            head: String,
        },
        PublicationFailed = "publication_failed" {
            error: String,
        },
        MergerStarted = "merger_started" {
            execution: Execution,
        },
        /// Each validation repair is a distinct input on the same execution.
        MergerInputBound = "merger_input_bound" {
            execution_id: String,
            turn_id: uuid::Uuid,
            session_bytes: u64,
        },
        /// An opening on a new execution, committed alongside MergerStarted.
        /// The request is replayable but never enters a live Steer queue.
        MergerContinued = "merger_continued" {
            identity: InputIdentity,
            execution_id: String,
            previous_execution_id: String,
            node: String,
            request_id: String,
            instruction: String,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            images: Option<Vec<ImageAttachment>>,
        },
        MergerFinished = "merger_finished" {
            execution_id: String,
            head: String,
            #[serde(default)]
            output_bytes: usize,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            metrics: Option<ExecutionMetrics>,
        },
        MergerFailed = "merger_failed" {
            execution_id: String,
            #[serde(flatten)]
            error: ExecutionFailure,
            #[serde(default)]
            output_bytes: usize,
            #[serde(default, skip_serializing_if = "Option::is_none")]
            metrics: Option<ExecutionMetrics>,
        },
    }
}

impl EventKind {
    pub(crate) fn compile_only(&self) -> bool {
        use EventFamily::*;
        match self.family() {
            Planner | Graph | Feedback | Publication => true,
            Direct | Conversation | Input | Execution => false,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Event {
    pub sequence: i64,
    pub timestamp: u64,
    #[serde(flatten)]
    pub kind: EventKind,
}

impl Event {
    pub(crate) fn planning_summary(&self) -> Option<&PlanningSummary> {
        match &self.kind {
            EventKind::PlanningStarted { planning, .. }
            | EventKind::PlannerWorkspaceSelected { planning }
            | EventKind::PlannerTurnProgress { planning }
            | EventKind::PlannerReviewStarted { planning }
            | EventKind::PlannerReviewFinished { planning, .. }
            | EventKind::PlannerTurnAborted { planning }
            | EventKind::PlanningFailed { planning }
            | EventKind::GraphRevised { planning, .. } => Some(planning),
            EventKind::Created {
                planning: Some(planning),
                ..
            } => Some(planning),
            _ => None,
        }
    }
}

impl EventKind {
    /// The only durable transitions that can establish or change a Run's project.
    pub(crate) fn repository_binding(&self) -> Option<&str> {
        match self {
            Self::DirectOpened { config, .. } => Some(&config.repository),
            Self::Created { config, .. }
            | Self::PlanningStarted { config, .. }
            | Self::DraftEdited { config, .. } => Some(&config.repository),
            _ => None,
        }
    }

    pub(crate) fn validate_current_format(&self) -> Result<(), String> {
        match self {
            Self::DirectOpened { goal, images, literal_slash, origin, .. }
                if (*origin != DirectOrigin::Imported && !has_message_content(goal, images.as_deref()))
                    || (*literal_slash && !goal.starts_with('/')) =>
            {
                return Err("Invalid Direct opening input".into());
            }
            Self::Routed { plan_type, .. } if plan_type != "graph" => {
                return Err("Unsupported graph routing event".into());
            }
            Self::PlanningStarted { plan_type, .. } if plan_type.as_deref().is_some_and(|mode| mode != "graph") => {
                return Err("Unsupported Planner route".into());
            }
            Self::PlanningStarted { planning, .. } | Self::Created { planning: Some(planning), .. }
                if planning.plan_type.as_deref().is_some_and(|mode| mode != "graph") =>
            {
                return Err("Unsupported Planner summary route".into());
            }
            Self::Started { execution, .. } | Self::MergerStarted { execution } => {
                execution.validate_actor(matches!(self, Self::MergerStarted { .. }))?;
                require_revision(execution.revision)?;
                if !execution.output.is_empty() {
                    return Err("Executions must start without inline output".into());
                }
            }
            Self::NodeMessaged { queued: false, .. } => {
                return Err("Unsupported non-queued node message".into());
            }
            Self::Invalidated { request_id, identity, .. }
            | Self::NodeMessaged { request_id, identity, .. }
                if identity.is_some() != request_id.is_some() =>
            {
                return Err("Incomplete node input request identity".into());
            }
            Self::Invalidated { prepared_session: Some(session), request_id, human, .. }
                if !human || session.is_empty() || request_id.as_deref().is_none_or(str::is_empty) =>
            {
                return Err("Invalid prepared node input owner".into());
            }
            Self::FeedbackQueued { feedback } => {
                require_revision(feedback.target_revision)?;
            }
            Self::Finished { output, .. } if !output.is_empty() => {
                return Err("Inline execution transcripts are unsupported; append output first".into());
            }
            Self::DraftEdited { invalidated: None, .. } => {
                return Err("Unsupported draft edit: missing invalidated nodes".into());
            }
            Self::BatchHandoffRequested { recovery_execution_ids, .. } if !recovery_execution_ids.is_empty() => {
                return Err("Unsupported batch recovery handoff format".into());
            }
            _ => {}
        }
        Ok(())
    }
}

/// Entry validation is independent of the reducer. A checkpoint can cover the
/// opening event, so replay reads the journal's identity before trusting it.
#[derive(Default)]
pub(crate) struct EntryCheck {
    occupied: bool,
    pub(crate) direct: Option<DirectOrigin>,
}

impl EntryCheck {
    pub(crate) fn from_state(state: &Snapshot) -> Self {
        Self {
            occupied: !state.events.is_empty() || state.entry != RunEntry::Empty,
            direct: state.direct_origin(),
        }
    }

    pub(crate) fn after_checkpoint(state: &Snapshot, sequence: i64) -> Self {
        let mut check = Self::from_state(state);
        check.occupied |= sequence > 0;
        check
    }

    pub(crate) fn observe(&mut self, kind: &EventKind) -> Result<(), String> {
        if let EventKind::DirectOpened { origin, .. } = kind {
            if self.occupied {
                return Err("Direct opening must be the first Run event".into());
            }
            self.direct = Some(*origin);
        } else if self.direct.is_some() {
            if kind.compile_only() {
                return Err(format!("Invalid Compile event on Direct Run: {}", kind.name()));
            }
            if let EventKind::ConversationModelsUpdated { settings, .. } = kind {
                settings.validate_direct_roles()?;
            }
        }
        self.occupied = true;
        Ok(())
    }
}
