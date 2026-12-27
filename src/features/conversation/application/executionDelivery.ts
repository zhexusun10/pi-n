import { localizeError, t } from "../../../i18n";
import { newExecutionSteer, withoutSteerIdentity } from "../../../lib/steerDelivery";
import { CompletedWithoutResultError, hasUnknownOutcome } from "../../../services/apiErrors";
import type { ComposerDestination } from "../domain/composerTarget";
import type { ComposerSubmission } from "./submission";
import type { ConversationPort } from "../../../services/conversationCommands";
import { indexExecutionEvents, mergerContinuationReceipt } from "../../../services/executionIndex";
import type { ChatMessage, GraphEvent, Snapshot } from "../../../types";

type Target = Extract<ComposerDestination, { kind: "intervene" | "steer" | "continue" }>;
type Input = Pick<ComposerSubmission, "literalSlash" | "interrupt" | "mode" | "commandInstance">;

export function executionSubmission(message: ChatMessage, destination: Target, requestId: string) {
  const { kind, target } = destination;
  // Continuations name the previous writer. Only a live steer belongs to it.
  const row = kind === "steer" ? newExecutionSteer(message, target.executionId, requestId)
    : { ...withoutSteerIdentity(message), steerRequestId: requestId };
  return { ...row, runId: target.runId, node: target.node,
    conversationKind: kind === "steer" ? destination.role : kind === "continue" ? "merger" as const : "task" as const };
}

export function needsReadBack(error: unknown) {
  return error instanceof CompletedWithoutResultError || hasUnknownOutcome(error);
}

type Delivery =
  | { outcome: "unknown"; error: unknown }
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
  let failure: { error: unknown } | undefined;
  try {
    receipt = kind === "intervene"
      ? await conversation.control("intervene", { ...target, ...fields, ...(commandInstance && { commandInstance }) })
      : await conversation.control(kind === "continue" ? "continue_merger" : interrupt ? "interrupt_steer" : "steer",
          { ...target, ...fields });
    if (receipt?.runId !== target.runId) throw new CompletedWithoutResultError();
  } catch (error) {
    if (!needsReadBack(error)) throw error;
    const snapshot = await readBack(target.runId).catch(() => undefined);
    if (snapshot?.runId !== target.runId) return { outcome: "unknown", error };
    receipt = snapshot;
    failure = { error };
  }
  const index = indexExecutionEvents(receipt);
  const sent = kind === "continue" ? mergerContinuationReceipt(receipt, target, submission) : index.lookup(submission);
  if (failure && !sent) return { outcome: "unknown", error: failure.error };
  const status = sent && index.receiptFor(sent);
  if (status?.status === "failed") {
    return { outcome: "rejected", message: status.error ? t("提交失败：{0}", localizeError(status.error)) : t("提交失败") };
  }
  return { outcome: "accepted", receipt, sent, recovered: !!failure };
}
