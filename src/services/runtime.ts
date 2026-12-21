import { locale, t } from "../i18n";
import { createUuid } from "../lib/uuid";
import { executionQueueKind } from "../lib/steerDelivery";
import type { QueueOwner, QueuedMessageSelection, RecalledMessage } from "./composerDrafts";
import { isManagedAttachmentPath } from "../utils/attachmentPath";
import { DesktopBackendError, fetchApi, getTauriInvoke, isCurrentApiResponse, isTauriDesktop, probeDesktopBackendError, resolveBackendBaseUrl } from "./apiBase";
import { invalidateTranscriptCaches } from "./transcriptCache";
import { ApiRequestError, CompletedWithoutResultError, isTransientReadError, requestPolicy, jsonRequest, observeApiResponse, requestHeaders, responseError, recoverOperationResponse, retryLookupRead } from "./apiClient";
import type { ApiCommand, OperationOutcome, OperationStatus, ConversationSearchResponse, StorageUsage } from "./apiContract.generated";
import { validateSnapshot } from "./snapshotDelta";
import { createRunQueries } from "./runQueries";
import { createTranscriptQueries } from "./transcriptQueries";
import { createRunControl } from "./runControls";
import { combineAbortSignals, RequestTimeoutError, withRequestTimeout } from "./requestTimeout";
import type { Bootstrap, Config, GitBranchStatus, FileChangeSummary, Graph, HostPreflight, ManualNodeRequest, OpenWorkspaceFileRequest, Plan, PlanMode, PlanningSummary, ReplyCheckpoint, WorkspaceDirectory, SkillItem, Snapshot } from "../types";

const filesCache = new Map<string, string[]>();
const skillsCache = new Map<string, SkillItem[]>();
const filesRequests = new Map<string, number>();
const skillsRequests = new Map<string, number>();
// Share only requests in flight; settled history is never cached as authoritative state.
const historyRequests = new Map<string, Promise<Snapshot>>();
const metadataTimeoutMs = 15_000;
type StoppedQueue = { pending: true } |
  { pending: false; executionId: string; messages: RecalledMessage[]; snapshot: Snapshot };

/** Only an explicit backend response proves that a Run no longer exists. */
export class RunNotFoundError extends Error {
  readonly runId: string;

  constructor(runId: string) {
    super("Run not found");
    this.name = "RunNotFoundError";
    this.runId = runId;
  }
}

function normalizeSnapshot(snapshot: Snapshot): Snapshot { return validateSnapshot(snapshot); }

function normalizeSnapshotResult<T>(result: T): T {
  if (!result || typeof result !== "object") return result;
  if ("snapshot" in result) {
    const envelope = result as T & { snapshot: Snapshot | null };
    if (!envelope.snapshot) return result;
    const snapshot = normalizeSnapshot(envelope.snapshot);
    return snapshot === envelope.snapshot ? result : { ...result, snapshot };
  }
  if ("runId" in result && "graph" in result && "nodes" in result) {
    return normalizeSnapshot(result as T & Snapshot) as T;
  }
  return result;
}

async function refreshReplayedResult<T>(result: T, signal?: AbortSignal): Promise<T> {
  if (!result || typeof result !== "object") return result;
  const wrapped = "snapshot" in result;
  const state = (wrapped ? (result as { snapshot: unknown }).snapshot : result) as Snapshot | null;
  if (!state || typeof state.runId !== "string" || !("graph" in state)) return result;
  const refresh = async () => {
    const snapshot = await request<Snapshot>("snapshot", state.runId ? { runId: state.runId } : {}, signal);
    if (state.runId && snapshot.runId !== state.runId) throw new Error(t("执行记录与请求不匹配"));
    return snapshot;
  };
  if ("conversations" in result && wrapped) {
    const bootstrap = await request<Bootstrap>("bootstrap", {}, signal);
    return (state.runId ? { ...bootstrap, snapshot: await refresh() } : bootstrap) as T;
  }
  const fresh = await refresh();
  return (wrapped ? { ...result, snapshot: fresh } : fresh) as T;
}

async function request<T>(command: ApiCommand, body: Record<string, unknown> = {}, signal?: AbortSignal, timeoutMs?: number | null): Promise<T> {
  const { mutatesSnapshot } = requestPolicy(command, body);
  if (mutatesSnapshot) historyRequests.clear();
  try {
    return await jsonRequest<T>(command, { ...body, compact: true, detail: "metadata" }, {
      signal, timeoutMs,
      timeoutMessage: command === "save_config" || command === "composer_models"
        ? t("保存设置请求超时，请刷新确认是否已生效后再重试。") : undefined,
      operationKey: typeof body.requestId === "string" ? JSON.stringify([command, body.operation, body.action,
        body.runId, body.node, body.executionId, body.planningId, body.queuedMessageId, body.requestId]) : undefined,
      validate: result => normalizeSnapshotResult(result as T),
      revalidateReplay: refreshReplayedResult,
      recoverProjection: async (outcome, deadline) => {
        const { runId, projection } = outcome;
        if (runId !== null && (typeof runId !== "string" || !runId)) throw new Error("Invalid operation Run");
        if (typeof body.runId === "string" && body.runId && runId !== body.runId && command !== "branch_conversation") {
          throw new Error(t("执行记录与请求不匹配"));
        }
        if (projection === "bootstrap" && command === "save_config") {
          const bootstrap = await request<Bootstrap>("bootstrap", {}, deadline);
          return (runId ? { ...bootstrap, snapshot: await runtimeService.snapshotForRun(runId, deadline) } : bootstrap) as T;
        }
        if (projection !== "snapshot" || !runId || !mutatesSnapshot) throw new Error("Invalid operation projection");
        return await runtimeService.snapshotForRun(runId, deadline) as T;
      },
    });
  } catch (error) {
    if (error instanceof ApiRequestError && error.code === "RUN_NOT_FOUND" && typeof body.runId === "string" && body.runId) {
      throw new RunNotFoundError(body.runId);
    }
    throw error;
  } finally {
    if (mutatesSnapshot) historyRequests.clear();
  }
}

function readImage(command: 'get_workspace_image' | 'get_attachment_image', body: Record<string, unknown>, allowed: RegExp, signal?: AbortSignal): Promise<Blob> {
  return withRequestTimeout(deadline => retryLookupRead(async () => {
    const { headers, requestId } = requestHeaders(command, body);
    const response = await fetchApi(`/api/${command}`, {
      method: 'POST', headers, body: JSON.stringify(body), signal: deadline,
    }, { retrySafe: true });
    const mime = (response.headers.get('Content-Type') || '').split(';', 1)[0].trim();
    if (!response.ok && mime === 'application/json') {
      throw responseError(await response.json().catch(() => null), response.status, requestId);
    }
    if (!response.ok || !allowed.test(mime)) throw new Error(t('无法加载图片'));
    return response.blob();
  }, deadline), metadataTimeoutMs, t('后端响应超时，请稍后重试。'), signal);
}

export const runtimeService = {
  ambientHookDraft: (repository: string, sourceRunId?: string) =>
    request<import("./ambientHook").HookDestination>("ambient_hook_draft", {
      repository, sourceRunId, modelCatalog: true, language: locale,
    }),
  deleteAmbientHook: (repository: string, hookId: string) =>
    request<{ deleted: boolean; busy?: boolean }>("ambient_hook_delete", { repository, hookId }),
  setAmbientHookPaused: (repository: string, hookId: string, paused: boolean) =>
    request<{ paused: boolean }>("ambient_hook_pause", { repository, hookId, paused }),
  ambientHookRuns: async (repository: string) => {
    type HookRun = { runId: string; name: string };
    const result = await request<HookRun[] | { runs: HookRun[]; hasHooks: boolean }>(
      "ambient_hook_runs", { repository, includeAvailability: true });
    return Array.isArray(result) ? { runs: result, hasHooks: false } : result;
  },
  ambientHookList: (repository: string, signal: AbortSignal) =>
    request<import("./ambientHook").ProjectHook[]>("ambient_hook_list", { repository }, signal),
  ambientHookArtifacts: (repository: string, hookIds: string[], signal: AbortSignal) =>
    request<import("./ambientHook").HookArtifacts[]>("ambient_hook_artifacts", { repository, hookIds }, signal),
  bootstrap: async () => {
    let retries = 3;
    while (retries > 0) {
      try {
        // Sidecar readiness has its own budget; it must not consume the HTTP deadline.
        if (isTauriDesktop()) await resolveBackendBaseUrl();
        const result = await request<Bootstrap>("bootstrap");
        if (!Array.isArray(result.conversations)) throw new Error("Conversation index is unavailable");
        return result;
      } catch (err) {
        // Three stalled bootstrap attempts must not multiply the wait budget.
        if (err instanceof RequestTimeoutError) throw err;
        if (
          err instanceof DesktopBackendError &&
          (err.kind === "readiness_timeout" || err.kind === "closed" || err.kind === "ipc_unavailable" || err.kind === "invalid_url")
        ) {
          throw err;
        }
        retries--;
        if (retries === 0) throw err;
        await new Promise((resolve) => setTimeout(resolve, 600));
      }
    }
    return request<Bootstrap>("bootstrap");
  },
  storageUsage: (signal?: AbortSignal) => request<StorageUsage>("storage_usage", {}, signal, 60_000),
  hostPreflight: (signal?: AbortSignal) => request<HostPreflight>("host_preflight", {}, signal),
  repositoryStatus: (repository: string, signal?: AbortSignal, includeBranch = false) =>
    request<{ repository: string; valid: boolean; error: string | null; missing?: boolean; sizeLimitExceeded?: boolean; branchStatus?: GitBranchStatus | null }>(
      "repository_status", { repository, ...(includeBranch && { includeBranch }) }, signal),
  syncWorkspaceBranch: (repository: string, branch: string, upstream: string, operation: "fetch" | "pull", signal: AbortSignal) =>
    request<GitBranchStatus | null>("sync_workspace_branch", { repository, branch, upstream, operation }, signal),
  ...createRunQueries(request),
  ...createTranscriptQueries(request),
  operationStatus: (operationId: string, signal?: AbortSignal) => request<OperationStatus>("operation_status", { operationId }, signal),
  conversationPreview: (runId: string, signal?: AbortSignal) =>
    request<{ firstPrompt: string; updatedAt: number } | null>("history", { runId, view: "sidebar" }, signal),
  // Exports need durable event payloads, not the lightweight polling projection.
  exportHistory: (runId: string) => jsonRequest<Snapshot>("history", { runId }, { validate: validateSnapshot }),
  exportPiSession: (runId: string) => jsonRequest<{ runId: string; content: string } | null>("history", { runId, view: "pi-session" }, { timeoutMs: 60_000 }),
  history: (runId: string) => {
    const pending = historyRequests.get(runId);
    if (pending) return pending;
    const task = request<Snapshot>("history", { runId });
    historyRequests.set(runId, task);
    void task.finally(() => { if (historyRequests.get(runId) === task) historyRequests.delete(runId); }).catch(() => { });
    return task;
  },
  loadRun: async (runId: string) => {
    const snapshot = await request<Snapshot>("load_run", { runId });
    if (!snapshot || snapshot.runId !== runId) throw new Error(t("执行记录与请求不匹配"));
    return snapshot;
  },
  compileGraph: (graph: Graph) => request<Plan>("compile_graph", { graph }),
  saveGraph: (graph: Graph, config: Config, runId?: string, originalGoal?: string) =>
    request<Snapshot>("save_graph", { graph, config, runId, originalGoal }),
  updateUnstartedNodeTask: (runId: string, node: string, oldTask: string, task: string) =>
    request<Snapshot>("update_unstarted_node_task", { runId, node, oldTask, task }),
  addManualNode: (runId: string, node: ManualNodeRequest) => request<Snapshot>("add_manual_node", { runId, request: node }),
  async withdrawMessages(owner: QueueOwner, requestId: string, queued?: QueuedMessageSelection) {
    const send = queued?.action === "send";
    const result = await withRequestTimeout(
      signal => request<{ snapshot: Snapshot; messages: RecalledMessage[]; planningId?: string; executionId?: string }>(
        "composer_command", { ...owner, requestId, operation: send ? "send_queued" : "withdraw",
          queuedMessageId: queued?.id }, signal), send ? 310_000 : metadataTimeoutMs,
      send ? t("Pi 指令请求超时，请确认执行结果后再重试。") : t("撤回请求超时，请重试以恢复已撤回的消息。"));
    if (result.snapshot?.runId !== owner.runId || result.executionId !== owner.executionId ||
        result.planningId !== owner.planningId || !Array.isArray(result.messages)) throw new Error(t("执行记录与请求不匹配"));
    return result;
  },
  async recoverStopped(runId: string, node: string, executionId: string, signal: AbortSignal, requestId = createUuid()) {
    // Only terminal withdrawals are durable. All drain checks and retries
    // share that receipt's ID; a missed response must not claim another queue.
    const body = { operation: "recover_stopped", runId, node, executionId, requestId };
    for (const delay of [0, 100, 200, 400, 800, 1600, 2000, 2000, 2000]) {
      signal.throwIfAborted();
      if (delay) await new Promise<void>((resolve, reject) => {
        const cancel = () => { clearTimeout(timer); reject(signal.reason); };
        const timer = setTimeout(() => { signal.removeEventListener("abort", cancel); resolve(); }, delay);
        signal.addEventListener("abort", cancel, { once: true });
      });
      let result: StoppedQueue;
      try {
        result = await request<StoppedQueue>("composer_command", body, signal, 3_000);
      } catch (error) {
        // A lost POST response carries the original fetch error as its cause.
        // Only this operation can replay the durable receipt by requestId.
        const lost = error instanceof Error && "outcomeUnknown" in error && error.outcomeUnknown === true &&
          error.cause instanceof TypeError;
        if (signal.aborted || (!lost && !isTransientReadError(error))) throw error;
        continue;
      }
      if (result.pending === true) continue;
      if (result.pending !== false || result.executionId !== executionId || result.snapshot?.runId !== runId ||
          !executionQueueKind(result.snapshot, node, executionId) ||
          !Array.isArray(result.messages)) throw new Error(t("执行记录与请求不匹配"));
      return result;
    }
    throw new RequestTimeoutError(t("后端响应超时，请稍后重试。"));
  },
  composerModels: (fields: Record<string, unknown>) => request<Snapshot>("composer_models", fields),
  branchConversation: (runId: string, checkpoint?: ReplyCheckpoint, mode?: PlanMode) =>
    request<Snapshot>("branch_conversation", { runId, checkpoint, mode }),
  composerRename: (fields: { runId: string; title: string }) => request<Snapshot>("composer_rename", fields),
  extensionCommand: <T = unknown>(fields: Record<string, unknown>) => withRequestTimeout(
    signal => request<T>("extension_command", fields, signal, null), fields.operation === 'catalog' ? 35_000 : metadataTimeoutMs,
    t("Pi 指令请求超时，请确认执行结果后再重试。")),
  composerCommand: <T = unknown>(fields: Record<string, unknown>) => withRequestTimeout(
    signal => request<T>("composer_command", fields, signal, null), fields.operation === "execute" ? 310_000 : metadataTimeoutMs,
    t("Pi 指令请求超时，请确认执行结果后再重试。")),
  saveConfig: (config: Config, runId?: string, hideCompileMode?: boolean) =>
    request<Bootstrap>("save_config", { config, hideCompileMode, ...(runId ? { runId } : {}) }),
  planGoal: (goal: string, config: Config, mode?: string) => request<Snapshot>("plan_goal", { goal, config, mode }),
  async planGoalStream(
    goal: string,
    config: Config,
    onEvent: (event: import("../types").PlanStreamEvent) => void,
    mode?: import("../types").PlanMode,
    signal?: AbortSignal,
    images?: import("../types").ImageAttachment[],
    revisionRunId?: string,
    continuePlanningId?: string,
    extensionDraftId?: string,
    literalSlash?: boolean
  ): Promise<Snapshot> {
    historyRequests.clear();
    const streamBody = { goal, config, mode, images, revisionRunId, continuePlanningId, extensionDraftId, literalSlash };
    const { headers, requestId, operationId } = requestHeaders("plan_goal_stream", streamBody);
    let startedRunId: string | undefined;
    // A silent SSE response may still have a running writer. Keep ownership
    // of this submission and show its durable log until its receipt settles.
    let followingLog = false;
    const receiptRun = (id: unknown) => {
      if (typeof id !== "string" || !id || (revisionRunId && id !== revisionRunId) || (startedRunId && id !== startedRunId)) {
        throw new Error("Invalid planning receipt Run");
      }
      return id;
    };
    const confirmAdmission = (runId: string) => {
      if (startedRunId || signal?.aborted) return;
      startedRunId = runId;
      onEvent({ type: "run_started", runId });
    };
    const followLog = (runId: string, planningId: unknown) => {
      if (followingLog || signal?.aborted || typeof planningId !== "string" || !planningId) return;
      followingLog = true;
      onEvent({ type: "planning_recovery", runId, planningId });
    };
    const followPending = async (admittedRunId?: string) => {
      if (signal?.aborted) return;
      if (admittedRunId) confirmAdmission(receiptRun(admittedRunId));
      if (mode === "serial" || !startedRunId || followingLog || signal?.aborted) return;
      const snapshot = await runtimeService.snapshotForRun(startedRunId, signal).catch(() => null);
      const planning = snapshot?.planning;
      if (signal?.aborted || planning?.status !== "running" || !planning.planningId ||
          (planning.runId && planning.runId !== startedRunId) ||
          (snapshot?.planningId && snapshot.planningId !== planning.planningId)) return;
      followLog(startedRunId, planning.planningId);
    };
    const completeFromReceipt = async (receipt: Response | OperationOutcome): Promise<Snapshot> => {
      let runId: string;
      let planningId: string | null | undefined;
      if (receipt instanceof Response) {
        const body = await receipt.json();
        if (signal?.aborted) throw signal.reason;
        if (!receipt.ok) {
          // A turn may already have failed by the first lookup. Only an
          // admitted failure has a saved planning identity, unlike a rejection.
          const admitted = body?.summary?.runId ?? body?.runId;
          if (admitted && body?.planningId) {
            const id = receiptRun(admitted);
            confirmAdmission(id);
            // A failed first lookup can skip the pending phase altogether.
            // Let the saved log supply output the interrupted stream missed.
            if (mode === "graph") followLog(id, body.planningId);
          }
          onEvent({ type: "error", error: body?.error, planningId: body?.planningId, summary: body?.summary });
          throw responseError(body, receipt.status, requestId, operationId);
        }
        const snapshot = normalizeSnapshot(body?.result?.snapshot);
        runId = receiptRun(snapshot.runId);
        planningId = snapshot.planningId ?? snapshot.planning?.planningId;
      } else {
        runId = receiptRun(receipt.projection === "planner" ? receipt.runId : null);
        planningId = receipt.planningId;
      }
      const fresh = await runtimeService.snapshotForRun(runId, signal).catch(error => {
        // A failed read cannot undo a confirmed write. Keep the conversation
        // available to the normal poller, but never resurrect a deleted Run.
        if (signal?.aborted || error instanceof RunNotFoundError) throw error;
        confirmAdmission(runId);
        if (mode === "graph") followLog(runId, planningId);
        throw Object.assign(new CompletedWithoutResultError(error), { requestId, operationId, outcomeUnknown: false });
      });
      if (signal?.aborted) throw signal.reason;
      historyRequests.clear();
      onEvent({ type: "complete", snapshot: fresh });
      return fresh;
    };
    const recoverInterruptedStream = async (error: unknown, stream?: Response): Promise<Snapshot> => {
      const recovered = !signal?.aborted && operationId
        ? await recoverOperationResponse(operationId, signal, followPending) : null;
      if (signal?.aborted) throw signal.reason ?? error;
      if (recovered) return completeFromReceipt(recovered);
      if (stream && isTauriDesktop() && isCurrentApiResponse(stream)) error = await probeDesktopBackendError(error, signal) ?? error;
      if (error instanceof Error && Object.isExtensible(error)) Object.assign(error, { requestId, operationId, outcomeUnknown: true });
      throw error;
    };
    // The operation may already have been accepted before the SSE headers
    // reach us. Bound that wait too, but never replay the submission.
    const idleMessage = t("规划连接长时间未收到心跳，请刷新检查规划记录。");
    const idleMs = 45_000;
    let response: Response;
    try {
      response = await withRequestTimeout(deadline => fetchApi("/api/plan_goal_stream", {
        // Keep caller cancellation connected to the response body even after
        // the header deadline is cleared (including JSON receipt responses).
        method: "POST", headers, body: JSON.stringify(streamBody), signal: combineAbortSignals(deadline, signal),
      }), idleMs, idleMessage, signal);
    } catch (error) {
      return recoverInterruptedStream(error);
    }

    observeApiResponse(response);
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      throw responseError(body, response.status, requestId, operationId);
    }
    if (response.headers.get("content-type")?.includes("application/json")) {
      return completeFromReceipt(response);
    }

    const reader = response.body?.getReader();
    if (!reader) {
      throw new Error(t("浏览器不支持流式响应读取"));
    }

    const decoder = new TextDecoder();
    let partialLine = "";
    let skipLF = false;
    let pendingEventType = "message";
    let dataLines: string[] = [];
    try {
      while (true) {
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          // The server sends a comment every 15s even while a model or tool
          // is silent. Any bytes, including a partial UTF-8 character, reset
          // this deadline. The finally block cancels the old reader on timeout.
          chunk = await withRequestTimeout(() => reader.read(), idleMs, idleMessage, signal);
        } catch (readError) {
          return recoverInterruptedStream(readError, response);
        }
        const { done: completed, value } = chunk;
        if (completed) break;
        let text = decoder.decode(value, { stream: true });
        if (!text) continue;
        // SSE permits LF, CRLF and bare CR. A CR at the end of one packet
        // already ended its line; consume the following LF only once.
        if (skipLF && text.startsWith("\n")) text = text.slice(1);
        skipLF = text.endsWith("\r");
        const lines = (partialLine + text).split(/\r\n|\r|\n/);
        partialLine = lines.pop() ?? "";

        for (const line of lines) {
          if (line) {
            const colon = line.indexOf(":");
            const field = colon < 0 ? line : line.slice(0, colon);
            let value = colon < 0 ? "" : line.slice(colon + 1);
            if (value.startsWith(" ")) value = value.slice(1);
            if (field === "event") pendingEventType = value || "message";
            else if (field === "data") dataLines.push(value);
            continue;
          }
          const eventType = pendingEventType;
          const dataStr = dataLines.join("\n");
          pendingEventType = "message";
          dataLines = [];
          if (!dataStr) continue;
          let dataObj;
          try { dataObj = JSON.parse(dataStr); }
          catch (error) {
            if (eventType === "error") throw error;
            continue;
          }
          if (eventType === "complete") {
            historyRequests.clear();
            const snapshot = normalizeSnapshot(dataObj.snapshot || dataObj);
            onEvent({ type: "complete", snapshot });
            // `complete` is the business boundary. A proxy/keep-alive stream
            // may remain open indefinitely after this terminal event.
            return snapshot;
          } else if (eventType === "run_started") {
            onEvent({ type: "run_started", runId: dataObj.runId });
            startedRunId = dataObj.runId;
          } else if (eventType === "route_decision") {
            onEvent({ type: "route_decision", planType: dataObj.planType });
          } else if (eventType === "graph_preview") {
            onEvent({ type: "graph_preview", graph: dataObj.graph });
          } else if (eventType === "planner") {
            onEvent({ type: "planner", raw: dataObj.raw, event: dataObj.event });
          } else if (eventType === "error") {
            historyRequests.clear();
            onEvent({ type: "error", error: dataObj.error, planningId: dataObj.planningId, summary: dataObj.summary });
            throw Object.assign(responseError(dataObj, undefined, requestId, operationId), {
              planningId: dataObj.planningId, summary: dataObj.summary,
            });
          }
        }
      }
      return recoverInterruptedStream(new Error(t("规划连接已结束，但未收到完成结果。请刷新检查规划记录后重试。")), response);
    } finally {
      void reader.cancel().catch(() => { });
      reader.releaseLock();
    }
  },
  getFileChanges: async (
    runId: string,
    execution?: string | string[],
    signal?: AbortSignal,
    pagination?: { offset?: number; limit?: number },
  ) => {
    const result = await request<{
      runId: string;
      executionId: string | null;
      executionIds: string[] | null;
      offset?: number;
      limit?: number;
      orderVersion?: string;
      summary: FileChangeSummary;
    }>(
      "get_file_changes", {
      runId,
      ...(Array.isArray(execution) ? { executionIds: execution } : execution ? { executionId: execution } : {}),
      ...(pagination?.offset !== undefined ? { offset: pagination.offset } : {}),
      ...(pagination?.limit !== undefined ? { limit: pagination.limit } : {}),
    }, signal);
    const expectedId = typeof execution === "string" && execution ? execution : null;
    const optionalStrings = (value: unknown) => value === undefined ||
      (Array.isArray(value) && value.every(item => typeof item === "string"));
    if (!result || result.runId !== runId || result.executionId !== expectedId ||
      (!Array.isArray(execution) && result.executionIds !== null) ||
      (result.orderVersion !== undefined && typeof result.orderVersion !== "string") || !result.summary ||
      (result.summary.incomplete !== undefined && typeof result.summary.incomplete !== "boolean") ||
      !Array.isArray(result.summary.files) || result.summary.files.some(file =>
        !file || typeof file.path !== "string" || !["added", "modified", "deleted", "renamed"].includes(file.status) ||
        (file.oldPath !== undefined && typeof file.oldPath !== "string") ||
        (file.contentVersion !== undefined && typeof file.contentVersion !== "string") ||
        !optionalStrings(file.nodes) || !optionalStrings(file.executionIds) ||
        [file.additions, file.deletions].some(value => !Number.isSafeInteger(value) || value < 0)) ||
      [result.summary.totalFiles, result.summary.addedCount, result.summary.modifiedCount,
      result.summary.deletedCount, result.summary.renamedCount, result.summary.totalAdditions,
      result.summary.totalDeletions].some(value => !Number.isInteger(value) || value < 0)) {
      throw new Error("Invalid file changes response");
    }
    // Returned data must describe the requested execution scope.
    if (Array.isArray(execution) && (!Array.isArray(result.executionIds) ||
      result.executionIds.length !== execution.length || result.executionIds.some((id, index) => id !== execution[index]))) {
      throw new Error(t("后端不支持按执行范围读取文件变更，请更新后端后重试。"));
    }
    return result;
  },
  getFileDiff: (input: import("../types").FileDiffRequest, signal?: AbortSignal) =>
    request<import("../types").FileDiffResult>("get_file_diff", { ...input }, signal),
  getWorkspaceFilePreview: (runId: string, path: string, executionId?: string, signal?: AbortSignal) =>
    request<{ path: string; content: string | null }>("get_workspace_file_preview", { runId, path, executionId }, signal),
  openWorkspaceFile: (input: OpenWorkspaceFileRequest) =>
    request<{ path: string }>("open_workspace_file", { ...input }),
  getWorkspaceImage: (runId: string, path: string, executionId?: string, signal?: AbortSignal): Promise<Blob> =>
    readImage('get_workspace_image', { runId, path, ...(executionId ? { executionId } : {}) },
      /^image\/(?:png|jpeg|gif|webp|bmp|avif|x-icon|svg\+xml)$/i, signal),
  getReadImage: (runId: string, readImageId: string, signal?: AbortSignal): Promise<Blob> =>
    readImage('get_attachment_image', { runId, readImageId }, /^image\/(?:png|jpeg|gif|webp)$/i, signal),
  getAttachmentImage: (path: string, runId?: string, signal?: AbortSignal): Promise<Blob> =>
    readImage('get_attachment_image', { path, ...(runId ? { runId } : {}) }, /^image\/(?:png|jpeg|gif|webp)$/i, signal),
  getMergerPrompt: async (runId: string, executionId: string, signal?: AbortSignal): Promise<string> => {
    const res = await request<{ runId: string; executionId: string; prompt: string }>(
      "get_merger_prompt", { runId, executionId }, signal
    );
    return res.prompt;
  },
  getPlanningSnapshot: (planningId: string, repository: string, signal?: AbortSignal) =>
    request<Snapshot>("get_planning_snapshot", { planningId, repository }, signal),
  getPlanning: (planningId: string, signal?: AbortSignal) => request<PlanningSummary>("get_planning", { planningId }, signal),
  listPlannings: (repository?: string, signal?: AbortSignal) => request<PlanningSummary[]>("list_plannings", repository ? { repository } : {}, signal),
  activePlannings: (repository: string, signal?: AbortSignal) =>
    request<PlanningSummary[]>("list_plannings", { repository, activeOnly: true }, signal),
  searchConversations: (
    repository: string,
    query: string,
    options?: { role?: "all" | "user" | "assistant"; limit?: number; warm?: boolean },
    signal?: AbortSignal,
  ) =>
    request<ConversationSearchResponse>(
      "search_conversations",
      {
        repository,
        query,
        ...(options?.role && options.role !== "all" ? { role: options.role } : {}),
        ...(options?.limit !== undefined ? { limit: options.limit } : {}),
        ...(options?.warm ? { warm: true } : {}),
      },
      signal,
    ),
  control: createRunControl(body => request<Snapshot>("control", body)),
  editPlanner: (input: { runId: string; oldText: string; instruction: string; hasImages?: boolean; versionIndex?: number;
    messageTimestamp?: number; plannerSteerId?: string } &
    (import("../types").PlannerTurnSource | { planningId?: never; userTurnOffset?: never })) =>
    request<Snapshot>("edit_planner", input),
  editNode: (input: { runId: string; node: string; executionId: string; oldText: string; instruction: string; images?: import("../types").ImageAttachment[]; versionIndex?: number; userTurnOffset?: number }) =>
    request<Snapshot>("edit_node", input),
  inspectWorkspace: (path?: string | null) => request<WorkspaceDirectory | null>("detect_repository", { path: path || null }),
  async pickRepository(): Promise<WorkspaceDirectory | null> {
    const invoke = isTauriDesktop() ? getTauriInvoke() : null;
    if (invoke) {
      let picked: string | null | undefined;
      let nativePickerAvailable = true;
      try {
        picked = await invoke<string | null>("pick_desktop_folder", {
          prompt: t("请选择本地项目文件夹"),
        });
      } catch (err) {
        // Any IPC failure (missing command/permission, COM or AppKit error)
        // means the window-modal picker is unusable; use the backend picker.
        nativePickerAvailable = false;
        console.warn("Desktop folder picker failed or unavailable, fallback to backend picker", err);
      }
      if (nativePickerAvailable) {
        const path = picked?.trim();
        if (!path) return null;
        const info = await this.inspectWorkspace(path);
        if (!info) {
          throw new Error(t("所选目录「{0}」无法初始化为有效工作区。", path));
        }
        return info;
      }
    }
    try {
      const res = await request<{
        supported: boolean;
        repository: WorkspaceDirectory | null;
        cancelled: boolean;
      }>("pick_repository");
      if (res.supported) {
        if (res.cancelled) return null;
        return res.repository;
      }
    } catch (err) {
      if (err instanceof ApiRequestError && (err.code === "UNKNOWN_COMMAND" || err.status === 404)) {
        console.warn("Native file picker failed or unsupported, fallback to prompt", err);
      } else {
        throw err;
      }
    }
    const path = window.prompt(t("输入本地项目文件夹绝对路径（支持 Git 仓库或普通文件夹）"));
    if (!path?.trim()) return null;
    const info = await this.inspectWorkspace(path.trim());
    if (!info) throw new Error(t("无法加载该路径为有效工作区。"));
    return info;
  },
  resetWorkspace: async () => {
    const snapshot = await request<Snapshot>("reset_workspace");
    invalidateTranscriptCaches();
    return snapshot;
  },
  clearHistory: async () => {
    await request<void>("clear_history");
    invalidateTranscriptCaches();
  },
  deleteRun: async (runId: string) => {
    try {
      await request<void>("delete_run", { runId });
    } catch (error) {
      // A previous request or another tab may already have deleted this Run.
      // Still let the caller retire its stale card and cached transcript.
      if (!(error instanceof RunNotFoundError) || error.runId !== runId) throw error;
    }
    invalidateTranscriptCaches(runId);
  },
  deleteWorkspace: async (repository: string) => {
    const deleted = await request<string[]>("delete_workspace", { repository });
    for (const runId of deleted) invalidateTranscriptCaches(runId);
    const key = repository || "__default__";
    filesRequests.set(key, (filesRequests.get(key) ?? 0) + 1);
    skillsRequests.set(key, (skillsRequests.get(key) ?? 0) + 1);
    filesCache.delete(key);
    skillsCache.delete(key);
    return deleted;
  },
  listFiles: async (repository?: string, forceRefresh = false): Promise<string[]> => {
    const key = repository || "__default__";
    if (!forceRefresh && filesCache.has(key)) {
      return filesCache.get(key)!;
    }
    const ticket = (filesRequests.get(key) ?? 0) + 1;
    filesRequests.set(key, ticket);
    // A failed lookup is not an authoritative empty workspace. Let the
    // composer retry while retaining any previously successful cache.
    const res = await request<{ files: string[] }>("list_files", repository ? { repository } : {});
    const files = res?.files || [];
    if (filesRequests.get(key) === ticket) filesCache.set(key, files);
    return files;
  },
  listSkills: async (repository?: string, forceRefresh = false): Promise<SkillItem[]> => {
    const key = repository || "__default__";
    if (!forceRefresh && skillsCache.has(key)) {
      return skillsCache.get(key)!;
    }
    const ticket = (skillsRequests.get(key) ?? 0) + 1;
    skillsRequests.set(key, ticket);
    const res = await request<{ skills: SkillItem[] }>("list_skills", repository ? { repository } : {});
    const skills = res?.skills || [];
    // An empty refresh is authoritative too; removed skills must stay removed.
    if (skillsRequests.get(key) === ticket) skillsCache.set(key, skills);
    return skills;
  },
  writeWorkspaceFile: async (
    file: File,
    repository?: string,
    context?: { runId?: string; node?: string; attachmentId?: string }
  ): Promise<{ name: string; path: string }> => {
    const base64Data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    let res: { name: string; path: string };
    try {
      res = await request("write_workspace_attachment", {
        repository,
        filename: file.name,
        content: base64Data,
        runId: context?.runId || undefined,
        node: context?.node || undefined,
        attachmentId: context?.attachmentId,
      });
    } catch (error) {
      if (error instanceof ApiRequestError && error.code === "UNKNOWN_COMMAND") {
        throw new Error(t("后端不支持安全附件上传，请更新后端后重试。"));
      }
      throw error;
    }
    if (!isManagedAttachmentPath(res?.path)) {
      throw new Error(t("后端未返回安全的附件路径，请更新后端后重试。"));
    }
    return res;
  },
  deleteWorkspaceFile: async (
    filename: string,
    repository?: string,
    context?: { runId?: string; node?: string }
  ): Promise<void> => {
    await request<{ success: boolean }>("delete_workspace_attachment", {
      repository,
      filename,
      runId: context?.runId || undefined,
      node: context?.node || undefined,
    });
  },
};
