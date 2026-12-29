// Type-only bindings for the Rust registry's semantic payload names. This
// module neither registers endpoints nor decides which operations may run.
import type * as Wire from "./apiContract.generated";
import type * as App from "../types";
import type { A2aView } from "./a2aSettings";
import type { AcpSettings, AcpView, T3SetupResult } from "./acpSettings";
import type { HookArtifacts, HookDestination, HookRun, ProjectHook } from "./ambientHook";
import type { CommandInvocation, ExtensionAnswer, ExtensionUIRequest, PiCommandCatalog } from "./composerCommands";
import type { QueueOwner, RecalledMessage } from "./composerDrafts";
import type { ExtensionCatalog, ExtensionOptions, FastMode, ProjectMcpCatalog } from "./piExtensions";
import type { CacheKeyChange, LoginState, ModelVisibility, ModelVisibilityChange, ProviderCatalog } from "./providerAuth";
import type { TerminalSessionInfo } from "./terminalSession";
import type { SearchChange, WebSearchSettings } from "./webSearchSettings";
import type { UsageAge, UsageResponse } from "../../engine/contracts/provider-usage";

type Run = Wire.RunTarget;
type Workspace = Wire.WorkspaceTarget;
// Rust owns every top-level field. Only refine nested values and exclusive
// selectors here. A refinement must preserve the exact keys and must satisfy
// the generated field types (checked in apiTypes.ts).
type Fields = Wire.InputFields;
type NoWorkbench = Partial<Record<keyof Wire.WorkbenchSessionRef, never>>;
type NoSavedSession = { sessionRunId?: never; sessionId?: never };
type WorkbenchTarget = Wire.WorkbenchSessionRef & { mode: App.PlanMode };
type PlannerTarget = (WorkbenchTarget & {
  revisionRunId?: never; continuePlanningId?: never; editSequence?: never;
  commandInstance?: never; requestId?: never;
}) | (NoWorkbench & { openingTicket?: never });
type Answer = { response: ExtensionAnswer & { type: "extension_ui_response"; id: string } };
type BranchSource = App.PlannerTurnSource | { planningId?: never; userTurnOffset?: never };
type Ranges = { ranges?: ReadonlyArray<readonly [number, number]> };
type ControlProperties = Omit<Wire.ControlRequest, "action" | "runId">;
type ControlForm = typeof Wire.CONTROL_FORMS[Wire.ControlAction][number];
type FormFields<F extends ControlForm> = F extends ControlForm ?
  Run & Required<Pick<ControlProperties, F["required"][number]>> &
  Pick<ControlProperties, F["optional"][number]> &
  Partial<Record<Exclude<keyof ControlProperties, F["required"][number] | F["optional"][number]>, never>>
  : never;
export type ControlFields<A extends Wire.ControlAction> = FormFields<typeof Wire.CONTROL_FORMS[A][number]>;
export type ControlInput = {
  [A in Wire.ControlAction]: { action: A } & ControlFields<A>
}[Wire.ControlAction];

interface Refined {
  SnapshotPollRequest: Wire.SnapshotPollRequest;
  CompileGraph: { graph: App.Graph };
  SaveGraph: Wire.SaveGraph & ({ runId?: never; draftSequence?: never } | { runId: string; draftSequence: number });
  UpdateTask: Wire.UpdateTask;
  PreviewNode: Run & { eventCursor: number; request: Wire.ManualNodeRequest };
  AddNode: Run & { request: Wire.ManualNodeRequest };
  SaveConfig: Wire.SaveConfig;
  ControlRequest: ControlInput;
  PlannerEdit: Wire.BranchEdit & BranchSource & {
    requestId?: string; images?: App.ImageAttachment[]; messageTimestamp?: number; plannerSteerId?: string; hasImages?: boolean;
  };
  NodeEdit: Wire.BranchEdit & { node: string; images?: App.ImageAttachment[] } & (
    | { executionId: string; pendingSequence?: never; userTurnOffset?: number }
    | { pendingSequence: number; executionId?: never; userTurnOffset?: never }
  );
  Fork: Run & { checkpoint?: App.ReplyCheckpoint; mode?: App.PlanMode };
  DirectRequest: Wire.DirectRequest & (Wire.WorkbenchSessionRef | (NoWorkbench & { openingTicket?: never }));
  PlannerRequest: Wire.PlannerRequest & PlannerTarget;
  PlanOpening: Pick<Wire.PlannerRequest, "goal" | "config" | "mode" | "images" | "literalSlash">;
  PlanningLog: Fields["PlanningLog"] & Ranges & { role: "planner" };
  ExecutionLog: Fields["ExecutionLog"] & Ranges;
  Search: Fields["Search"] & { role?: "user" | "assistant" };
  ModelSelection: Wire.ModelSelection;
  QueueOwner: Fields["QueueOwner"] & QueueOwner;
  QueueAction: Fields["QueueAction"] & QueueOwner;
  SendQueued: Fields["SendQueued"] & QueueOwner;
  ComposerInvocation: QueueOwner & CommandInvocation & Pick<Fields["ComposerInvocation"], "cursor">;
  ComposerExecute: QueueOwner & CommandInvocation & { text: string };
  ComposerAnswer: QueueOwner & CommandInvocation & Answer;
  AcpConfig: Fields["AcpConfig"] & { change: Partial<AcpSettings> };
  Usage: Fields["Usage"] & { maxAgeMs?: UsageAge };
  Visibility: Fields["Visibility"] & { changes: ModelVisibilityChange[]; cacheChanges?: CacheKeyChange[] };
  ExtensionSelection: Fields["ExtensionSelection"] & ExtensionOptions;
  SearchSettings: Fields["SearchSettings"] & { change: SearchChange };
  WorkbenchPreparation: Fields["WorkbenchPreparation"] & { thinkingLevel?: App.ThinkingLevel };
  WorkbenchSelection: Fields["WorkbenchSelection"] & { thinkingLevel?: App.ThinkingLevel };
  FastStatus: Fields["FastStatus"] & (NoWorkbench | (Wire.WorkbenchSessionRef & { runId?: never; sessionId?: never }));
  ExtensionCatalog: Fields["ExtensionCatalog"] & (NoWorkbench | (WorkbenchTarget & NoSavedSession & {
    model?: never; nodeScope?: never; sessionNode?: never;
  }));
  OpeningListener: (WorkbenchTarget & NoSavedSession & { repository?: string })
    | (NoWorkbench & { mode: App.PlanMode; repository: string; sessionRunId: string; sessionId?: string });
  ExtensionAnswer: Fields["ExtensionAnswer"] & Answer;
  LocalFile: App.LocalFileRequest;
  FileDiff: App.FileDiffRequest;
  OpenFile: App.OpenWorkspaceFileRequest;
  AttachmentImage: (Run & { readImageId: string; path?: never }) | { path: string; runId?: string; readImageId?: never };
  TerminalStream: { sessions: { sessionId: string; cursor: number }[] };
}

export type Inputs = Omit<Fields, keyof Refined> & Refined;

type QueueReply = {
  snapshot: Wire.Snapshot; messages: RecalledMessage[]; executionId?: string; planningId?: string;
};
type Job = { status: "pending" | "complete" | "cancelled" | "failed" };
type TerminalPage = { chunks: string[]; cursor: number; truncated: boolean; exited: boolean; exitCode: number | null };

export interface Results {
  Null: null;
  EpochHeaderNull: null;
  OperationStatus: Wire.OperationStatus;
  Bootstrap: Wire.Bootstrap;
  SettingsResult: Wire.SettingsResult;
  ConversationCatalog: Wire.ConversationSummary[];
  ConversationRevisions: (number | null)[];
  ConversationSearch: Wire.ConversationSearchResponse;
  Snapshot: Wire.Snapshot;
  ForkSnapshot: Wire.Snapshot;
  EmptySnapshot: App.HomeSnapshot;
  SnapshotOrVersioned: Wire.Snapshot | (Wire.SnapshotPollResponse & { snapshot: Wire.Snapshot });
  SnapshotPoll: Wire.SnapshotPollResponse;
  HistorySnapshotOrPreviewOrSession: Wire.Snapshot | App.HistoryTrace | HistoryPreview | SessionExport;
  CompiledPlan: App.Plan;
  ManualNodePreview: Wire.ManualNodePreview;
  DeletedRunIds: string[];
  PlannerStream: App.PlanStreamEvent;
  PlanningSummary: Wire.PlanningSummary;
  PlanningSummaries: Wire.PlanningSummary[];
  ExecutionOutputPage: Wire.ExecutionOutputPage;
  PlanningOutputPage: Wire.PlanningOutputPage;
  MergerPrompt: Inputs["ExecutionId"] & { prompt: string };
  CommandCatalog: PiCommandCatalog;
  ComposerCommandResult: Wire.JsonValue;
  CommandEvents: ExtensionUIRequest[];
  Withdrawal: QueueReply;
  WithdrawalRecovery: QueueReply;
  SentQueue: QueueReply;
  PendingOrStoppedQueue: { pending: true } | (QueueReply & { pending: false; executionId: string });
  RadiusSettings: import("./radiusSettings").RadiusView;
  A2aSettings: A2aView;
  AcpSettings: AcpView;
  T3SetupResult: T3SetupResult;
  ProviderCatalog: ProviderCatalog;
  ProviderUsage: UsageResponse;
  ModelVisibility: ModelVisibility;
  LoginState: LoginState;
  LogoutResult: { loggedOut: boolean };
  ExtensionCatalog: ExtensionCatalog;
  McpCatalog: ProjectMcpCatalog;
  FastMode: { mode: FastMode | null };
  WebSearchSettings: WebSearchSettings;
  WorkbenchSessionRef: Wire.WorkbenchSessionRef;
  ExtensionJobStatus: Job;
  HomeDisplay: Wire.DisplayRead<Wire.HomeDisplay>;
  SessionDisplay: Wire.DisplayRead<Wire.SessionComponent[]>;
  EditorResult: import("../../engine/contracts/editor").EditorResult | null;
  PendingCommandOpening: Wire.CommandOpening | null;
  ExtensionJobEvents: Job & { events: ExtensionUIRequest[]; error?: string; opening?: Wire.CommandOpening };
  ExtensionResponseAccepted: { accepted: true };
  HookDraft: HookDestination;
  HookDeletion: { deleted: boolean; busy?: boolean };
  HookPause: { paused: boolean };
  HookRuns: { runs: HookRun[]; hasHooks: boolean };
  HookList: ProjectHook[];
  HookArtifacts: HookArtifacts[];
  OptionalWorkspaceDirectory: Wire.WorkspaceDirectory | null;
  PickResult: Wire.PickResult;
  FolderPage: Wire.FolderPage;
  RepositoryStatus: Workspace & {
    valid: boolean; error: string | null; directOnly: boolean; missing: boolean;
    branchStatus?: Wire.GitBranchStatus | null; localChangeCount?: number | null;
  };
  OptionalBranchStatus: Wire.GitBranchStatus | null;
  FileList: { files: string[] };
  SkillList: { skills: Wire.SkillItem[] };
  LocalChanges: Wire.LocalFileChanges | null;
  FileDiff: Wire.FileDiffResult;
  ImageBytes: Blob;
  OpenedPath: { path: string };
  FileChanges: Wire.FileChangesPage;
  FilePreview: { path: string; content: string | null };
  Attachment: { name: string; path: string };
  AttachmentDeletion: { success: boolean };
  StorageUsage: Wire.StorageUsage;
  HostPreflight: Wire.HostPreflight;
  EnvironmentCapabilities: Wire.EnvironmentCapabilities;
  ResultDescriptor: Run & { schema: number; result: Wire.JsonValue; config: Wire.JsonValue; workspace: string;
    entries: { name: string; result: Wire.JsonValue; workspace: string }[]; defaultEntry?: string };
  LaunchOutput: { output: string };
  CancellationRequested: { requested: true };
  PendingCleanups: (Run & { manifest: Wire.JsonValue; attempts: number; lastError: string | null })[];
  ResidentProcessStatus: Wire.ResidentProcessStatus;
  ResidentReleaseResult: Wire.ResidentReleaseResult;
  TerminalSession: TerminalSessionInfo;
  TerminalPage: TerminalPage;
  TuiStream: { key: string; cols: number; rows: number; data: string };
  TerminalStream: TerminalPage & Fields["TerminalId"] & { missing?: boolean };
}

export type HistoryPreview = { firstPrompt: string; updatedAt: number; runId?: string } | null;
export type SessionExport = Run & { content: string } | null;
