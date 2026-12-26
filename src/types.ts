import { t } from "./i18n/index.ts";
export type Status = "waiting" | "running" | "paused" | "blocked" | "completed" | "failed" | "dirty";
export interface GraphNode { id: string; task: string; isolatedWorkspace?: boolean }
export interface GraphEdge { from: string; to: string; feedback: boolean }
export interface Graph { nodes: GraphNode[]; edges: GraphEdge[] }
export interface ManualNodeConfirmation { id: string; revision: number; head: string | null; executionId?: string }
export interface ManualNodeRequest {
  node: GraphNode;
  from: string | null;
  to: string | null;
  feedback: boolean;
  confirmedCompleted: ManualNodeConfirmation[];
}
export interface Plan { executionBatches: string[][]; rootNodes: string[]; terminals: string[]; warnings: string[] }
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type ModelRole = "planner" | "nodeAgent";
export interface RoleModelConfig { model: string; thinkingLevel?: ThinkingLevel }
export interface Config { repository: string; model: string; thinkingLevel: ThinkingLevel; roleModels?: Partial<Record<ModelRole, RoleModelConfig>>; maxParallel: number; maxFeedback: number; feedbackEnabled?: boolean; autoApprove: boolean; postTaskReview?: boolean; plannerWriteTools?: boolean }
export interface ConversationModelConfig { model: string; thinkingLevel: ThinkingLevel; roleModels?: Partial<Record<ModelRole, RoleModelConfig>> }
export interface NodeState { status: Status; revision: number; head: string | null; instruction: string; error: string | null;
  editExecutionId?: string;
  sourceDirectRecovery?: boolean;
  feedbackContinuation?: { target: string; sender: boolean; dispatched: boolean };
  canResume?: boolean; modelConfig?: RoleModelConfig; modelOverride?: boolean; modelRetry?: boolean; pendingMessages?: Array<{ sequence: number; instruction: string; sourceDirect?: boolean; images?: ImageAttachment[] | null }> }
export interface FeedbackExhaustion { from: string; to: string; count: number; limit: number }
export interface ExecutionMetrics {
  durationSeconds: number;
  assistantMessages: number;
  tools: number;
  toolErrors: number;
  activeTools?: Record<string, string>;
  commit?: { head: string; subject: string };
  usage: TokenUsage;
  /** Last measured context and its high-water mark. */
  contextTokens?: number;
  contextPeak?: number;
  /** Pi's projected context, including trailing messages and the actual model window. */
  contextUsage?: SessionContext;
  /** Actual model/thinking this Execution's Pi session selected. */
  model?: string;
  thinkingLevel?: string;
}

export interface RunMetrics {
  totalDurationSeconds: number;
  planningDurationSeconds: number;
  executionDurationSeconds: number;
  assistantMessages: number;
  tools: number;
  toolErrors: number;
  totalUsage: TokenUsage;
  planningUsage: TokenUsage;
  executionUsage: TokenUsage;
  /** Context the session held on its newest turn, keyed by session ID. */
  sessionContext?: Record<string, SessionContext>;
  /** Cumulative usage per Pi session, keyed by session ID. */
  sessionUsage?: Record<string, TokenUsage>;
}

/** Context is a per-turn snapshot: `peak` is its high-water mark. */
export interface SessionContext {
  tokens: number;
  peak: number;
  /** Window of the model that turn used, when the backend knows it. */
  window?: number;
}

export type FileChangeStatus = "added" | "modified" | "deleted" | "renamed";

export interface FileChangeItem {
  path: string;
  oldPath?: string;
  status: FileChangeStatus;
  additions: number;
  deletions: number;
  isRunning?: boolean;
  nodes?: string[];
  executionIds?: string[];
  source?: "git" | "untracked" | "write" | "write-delta" | "edit" | "bash" | "bash-candidate" | "bash-verified" | "workspace-snapshot" | "operation";
  contentVersion?: string;
}

export interface FileChangeSummary {
  incomplete?: boolean;
  files: FileChangeItem[];
  totalFiles: number;
  addedCount: number;
  modifiedCount: number;
  deletedCount: number;
  renamedCount: number;
  totalAdditions: number;
  totalDeletions: number;
  isRunning?: boolean;
  activeFilePath?: string;
}

/** A changed file plus the conversation scope that owns it. The backend uses
 * the execution IDs first, then the owning nodes, before falling back to the
 * Run's source repository. */
export interface OpenWorkspaceFileRequest {
  runId: string;
  path: string;
  executionIds?: string[];
  nodes?: string[];
}

/** A local change belongs to a checkout and one side of its index, not a Run. */
export interface LocalFileRequest {
  repository: string;
  path: string;
  oldPath?: string;
  staged: boolean;
}

export interface LocalFileChanges {
  repository: string;
  branch: string | null;
  /** Unique paths across both groups before paging; absent on older backends. */
  totalFiles?: number;
  staged: FileChangeSummary;
  unstaged: FileChangeSummary;
}

export type DiffLineKind = "hunk" | "context" | "added" | "removed" | "note";

export interface FileDiffLine {
  kind: DiffLineKind;
  text: string;
}

export interface FileDiffResult {
  snapshotUnavailable?: boolean;
  partial?: boolean;
  runId: string;
  path: string;
  oldPath?: string | null;
  binary: boolean;
  truncated: boolean;
  hiddenLines: number;
  lines: FileDiffLine[];
}

export interface FileDiffRequest {
  runId: string;
  path: string;
  oldPath?: string;
  status?: FileChangeStatus;
  executionIds?: string[];
  nodes?: string[];
}

export type { Execution, Snapshot, RuntimeActivity, PlannerPrefix } from "./services/apiContract.generated";
import type { Execution, Snapshot, PlannerPrefix } from "./services/apiContract.generated";
export interface ReplyCheckpoint {
  executionId?: string;
  entryId?: string;
  timestamp?: number;
}

/** A durable edit removes whole attempts, individual inputs, and optionally
 * the suffix of a single attempt. Offsets refer to the original UTF-8 file. */
export interface PlannerCut {
  removed_planning_ids: string[];
  removed_input_sequences: number[];
  prefix?: PlannerPrefix;
}
export interface GraphEvent {
  previous_execution_id?: string;
  writer_execution_id?: string;
  // The backend owns verification of the edit's session boundary.
  session_cut?: object;
  invalidated?: string[]; removed_nodes?: string[]; retained_steer_sequences?: number[]; planner_cut?: PlannerCut; user_turn_offset?: number; path?: string; required_bytes?: number; available_bytes?: number | null; opening_timestamp?: number; planner_history_bytes?: number; lineage?: { parent: string; ordinal: number; entry_id: string }[]; sequence: number; timestamp: number; type: string; node?: string; nodes?: string[]; heads?: string[]; consumers?: string[]; from?: string; to?: string; accepted?: boolean; count?: number; limit?: number; error?: string; execution?: Pick<Execution, "id" | "node">; instruction?: string; images?: ImageAttachment[]; target?: string; execution_id?: string; execution_ids?: string[]; requested_node?: string; actual_node?: string; reason?: string; queued?: boolean; message_sequences?: number[]; from_execution_id?: string; from_event_sequence?: number; from_output_offset?: number; old_instruction?: string; literal_slash?: boolean; from_message_timestamp?: number; from_occurrence?: number; first_turn?: boolean; fresh_restart?: boolean; selected_version?: number; human?: boolean; planning_id?: string; request_id?: string; receipt_in_metadata?: boolean; status?: string; planning?: PlanningSummary; plan_type?: string }
export interface Publication { repository: string; heads: string[]; status: "publishing" | "merging" | "completed" | "failed"; head: string | null; error: string | null; startedAt: number; completedAt: number | null }
export interface TokenUsage {
  /** Included in totals, but not in the foreground cache hit rate. */
  warming?: { requests: number; inputTokens: number; cacheRead: number; consumedTokens: number; totalTokens: number; costUsd: number | null };
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  totalTokens: number;
  /** Uncached input + cache writes + output. */
  consumedTokens?: number;
}

export interface PlanningRoleMetrics {
  model: string;
  /** Pi session this role process wrote to; the Planner keeps one per Run. */
  sessionId?: string;
  sessionStart?: string;
  lastEvent?: string;
  durationSeconds: number;
  assistantMessages: number;
  tools: number;
  toolErrors: number;
  usage: TokenUsage;
  /** Last measured context of this turn and its peak. */
  contextTokens?: number;
  contextPeak?: number;
  contextUsage?: SessionContext;
}

export interface PlanningSummary {
  acceptance?: import("./services/apiContract.generated").Acceptance;
  goalImages?: string[];
  planningId: string;
  roles: Record<string, PlanningRoleMetrics>;
  totalPlanningDuration: number;
  modelDuration: number;
  status?: string;
  error?: string;
  createdAt?: number;
  repository?: string;
  worktree?: string;
  workspaceExecutionId?: string;
  planType?: PlanRouteType;
  goal?: string;
  runId?: string;
  /** Failed Planner attempt this turn continues after an interruption. */
  continuedFrom?: string;
}

export interface SkillItem {
  name: string;
  description: string;
  path: string;
  scope: "workspace" | "global" | "builtin";
}

export interface WorkspaceDirectory {
  path: string;
  name: string;
}

export const PIN_DOT_COLORS = ["accent", "black", "coral", "blue", "yellow"] as const;
export type PinDotColor = (typeof PIN_DOT_COLORS)[number];
export const DEFAULT_PIN_DOT_COLOR: PinDotColor = "accent";

const pinDotColorSet = new Set<string>(PIN_DOT_COLORS);
export function isPinDotColor(value: unknown): value is PinDotColor {
  return typeof value === "string" && pinDotColorSet.has(value);
}

export interface ProjectItem {
  id: string;
  name: string;
  path: string;
  branch: string;
  clean: boolean;
  lastOpened: number;
  isShadow?: boolean;
  archived?: boolean;
}

export interface GitBranchStatus {
  branch: string | null;
  commit: string | null;
  upstream: string | null;
  ahead: number | null;
  behind: number | null;
  defaultBranch: string | null;
}

// Older sidecars and saved hints may omit the newer status/index fields.
type WireSummary = import("./services/apiContract.generated").ConversationSummary;
export type ConversationSummary = Pick<WireSummary, "runId" | "repository" | "title"> & Partial<WireSummary>;

export interface HostPreflight {
  gitAvailable: boolean;
  gitPath?: string | null;
  gitError?: string | null;
  xcodeCltMissing?: boolean;
  platform?: string;
}

export interface Bootstrap {
  supportsAmbientHooks?: boolean;
  hideCompileMode?: boolean;
  /** Omitted on settings saves or when the index is unavailable. */
  conversations?: ConversationSummary[];
  unavailableConversationIds?: string[];
  snapshot: Snapshot;
  config: Config;
  runs: string[];
  dataPath: string;
  repositoryInfo?: WorkspaceDirectory | null;
  effectiveRoleModels?: Record<string, string>;
  envOverrides?: Record<string, string>;
  hostPreflight?: HostPreflight | null;
}

export const MIN_MAX_PARALLEL = 2;
export const DEFAULT_MAX_PARALLEL = 20;
export const MAX_MAX_PARALLEL = 40;

export const MIN_MAX_FEEDBACK = 2;
export const DEFAULT_MAX_FEEDBACK = 4;
export const MAX_MAX_FEEDBACK = 40;

function normalizeBoundedSetting(value: unknown, min: number, fallback: number, max: number): number {
  const raw = typeof value === "string" ? value.trim() : value;
  if (raw === "" || raw === null || raw === undefined) return fallback;
  const numeric = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(numeric) || numeric === 0) return fallback;
  return Math.min(max, Math.max(min, Math.round(numeric)));
}

export function normalizeMaxParallel(value: unknown): number {
  return normalizeBoundedSetting(value, MIN_MAX_PARALLEL, DEFAULT_MAX_PARALLEL, MAX_MAX_PARALLEL);
}

export function normalizeMaxFeedback(value: unknown): number {
  return normalizeBoundedSetting(value, MIN_MAX_FEEDBACK, DEFAULT_MAX_FEEDBACK, MAX_MAX_FEEDBACK);
}

export const emptyGraph: Graph = { nodes: [], edges: [] };
export const defaultConfig: Config = { repository: "", model: "", thinkingLevel: "low", maxParallel: DEFAULT_MAX_PARALLEL, maxFeedback: DEFAULT_MAX_FEEDBACK, feedbackEnabled: true, autoApprove: true, postTaskReview: true, plannerWriteTools: true };
export const emptySnapshot: Snapshot = {
  runId: "", originalGoal: "", graph: emptyGraph, config: null, plan: null,
  nodes: {}, executions: [], events: [], approved: false, paused: false, phase: "draft", base: "", feedbackCounts: {},
};

/** Preferred publication helper-card ID; projections disambiguate collisions with task IDs. */
export const publicationMergerCardId = "merger:publication";

export const example: Graph = {
  nodes: [
    { id: "api_spec", task: t("确定系统模块契约与核心数据结构规范") },
    { id: "frontend", task: t("构建交互界面与可视化执行拓扑视图") },
    { id: "backend", task: t("实现确定性状态机与沙箱运行时调度") },
    { id: "qa_review", task: t("执行端到端自动化测试与缺陷复核") },
  ],
  edges: [
    { from: "api_spec", to: "frontend", feedback: false },
    { from: "api_spec", to: "backend", feedback: false },
    { from: "frontend", to: "qa_review", feedback: false },
    { from: "backend", to: "qa_review", feedback: false },
    { from: "qa_review", to: "frontend", feedback: true },
  ],
};

export type PlanRouteType = "undecided" | "serial" | "graph";
export type PlanMode = "serial" | "graph";

export interface ImageAttachment {
  type: "image";
  mimeType: string;
  data: string; // Base64 encoded string (compressed for agent when oversized)
  name?: string;
  /** Managed attachment-inputs path to the uncompressed original image, when compressed. */
  originalPath?: string;
}

export interface FileAttachment {
  name: string;
  size?: number;
  type?: string;
  content?: string;
}

export interface ChatMessageVersion {
  id: string;
  text: string;
  images?: ImageAttachment[];
  files?: FileAttachment[];
  timestamp: number;
  executionId?: string;
}

/** A saved Planner selection is local to one immutable UTF-8 log. */
export type PlannerTurnSource = {
  planningId: string;
  userTurnOffset: number;
};

export interface ChatMessage {
  id: string;
  parentId?: string | null;
  role: "user" | "assistant";
  text: string;
  images?: ImageAttachment[];
  files?: FileAttachment[];
  timestamp?: number;
  runId?: string;
  node?: string;
  /** Distinguishes optimistic task and Merger turns when their wire node tags collide. */
  conversationKind?: "task" | "merger";
  executionId?: string;
  /** Absolute cursor in executionId's durable log, never a text-match index. */
  userTurnOffset?: number;
  /** Transient edit selector, never inherited by a replacement or a version. */
  plannerSource?: PlannerTurnSource;
  piMessageTimestamp?: number;
  /** A durable turn that has not yet been claimed by an execution. */
  pendingExecution?: boolean;
  delivery?: "node_messaged" | "steered";
  /** Stable transport identity for Node/Merger steers. */
  steerRequestId?: string;
  steerOrdinal?: number;
  /** Display identity across attachment and text steers with the same text. */
  inlineSteerOrdinal?: number;
  /** Planner steer identity remains stable from optimistic submission to Pi. */
  plannerSteerId?: string;
  /** Owner of a local Planner input, not an edit cursor or permission to send. */
  plannerAttemptId?: string;
  plannerSteerStatus?: "submitting" | "submitted" | "queued" | "accepted" | "consumed" | "handled" | "failed" | "unknown" | "withdrawn";
  plannerSteerError?: string;
  versions?: ChatMessageVersion[];
  currentVersionIndex?: number;
  /** A just-sent or just-appended turn; one-shot entrance animation only. */
  animateAppear?: boolean;
}

type PlannerToolCall = { id?: string; name?: string; arguments?: Record<string, unknown>; argsTruncated?: boolean };
type PlannerAssistantUpdate =
  | import("./services/thinkingTranscript").ThinkingUpdate
  | { type: "text_delta"; delta?: string }
  | (PlannerToolCall & { type: "toolcall_start" | "toolcall_end"; toolName?: string; contentIndex: number;
      toolCall?: PlannerToolCall; partial?: { content?: PlannerToolCall[] } });

/** The subset of Pi's open-ended event stream consumed by the live Planner. */
export type PlannerAgentEvent =
  | { type: "extension_error"; extensionPath?: unknown; event?: unknown; error?: unknown }
  | { type: "agent_end" | "agent_settled" }
  | { type: "pi_n_bash_backgrounded"; toolCallId: string }
  | { type: "message_start" | "message_end"; piNReceivedAt?: number; timestamp?: number | string;
      piNTiming?: import('./services/turnTiming').TurnTiming;
      message?: { role: string; content?: unknown; [key: string]: unknown } }
  | { type: "message_update"; assistantMessageEvent?: PlannerAssistantUpdate; piNTiming?: import('./services/turnTiming').TurnTiming }
  | { type: "tool_execution_start" | "tool_execution_end"; toolCallId?: string; parentToolCallId?: string; toolName: string;
      args?: Record<string, unknown>; argsTruncated?: boolean; durationMs?: number; isError?: boolean;
      result?: { content?: { type: string; text?: string }[]; isError?: boolean;
        details?: { exitCode?: number | null; bashStatus?: TranscriptItem["bashStatus"]; truncation?: { truncated?: boolean }; [key: string]: unknown } } }
  | { type: "compaction_start" | "compaction_end" | "compaction"; [key: string]: unknown }
  | { type: "entry_appended"; entry?: { type: string; [key: string]: unknown } };

export type PlanStreamEvent =
  | { type: "run_started"; runId: string; planningId?: string }
  | { type: "planning_recovery"; runId: string; planningId: string }
  | { type: "route_decision"; planType: PlanMode }
  | { type: "graph_preview"; graph: Graph }
  | { type: "planner"; raw?: string; event?: PlannerAgentEvent }
  | { type: "complete"; snapshot: Snapshot; completedPlanningId?: string }
  | { type: "error"; error?: string; planningId?: string; summary?: PlanningSummary };

export interface CompactionItemInfo {
  reason?: "manual" | "threshold" | "overflow";
  tokensBefore?: number;
  tokensAfter?: number;
  billedTokens?: number;
  billedCost?: number;
  summary: string;
  firstKeptEntryId?: string;
  readFiles?: string[];
  modifiedFiles?: string[];
  fromHook?: boolean;
}

export type TranscriptNoticeKind = "cache_miss" | "reasoning_drop" | "cache_warming";

export interface TranscriptNoticeInfo {
  kind: TranscriptNoticeKind;
  /** Prompt tokens re-billed instead of read from cache (cache_miss). */
  missedTokens?: number;
  /** Extra USD cost paid due to the miss (cache_miss). */
  missedCost?: number;
  /** Request interval in minutes, only when the declared cache lifetime was reached. */
  idleMinutes?: number;
  /** True when the model/provider changed since the previous request (cache_miss). */
  modelChanged?: boolean;
  /** Provider name that reported dropped reasoning (reasoning_drop). */
  provider?: string;
  /** Number of withheld thinking/reasoning blocks (reasoning_drop). */
  droppedCount?: number;
  /** Terminology matching the provider diagnostic (reasoning_drop). */
  droppedNoun?: "thinking" | "reasoning";
  /** Distinct provider reason codes, e.g. prefix_mismatch (reasoning_drop). */
  reasons?: string[];
  /** Cumulative USD cost of back-to-back cache warming calls (cache_warming). */
  warmingCost?: number;
  /** Optional provider/runtime note attached to cache warming (cache_warming). */
  warmingNote?: string;
  /** Number of consecutive cache warming entries merged into this row. */
  warmingCount?: number;
}

export interface TranscriptItem {
  piNTiming?: import('./services/turnTiming').TurnTiming;
  id: string;
  type: "text" | "thinking" | "tool_call" | "compaction" | "notice" | "system" | "divider" | "activity_summary";
  role?: "user" | "assistant" | "system";
  content?: string;
  compaction?: CompactionItemInfo;
  notice?: TranscriptNoticeInfo;
  userTurnOffset?: number;
  /** Only Pi's original cursor is usable on a summary/cards projection. */
  userTurnOffsetExplicit?: boolean;
  /** A later prepend may supply this Planner row's matching start. */
  plannerUserEnd?: boolean;
  piMessageTimestamp?: number;
  plannerSteerId?: string;
  steerRequestId?: string;
  images?: ImageAttachment[];
  files?: FileAttachment[];
  // Native reasoning block identity, scoped to its assistant message.
  thinkingContentIndex?: number;
  // Raw stdout is displayed as text but is not assistant RPC stream content.
  rawOutput?: boolean;
  /** Text-only payload of a completed Pi reply, attached to its last text row. */
  reply?: { text: string; completedAt?: number; checkpoint?: ReplyCheckpoint };
  // Runtime's plain-text final-response fallback, not a second model message.
  // Absolute provenance lets older-page parsing retire only its matching copy.
  finalResponseCopy?: { source: string; offset: number };
  toolName?: string;
  toolCallId?: string;
  parentToolCallId?: string;
  /** Only an observed handoff changes delivery. A requested background run can finish inline. */
  toolDelivery?: "inline" | "background";
  /** Source precedence: receipt, execution result, then a message_end edit. */
  toolBodyKind?: "receipt" | "result" | "message";
  /** UTF-16 slice of result containing the reviewed Code Mode text. */
  codeModeOutput?: [number, number];
  /** Terminal Code Mode summary. Failed includes cancelled calls. */
  codeModeCalls?: {
    total: number;
    failed: number;
    /** Forked background calls: launch position and Pi's numeric child ID suffix. */
    tools?: { index: number; ordinal: number; name: string; status: "ok"; durationMs?: number }[];
    /** Pi recorder paths relative to this script, independent of provider IDs. */
    descendants?: { path: string; name: string; status: "ok" | "error"; durationMs?: number }[];
    /** Successful model globals have no tool execution events. */
    models?: { index: number; name: string; status: "ok"; durationMs?: number }[];
    /** Only dispatched tools have an ordinal; all failures have a launch position. */
    issues?: { index: number; ordinal?: number; name: string; status: "error" | "cancelled"; error?: string; durationMs?: number }[];
  };
  /** Recorded session calls, merged with available executions for display. */
  codeModeChildren?: TranscriptItem[];
  /** Assistant content block identity before the provider finalizes a call ID. */
  toolContentIndex?: number;
  /** Generating a call is not evidence that the tool has started executing. */
  toolPhase?: "generating" | "pending" | "executing";
  args?: Record<string, any>;
  /** Display preview only: `write`/`edit` arguments can carry whole file bodies. */
  argsTruncated?: boolean;
  result?: string;
  /** Image returned by read. Older display logs retained only the image marker. */
  readImage?: { kind: "snapshot"; id: string } | { kind: "inline"; mimeType: string; data: string } | { kind: "workspace" };
  /** The write call successfully created its target file. */
  createdFile?: boolean;
  /** Settled file facts emitted by the shared file-change evidence layer. */
  fileChanges?: FileChangeItem[];
  /** Execution attempt owning this transcript tool call. */
  executionId?: string;
  isError?: boolean;
  /** Consecutive transcript failures folded into this display row. */
  errorItems?: TranscriptItem[];
  /** Collapsible cards folded into this summary row in compact card-collapse mode. */
  summaryItems?: TranscriptItem[];
  /** True while this trailing summary group can still accumulate more cards. */
  summaryOpen?: boolean;
  status?: "running" | "background" | "success" | "error" | "interrupted";
  exitCode?: number | null;
  bashStatus?: "completed" | "failed" | "cancelled" | "timed_out";
  /** Tool-reported result truncation, never the bounded UI display preview. */
  truncated?: boolean;
  // Monotonic tool duration measured by the runtime (Pi) and relayed by the
  // backend: `tool_execution_end.durationMs`, or the `toolResult` message field.
  durationMs?: number;
  timestamp?: number;
  defaultExpanded?: boolean;
  // Presentation provenance: replay timestamps alone do not make history new.
  animateAppear?: boolean;
  /** Owning transcript source (e.g. planningId) when projected from multi-source logs. */
  source?: string;
  /** Exact raw UTF-8 byte spans `[start, end]` in the owning log for on-demand hydration. */
  rawRange?: [number, number];
  rawArgsRange?: [number, number];
  rawResultRange?: [number, number];
  /** True when the server omitted large args/result/thinking body in summary/card-shell mode. */
  bodyOmitted?: boolean;
  argsOmitted?: boolean;
  resultOmitted?: boolean;
  /** Server-precomputed header hints when large bodies are omitted. */
  subcommandWarning?: boolean;
  thinkingCharCount?: number;
  /** Transient UI state while this card is hydrating its omitted body. */
  hydrating?: boolean;
}

