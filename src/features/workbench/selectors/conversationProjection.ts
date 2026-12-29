import { sameMergerTarget } from "../../../lib/actor";
import type { ChatMessage, GraphNode, MergerTarget, Snapshot } from "../../../types";
import {
  activeLocalNodeMessages, buildConversationTurns, claimRecordedTurns, indexConversationBranch, type ConversationBranch,
  openingVersions, versionIndexForEdit, versionsForEdit, type ConversationExecution, type ConversationTurnShape,
} from "../../../services/conversationBranch";
import type { ExecutionEventIndex } from "../../../services/executionIndex";

export interface ProjectionInput {
  state: Snapshot;
  index: ExecutionEventIndex;
  effectiveMessages: readonly ChatMessage[];
}

export type SerialTurn = ConversationTurnShape & { userMessage: ChatMessage };
type Kind = "node" | "serial" | MergerTarget;

function ownsMerger(branch: ConversationBranch, executionId: string, target: MergerTarget) {
  const writer = branch.mergers.get(executionId);
  return !!writer?.mergerTarget && !branch.order.has(executionId) && sameMergerTarget(writer.mergerTarget, target);
}

function recordedTurns({ state, index }: ProjectionInput, branch: ConversationBranch, node: string, kind: Kind, locals: ChatMessage[]) {
  const serial = kind === "serial";
  const merger = typeof kind !== "string";
  const events = merger
    ? index.visibleEvents.filter(event => !!event.execution_id && ownsMerger(branch, event.execution_id, kind) &&
      branch.input(event, false) === "merger")
    : (index.byNode.get(node) ?? []).filter(event => branch.input(event, serial, node) === "node");
  // Claim from a private copy so this selector never consumes the caller's rows.
  const remaining = locals.slice();
  const matched = claimRecordedTurns(remaining, events, event => index.executionId(state.nodes, event), index);
  const pending = merger ? undefined : state.nodes[node]?.pendingMessages;
  const pendingSequences = new Set(pending?.map(message => message.sequence));
  const recorded = events.map((event): ChatMessage => {
    const local = matched.get(event.sequence);
    const edit = event.type === "conversation_edited";
    const versions = edit ? versionsForEdit(state, event, index) : undefined;
    // Keep the durable queue identity even when the bubble uses an optimistic ID.
    const pendingSequence = event.type === "invalidated" && event.human && !event.prepared_session &&
      pending?.length === 1 && pending[0].sequence === event.sequence && state.nodes[node].status === "dirty"
      ? event.sequence : undefined;
    return {
      id: local?.id ?? `event-${event.sequence}`, parentId: null, role: "user", timestamp: local?.timestamp ?? event.timestamp,
      // A fast send receipt may be the first paint. An edit gets a new event
      // ID but replaces an already visible bubble, so never replay its entrance.
      animateAppear: edit || event.replaces_sequence !== undefined ? false : local?.animateAppear,
      text: event.instruction || "", images: event.images, files: local?.files, node, runId: state.runId,
      ...(merger ? { conversationKind: "merger" } : {}),
      executionId: index.executionId(state.nodes, event), steerRequestId: event.request_id,
      pendingExecution: pending && pendingSequences.has(event.sequence), pendingSequence,
      versions: versions ?? (serial ? undefined : local?.versions),
      currentVersionIndex: edit ? versionIndexForEdit(state, event, versions) : serial ? undefined : local?.currentVersionIndex,
      delivery: event.type === "node_messaged" || event.type === "steered" ? event.type : undefined,
    };
  });
  return { recorded, remaining };
}

/** A transcript edit can come from a cold row without a conversationKind.
 * A known execution owns that row, even when a task is named "merger". */
function localUsers({ state, effectiveMessages }: ProjectionInput, branch: ConversationBranch, node: string | undefined, kind: Kind) {
  const merger = typeof kind !== "string";
  return effectiveMessages.filter(message => {
    if (message.role !== "user" || message.plannerSteerId || message.plannerSource ||
        (message.runId && message.runId !== state.runId)) return false;
    if (kind !== "serial" && message.runId !== state.runId) return false;
    if (!merger && (kind === "node" || (node && message.node)) && message.node !== node) return false;
    // A continuation starts without an execution ID. Once its receipt
    // arrives it belongs to that writer, not to a later same-named conflict.
    if (merger) {
      const writer = message.executionId ?? branch.index.lookup(message)?.execution_id ?? message.mergerPredecessorId;
      return !!writer && message.conversationKind !== "task" && ownsMerger(branch, writer, kind);
    }
    if (message.executionId) {
      const task = branch.order.get(message.executionId);
      if (branch.mergers.has(message.executionId) || (task && node && task.node !== node)) return false;
    }
    return message.conversationKind !== "merger";
  });
}

export function canEditFollowUp(message: ChatMessage) {
  return message.delivery !== "node_messaged" && (!!message.executionId || message.pendingSequence !== undefined);
}

export function projectNodeMessages(input: ProjectionInput, node: string, merger: MergerTarget | false,
  branch = indexConversationBranch(input.state, input.index)) {
  const kind = merger || "node";
  const local = localUsers(input, branch, node, kind);
  const { recorded, remaining } = recordedTurns(input, branch, node, kind,
    merger ? local : activeLocalNodeMessages(local, input.state, node, false, branch));
  return [...recorded, ...remaining];
}

/** A replacement can own even the first attempt. Retries, passive messages
 * claimed together, and Merger continuations use the same turn assignment. */
export function projectTurns<T extends ConversationTurnShape>(
  initial: T, messages: ChatMessage[], executions: ConversationExecution[],
  createFollowUpTurn: (message: ChatMessage, executions: ConversationExecution[]) => T,
) {
  const first = executions[0];
  const claimed = first && messages.some(message => message.delivery !== "steered" && message.executionId === first.id);
  return buildConversationTurns<T>({
    initialTurn: { ...initial, executions: first && !claimed ? [first] : [] },
    messages, executions, createFollowUpTurn,
  });
}

export function projectSerialTurns(input: ProjectionInput, node: GraphNode | undefined, attempts: ConversationExecution[],
  branch = indexConversationBranch(input.state, input.index)): SerialTurn[] {
  const { state, index } = input;
  const goal: ChatMessage = { id: "msg-initial-goal", role: "user", text: state.originalGoal, images: index.serialImages };
  let messages = localUsers(input, branch, node?.id, "serial");
  const first = node && index.firstTurnEdits.get(node.id);
  const initialEdit = first && node && branch.byNode.get(node.id)?.cuts.has(first) && branch.keep(node.id, first) ? first : undefined;
  const hasGoal = goal.text || goal.images?.length || initialEdit?.images?.length;
  if (!messages.length && hasGoal) messages.push({ ...goal, parentId: null });
  // The route can be known before the server creates the Direct node.
  if (!node) return messages.map((userMessage, i) => ({
    id: userMessage.id, userMessage, isInitial: i === 0, executions: [], steerMessages: [],
  }));
  messages = activeLocalNodeMessages(messages, state, node.id, true, branch);
  // A follow-up can be the first cached entry after reload. The opening
  // itself never participates in matching a queued or in-flight instruction.
  if (hasGoal && (!messages.length || messages[0].node || messages[0].steerRequestId)) messages.unshift(goal);
  if (!messages.length) return [];
  let [opening, ...rest] = messages;
  if ((initialEdit || (!goal.text && goal.images?.length)) && opening.text !== node.task) {
    opening = { ...opening, text: node.task };
  }
  const { recorded, remaining } = recordedTurns(input, branch, node.id, "serial", rest);
  if (initialEdit) {
    // A local edit receipt precedes Started, so its cached versions cannot
    // own execution identities. Project the same chain as cold replay.
    const versions = openingVersions(state, initialEdit, index, opening.versions);
    const currentVersionIndex = versionIndexForEdit(state, initialEdit, versions);
    // An edit replaces all attachments. Missing images mean the user removed
    // them; the original opening images must not reappear on replay or retry.
    opening = { ...opening, timestamp: initialEdit.timestamp, images: initialEdit.images,
      files: versions[currentVersionIndex]?.files, versions, currentVersionIndex };
  } else if (!initialEdit && !opening.images?.length && goal.images?.length) {
    opening = { ...opening, images: goal.images };
  }
  return projectTurns<SerialTurn>({ id: opening.id, isInitial: true, userMessage: opening, executions: [] },
    [...recorded, ...remaining], attempts,
    (message, executions) => ({ id: message.id, isInitial: false, executions,
      userMessage: { ...message, executionId: executions[0]?.id ?? message.executionId } }));
}

export function retainedExecutionSteers(index: ExecutionEventIndex, execution: ConversationExecution) {
  // Retained, byte-bounded prefixes can only use their original durable rows.
  const inputs = index.steers.get(execution.id) ?? [];
  const retained = execution.retainedSteerSequences;
  return inputs.filter(event => retained?.has(event.sequence)).map<ChatMessage>(event => ({
    id: `event-${event.sequence}`, role: "user", text: event.instruction ?? "", node: execution.node, timestamp: event.timestamp,
    executionId: execution.id, images: event.images, delivery: "steered", steerRequestId: event.request_id,
  }));
}
