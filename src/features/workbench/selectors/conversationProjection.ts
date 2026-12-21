import type { ChatMessage, GraphNode, Snapshot } from "../../../types";
import { numberSteers } from "../../../lib/steerPositions";
import { steerRollbackKey } from "../../../lib/steerDelivery";
import {
  activeLocalNodeMessages, activeNodeEventFilter, buildConversationTurns, claimRecordedTurns,
  versionIndexForEdit, versionsForEdit, type ConversationExecution, type ConversationTurnShape,
} from "../../../services/conversationBranch";
import type { ExecutionEventIndex } from "../../../services/executionIndex";

export interface ProjectionInput {
  state: Snapshot;
  index: ExecutionEventIndex;
  effectiveMessages: readonly ChatMessage[];
  rolledBackSteerKeys: ReadonlySet<string>;
}

export type SerialTurn = ConversationTurnShape & { userMessage: ChatMessage };
type Kind = "node" | "merger" | "serial";

/** A Merger and a literal task can have the same wire node name. Keep their
 * executions separate; Direct can also receive messages before its first start. */
function recordedTurns({ state, index }: ProjectionInput, node: string, kind: Kind, locals: ChatMessage[]) {
  const serial = kind === "serial";
  const merger = kind === "merger";
  const attempts = merger ? state.mergers ?? [] : state.executions;
  const ids = serial ? undefined : new Set(attempts.filter(attempt => attempt.node === node).map(attempt => attempt.id));
  // Direct accepts input before the first attempt exists. Exclude only known
  // Merger executions rather than requiring a task attempt for every receipt.
  const mergerIds = serial && state.mergers?.length ? new Set(state.mergers.map(item => item.id)) : undefined;
  const inGraph = state.graph.nodes.some(item => item.id === node);
  const active = merger ? undefined : activeNodeEventFilter(state, node);
  const events = state.events.filter(event => {
    if (event.type === "steered" && event.node === node) {
      if (event.execution_id && mergerIds?.has(event.execution_id)) return false;
      return (!ids || (!!event.execution_id && ids.has(event.execution_id))) && (!active || active(event));
    }
    if (!active) return false;
    if (event.type === "node_messaged") return event.node === node && (serial || inGraph) && active(event);
    if (event.target !== node) return false;
    const hasContent = !!event.instruction || !!event.images?.length;
    if (event.type === "invalidated") return event.human && (serial ? hasContent : inGraph) && active(event);
    if (event.type !== "conversation_edited" || event.first_turn) return false;
    return (ids ? event.nodes?.includes(node) && ids.has(event.from_execution_id ?? "") : hasContent) && active(event);
  });
  // Exact receipts take precedence over text/ordinal matching. Claim from a
  // private copy so this selector never consumes the caller's optimistic rows.
  const remaining = locals.filter(message => message.node === node);
  const matched = claimRecordedTurns(remaining, events);
  const pending = state.nodes[node]?.pendingMessages;
  const pendingSequences = new Set(pending?.map(message => message.sequence));
  const recorded = events.map((event): ChatMessage => {
    const local = matched.get(event.sequence);
    const edit = event.type === "conversation_edited";
    const versions = edit ? versionsForEdit(state, event, index) : undefined;
    return {
      id: local?.id ?? `event-${event.sequence}`, parentId: null, role: "user", timestamp: local?.timestamp ?? event.timestamp,
      // A fast receipt can land in the same commit as the optimistic send.
      animateAppear: local?.animateAppear,
      text: event.instruction || "", images: event.images, files: local?.files, node, runId: state.runId,
      executionId: index.executionId(state.nodes, event), steerRequestId: event.request_id,
      pendingExecution: pending && pendingSequences.has(event.sequence),
      versions: versions ?? (serial ? undefined : local?.versions),
      currentVersionIndex: edit ? versionIndexForEdit(state, event, versions) : serial ? undefined : local?.currentVersionIndex,
      delivery: event.type === "node_messaged" || event.type === "steered" ? event.type : undefined,
    };
  });
  return { recorded, remaining, matched };
}

function visibleMessages(messages: ChatMessage[], rolledBack: ReadonlySet<string>) {
  return numberSteers(messages).filter(message => {
    const key = steerRollbackKey(message);
    return !key || !rolledBack.has(key);
  });
}

export function projectNodeMessages(input: ProjectionInput, node: string, merger: boolean) {
  const { state, effectiveMessages, rolledBackSteerKeys } = input;
  const local = effectiveMessages.filter(message => message.role === "user" && message.node === node &&
    message.runId === state.runId && (message.conversationKind === "merger") === merger);
  const { recorded, remaining } = recordedTurns(input, node, merger ? "merger" : "node",
    merger ? local : activeLocalNodeMessages(local, state, node));
  return visibleMessages([...recorded, ...remaining], rolledBackSteerKeys);
}

/** A replacement can own even the first attempt. Retries, passive messages
 * claimed together, and Merger continuations use the same turn assignment. */
export function projectTurns<T extends ConversationTurnShape>(
  initial: T, messages: ChatMessage[], executions: ConversationExecution[],
  createFollowUpTurn: (message: ChatMessage, executions: ConversationExecution[]) => T,
  allowSteerContinuation = false,
) {
  const first = executions[0];
  const claimed = first && messages.some(message => message.delivery !== "steered" && message.executionId === first.id);
  return buildConversationTurns<T>({
    initialTurn: { ...initial, executions: first && !claimed ? [first] : [] },
    messages, executions, createFollowUpTurn, allowSteerContinuation,
  });
}

export function projectSerialTurns(input: ProjectionInput, node: GraphNode | undefined, attempts: ConversationExecution[]): SerialTurn[] {
  const { state, index, effectiveMessages, rolledBackSteerKeys } = input;
  const goal: ChatMessage = { id: "msg-initial-goal", role: "user", text: state.originalGoal, images: index.serialImages };
  let messages = effectiveMessages.filter(message => message.conversationKind !== "merger");
  const initialEdit = node && index.firstTurnEdits.get(node.id);
  const hasGoal = goal.text || goal.images?.length || initialEdit?.images?.length;
  if (!messages.length && hasGoal) messages.push({ ...goal, parentId: null });
  // The route can be known before the server creates the Direct node.
  if (!node) return messages.map((userMessage, i) => ({
    id: userMessage.id, userMessage, isInitial: i === 0, executions: [], steerMessages: [],
  }));
  messages = activeLocalNodeMessages(messages, state, node.id, true);
  if ((initialEdit || (!goal.text && goal.images?.length)) && messages[0] && !messages[0].node && messages[0].text !== node.task) {
    messages[0] = { ...messages[0], text: node.task };
  }
  const { recorded, matched } = recordedTurns(input, node.id, "serial", messages);
  if (matched.size) {
    const replaced = new Set(Array.from(matched.values(), message => message.id));
    messages = messages.filter(message => !replaced.has(message.id));
  }
  // After reload the first available local message may be a follow-up.
  if ((!messages.length || messages[0].node === node.id) && hasGoal) messages.unshift(goal);
  if (!messages.length) return [];
  let [opening, ...rest] = messages;
  if (initialEdit && !opening.versions) {
    const versions = versionsForEdit(state, initialEdit, index);
    // An edit replaces all attachments. Missing images mean the user removed
    // them; the original routed images must not reappear on replay or retry.
    opening = { ...opening, timestamp: initialEdit.timestamp, images: initialEdit.images,
      versions, currentVersionIndex: versionIndexForEdit(state, initialEdit, versions) };
  } else if (!initialEdit && !opening.images?.length && goal.images?.length) {
    opening = { ...opening, images: goal.images };
  }
  return projectTurns<SerialTurn>({ id: opening.id, isInitial: true, userMessage: opening, executions: [] },
    visibleMessages([...recorded, ...rest], rolledBackSteerKeys), attempts,
    (message, executions) => ({ id: message.id, isInitial: false, executions,
      userMessage: { ...message, executionId: executions[0]?.id ?? message.executionId } }));
}

export function retainedExecutionSteers(index: ExecutionEventIndex, execution: ConversationExecution) {
  // Retained, byte-bounded prefixes can only use their original durable rows.
  return numberSteers((index.steers.get(execution.id) ?? []).map(event => ({
    id: `event-${event.sequence}`, role: "user", text: event.instruction ?? "", node: execution.node, timestamp: event.timestamp,
    executionId: execution.id, images: event.images, delivery: "steered", steerRequestId: event.request_id,
  })));
}
