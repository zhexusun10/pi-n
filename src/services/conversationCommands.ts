import { t } from "../i18n";
import { executionQueueKind } from "../lib/steerDelivery";
import { createUuid } from "../lib/uuid";
import type { ImageAttachment, PlanMode, PlannerTurnSource, ReplyCheckpoint, Snapshot } from "../types";
import { WithdrawalUnconfirmed, type QueueOwner, type QueuedMessageSelection, type RecalledMessage } from "./composerDrafts";
import type { LiveComposerCommand } from "./composerCommands";
import { ApiRequestError, CompletedWithoutResultError, hasUnknownOutcome, isTransientReadError } from "./apiErrors";
import { RequestTimeoutError, withRequestTimeout } from "./requestTimeout";
import { createRunControl } from "./runControls";
import type { BranchEdit } from "./apiContract.generated";
import type { RunQueries } from "./runQueries";

type Command = "control" | "edit_planner" | "edit_node" | "branch_conversation" |
  "composer_command" | "composer_models" | "composer_rename" | "extension_command";
type Send = <T>(command: Command, body: Record<string, unknown>, signal?: AbortSignal, timeoutMs?: number | null) => Promise<T>;
/** The workbench may check the original Run after a lost reply, not
 * choose a different transport or submit arbitrary commands. */
export type ConversationPort = Pick<ReturnType<typeof createConversationCommands>,
  "control" | "editNode" | "editPlanner" | "withdrawMessages" | "recoverStopped"> & Pick<RunQueries, "snapshotForRun">;

type QueueReply = { snapshot: Snapshot; messages: RecalledMessage[]; planningId?: string; executionId?: string };
type StoppedQueue = { pending: true } |
  { pending: false; executionId: string; messages: RecalledMessage[]; snapshot: Snapshot };

// Queue actions, stops and edits share attempt identity, not transport or
// polling state. Only the backend adapter binds these operations to HTTP.
export function createConversationCommands(request: Send) {
  const metadataTimeoutMs = 15_000;
  return {
    control: createRunControl(body => request<Snapshot>("control", body)),
    editPlanner: (input: BranchEdit & { requestId?: string; images?: ImageAttachment[];
      messageTimestamp?: number; plannerSteerId?: string } &
      (PlannerTurnSource | { planningId?: never; userTurnOffset?: never })) =>
      request<Snapshot>("edit_planner", input),
    editNode: (input: BranchEdit & { node: string; executionId: string; images?: ImageAttachment[]; userTurnOffset?: number }) =>
      request<Snapshot>("edit_node", input),
    async withdrawMessages(owner: QueueOwner, requestId: string, queued?: QueuedMessageSelection) {
      const send = queued?.action === "send";
      const target = { ...owner, requestId, queuedMessageId: queued?.id };
      const call = (operation: "send_queued" | "withdraw" | "recover_withdrawal", timeoutMs: number) =>
        withRequestTimeout(signal => request<QueueReply>("composer_command", { ...target, operation }, signal),
          timeoutMs, send ? t("Pi 指令请求超时，请确认执行结果后再重试。") : t("撤回请求超时，请重试以恢复已撤回的消息。"));
      let result: QueueReply;
      try {
        result = await call(send ? "send_queued" : "withdraw", send ? 310_000 : metadataTimeoutMs);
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
            result = await call("recover_withdrawal", 3_000);
            break;
          } catch (failure) {
            if (failure instanceof ApiRequestError && failure.code === "OPERATION_OUTCOME_UNKNOWN") {
              throw new WithdrawalUnconfirmed(t("撤回结果未确认。请先检查对话，下一次撤回将针对当前队列。"), { cause: failure });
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
          const lost = hasUnknownOutcome(error) && error.cause instanceof TypeError;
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
    composerCommand: <T = unknown>(fields: LiveComposerCommand) => withRequestTimeout(
      signal => request<T>("composer_command", fields, signal, null), fields.operation === "execute" ? 310_000 : metadataTimeoutMs,
      t("Pi 指令请求超时，请确认执行结果后再重试。")),
  };
}
