import { sameMergerTarget } from "../lib/actor";
import { mergerTargetFor } from "../lib/graphNodeIdentity";
import type { ChatMessage, GraphEvent, Snapshot } from "../types";
import type { DeliveryDisplay } from "./apiContract.generated";
import { isExecutionSteer, isSteerReceipt, recordedInputs, requestKey, requireExecutionDelivery, requireQueuedInput } from "../lib/steerRecords";
import type { ExecutionQueue, PlannerQueue } from "./composerDrafts";
import { verifiedEventPrefix } from "./snapshotDelta";

export type PlannerSteerStatus = NonNullable<ChatMessage["plannerSteerStatus"]>;
type RecordedStatus = Exclude<PlannerSteerStatus, "submitting">;
type Delivery = { submission: GraphEvent; status: RecordedStatus; receipt?: GraphEvent; display?: DeliveryDisplay };

type Groups = ReadonlyMap<string, readonly GraphEvent[]>;
type Lookup = (message: ChatMessage, executionOf?: (event: GraphEvent) => string | undefined) => GraphEvent | undefined;

export interface ExecutionEventIndex {
  readonly visibleEvents: readonly GraphEvent[];
  readonly bySequence: ReadonlyMap<number, GraphEvent>;
  // Mentions in log order include affected descendants, not just input owners.
  readonly byNode: Groups;
  readonly steers: Groups;
  readonly firstTurnEdits: ReadonlyMap<string, GraphEvent>;
  readonly versionSource: ReadonlyMap<number, GraphEvent>;
  readonly serialImages: GraphEvent["images"];
  readonly planner: ReadonlyMap<string, Readonly<Delivery>>;
  /** A submitted request exists before its first Pi receipt. */
  readonly deliveryFor: (input: ChatMessage | GraphEvent) => Readonly<Delivery> | undefined;
  readonly receiptFor: (input: ChatMessage | GraphEvent) => GraphEvent | undefined;
  readonly lookup: Lookup;
  readonly executionId: (nodes: Snapshot["nodes"], event: GraphEvent) => string | undefined;
  // Only the raw history needs evidence for retiring optimistic copies.
  readonly withdrawals?: {
    readonly removed: ReadonlySet<number>;
    readonly requests: ReadonlySet<string>;
    readonly visibleEvents: GraphEvent[];
    readonly lookup: Lookup;
  };
}

function append(groups: Map<string, GraphEvent[]>, key: string | undefined, event: GraphEvent) {
  if (!key) return;
  const list = groups.get(key);
  if (!list) groups.set(key, [event]);
  else if (list.at(-1) !== event) list.push(event);
}

// Unabridged diagnostic logs have no display or queue grants. Preserve
// receipt identity for export; never reconstruct interactive permissions.
function recordTrace(rows: Map<string, Delivery>, key: string, event: GraphEvent, submission: boolean, attempt?: string) {
  const row = rows.get(key);
  if (submission) {
    if (!row) rows.set(key, { submission: event, status: "submitted" });
  } else if (row && isSteerReceipt(event.status) && (!attempt || row.submission.planning_id === attempt)) {
    row.status = event.status;
    row.receipt = event;
  }
}

function fold(events: readonly GraphEvent[], facts?: Snapshot["deliveryFacts"]): ExecutionEventIndex {
  const bySequence = new Map<number, GraphEvent>();
  const byNode = new Map<string, GraphEvent[]>();
  const owners = new Map<string, string>();
  const planner = new Map<string, Delivery>();
  const deliveries = new Map<string, Delivery>();
  const inputs = recordedInputs();
  const removed = new Set<number>();
  const requests = new Set<string>();
  const claims = new Map<string, Map<number, string>>();
  const waitingEdits = new Map<string, GraphEvent[]>();
  const steers = new Map<string, GraphEvent[]>();
  const firstTurnEdits = new Map<string, GraphEvent>();
  const editRoots = new Map<number, number>();
  const latestVersion = new Map<number, GraphEvent>();
  const versionSource = new Map<number, GraphEvent>();
  let serialImages: GraphEvent["images"];
  function removeSubmission(sequence: number) {
    const sent = bySequence.get(sequence);
    if (sent?.type !== "steered") return;
    requireExecutionDelivery(sent);
    const key = requestKey(sent.execution_id, sent.request_id);
    removed.add(sequence);
    bySequence.delete(sequence);
    requests.add(key);
    deliveries.delete(key);
  }
  for (const event of events) {
    const { type, request_id: id, execution_id: execution } = event;
    bySequence.set(event.sequence, event);
    if (event.execution) owners.set(event.execution.id, event.execution.node);
    append(byNode, event.node, event);
    append(byNode, event.target, event);
    append(byNode, event.execution?.node, event);
    append(byNode, event.from, event);
    append(byNode, event.to, event);
    if (execution) append(byNode, owners.get(execution), event);
    for (const node of event.nodes ?? []) append(byNode, node, event);
    for (const node of event.invalidated ?? []) append(byNode, node, event);
    for (const node of event.consumers ?? []) append(byNode, node, event);
    switch (type) {
      case "planner_steer_submitted":
      case "planner_steer_status":
        if (!facts && id && event.planning_id) recordTrace(planner, id, event, type === "planner_steer_submitted", event.planning_id);
        break;
      case "started": {
        if (!event.execution) break;
        const { node, id } = event.execution;
        const edits = waitingEdits.get(node);
        if (!edits && !event.message_sequences?.length) break;
        const claimed = claims.get(node) ?? new Map<number, string>();
        // Only edits fall back to the next start. A later explicit claim
        // can return the same queued input to a replacement execution.
        for (const edit of edits ?? []) if (!claimed.has(edit.sequence)) claimed.set(edit.sequence, id);
        waitingEdits.delete(node);
        for (const sequence of event.message_sequences ?? []) claimed.set(sequence, id);
        claims.set(node, claimed);
        break;
      }
      case "steered":
      case "node_steer_status": {
        requireExecutionDelivery(event);
        const key = requestKey(event.execution_id, event.request_id);
        if (type === "steered") {
          inputs.add(event, event.request_id);
          append(steers, event.execution_id, event);
          if (!facts) recordTrace(deliveries, key, event, true);
        } else if (event.status !== "withdrawn") {
          if (!facts) recordTrace(deliveries, key, event, false);
        } else if (!facts) {
          const sent = deliveries.get(key)?.submission;
          if (sent && sent.sequence < event.sequence) removeSubmission(sent.sequence);
        }
        break;
      }
      case "execution_stop_requested":
        for (const id of event.execution_ids ?? []) {
          append(byNode, owners.get(id), event);
        }
        break;
      case "merger_continued":
      case "node_messaged":
      case "invalidated":
        if (type === "node_messaged") requireQueuedInput(event);
        inputs.add(event, id);
        break;
      case "conversation_edited": {
        inputs.add(event);
        append(waitingEdits, event.target ?? event.node, event);
        if (event.first_turn && event.target) firstTurnEdits.set(event.target, event);
        // Selecting a version can point back to the original input. Follow
        // that edit chain, not whichever turn on this node was edited last.
        const from = event.from_event_sequence;
        if (from === undefined) break;
        const root = editRoots.get(from) ?? from;
        editRoots.set(event.sequence, root);
        const previous = latestVersion.get(root);
        if (event.selected_version === undefined) latestVersion.set(root, event);
        else if (previous && previous.target === event.target) versionSource.set(event.sequence, previous);
        break;
      }
      case "direct_opened":
        serialImages = event.images;
        break;
    }
  }
  function executionId(nodes: Snapshot["nodes"], event: GraphEvent) {
    if (event.execution_id) return event.execution_id;
    const node = event.target ?? event.node;
    if (!node) return;
    const claim = claims.get(node)?.get(event.sequence);
    // A restored message stays unbound while it is in the current queue.
    if (claim && !nodes[node]?.pendingMessages?.some(m => m.sequence === event.sequence)) return claim;
  }

  // A workbench snapshot selects both event references. Do not replay
  // receipt transitions, or infer a queue grant from a running execution.
  if (facts) {
    for (const row of facts.rows) {
      const submission = bySequence.get(row.submission);
      if (!submission?.request_id) continue; // already filtered withdrawal
      const receipt = row.receipt === undefined ? undefined : bySequence.get(row.receipt);
      const status = row.receipt === undefined ? "submitted" : receipt?.status;
      if (status !== "submitted" && !isSteerReceipt(status)) continue;
      const delivery: Delivery = { submission, receipt, display: row.display, status };
      if (submission.type === "planner_steer_submitted") planner.set(submission.request_id, delivery);
      else if (submission.type === "steered" && submission.execution_id) {
        deliveries.set(requestKey(submission.execution_id, submission.request_id), delivery);
      }
    }
    for (const sequence of facts.withdrawnSequences) removeSubmission(sequence);
  }
  const { lookup, originalLookup } = inputs.finish(removed);
  let withdrawals: ExecutionEventIndex["withdrawals"];
  if (removed.size) {
    for (const groups of [byNode, steers]) {
      for (const [key, list] of groups) {
        const visible = list.filter(event => !removed.has(event.sequence));
        if (visible.length) groups.set(key, visible);
        else groups.delete(key);
      }
    }
    const visibleEvents = Array.from(bySequence.values());
    Object.freeze(visibleEvents);
    withdrawals = { removed, requests, visibleEvents, lookup: originalLookup };
  }
  function deliveryFor(input: ChatMessage | GraphEvent) {
    if ("type" in input) {
      if (input.type !== "steered" || !input.execution_id || !input.request_id) return;
      const row = deliveries.get(requestKey(input.execution_id, input.request_id));
      return row?.submission === input ? row : undefined;
    }
    if (isExecutionSteer(input) && input.steerRequestId) {
      return deliveries.get(requestKey(input.executionId, input.steerRequestId));
    }
  }
  return { bySequence, byNode, executionId, steers, firstTurnEdits, versionSource, serialImages,
    planner, deliveryFor, receiptFor: input => deliveryFor(input)?.receipt,
    lookup, withdrawals, visibleEvents: withdrawals?.visibleEvents ?? events };
}

/** The addressed execution is the predecessor. Only the recorded opening
 * can bind this request to the new writer, including after a lost reply. */
export function mergerContinuationReceipt(snapshot: Snapshot, owner: ExecutionQueue, submission: ChatMessage) {
  if (snapshot.runId !== owner.runId || !submission.steerRequestId) return;
  const sent = indexExecutionEvents(snapshot).lookup(submission);
  if (sent?.type !== "merger_continued" || sent.previous_execution_id !== owner.executionId || !sent.execution_id) return;
  const original = mergerTargetFor(snapshot, owner.executionId);
  const next = mergerTargetFor(snapshot, sent.execution_id);
  if (original && next && sameMergerTarget(original, next)) return sent;
}

/** A replay can carry a newer current attempt. Only the submission's
 * original (Run, attempt, request) proves admission. */
export function plannerSteerReceipt(snapshot: Pick<Snapshot, "runId" | "events" | "deliveryFacts"> | undefined, owner: PlannerQueue, id: string) {
  const row = snapshot?.runId === owner.runId ? indexExecutionEvents(snapshot).planner.get(id) : undefined;
  const match = row?.submission.planning_id === owner.planningId ? row : undefined;
  return { recorded: !!match, status: match?.status, error: match?.receipt?.error };
}

// No Run or snapshot ownership: only verified immutable event histories and
// our own projection of those histories can share a fold. Nodes and execution
// rows change independently and never belong to the cache.
const indexes = new WeakMap<readonly GraphEvent[], {
  prefix?: symbol; facts?: Snapshot["deliveryFacts"]; index: ExecutionEventIndex;
}>();

export function indexExecutionEvents(source: readonly GraphEvent[] | { events: readonly GraphEvent[]; deliveryFacts?: Snapshot["deliveryFacts"] }): ExecutionEventIndex {
  const events = "events" in source ? source.events : source;
  const facts = "events" in source ? source.deliveryFacts : undefined;
  const prefix = verifiedEventPrefix(events);
  const cached = indexes.get(events);
  if (cached && cached.prefix === prefix && cached.facts === facts) return cached.index;
  const index = fold(events, facts);
  if (prefix) {
    indexes.set(events, { prefix, facts, index });
    // The filtered array shares all lookups but has no more removals to apply.
    if (index.withdrawals) indexes.set(index.visibleEvents, { facts, index: { ...index, withdrawals: undefined } });
  }
  return index;
}
