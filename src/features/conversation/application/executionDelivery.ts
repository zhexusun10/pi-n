import { localizeError, t } from "../../../i18n";
import { newExecutionSteer, withoutSteerIdentity } from "../../../lib/steerDelivery";
import { CompletedWithoutResultError, hasUnknownOutcome } from "../../../services/apiErrors";
import type { ComposerDestination } from "../domain/composerTarget";
import type { ComposerSubmission } from "./submission";
import type { ConversationPort } from "../../../services/conversationCommands";
import { indexExecutionEvents, mergerContinuationReceipt, queuedMessageStatus } from "../../../services/executionIndex";
import type { QueueOwner } from "../../../services/composerDrafts";
import { waitForRetry } from "../../../services/requestTimeout";
import { readConfirmedRun } from "./runPublication";
import type { ChatMessage, GraphEvent, Snapshot } from "../../../types";

type Target = Extract<ComposerDestination, { kind: "intervene" | "steer" | "continue" }>;
type Input = Pick<ComposerSubmission, "literalSlash" | "interrupt" | "mode" | "commandInstance">;

export function executionSubmission(message: ChatMessage, destination: Target, requestId: string) {
  const { kind, target } = destination;
  // Continuations name the previous writer. Only a live steer belongs to it.
  const row = kind === "steer" ? newExecutionSteer(message, target.executionId, requestId)
    : { ...withoutSteerIdentity(message), steerRequestId: requestId };
  return { ...row, runId: target.runId, node: target.node,
    ...(kind === "continue" && { mergerPredecessorId: target.executionId }),
    conversationKind: kind === "steer" ? destination.role : kind === "continue" ? "merger" as const : "task" as const };
}

export function needsReadBack(error: unknown) {
  return error instanceof CompletedWithoutResultError || hasUnknownOutcome(error);
}

// Pi acknowledges the queued prompt before its user message_start can be
// recorded. Only retry reads of that same pending input, never the send.
export async function recoverQueuedSend(error: unknown, conversation: Pick<ConversationPort, "snapshotForRun">,
  owner: QueueOwner, id: string, connection: AbortSignal, isDeleted: (runId: string) => boolean) {
  for (const delay of [0, 100, 200, 400, 800]) {
    if (delay) await waitForRetry(delay, connection).catch(() => { throw error; });
    if (isDeleted(owner.runId)) throw error;
    const snapshot = await readConfirmedRun(error, conversation, owner.runId, connection);
    if (isDeleted(owner.runId)) throw error;
    const status = queuedMessageStatus(snapshot, owner, id);
    if (status === "consumed") return snapshot;
    if (status !== "queued" && status !== "submitted" && status !== "accepted") break;
  }
  throw error;
}

type Delivery =
  | { outcome: "unknown" }
  | { outcome: "rejected"; message: string }
  | { outcome: "accepted"; receipt: Snapshot; sent?: GraphEvent; recovered: boolean };

/** A composer steer and a Merger edit have the same delivery protocol. A lost
 * response permits one scoped read, never another write. A later unrelated
 * event cannot acknowledge the request or return its draft to the user. */
export async function deliverExecutionInput(
  conversation: Pick<ConversationPort, "control" | "snapshotForRun">,
  destination: Target, submission: ChatMessage,
  { literalSlash, mode, interrupt, commandInstance }: Input,
  readBack: (runId: string) => Promise<Snapshot | undefined> = id => conversation.snapshotForRun(id),
): Promise<Delivery> {
  const { target, kind } = destination;
  const requestId = submission.steerRequestId;
  if (!requestId) throw new Error(t("执行记录与请求不匹配"));
  const fields = { requestId, instruction: submission.text, images: submission.images, literalSlash, streamingBehavior: mode };
  let receipt: Snapshot;
  let recovered = false;
  try {
    receipt = kind === "intervene"
      ? await conversation.control("intervene", { ...target, ...fields, ...(commandInstance && { commandInstance }) })
      : await conversation.control(kind === "continue" ? "continue_merger" : interrupt ? "interrupt_steer" : "steer",
          { ...target, ...fields });
    if (receipt?.runId !== target.runId) throw new CompletedWithoutResultError();
  } catch (error) {
    if (!needsReadBack(error)) throw error;
    const snapshot = await readBack(target.runId).catch(() => undefined);
    if (snapshot?.runId !== target.runId) return { outcome: "unknown" };
    receipt = snapshot;
    recovered = true;
  }
  const index = indexExecutionEvents(receipt);
  const sent = kind === "continue" ? mergerContinuationReceipt(receipt, target, submission) : index.lookup(submission);
  if (recovered && !sent) return { outcome: "unknown" };
  const status = sent && index.receiptFor(sent);
  if (status?.status === "failed") {
    return { outcome: "rejected", message: status.error ? t("提交失败：{0}", localizeError(status.error)) : t("提交失败") };
  }
  return { outcome: "accepted", receipt, sent, recovered };
}
