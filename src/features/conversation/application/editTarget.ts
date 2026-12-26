import { t } from "../../../i18n";
import { executionIdForMessage, executionIdForVersion, nodeConversationExecutions } from "../../../services/conversationBranch";
import type { ChatMessage, Snapshot } from "../../../types";
import { executionDestination } from "../domain/composerTarget";
import { indexExecutionEvents } from "../../../services/executionIndex";
import type { MessageEdit } from "./submission";

const unavailable = () => new Error(t("无法定位这条消息对应的 Pi 会话。请重新加载对话后重试。"));

/** The opening has no durable byte cursor. A newer branch can have the
 * same text and the same bubble ID, even after replacing all its images. */
export function assertOpeningUnchanged(state: Snapshot, branchSequence: number, node?: string) {
  if (state.events.some(event => event.sequence > branchSequence && event.first_turn && (
    node === undefined ? event.type === "planner_conversation_edited"
      : event.type === "conversation_edited" && event.target === node
  ))) throw new Error(t("执行记录与请求不匹配"));
}

/** A Merger edit is another steer or an explicit continuation. Do not
 * turn a steer into a continuation if the writer failed during conversion. */
export function mergerEditTarget(state: Snapshot, edit: MessageEdit, node: string, executionId: string) {
  const writer = state.mergers?.find(item => item.id === executionId && item.node === node);
  if (!writer) throw unavailable();
  const current = executionDestination(state, indexExecutionEvents(state).stopped, "merger", writer.node, writer);
  if (current?.kind !== "continue" && current?.kind !== "steer") throw new Error(t("merger 已结束，只能查看执行记录"));
  // Only a version switch resolves the writer synchronously. Both the
  // editor opening and Save must refer to the same live writer and mode.
  const clicked = edit.kind === "version" ? current : edit.session?.destination;
  const saved = edit.kind === "version" ? current : edit.cursor?.destination;
  if ([clicked, saved].some(destination => !destination || destination.kind !== current.kind ||
      destination.target.executionId !== writer.id || destination.target.node !== writer.node ||
      (destination.kind === "steer" && destination.role !== "merger"))) {
    throw new Error(t("执行记录与请求不匹配"));
  }
  return current;
}

/** A selected version may deliberately address a superseded writer. A log
 * cursor stays bound to its own writer. Only an old unbound message can
 * recover an execution from a unique instruction match. */
export function nodeEditTarget(state: Snapshot, node: string, message: ChatMessage, original: string,
  opening: boolean, versionIndex?: number) {
  if (opening && versionIndex === undefined) {
    const first = nodeConversationExecutions(state, node)[0];
    if (!first || !["completed", "failed", "paused"].includes(first.status)) {
      throw new Error(t("请等待当前执行结束后再修改初始消息。"));
    }
    return { node, executionId: first.id, oldText: state.originalGoal };
  }
  const superseded = (id: string) => state.supersededExecutionIds?.includes(id);
  let id: string | undefined;
  if (versionIndex !== undefined) {
    id = message.versions?.[versionIndex]?.executionId ?? executionIdForVersion(state, node, original);
  } else {
    const sequence = message.id.startsWith("event-") ? Number(message.id.slice(6)) : NaN;
    const event = Number.isInteger(sequence) ? state.events.find(item => item.sequence === sequence) : undefined;
    id = event ? executionIdForMessage(state, event) ?? message.executionId
      : message.executionId ?? executionIdForVersion(state, node, original);
    if (message.userTurnOffset === undefined && id && superseded(id)) {
      const active = executionIdForVersion(state, node, original);
      if (active && !superseded(active)) id = active;
      else if (!nodeConversationExecutions(state, node).some(item => item.id === id && item.historyEndOffset !== undefined)) {
        throw unavailable();
      }
    }
  }
  const execution = state.executions.find(item => item.id === id);
  if (!execution || execution.node !== node || !["completed", "failed", "paused", "running"].includes(execution.status)) {
    throw unavailable();
  }
  return { node, executionId: execution.id, oldText: original,
    ...(versionIndex === undefined ? { userTurnOffset: message.userTurnOffset } : { versionIndex }) };
}
