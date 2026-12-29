import { t } from "../i18n";
import { ownsStoppedDraft } from "../lib/steerDelivery";
import { createUuid } from "../lib/uuid";
import type { PlanMode, ReplyCheckpoint } from "../types";
import type { QueueOwner, QueuedMessageSelection } from "./composerDrafts";
import { ApiRequestError, CompletedWithoutResultError, hasUnknownOutcome, isTransientReadError } from "./apiErrors";
import { RequestTimeoutError, withRequestTimeout, throwIfAborted } from "./requestTimeout";
import { validDirectConfig } from "./configFields";
import { createRunControl } from "./runControls";
import type { ApiRequest, ApiSend } from "./apiTypes";
import type { Results } from "./apiPayloads";
import type { CommandInvocation } from "./composerCommands";
import type { RunQueries } from "./runQueries";

type Command = "start_direct" | "control" | "edit_planner" | "edit_node" | "branch_conversation" |
  "composer_command" | "composer_models" | "composer_rename" | "extension_command";
type Send = ApiSend<Command>;
/** The workbench may check the original Run after a lost reply, not
 * choose a different transport or submit arbitrary commands. */
export type ConversationPort = Pick<ReturnType<typeof createConversationCommands>,
  "startDirect" | "control" | "editNode" | "editPlanner" | "withdrawMessages" | "recoverStopped"> & Pick<RunQueries, "snapshotForRun">;

// Queue actions, stops and edits share attempt identity, not transport or
// polling state. Only the backend adapter binds these operations to HTTP.
export function createConversationCommands(request: Send) {
  const metadataTimeoutMs = 15_000;
  const composerCommand = <const B extends ApiRequest<"composer_command", { view: "None" }>>(fields: B) =>
    withRequestTimeout(signal => request("composer_command", fields, signal, null),
      fields.operation === "execute" ? 310_000 : metadataTimeoutMs,
      t("Pi 指令请求超时，请确认执行结果后再重试。"));
  return {
    async startDirect(input: ApiRequest<"start_direct">, signal?: AbortSignal) {
      // A structurally wider TypeScript object must not leak global settings.
      if (!validDirectConfig(input.config)) throw new Error("Invalid Direct configuration");
      return request("start_direct", input, signal);
    },
    control: createRunControl(body => request("control", body)),
    editPlanner: (input: ApiRequest<"edit_planner">) => request("edit_planner", input),
    editNode: (input: ApiRequest<"edit_node">) => request("edit_node", input),
    async withdrawMessages(owner: QueueOwner, requestId: string, queued?: QueuedMessageSelection) {
      const send = queued?.action === "send";
      const target = { ...owner, requestId, queuedMessageId: queued?.id };
      const call = (body: ApiRequest<"composer_command", { view: "Queue" }>, timeoutMs: number) =>
        withRequestTimeout(signal => request("composer_command", body, signal),
          timeoutMs, send ? t("Pi 指令请求超时，请确认执行结果后再重试。") : t("撤回请求超时，请重试以恢复已撤回的消息。"));
      let result: Results["Withdrawal"];
      try {
        result = send
          ? await call({ ...target, operation: "send_queued", queuedMessageId: queued.id }, 310_000)
          : await call({ ...target, operation: "withdraw" }, metadataTimeoutMs);
      } catch (error) {
        // A queue withdrawal has its own receipt. Once the bubble disappears
        // the user may have no way to choose this exact item again.
        if (send || !(hasUnknownOutcome(error) || error instanceof RequestTimeoutError ||
            error instanceof CompletedWithoutResultError || (error instanceof ApiRequestError && error.status >= 500))) {
          throw error;
        }
        for (let attempt = 0; ; attempt++) {
          try {
            // This operation can finish a proven removal or read its result.
            // It cannot issue a new Pi command, even if the original never arrived.
            result = await call({ ...target, operation: "recover_withdrawal" }, 3_000);
            break;
          } catch (failure) {
            if (failure instanceof ApiRequestError && failure.code === "OPERATION_OUTCOME_UNKNOWN") {
              // The backend fenced this request without a usable receipt.
              // Only a new user action may address the queue again.
              return { snapshot: null, messages: [] };
            }
            if (attempt >= 2 || !(hasUnknownOutcome(failure) || isTransientReadError(failure))) throw failure;
            await new Promise(resolve => setTimeout(resolve, 200 * (attempt + 1)));
          }
        }
      }
      if (result.snapshot?.runId !== target.runId || result.executionId !== target.executionId ||
          result.planningId !== target.planningId || !Array.isArray(result.messages)) throw new Error(t("执行记录与请求不匹配"));
      return result;
    },
    async recoverStopped(runId: string, node: string, executionId: string, signal: AbortSignal, requestId = createUuid()) {
      // Only terminal withdrawals are durable. All drain checks and retries
      // share that receipt's ID; a missed response must not claim another queue.
      const body = { operation: "recover_stopped", runId, node, executionId, requestId } as const;
      for (const delay of [0, 100, 200, 400, 800, 1600, 2000, 2000, 2000]) {
        throwIfAborted(signal);
        if (delay) await new Promise<void>((resolve, reject) => {
          const cancel = () => { clearTimeout(timer); reject(signal.reason); };
          const timer = setTimeout(() => { signal.removeEventListener("abort", cancel); resolve(); }, delay);
          signal.addEventListener("abort", cancel, { once: true });
        });
        let result: Results["PendingOrStoppedQueue"];
        try {
          result = await request("composer_command", body, signal, 3_000);
        } catch (error) {
          // Retry the same receipt lookup, never the original Stop or send.
          if (signal.aborted || !isTransientReadError(error)) throw error;
          continue;
        }
        if (result.pending === true) continue;
        if (result.pending !== false || result.executionId !== executionId || result.snapshot?.runId !== runId ||
            !Array.isArray(result.messages) ||
            (result.messages.length && !ownsStoppedDraft(result.snapshot, node, executionId, requestId))) {
          throw new Error(t("执行记录与请求不匹配"));
        }
        return result;
      }
      throw new RequestTimeoutError(t("后端响应超时，请稍后重试。"));
    },
    composerModels: (fields: ApiRequest<"composer_models">) => request("composer_models", fields),
    branchConversation: (runId: string, checkpoint?: ReplyCheckpoint, mode?: PlanMode) =>
      request("branch_conversation", { runId, checkpoint, mode }),
    composerRename: (fields: ApiRequest<"composer_rename">) => request("composer_rename", fields),
    extensionCommand: <const B extends ApiRequest<"extension_command">>(fields: B) => withRequestTimeout(
      signal => request("extension_command", fields, signal, null),
      fields.operation === "catalog" ? (fields.sessionRunId ? 310_000 : 35_000) : metadataTimeoutMs,
      t("Pi 指令请求超时，请确认执行结果后再重试。")),
    composerCommand,
    // One consumer owns each invocation. A lost response or rejected delivery
    // leaves the cursor unchanged, even when interval ticks overlap.
    composerEvents(address: QueueOwner & CommandInvocation,
      consume: (events: Results["CommandEvents"]) => void | Promise<void>) {
      const owner = { ...address };
      let cursor = 0;
      let pending: Promise<void> | undefined;
      const poll = () => pending ??= composerCommand({ ...owner, operation: "poll", cursor })
        .then(async events => {
          if (!Array.isArray(events)) throw new Error("Invalid composer events");
          const count = events.length;
          await consume(events);
          cursor += count;
        }).finally(() => { pending = undefined; });
      return {
        poll,
        async finish() {
          // The last RPC acknowledgement may race an earlier, empty poll.
          await pending?.catch(() => {});
          try { await poll(); }
          catch (error) {
            if (!isTransientReadError(error)) throw error;
            await poll();
          }
        },
      };
    },
  };
}
