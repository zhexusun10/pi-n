//! One effective contract per callable command/operation. Dispatch, journal
//! compaction, the offline inventory and browser bindings share this resolver.
use super::*;
use crate::api_contract::OperationProjection;

/// Successful business value, independent of encoding and cache invalidation.
/// RequiresOperation is a policy fallback, not an additional successful call.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub(in crate::server) enum Shape {
    RadiusSettings,
    A2aSettings,
    AcpSettings,
    Attachment,
    AttachmentDeletion,
    Bootstrap,
    CancellationRequested,
    CommandCatalog,
    WorkbenchSessionRef,
    CommandEvents,
    CompiledPlan,
    ManualNodePreview,
    ComposerCommandResult,
    ConversationCatalog,
    ConversationRevisions,
    ConversationSearch,
    DeletedRunIds,
    EmptySnapshot,
    EnvironmentCapabilities,
    EpochHeaderNull,
    ExtensionCatalog,
    ExtensionJobEvents,
    ExtensionJobStatus,
    PendingCommandOpening,
    HomeDisplay,
    SessionDisplay,
    EditorResult,
    ExtensionResponseAccepted,
    FastMode,
    FileChanges,
    FileDiff,
    FileList,
    FilePreview,
    FolderPage,
    ForkSnapshot,
    HistorySnapshotOrPreviewOrSession,
    HookArtifacts,
    HookDeletion,
    HookDraft,
    HookList,
    HookPause,
    HookRuns,
    HostPreflight,
    ImageBytes,
    LaunchOutput,
    LocalChanges,
    LoginState,
    LogoutResult,
    McpCatalog,
    MergerPrompt,
    ModelVisibility,
    Null,
    OpenedPath,
    OperationStatus,
    OptionalBranchStatus,
    OptionalWorkspaceDirectory,
    PendingCleanups,
    PendingOrStoppedQueue,
    PickResult,
    PlannerStream,
    PlanningSummaries,
    PlanningSummary,
    ProviderCatalog,
    ProviderUsage,
    RepositoryStatus,
    RequiresOperation,
    ResidentProcessStatus,
    ResidentReleaseResult,
    ResultDescriptor,
    SentQueue,
    SettingsResult,
    SkillList,
    Snapshot,
    SnapshotOrVersioned,
    SnapshotPoll,
    StorageUsage,
    T3SetupResult,
    TerminalPage,
    TerminalSession,
    TerminalStream,
    TuiStream,
    ExecutionOutputPage,
    PlanningOutputPage,
    WebSearchSettings,
    Withdrawal,
    WithdrawalRecovery,
}

/// How a workbench reply can publish a Run. This is independent of whether
/// the transport retains a complete response or a compact receipt.
#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
pub(in crate::server) enum View {
    None, Bootstrap, Settings, Home, Run, Created, Draft, Fork, Queue,
    StoppedQueue, History, Navigation, Poll, Planning, PlannerStream,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::server) struct Contract {
    pub policy: RequestPolicy,
    pub input: Input,
    pub result: Shape,
    pub handler: &'static str,
    pub view: View,
    pub compact_projection: Option<OperationProjection>,
    pub retry: &'static str,
}

impl Registration<'_> {
    pub(super) fn contract(&self) -> Contract {
        let policy = self.policy.unwrap_or(self.command.default);
        let handler = match self.command.handler {
            Handler::Json(..) => "Json",
            Handler::Image(_) => "Image",
            Handler::PlanStream => "PlanStream",
            Handler::TerminalStream => "TerminalStream",
            Handler::TuiStream => "TuiStream",
        };
        let view = match self.result {
            Shape::Snapshot => match self.command.route {
                RunOrNew => View::Draft,
                NewRun | DirectOpening => View::Created,
                ExplicitRun => View::Run,
                Primary => View::Planning,
                _ => unreachable!("snapshot requires an explicit ownership rule"),
            },
            Shape::ForkSnapshot => View::Fork,
            Shape::EmptySnapshot => View::Home,
            Shape::SettingsResult => View::Settings,
            Shape::Bootstrap => View::Bootstrap,
            Shape::PlannerStream => View::PlannerStream,
            Shape::SnapshotOrVersioned => View::Navigation,
            Shape::SnapshotPoll => View::Poll,
            Shape::HistorySnapshotOrPreviewOrSession => View::History,
            Shape::SentQueue | Shape::Withdrawal | Shape::WithdrawalRecovery => View::Queue,
            Shape::PendingOrStoppedQueue => View::StoppedQueue,
            _ => View::None,
        };
        let compact_projection = match (policy.identity, view) {
            (RequestIdentity::ConnectionToken, View::Run | View::Draft | View::Created | View::Fork) =>
                Some(OperationProjection::Snapshot),
            (RequestIdentity::ConnectionToken, View::Settings) => Some(OperationProjection::Bootstrap),
            (RequestIdentity::ConnectionToken, View::PlannerStream) => Some(OperationProjection::Planner),
            _ => None,
        };
        Contract {
            policy, input: self.input, result: self.result, handler, view, compact_projection,
            retry: self.result.retry(policy),
        }
    }
}

impl Shape {
    fn retry(self, policy: RequestPolicy) -> &'static str {
        match self {
            Self::EpochHeaderNull => "EpochProbe",
            Self::OperationStatus => "ReceiptRead",
            Self::TerminalStream => "ResumeFromCursors",
            Self::PlannerStream => "PlannerStatusOnly",
            Self::Withdrawal => "RecoverWithdrawalOnly",
            Self::WithdrawalRecovery => "SameWithdrawalLookup",
            Self::PendingOrStoppedQueue => "SameStoppedQueuePoll",
            _ if policy.identity == RequestIdentity::Read => "Read",
            _ => "StatusOnly",
        }
    }
}
