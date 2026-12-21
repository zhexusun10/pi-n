import type { ChatMessage, GraphNode, Snapshot } from "../../../types";
import { numberSteers } from "../../../lib/steerPositions";
import {
  activeLocalNodeMessages, activeNodeEventFilter, buildConversationTurns, claimRecordedTurns,
  versionIndexForEdit, versionsForEdit, type ConversationExecution, type ConversationTurnShape,
} from "../../../services/conversationBranch";
import type { ExecutionEventIndex } from "../../../services/executionIndex";

export interface ProjectionInput {
  state: Snapshot;
  index: ExecutionEventIndex;
  effectiveMessages: readonly ChatMessage[];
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
  const remaining = locals.map(message => {
    // Older resends sometimes kept the superseded event's display ID. That
    // must not give the two rows one React key or editor target.
    if (!message.steerRequestId || !message.id.startsWith("event-")) return message;
    const source = index.bySequence.get(Number(message.id.slice(6)));
    return source?.request_id === message.steerRequestId ? message : { ...message, id: `msg-${message.steerRequestId}` };
  });
  const matched = claimRecordedTurns(remaining, events, event => index.executionId(state.nodes, event));
  const pending = merger ? undefined : state.nodes[node]?.pendingMessages;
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
      ...(merger ? { conversationKind: "merger" } : {}),
      executionId: index.executionId(state.nodes, event), steerRequestId: event.request_id,
      pendingExecution: pending && pendingSequences.has(event.sequence),
      versions: versions ?? (serial ? undefined : local?.versions),
      currentVersionIndex: edit ? versionIndexForEdit(state, event, versions) : serial ? undefined : local?.currentVersionIndex,
      delivery: event.type === "node_messaged" || event.type === "steered" ? event.type : undefined,
    };
  });
  return { recorded, remaining };
}

/** A transcript edit can come from a cold row without a conversationKind.
 * A known execution owns that row, even when a task is named "merger". */
function localUsers({ state, effectiveMessages }: ProjectionInput, node: string | undefined, kind: Kind) {
  const merger = kind === "merger";
  const mergerIds = new Set(state.mergers?.map(execution => execution.id));
  return effectiveMessages.filter(message => {
    if (message.role !== "user" || message.plannerSteerId || message.plannerSource ||
        (message.runId && message.runId !== state.runId)) return false;
    if (kind !== "serial" && (message.node !== node || message.runId !== state.runId)) return false;
    if (node && message.node && message.node !== node) return false;
    if (message.executionId && mergerIds.has(message.executionId)) return merger && message.conversationKind !== "task";
    return (message.conversationKind === "merger") === merger;
  });
}

export function projectNodeMessages(input: ProjectionInput, node: string, merger: boolean) {
  const kind = merger ? "merger" : "node";
  const local = localUsers(input, node, kind);
  const { recorded, remaining } = recordedTurns(input, node, kind,
    merger ? local : activeLocalNodeMessages(local, input.state, node));
  return numberSteers([...recorded, ...remaining]);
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
  const { state, index } = input;
  const goal: ChatMessage = { id: "msg-initial-goal", role: "user", text: state.originalGoal, images: index.serialImages };
  let messages = localUsers(input, node?.id, "serial");
  const initialEdit = node && index.firstTurnEdits.get(node.id);
  const hasGoal = goal.text || goal.images?.length || initialEdit?.images?.length;
  if (!messages.length && hasGoal) messages.push({ ...goal, parentId: null });
  // The route can be known before the server creates the Direct node.
  if (!node) return messages.map((userMessage, i) => ({
    id: userMessage.id, userMessage, isInitial: i === 0, executions: [], steerMessages: [],
  }));
  messages = activeLocalNodeMessages(messages, state, node.id, true);
  // A follow-up can be the first cached entry after reload. The opening
  // itself never participates in matching a queued or in-flight instruction.
  if (hasGoal && (!messages.length || messages[0].node || messages[0].steerRequestId)) messages.unshift(goal);
  if (!messages.length) return [];
  let [opening, ...rest] = messages;
  if ((initialEdit || (!goal.text && goal.images?.length)) && opening.text !== node.task) {
    opening = { ...opening, text: node.task };
  }
  const { recorded, remaining } = recordedTurns(input, node.id, "serial", rest);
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
    numberSteers([...recorded, ...remaining]), attempts,
    (message, executions) => ({ id: message.id, isInitial: false, executions,
      userMessage: { ...message, executionId: executions[0]?.id ?? message.executionId } }));
}

export function retainedExecutionSteers(index: ExecutionEventIndex, execution: ConversationExecution) {
  // Retained, byte-bounded prefixes can only use their original durable rows.
  const inputs = index.steers.get(execution.id) ?? [];
  const retained = execution.retainedSteerSequences;
  return numberSteers((retained ? inputs.filter(event => retained.has(event.sequence)) : inputs).map(event => ({
    id: `event-${event.sequence}`, role: "user", text: event.instruction ?? "", node: execution.node, timestamp: event.timestamp,
    executionId: execution.id, images: event.images, delivery: "steered", steerRequestId: event.request_id,
  })));
}
