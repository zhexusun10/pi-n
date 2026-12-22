import { t } from "../i18n";
import { executionQueueKind } from "../lib/steerDelivery";
import { createUuid } from "../lib/uuid";
import type { ImageAttachment, PlanMode, PlannerTurnSource, ReplyCheckpoint, Snapshot } from "../types";
import type { QueueOwner, QueuedMessageSelection, RecalledMessage } from "./composerDrafts";
import type { LiveComposerCommand } from "./composerCommands";
import { hasUnknownOutcome, isTransientReadError } from "./apiErrors";
import { RequestTimeoutError, withRequestTimeout } from "./requestTimeout";
import { createRunControl } from "./runControls";
import type { RunQueries } from "./runQueries";

type Command = "control" | "edit_planner" | "edit_node" | "branch_conversation" |
  "composer_command" | "composer_models" | "composer_rename" | "extension_command";
type Send = <T>(command: Command, body: Record<string, unknown>, signal?: AbortSignal, timeoutMs?: number | null) => Promise<T>;
/** The workbench may check the original Run after a lost reply, not
 * choose a different transport or submit arbitrary commands. */
export type ConversationPort = Pick<ReturnType<typeof createConversationCommands>,
  "control" | "editNode" | "editPlanner" | "withdrawMessages" | "recoverStopped"> & Pick<RunQueries, "snapshotForRun">;

type StoppedQueue = { pending: true } |
  { pending: false; executionId: string; messages: RecalledMessage[]; snapshot: Snapshot };

// Queue actions, stops and edits share attempt identity, not transport or
// polling state. Only the backend adapter binds these operations to HTTP.
export function createConversationCommands(request: Send) {
  const metadataTimeoutMs = 15_000;
  return {
    control: createRunControl(body => request<Snapshot>("control", body)),
    editPlanner: (input: { runId: string; oldText: string; instruction: string; hasImages?: boolean; versionIndex?: number;
      messageTimestamp?: number; plannerSteerId?: string } &
      (PlannerTurnSource | { planningId?: never; userTurnOffset?: never })) =>
      request<Snapshot>("edit_planner", input),
    editNode: (input: { runId: string; node: string; executionId: string; oldText: string; instruction: string; images?: ImageAttachment[]; versionIndex?: number; userTurnOffset?: number }) =>
      request<Snapshot>("edit_node", input),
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
