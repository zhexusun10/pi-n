import type { ChatMessage, ChatMessageVersion, Execution, FileAttachment, GraphEvent, ImageAttachment, Snapshot } from "../types";
import { nodeInstructionText, sameImages, withoutSteerIdentity } from "../lib/steerDelivery";
import { positionCounter, textKey, type Position } from "../lib/steerPositions";
import { indexExecutionEvents, type ExecutionEventIndex } from "./executionIndex";
import { inactiveConversationExecutions } from "../lib/runPhase";
import { outputRows, verifiedEventPrefix } from "./snapshotDelta";

export function openingEdit(events: readonly GraphEvent[], type: "conversation_edited" | "planner_conversation_edited") {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.type === type && event.first_turn) return event;
  }
}

/** Current copies use the receipt or edit sequence. Older edits retired the
 * request but kept the source display ID. Follow that explicit link only for
 * these copies; never cut an unacknowledged request by its display ID/text. */
function localHistory(events: readonly GraphEvent[], index: ExecutionEventIndex,
  executionOf = (event: GraphEvent) => index.executionId({}, event)) {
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
    return index.lookup(message, executionOf);
  };
}

export function activeLocalNodeMessages(
  messages: ChatMessage[],
  state: Snapshot,
  node: string,
  preserveOpeningSlot = false,
  branch = indexConversationBranch(state),
): ChatMessage[] {
  if (!messages.length) return messages;
  // A removed task may have received input without ever being dispatched.
  // Even without a local execution scope the server can retire those rows.
  const { cuts, fresh = Infinity } = branch.byNode.get(node) ?? {};
  // Known copies follow the same visibility decision as replay. Only
  // anonymous legacy copies need a positional boundary in the local list.
  const edits = cuts ? [...cuts.keys()] : [];
  // The projected cuts contain only active edits. Retired edits still
  // identify old display IDs, so a cached copy cannot outlive its edit.
  const lookup = localHistory(state.executionHistory ? branch.index.byNode.get(node) ?? [] : edits, branch.index);
  const boundaries = new Set<number>();
  let dropLegacy = false;
  for (const edit of edits) {
    if (edit.target !== node || (fresh !== Infinity && edit.sequence < fresh)) continue;
    if (edit.first_turn) dropLegacy = true;
    if (edit.from_event_sequence !== undefined) boundaries.add(edit.from_event_sequence);
  }
  return messages.filter((message, i) => {
    if (preserveOpeningSlot && i === 0 && !message.node) return true;
    const event = lookup(message);
    if (!event) return !!message.steerRequestId || !dropLegacy;
    if (boundaries.has(event.sequence)) dropLegacy = true;
    return branch.keep(node, event);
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
  const branch = indexConversationBranch(snapshot);
  const lookup = localHistory(branch.index.visibleEvents, branch.index);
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
    if (!affectedNodes.has(entry.node) || entry.conversationKind === "merger" || entry.role !== "user" || entry.plannerSteerId) {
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
    if (event ? branch.keep(entry.node, event) : targetIndex >= 0 && (entry.node !== targetNode || index < targetIndex)) next.push(entry);
  }

  if (updatedMsg && !dropTargetNodeEntries && !latestEdit.first_turn) {
    next.push({
      ...withoutSteerIdentity(updatedMsg),
      // The replacement belongs to the edit, not its superseded source.
      id: `event-${latestEdit.sequence}`,
      node: targetNode,
      runId: snapshot.runId || updatedMsg.runId,
      executionId: branch.index.executionId(snapshot.nodes, latestEdit),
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

export function executionIdForMessage(state: Snapshot, event: GraphEvent): string | undefined {
  return event.execution_id || indexExecutionEvents(state).executionId(state.nodes, event);
}

export function executionIdForVersion(state: Snapshot, node: string, text: string): string | undefined {
  // A legacy version without an execution cannot select between equal turns.
  const clean = text.trim();
  const index = indexExecutionEvents(state);
  const matches = new Set<string>();
  for (const event of index.byNode.get(node) ?? []) {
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

export function versionIndexForEdit(state: Snapshot, edit: GraphEvent, versions = versionsForEdit(state, edit)): number {
  return edit.selected_version ?? versions.length - 1;
}

export function editVersionId(edit: GraphEvent) {
  return `edit:${edit.sequence}`;
}

/** A version owns display metadata through its writer or its durable edit
 * receipt (available before Started). Neither text nor array position alone
 * can transfer metadata from another branch. Never override durable input. */
export function openingVersions(state: Snapshot, edit: GraphEvent, index: ExecutionEventIndex, local?: ChatMessageVersion[]) {
  const versions = versionsForEdit(state, edit, index);
  if (!local?.length) return versions;
  const byWriter = new Map(local.filter(v => v.executionId).map(v => [v.executionId, v]));
  const byEdit = new Map(local.map(v => [v.id, v]));
  return versions.map(version => {
    const metadata = (version.executionId && byWriter.get(version.executionId)) || byEdit.get(version.id);
    if (!metadata || (metadata.executionId && metadata.executionId !== version.executionId)
        || metadata.text !== version.text || !sameImages(metadata.images, version.images)) return version;
    return { ...version, files: metadata.files, timestamp: metadata.timestamp };
  });
}

export function versionsForEdit(state: Snapshot, edit: GraphEvent, index = indexExecutionEvents(state)): ChatMessageVersion[] {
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
    versions.unshift({ id: editVersionId(cursor), text: cursor.instruction ?? "", images: cursor.images,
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

type Prefix = Readonly<{ end: number; edit: GraphEvent; retained?: ReadonlySet<number>; editable: boolean }>;
type LegacyPrefix = Omit<Prefix, "editable"> & { writerPosition?: number; before: number };
type NodeBranch = {
  members: string[];
  active: Execution[];
  executions: ConversationExecution[];
  ancestors: string[];
  cuts: Map<GraphEvent, number>;
  fresh: number;
  claimed: Set<number>;
  sessionStart: number;
  latestStart?: string;
};

export interface ConversationBranch {
  readonly index: ExecutionEventIndex;
  readonly order: ReadonlyMap<string, { readonly position: number; readonly node: string }>;
  readonly executions: readonly ConversationExecution[];
  readonly mergers: ReadonlyMap<string, Execution>;
  readonly prefixes: ReadonlyMap<string, Prefix>;
  readonly byNode: ReadonlyMap<string, {
    readonly members: readonly string[];
    readonly active: readonly Execution[];
    readonly executions: readonly ConversationExecution[];
    readonly cuts: ReadonlyMap<GraphEvent, number>;
    readonly fresh: number;
  }>;
  keep(node: string, event: GraphEvent): boolean;
  input(event: GraphEvent, serial: boolean, scope?: string): "node" | "merger" | undefined;
}

// Only a verified byte patch of the exact base can reuse all cuts and
// claims. Update live rows without invalidating unrelated node selectors.
const views = new WeakMap<ExecutionEventIndex, { state: Snapshot; branch: ConversationBranch }>();

function withOutput(state: Snapshot, { state: base, branch }: { state: Snapshot; branch: ConversationBranch }) {
  if (base.nodes !== state.nodes || base.graph.nodes !== state.graph.nodes ||
      base.supersededExecutionIds !== state.supersededExecutionIds || base.executionHistory !== state.executionHistory ||
      base.runId !== state.runId) return;
  const workers = outputRows(base.executions, state.executions);
  const updates = outputRows(base.mergers, state.mergers);
  if (!workers || !updates) return;
  if (!workers.length && !updates.length) return verifiedEventPrefix(state.events) ? branch : undefined;
  const mergers = updates.length ? new Map(branch.mergers) : undefined;
  for (const row of updates) if (mergers?.has(row.id)) mergers.set(row.id, row);
  const next = { ...branch, mergers: mergers ?? branch.mergers };
  if (!workers.length) return next;

  const changed = new Map(workers.map(row => [row.id, row]));
  const replace = (item: ConversationExecution) => {
    const row = changed.get(item.id);
    return !row ? item : item.historyEndOffset === undefined ? row : { ...item, ...row };
  };
  const byNode = new Map(branch.byNode);
  for (const node of new Set(workers.map(row => row.node))) {
    const scope = byNode.get(node)!;
    byNode.set(node, { ...scope, active: scope.active.map(replace), executions: scope.executions.map(replace) });
  }
  return { ...next, byNode, executions: branch.executions.map(replace) };
}

export function indexConversationBranch(state: Snapshot, index = indexExecutionEvents(state)): ConversationBranch {
  const previous = views.get(index);
  const branch = (previous && withOutput(state, previous)) ?? buildBranch(state, index);
  views.set(index, { state, branch });
  return branch;
}

function buildBranch(state: Snapshot, index: ExecutionEventIndex): ConversationBranch {
  const facts = state.executionHistory;
  const superseded = inactiveConversationExecutions(state);
  const order = new Map<string, { position: number; node: string }>();
  const mergers = new Map(state.mergers?.filter(item => !superseded.has(item.id)).map(item => [item.id, item]));
  const graph = new Set(state.graph.nodes.map(item => item.id));
  const branches = new Map<string, NodeBranch>();
  function nodeBranch(node: string) {
    let branch = branches.get(node);
    if (!branch) {
      branch = { members: [], active: [], executions: [], ancestors: [], cuts: new Map(), fresh: Infinity,
        claimed: new Set(state.nodes[node]?.pendingMessages?.map(message => message.sequence)), sessionStart: -1 };
      branches.set(node, branch);
    }
    return branch;
  }
  for (const [position, execution] of state.executions.entries()) {
    order.set(execution.id, { position, node: execution.node });
    const branch = nodeBranch(execution.node);
    branch.members.push(execution.id);
    if (!facts && (branch.sessionStart < 0 || state.executions[branch.sessionStart].sessionId !== execution.sessionId)) {
      branch.sessionStart = position;
    }
    if (!superseded.has(execution.id)) branch.active.push(execution);
  }

  // A current snapshot already contains the final branch. Index its
  // references for presentation, without replaying the edit algorithm.
  function projectedHistory(history: NonNullable<Snapshot["executionHistory"]>) {
    const removed = new Set(history.removedInputSequences);
    const prefixes = new Map<string, Prefix>();
    for (const sequence of history.editSequences) {
      const edit = index.bySequence.get(sequence);
      if (edit?.type !== "conversation_edited" || !edit.target || removed.has(sequence)) continue;
      nodeBranch(edit.target).cuts.set(edit, edit.from_event_sequence ?? sequence);
    }
    for (const window of history.prefixes) {
      const edit = index.bySequence.get(window.editSequence);
      if (edit?.type !== "conversation_edited" || edit.from_execution_id !== window.executionId) continue;
      const rows = index.steers.get(window.executionId) ?? [];
      const retained = new Set(rows.filter(row => !removed.has(row.sequence)).map(row => row.sequence));
      prefixes.set(window.executionId, { edit, end: window.endOffset, retained, editable: window.editable });
    }
    function keep(node: string, event: GraphEvent) {
      const target = event.target ?? event.node;
      return (!target || target === node) && !removed.has(event.sequence);
    }
    return { prefixes, keep };
  }

  // Legacy sidecars and raw event-only histories have no final projection.
  function legacyHistory() {
    const starts = new Map<string, GraphEvent>();
    const prefixes = new Map<string, LegacyPrefix>();
    const retired = new Set<string>();
    const removedAt = new Map<string, number>();
    // Keep zero-byte anchors in the lineage, not as readable logs. Each
    // abandoned attempt is popped once, even across repeated workspace forks.
    function retireAfter(node: string, position = -1) {
      const stack = branches.get(node)?.ancestors;
      while (stack?.length && order.get(stack.at(-1)!)!.position > position) {
        const id = stack.pop()!;
        prefixes.delete(id);
        retired.add(id);
      }
    }
    for (const edit of index.visibleEvents) {
      if (edit.type === "started" && edit.execution) {
        const { id, node } = edit.execution;
        starts.set(id, edit);
        if (node) nodeBranch(node).latestStart = id;
        if (edit.fresh_restart) {
          retireAfter(node);
          nodeBranch(node).fresh = edit.sequence;
        }
        if (node && order.has(id)) nodeBranch(node).ancestors.push(id);
      }
      if (edit.type === "manual_graph_revised" || edit.type === "graph_revised" || edit.type === "draft_edited") {
        for (const node of edit.invalidated ?? []) {
          retireAfter(node);
          nodeBranch(node).fresh = edit.sequence;
        }
        for (const node of edit.removed_nodes ?? []) {
          retireAfter(node);
          removedAt.set(node, edit.sequence);
          nodeBranch(node).cuts.clear();
        }
      }
      if (edit.type !== "conversation_edited" || !edit.target) continue;
      const id = edit.from_execution_id;
      const anchor = id ? order.get(id) : undefined;
      const position = anchor?.position;
      if (id && (mergers.has(id) || retired.has(id))) continue;
      if (anchor && anchor.node !== edit.target) continue;
      if (edit.nodes?.length && !edit.nodes.includes(edit.target)) continue;
      const upstream = id ? starts.get(id) : undefined;
      if (upstream?.execution?.node && upstream.execution.node !== edit.target) continue;
      if (id && position === undefined && !upstream && state.executions.length) continue;
      for (const node of new Set([edit.target, ...(edit.nodes ?? [])])) {
        const { cuts, ancestors } = nodeBranch(node);
        const from = node === edit.target ? edit.from_event_sequence : upstream?.sequence;
        cuts.set(edit, from ?? edit.sequence);
        if (!id || position === undefined) continue;
        retireAfter(node, position);
        if (node !== edit.target) continue;
        const cursor = edit.from_output_offset;
        const end = !edit.first_turn && cursor && Number.isSafeInteger(cursor) && cursor > 0 ? cursor : 0;
        const previous = prefixes.get(id);
        if (previous && previous.end < end) continue;
        const before = previous?.before ?? edit.sequence;
        // An explicit zero excludes even anonymous text on a later legacy recut.
        const retained = edit.first_turn || cursor === 0 ? new Set<number>() :
          edit.retained_steer_sequences || previous?.retained
            ? new Set(edit.retained_steer_sequences?.filter(seq => seq < before &&
                (!previous?.retained || previous.retained.has(seq)))) : undefined;
        if (ancestors.at(-1) !== id) ancestors.push(id); // a partial history may omit Started
        // The cut belongs to the original log. A sealed transfer resumes the
        // last writer at the time of the edit, even across several forks.
        let writerPosition: number | undefined;
        if (edit.writer_execution_id === undefined) {
          writerPosition = position;
        } else if (edit.session_cut && edit.writer_execution_id === nodeBranch(node).latestStart) {
          const bound = order.get(edit.writer_execution_id);
          if (bound?.node === node && bound.position > position) {
            const candidate = state.executions[bound.position];
            if (candidate.sessionId !== state.executions[position].sessionId) writerPosition = bound.position;
          }
        }
        prefixes.set(id, { writerPosition, end, edit, before, retained });
      }
    }
    const abandoned = new Set<number>();
    for (const [node, branch] of branches) {
      // Pre-invalidation DraftEdited could remove the task without marking
      // those executions superseded. Ordinary edits use the Run's live set.
      const removal = removedAt.get(node);
      if (removal !== undefined) branch.active = branch.active.filter(({ id }) => {
        if ((starts.get(id)?.sequence ?? Infinity) >= removal) return true;
        superseded.add(id);
        return false;
      });
      if (!branch.cuts.size) continue;
      // In reverse order only the earliest cut so far matters. Never test
      // every input against every edit on a long, repeatedly edited node.
      const rows = index.byNode.get(node) ?? [];
      let from = Infinity;
      for (let i = rows.length - 1; i >= 0; i--) {
        const event = rows[i];
        if (event.sequence >= from && (event.target ?? event.node) === node) abandoned.add(event.sequence);
        from = Math.min(from, branch.cuts.get(event) ?? Infinity);
      }
    }
    // Only pending input and explicit claims on this lineage cross the
    // first dispatch. An edit's next-Started fallback is not such a claim.
    for (const start of starts.values()) {
      const { id, node } = start.execution!;
      if (!node || retired.has(id) || (superseded.has(id) && !prefixes.has(id))) continue;
      const branch = nodeBranch(node);
      branch.fresh = Math.min(branch.fresh, start.sequence);
      for (const sequence of start.message_sequences ?? []) branch.claimed.add(sequence);
    }

    function editable(id: string, prefix: LegacyPrefix) {
      const node = prefix.edit.target!;
      const branch = branches.get(node)!;
      // Require a later dispatch in the writer's uninterrupted session.
      // Never promote a pending edit, a reused ID or a new fork by inference.
      const active = branch.active.at(-1);
      const { writerPosition } = prefix;
      const writer = writerPosition === undefined ? undefined : state.executions[writerPosition];
      const source = starts.get(id);
      const bound = writer && starts.get(writer.id);
      const resumed = active && starts.get(active.id);
      return !!active && !!writer?.sessionId?.trim() && active.sessionId === writer.sessionId &&
        writerPosition !== undefined && writerPosition >= branch.sessionStart && writerPosition < order.get(active.id)!.position &&
        state.nodes[node]?.editExecutionId === undefined && source?.execution?.node === node &&
        bound?.execution?.node === node && resumed?.execution?.node === node &&
        source.sequence <= bound.sequence && bound.sequence < prefix.edit.sequence && resumed.sequence > prefix.edit.sequence;
    }
    function keep(node: string, event: GraphEvent) {
      const branch = branches.get(node);
      if (!branch) return true;
      const target = event.target ?? event.node;
      if (target && target !== node) return false;
      if (event.sequence < (removedAt.get(node) ?? -Infinity)) return false;
      // A later Steer may overtake the edited Follow-up. Before Rust recorded
      // the receipt set, only the bounded log can prove delivery.
      if (event.type === "steered" && event.execution_id && superseded.has(event.execution_id)) {
        const prefix = prefixes.get(event.execution_id);
        if (!prefix || (!prefix.end && (prefix.edit.first_turn || prefix.edit.from_output_offset !== undefined ||
            prefix.retained || event.request_id))) return false;
        if (prefix.end) return event.sequence < prefix.before && (!prefix.retained || prefix.retained.has(event.sequence));
      }
      if (event.sequence < branch.fresh && branch.fresh !== Infinity && !branch.claimed.has(event.sequence) &&
          ["conversation_edited", "invalidated", "node_messaged", "steered"].includes(event.type)) return false;
      return !abandoned.has(event.sequence);
    }

    const resolved = new Map<string, Prefix>();
    for (const [id, prefix] of prefixes) resolved.set(id, { ...prefix, editable: editable(id, prefix) });
    return { prefixes: resolved, keep };
  }

  const { prefixes, keep } = facts ? projectedHistory(facts) : legacyHistory();
  const executions: ConversationExecution[] = [];
  for (const execution of state.executions) {
    const { id, node } = execution;
    const branch = branches.get(node)!;
    let visible: ConversationExecution = execution;
    if (superseded.has(id)) {
      const prefix = prefixes.get(id);
      if (!prefix?.end) continue;
      const inputs = index.steers.get(id) ?? [];
      visible = { ...execution, historyEndOffset: prefix.end, historyReadOnly: !prefix.editable,
        retainedSteerSequences: facts ? prefix.retained :
          new Set(inputs.filter(event => keep(node, event)).map(event => event.sequence)) };
    }
    branch.executions.push(visible);
    executions.push(visible);
  }

  function input(event: GraphEvent, serial: boolean, scope?: string) {
    const { type } = event;
    if (type !== "steered" && type !== "node_messaged" && type !== "invalidated" &&
        type !== "conversation_edited" && type !== "merger_continued") return;
    const id = index.executionId(state.nodes, event);
    const merger = id ? mergers.get(id) : undefined;
    const task = id ? order.get(id) : undefined;
    const owner = merger ?? task;
    const node = event.target ?? event.node ?? owner?.node;
    if (!node || (scope && scope !== node) || (id && (owner?.node !== node || (merger && task)))) return;
    if (merger) return type === "steered" || type === "merger_continued" ? "merger" : undefined;
    if (id && superseded.has(id) && !prefixes.has(id)) return;
    if (type === "steered") {
      if (!id && (!serial || event.request_id)) return;
    } else if (type === "node_messaged" || (type === "invalidated" && event.human)) {
      if (!serial && !graph.has(node)) return;
      if (serial && type === "invalidated" && !event.instruction && !event.images?.length) return;
    } else if (type === "conversation_edited" && !event.first_turn) {
      if (!branches.get(node)?.cuts.has(event)) return;
      if (!event.instruction && !event.images?.length) return;
      if (!serial && (!event.nodes?.includes(node) || !order.has(event.from_execution_id ?? ""))) return;
    } else return;
    return keep(node, event) ? "node" : undefined;
  }
  return { index, order, executions, keep, input, prefixes, mergers, byNode: branches };
}

export function nodeConversationExecutions(state: Snapshot, node: string): ConversationExecution[] {
  return indexConversationBranch(state).byNode.get(node)?.executions.slice() ?? [];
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
  executionOf = (event: GraphEvent) => event.execution_id, index = indexExecutionEvents(events)): Map<number, ChatMessage> {
  const matched = new Map<number, ChatMessage>();
  if (!localRemaining.length) return matched;
  const eligible = new Set(events);
  const lookup = localHistory(events, index, executionOf);
  const legacy: ChatMessage[] = [];
  const claimed = new Set<ChatMessage>();
  for (const message of localRemaining) {
    if (message.role !== "user" || message.plannerSteerId || message.plannerSource) continue;
    const event = lookup(message);
    if (!event) {
      if (!message.steerRequestId && !message.id.startsWith("event-")) legacy.push(message);
      continue;
    }
    if (!eligible.has(event) || (message.executionId && executionOf(event) !== message.executionId)) continue;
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
      // Older Runs recorded the opening of a Merger continuation as
      // an anonymous steer on the new execution.
      if (
        allowSteerContinuation &&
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
