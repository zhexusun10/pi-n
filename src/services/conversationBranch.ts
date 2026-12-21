import type { ChatMessage, ChatMessageVersion, Execution, FileAttachment, GraphEvent, ImageAttachment, Snapshot } from "../types";
import { nodeInstructionText, recordedMessageLookup, sameImages, withoutSteerIdentity } from "../lib/steerDelivery";
import { positionCounter, textKey, type Position } from "../lib/steerPositions";
import { indexExecutionEvents } from "./executionIndex";

export function openingEditTime(events: readonly GraphEvent[], type: "conversation_edited" | "planner_conversation_edited") {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.type === type && event.first_turn) return event.timestamp;
  }
}

function editBoundary(edit: GraphEvent, node: string | undefined, events: readonly GraphEvent[]): number {
  if (!node || edit.target === node) return edit.from_event_sequence ?? edit.sequence;
  // An upstream edit invalidates descendant turns after its anchor. Event
  // sequences distinguish turns recorded in the same millisecond.
  return events.find(event => event.type === "started" &&
    event.execution?.id === edit.from_execution_id)?.sequence ?? edit.sequence;
}

function isEventAbandonedByEdit(event: GraphEvent, from: number, to: number, node?: string): boolean {
  return event.sequence >= from && event.sequence < to &&
    (!node || event.node === node || event.target === node);
}

/** Current copies use the receipt or edit sequence. Older edits retired the
 * request but kept the source display ID. Follow that explicit link only for
 * these copies; never cut an unacknowledged request by its display ID/text. */
function localHistory(events: GraphEvent[]) {
  const index = indexExecutionEvents(events);
  const lookup = recordedMessageLookup(events, event => index.executionId({}, event));
  const edits = new Map<string, GraphEvent>();
  for (const edit of events) {
    if (edit.type !== "conversation_edited" || edit.from_event_sequence === undefined) continue;
    const source = index.bySequence.get(edit.from_event_sequence);
    if (!source || source.type === "conversation_edited" || (source.node ?? source.target) !== edit.target) continue;
    if (source.instruction === edit.instruction && sameImages(source.images, edit.images)) continue;
    edits.set(`event-${source.sequence}`, edit);
    if (source.request_id) edits.set(`msg-${source.request_id}`, edit);
  }
  return (message: ChatMessage) => {
    if (!message.steerRequestId && !message.delivery) {
      const edit = edits.get(message.id);
      if (edit && (!message.node || message.node === edit.target) && sameImages(message.images, edit.images) &&
          nodeInstructionText(message.text) === nodeInstructionText(edit.instruction ?? "")) return edit;
    }
    return lookup(message);
  };
}

export function localMessagesAfterEdit(
  messages: ChatMessage[],
  edit: GraphEvent,
  events: GraphEvent[],
  keepOpening = false,
  node = edit.target,
  lookup = localHistory(events),
): ChatMessage[] {
  const from = editBoundary(edit, node, events);
  const first = edit.first_turn && edit.target === node;
  const boundary = edit.target === node && edit.from_event_sequence !== undefined
    ? messages.findIndex(message => lookup(message)?.sequence === from) : -1;
  const retained = messages.filter((message, index) => {
    if (keepOpening && index === 0 && !message.node) return true;
    const event = lookup(message);
    if (event) return !isEventAbandonedByEdit(event, from, edit.sequence, node);
    // No receipt means new input. Only untracked legacy copies can be
    // pruned by the position of the selected entry in the local suffix.
    return !!message.steerRequestId || (!first && (boundary < 0 || index < boundary));
  });
  return retained.length === messages.length ? messages : retained;
}

export function localMessagesAfterEdits(
  messages: ChatMessage[],
  events: GraphEvent[],
  node: string,
  preserveOpeningSlot = false,
  fromSequence = Number.NEGATIVE_INFINITY,
): ChatMessage[] {
  let retained = messages;
  let lookup: ReturnType<typeof localHistory> | undefined;
  for (const event of events) {
    if (retained.length === 0) break;
    if (event.sequence < fromSequence || event.type !== "conversation_edited") continue;
    if (event.target !== node && !event.nodes?.includes(node)) continue;
    lookup ??= localHistory(events);
    retained = localMessagesAfterEdit(retained, event, events, preserveOpeningSlot && event.first_turn, node, lookup);
  }
  return retained;
}

function nodeFreshRestartBoundary(state: Snapshot, node: string): {
  freshBoundary: number;
  retainedMessages: Set<number>;
} {
  const superseded = new Set(state.supersededExecutionIds ?? []);
  const lineage = nodeConversationLineage(state, node);
  const starts = state.events.filter((event) => event.type === "started" && event.execution?.node === node
    && (!superseded.has(event.execution.id) || lineage.has(event.execution.id)));
  const freshBoundary = starts.reduce((oldest, event) => Math.min(oldest, event.sequence), Number.POSITIVE_INFINITY);
  // A first dispatch claims input accepted before Started. Keep those turns
  // (and still-pending input), but never revive claims from an abandoned branch.
  const retainedMessages = new Set([
    ...starts.flatMap(event => event.message_sequences ?? []),
    ...(state.nodes[node]?.pendingMessages ?? []).map(message => message.sequence),
  ]);
  return { freshBoundary, retainedMessages };
}

function isEventDroppedByFreshRestart(
  event: GraphEvent,
  node: string,
  freshBoundary: number,
  retainedMessages: ReadonlySet<number>,
): boolean {
  if (!Number.isFinite(freshBoundary) || event.sequence >= freshBoundary) return false;
  const belongs = event.node === node || event.target === node;
  if (!belongs || retainedMessages.has(event.sequence)) return false;
  if (event.type === "conversation_edited") return true;
  return event.type === "invalidated" || event.type === "node_messaged" || event.type === "steered";
}

export function activeLocalNodeMessages(
  messages: ChatMessage[],
  state: Snapshot,
  node: string,
  preserveOpeningSlot = false,
): ChatMessage[] {
  if (messages.length === 0) return messages;
  const { freshBoundary, retainedMessages } = nodeFreshRestartBoundary(state, node);
  if (!Number.isFinite(freshBoundary)) return localMessagesAfterEdits(messages, state.events, node, preserveOpeningSlot);
  // Earlier edits identify stale local entries below, but their cuts do not
  // apply to replacements in a different conversation after the restart.
  const afterEdits = localMessagesAfterEdits(messages, state.events, node, preserveOpeningSlot, freshBoundary);
  const dropped = (event: GraphEvent) => isEventDroppedByFreshRestart(event, node, freshBoundary, retainedMessages);
  if (!state.events.some(dropped)) return afterEdits;
  const lookup = localHistory(state.events);
  return afterEdits.filter(message => {
    const event = lookup(message);
    return !event || !dropped(event);
  });
}

export function sessionEntriesAfterNodeEdit(options: {
  entries: readonly ChatMessage[];
  snapshot: Snapshot;
  targetNode: string;
  targetMsg: ChatMessage;
  updatedMsg?: ChatMessage;
  previousEventSequence?: number;
  preEditIds?: ReadonlySet<string>;
  dropTargetNodeEntries?: boolean;
}): ChatMessage[] {
  const {
    entries,
    snapshot,
    targetNode,
    targetMsg,
    updatedMsg,
    previousEventSequence = Number.NEGATIVE_INFINITY,
    preEditIds,
    dropTargetNodeEntries = false,
  } = options;
  const latestEdit = [...snapshot.events].reverse().find(event =>
    event.type === "conversation_edited" &&
    event.target === targetNode &&
    event.sequence > previousEventSequence,
  );
  if (!latestEdit) return [...entries];

  const affectedNodes = new Set(latestEdit.nodes?.length ? latestEdit.nodes : [targetNode]);
  const targetIndex = findBranchTargetIndex(entries, targetMsg);
  const lookup = localHistory(snapshot.events);
  const active = new Map(Array.from(affectedNodes, node => [node, activeNodeEventFilter(snapshot, node)]));
  const next: ChatMessage[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry.runId && snapshot.runId && entry.runId !== snapshot.runId) {
      next.push(entry);
      continue;
    }
    if (!entry.node) {
      if (latestEdit.first_turn && latestEdit.instruction !== undefined && index === 0 && !targetMsg.node) {
        next.push({ ...withoutSteerIdentity(updatedMsg ?? entry), text: latestEdit.instruction, images: latestEdit.images,
          timestamp: latestEdit.timestamp });
      } else {
        next.push(entry);
      }
      continue;
    }
    const keep = active.get(entry.node);
    if (!keep || entry.conversationKind === "merger" || entry.role !== "user" || entry.plannerSteerId) {
      next.push(entry);
      continue;
    }
    const event = lookup(entry);
    const sinceDispatch = preEditIds !== undefined && !preEditIds.has(entry.id);
    if (sinceDispatch || (event ? event.sequence > latestEdit.sequence : entry.steerRequestId)) {
      next.push(entry);
      continue;
    }
    if (dropTargetNodeEntries || latestEdit.first_turn || index === targetIndex || event === latestEdit) continue;
    if (event ? keep(event) : targetIndex >= 0 && (entry.node !== targetNode || index < targetIndex)) next.push(entry);
  }

  if (updatedMsg && !dropTargetNodeEntries && !latestEdit.first_turn) {
    next.push({
      ...withoutSteerIdentity(updatedMsg),
      // The replacement belongs to the edit, not its superseded source.
      id: `event-${latestEdit.sequence}`,
      node: targetNode,
      runId: snapshot.runId || updatedMsg.runId,
      executionId: executionIdForMessage(snapshot, latestEdit),
    });
  }
  return next;
}

type BranchTarget = Pick<ChatMessage, "id" | "runId" | "node" | "executionId" | "steerRequestId" | "plannerSteerId">;

export function findBranchTargetIndex(
  entries: readonly ChatMessage[],
  targetMsg: BranchTarget,
): number {
  return entries.findIndex(entry => {
    if (entry.role !== "user" || (targetMsg.runId && entry.runId && targetMsg.runId !== entry.runId) ||
        (targetMsg.node && entry.node && targetMsg.node !== entry.node)) return false;
    if (targetMsg.steerRequestId) {
      return entry.steerRequestId === targetMsg.steerRequestId &&
        (!targetMsg.executionId || !entry.executionId || targetMsg.executionId === entry.executionId);
    }
    if (targetMsg.plannerSteerId) return entry.plannerSteerId === targetMsg.plannerSteerId;
    return !!targetMsg.id && entry.id === targetMsg.id && !entry.steerRequestId && !entry.plannerSteerId;
  });
}

/** A version stores one input. Only the Run can authorize a suffix on
 * activation; never snapshot later optimistic requests inside a version. */
export function branchEditedMessageEntries(
  entries: readonly ChatMessage[],
  targetMsg: ChatMessage,
  cleanText: string,
  attachments: FileAttachment[] | undefined,
  transform: (msg: ChatMessage) => ChatMessage = message => message,
  nextImages: ImageAttachment[] | undefined = targetMsg.images,
): { updatedMsg: ChatMessage; previousEntries: ChatMessage[] } {
  const now = Date.now();
  const index = findBranchTargetIndex(entries, targetMsg);
  const current = index < 0 ? targetMsg : entries[index];
  const prefix = index < 0 ? [...entries] : entries.slice(0, index);
  const initialVersion: ChatMessageVersion = {
    id: "v1", text: current.text, files: current.files, images: current.images, timestamp: current.timestamp ?? now,
  };
  const versions = [...(current.versions ?? [initialVersion]), {
    id: `v${now}`, text: cleanText, files: attachments, images: nextImages, timestamp: now,
  }];
  const updatedMsg = transform({
    ...withoutSteerIdentity(current),
    parentId: index < 0 ? current.parentId : prefix.at(-1)?.id ?? null,
    text: cleanText, files: attachments, images: nextImages, timestamp: now,
    versions, currentVersionIndex: versions.length - 1,
  });
  return {
    updatedMsg,
    previousEntries: index < 0 ? entries.slice(0, 1) : prefix,
  };
}

/** Only the chosen branch contributes turns to the active conversation. The
 * original durable events and executions remain available for history. */
export function activeNodeEventFilter(state: Snapshot, node: string): (event: GraphEvent) => boolean {
  const edits = state.events
    .filter(event => event.type === "conversation_edited" && (event.target === node || event.nodes?.includes(node)))
    .map(edit => ({ from: editBoundary(edit, node, state.events), to: edit.sequence }));
  const { freshBoundary, retainedMessages } = nodeFreshRestartBoundary(state, node);
  return event => !edits.some(({ from, to }) => isEventAbandonedByEdit(event, from, to, node)) &&
    !isEventDroppedByFreshRestart(event, node, freshBoundary, retainedMessages);
}

export function activeNodeConversationEvents(state: Snapshot, node: string): GraphEvent[] {
  return state.events.filter(activeNodeEventFilter(state, node));
}

export function executionIdForMessage(state: Snapshot, event: GraphEvent): string | undefined {
  return event.execution_id || indexExecutionEvents(state.events).executionId(state.nodes, event);
}

export function executionIdForVersion(state: Snapshot, node: string, text: string): string | undefined {
  // A legacy version without an execution cannot select between equal turns.
  const clean = nodeInstructionText(text);
  const index = indexExecutionEvents(state.events);
  const matches = new Set<string>();
  for (const event of state.events) {
    if (event.target !== node || (event.type !== "conversation_edited" && event.type !== "invalidated")) continue;
    if (event.instruction?.trim() === clean) {
      const id = index.executionId(state.nodes, event);
      if (id) matches.add(id);
    }
    if (event.old_instruction?.trim() === clean && event.from_execution_id) matches.add(event.from_execution_id);
    if (matches.size > 1) return;
  }
  return matches.values().next().value;
}

export function executionIdForEdit(state: Snapshot, edit: GraphEvent): string | undefined {
  return executionIdForMessage(state, edit);
}

export function versionIndexForEdit(state: Snapshot, edit: GraphEvent, versions = versionsForEdit(state, edit)): number {
  return edit.selected_version ?? versions.length - 1;
}

export function versionsForEdit(state: Snapshot, edit: GraphEvent, index = indexExecutionEvents(state.events)): ChatMessageVersion[] {
  const versions: ChatMessageVersion[] = [];
  let cursor: GraphEvent | undefined = edit;
  const visited = new Set<number>();
  while (cursor?.type === "conversation_edited" && !visited.has(cursor.sequence)) {
    visited.add(cursor.sequence);
    if (cursor.selected_version !== undefined) {
      const previous = index.versionSource.get(cursor.sequence);
      const base = previous ? versionsForEdit(state, previous, index) : [];
      const branchEnd = versions.length === 0 ? base.length : cursor.selected_version + 1;
      return [...base.slice(0, branchEnd), ...versions];
    }
    const nextExecution = index.executionId(state.nodes, cursor);
    versions.unshift({ id: `v${cursor.sequence}`, text: cursor.instruction ?? "", images: cursor.images,
      timestamp: cursor.timestamp, executionId: nextExecution });
    const source: GraphEvent | undefined = cursor.from_event_sequence === undefined ? undefined : index.bySequence.get(cursor.from_event_sequence);
    const parent: GraphEvent | undefined = source && (source.node ?? source.target ?? source.execution?.node) === cursor.target &&
      (!source.execution_id || !cursor.from_execution_id || source.execution_id === cursor.from_execution_id) ? source : undefined;
    if (parent?.type === "conversation_edited") cursor = parent;
    else {
      versions.unshift({ id: `v${parent?.sequence ?? cursor.sequence}-before`, text: cursor.old_instruction ?? "",
        // The original opening points at Started, but its images live on Routed.
        images: parent?.images ?? (cursor.first_turn ? index.serialImages : undefined),
        timestamp: parent?.timestamp ?? cursor.timestamp, executionId: cursor.from_execution_id });
      break;
    }
  }
  return versions;
}

export type ConversationExecution = Execution & {
  historyEndOffset?: number;
  historyReadOnly?: boolean;
  retainedSteerSequences?: ReadonlySet<number>;
};

/** The byte end and the input index are one Rust cut. Order is execution
 * order, not wall time or session ID: a workspace fork changes sessions.
 * Keep zero-byte anchors for legacy lineage, never as readable logs. */
function nodePrefixes(state: Snapshot, node: string) {
  const order = new Map(state.executions.map((execution, index) => [execution.id, index]));
  const prefixes = new Map<string, { end: number; retained?: ReadonlySet<number> }>();
  for (const event of state.events) {
    if ((event.type === "started" && event.execution?.node === node && event.fresh_restart) ||
        event.invalidated?.includes(node)) {
      prefixes.clear();
      continue;
    }
    if (event.type !== "conversation_edited" || !event.from_execution_id ||
        (event.target !== node && !event.nodes?.includes(node))) continue;
    const id = event.from_execution_id;
    const index = order.get(id);
    if (index === undefined || state.executions[index].node !== event.target) continue;
    for (const prior of prefixes.keys()) if (order.get(prior)! > index) prefixes.delete(prior);
    if (event.target !== node) continue;
    const cursor = event.from_output_offset;
    const end = !event.first_turn && cursor && Number.isSafeInteger(cursor) && cursor > 0 ? cursor : 0;
    const previous = prefixes.get(id);
    if (previous && previous.end < end) continue;
    const retained = event.retained_steer_sequences || previous?.retained
      ? new Set(event.retained_steer_sequences?.filter(seq => seq < event.sequence &&
          (!previous?.retained || previous.retained.has(seq)))) : undefined;
    prefixes.set(id, { end, retained });
  }
  return prefixes;
}

export function nodeConversationLineage(state: Snapshot, node: string): Set<string> {
  return new Set([...activeNodeExecutions(state, node).map(execution => execution.id), ...nodePrefixes(state, node).keys()]);
}

export function nodeConversationExecutions(state: Snapshot, node: string): ConversationExecution[] {
  const superseded = new Set(state.supersededExecutionIds);
  const currentSession = activeNodeExecutions(state, node).at(-1)?.sessionId;
  const prefixes = nodePrefixes(state, node);
  return state.executions.flatMap((execution): ConversationExecution[] => {
    if (execution.node !== node) return [];
    if (!superseded.has(execution.id)) return [execution];
    const prefix = prefixes.get(execution.id);
    if (!prefix?.end) return [];
    return [{ ...execution, historyEndOffset: prefix.end, retainedSteerSequences: prefix.retained,
      historyReadOnly: currentSession !== undefined && execution.sessionId !== currentSession }];
  });
}

export function activeNodeExecutions(state: Snapshot, node: string) {
  const superseded = new Set(state.supersededExecutionIds ?? []);
  return state.executions.filter((execution) => execution.node === node && !superseded.has(execution.id));
}

/** Legacy rows have no request or event reference. An anonymous occurrence
 * cannot account for a file (the event has no file metadata), an edit or a
 * different image. Never let such guesses enter the receipt index. */
function claimLegacyTurns(locals: ChatMessage[], events: readonly GraphEvent[], matched: Map<number, ChatMessage>,
  executionOf: (event: GraphEvent) => string | undefined) {
  const next = positionCounter();
  const candidates = new Map<string, { event: GraphEvent; position?: Position }[]>();
  for (const event of events) {
    if (event.request_id) continue;
    if (event.type !== "steered" && event.type !== "node_messaged" && event.type !== "invalidated") continue;
    const text = nodeInstructionText(event.instruction ?? "");
    const position = event.type === "steered" ? next(textKey(event.execution_id ?? "", text), !!event.images?.length) : undefined;
    if (matched.has(event.sequence)) continue;
    const list = candidates.get(text) ?? [];
    list.push({ event, position });
    candidates.set(text, list);
  }
  for (const message of locals) {
    if (message.files?.length || message.versions?.length) continue;
    const compatible = candidates.get(nodeInstructionText(message.text))?.filter(({ event, position }) => {
      const node = event.node ?? event.target;
      if (matched.has(event.sequence) || (message.node && node && node !== message.node)) return false;
      if (message.executionId && executionOf(event) !== message.executionId) return false;
      if (position) {
        if (message.delivery !== "steered" || !message.executionId) return false;
        if (message.inlineSteerOrdinal !== undefined && message.inlineSteerOrdinal !== position.inlineSteerOrdinal) return false;
        if (message.steerOrdinal !== undefined && message.steerOrdinal !== position.steerOrdinal) return false;
      } else if (!node || message.node !== node || message.delivery !== (event.type === "node_messaged" ? event.type : undefined)) return false;
      return sameImages(message.images, event.images);
    });
    if (compatible?.length === 1) matched.set(compatible[0].event.sequence, message);
  }
}

/** Request and sequence lookups are independent of text and submission order.
 * Only genuinely anonymous copies enter legacy matching. */
export function claimRecordedTurns(localRemaining: ChatMessage[], events: readonly GraphEvent[],
  executionOf = (event: GraphEvent) => event.execution_id): Map<number, ChatMessage> {
  const matched = new Map<number, ChatMessage>();
  if (!localRemaining.length) return matched;
  const lookup = recordedMessageLookup(events, executionOf);
  const legacy: ChatMessage[] = [];
  const claimed = new Set<ChatMessage>();
  for (const message of localRemaining) {
    if (message.role !== "user" || message.plannerSteerId || message.plannerSource) continue;
    if (!message.steerRequestId && !message.id.startsWith("event-")) {
      legacy.push(message);
      continue;
    }
    const event = lookup(message);
    if (!event) continue;
    // A rehydrated sequence and its optimistic copy can overlap. Consume
    // both, but only transplant metadata from the exact request.
    claimed.add(message);
    if (!matched.has(event.sequence) || message.steerRequestId) matched.set(event.sequence, message);
  }
  if (legacy.length) {
    claimLegacyTurns(legacy, events, matched, executionOf);
    for (const message of matched.values()) claimed.add(message);
  }
  let write = 0;
  for (const message of localRemaining) {
    if (!claimed.has(message)) localRemaining[write++] = message;
  }
  localRemaining.length = write;
  return matched;
}

export interface ConversationTurnShape {
  id: string;
  isInitial: boolean;
  userMessage?: ChatMessage;
  steerMessages?: ChatMessage[];
  executions: ConversationExecution[];
}

/** Assign executions and steers to conversation turns. Retries and
 * pause/continue executions carry no new user message, so they follow the
 * preceding execution's turn instead of jumping back to turns[0]. */
export function buildConversationTurns<T extends ConversationTurnShape>(options: {
  initialTurn: T;
  messages: readonly ChatMessage[];
  executions: readonly ConversationExecution[];
  createFollowUpTurn: (message: ChatMessage, executions: ConversationExecution[]) => T;
  allowSteerContinuation?: boolean;
}): T[] {
  const { initialTurn, messages, executions, createFollowUpTurn, allowSteerContinuation = false } = options;
  const rootTurn: T = {
    ...initialTurn,
    executions: [...initialTurn.executions],
    ...(initialTurn.steerMessages ? { steerMessages: [...initialTurn.steerMessages] } : {}),
  };
  const turns: T[] = [rootTurn];
  const executionById = new Map(executions.map(execution => [execution.id, execution]));
  const order = new Map(executions.map((execution, index) => [execution.id, index]));
  const assigned = new Set(rootTurn.executions.map(execution => execution.id));
  // Passive node messages are opening input, not in-flight Steers. A claimed
  // batch owns its response only after the last user bubble in that batch.
  const lastMessageByExecution = new Map(
    messages
      .filter(message => message.delivery !== "steered" && message.executionId)
      .map(message => [message.executionId!, message.id])
  );
  const pendingSteers: ChatMessage[] = [];

  for (const message of messages) {
    if (message.delivery === "steered" && message.executionId) {
      // Merger continuations (`continue_merger`) create a new execution and
      // emit a `steered` event pointing to that new execution id. When no
      // earlier turn owns it yet, this message started that execution and must
      // sit above its output; later steers on the same execution attach above.
      if (
        allowSteerContinuation &&
        // continue_merger records the anonymous opening. A tagged request
        // arrived on a live writer, including when that writer is a retry.
        !message.steerRequestId &&
        !assigned.has(message.executionId) &&
        !lastMessageByExecution.has(message.executionId)
      ) {
        const continued = executionById.get(message.executionId);
        if (continued) {
          assigned.add(continued.id);
          turns.push(createFollowUpTurn(message, [continued]));
          continue;
        }
      }
      if (executionById.has(message.executionId)) {
        pendingSteers.push(message);
        continue;
      }
    }
    const exact = message.executionId && !assigned.has(message.executionId) && lastMessageByExecution.get(message.executionId) === message.id
      ? executionById.get(message.executionId)
      : undefined;
    const claimed = exact ? [exact] : [];
    if (exact) assigned.add(exact.id);
    turns.push(createFollowUpTurn(message, claimed));
  }

  const ownerByExecutionId = new Map<string, T>();
  for (const turn of turns) {
    for (const execution of turn.executions) ownerByExecutionId.set(execution.id, turn);
  }
  let currentOwner = turns[0];
  const touched = new Set<T>();
  for (const execution of executions) {
    const existingOwner = ownerByExecutionId.get(execution.id);
    if (existingOwner) {
      currentOwner = existingOwner;
    } else {
      currentOwner.executions.push(execution);
      ownerByExecutionId.set(execution.id, currentOwner);
      touched.add(currentOwner);
    }
  }
  for (const turn of touched) {
    turn.executions.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  }

  for (const steer of pendingSteers) {
    const owner = steer.executionId ? ownerByExecutionId.get(steer.executionId) : undefined;
    if (owner) (owner.steerMessages ??= []).push(steer);
  }

  return turns;
}
