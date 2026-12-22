import type { ChatMessage, GraphEvent, Snapshot } from "../types";
import { isExecutionSteer, recordedInputs, requestKey } from "../lib/steerRecords";
import type { ExecutionQueue, PlannerQueue } from "./composerDrafts";
import { verifiedEventPrefix } from "./snapshotDelta";

export type PlannerSteerStatus = NonNullable<ChatMessage["plannerSteerStatus"]>;
type RecordedStatus = Exclude<PlannerSteerStatus, "submitting">;
type Delivery = { submission: GraphEvent; status: RecordedStatus; receipt?: GraphEvent };

function isReceipt(status: string | undefined): status is Exclude<RecordedStatus, "submitted"> {
  return status === "queued" || status === "accepted" || status === "consumed" || status === "handled"
    || status === "failed" || status === "unknown" || status === "withdrawn";
}

type Groups = ReadonlyMap<string, readonly GraphEvent[]>;
type Lookup = (message: ChatMessage, executionOf?: (event: GraphEvent) => string | undefined) => GraphEvent | undefined;

export interface ExecutionEventIndex {
  readonly visibleEvents: readonly GraphEvent[];
  readonly bySequence: ReadonlyMap<number, GraphEvent>;
  // Mentions in log order include affected descendants, not just input owners.
  readonly byNode: Groups;
  readonly steers: Groups;
  readonly stopped: ReadonlySet<string>;
  readonly firstTurnEdits: ReadonlyMap<string, GraphEvent>;
  readonly versionSource: ReadonlyMap<number, GraphEvent>;
  readonly serialImages: GraphEvent["images"];
  readonly planner: ReadonlyMap<string, Readonly<Delivery>>;
  // Potential queue owners to ask after Stop, not proof of removal.
  readonly queueOwners: ReadonlySet<string>;
  readonly receiptFor: (input: ChatMessage | GraphEvent) => GraphEvent | undefined;
  readonly lookup: Lookup;
  readonly executionId: (nodes: Snapshot["nodes"], event: GraphEvent) => string | undefined;
  // Only the raw history needs evidence for retiring optimistic copies.
  readonly withdrawals?: {
    readonly removed: ReadonlySet<number>;
    readonly requests: ReadonlySet<string>;
    readonly anonymous: Groups;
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

// The server decides transitions. Only a submission creates a slot. Planner
// IDs are reserved across attempts, but receipts must match the original one.
function record(rows: Map<string, Delivery>, key: string, event: GraphEvent, submission: boolean, attempt?: string) {
  const row = rows.get(key);
  if (submission) {
    if (!row) rows.set(key, { submission: event, status: "submitted" });
  } else if (row && isReceipt(event.status) && (!attempt || row.submission.planning_id === attempt)) {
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
  const anonymous = new Map<string, GraphEvent[]>();
  const claims = new Map<string, Map<number, string>>();
  const waitingEdits = new Map<string, GraphEvent[]>();
  const steers = new Map<string, GraphEvent[]>();
  const stopped = new Set<string>();
  const firstTurnEdits = new Map<string, GraphEvent>();
  const editRoots = new Map<number, number>();
  const latestVersion = new Map<number, GraphEvent>();
  const versionSource = new Map<number, GraphEvent>();
  let serialImages: GraphEvent["images"];
  function removeSubmission(sequence: number) {
    const sent = bySequence.get(sequence);
    if (sent?.type !== "steered" || !sent.execution_id) return;
    const execution = sent.execution_id;
    removed.add(sequence);
    bySequence.delete(sequence);
    if (sent.request_id) {
      const key = requestKey(execution, sent.request_id);
      requests.add(key);
      deliveries.delete(key);
    } else {
      // Legacy ordinals count prior anonymous Steers on this execution.
      anonymous.set(execution, steers.get(execution)!);
    }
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
    append(byNode, event.requested_node, event);
    append(byNode, event.actual_node, event);
    if (execution) append(byNode, owners.get(execution), event);
    for (const node of event.nodes ?? []) append(byNode, node, event);
    for (const node of event.invalidated ?? []) append(byNode, node, event);
    for (const node of event.consumers ?? []) append(byNode, node, event);
    switch (type) {
      case "planner_steer_submitted":
      case "planner_steer_status":
        if (id && event.planning_id) record(planner, id, event, type === "planner_steer_submitted", event.planning_id);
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
        inputs.add(event, id);
        if (execution) {
          append(steers, execution, event);
          if (id) record(deliveries, requestKey(execution, id), event, true);
        }
        break;
      case "node_steer_status":
        if (execution && id) {
          const key = requestKey(execution, id);
          if (event.status !== "withdrawn") record(deliveries, key, event, false);
          else if (!facts) {
            const sent = deliveries.get(key)?.submission;
            if (sent && sent.sequence < event.sequence) removeSubmission(sent.sequence);
          }
        }
        break;
      case "steers_withdrawn":
        // Old sidecars have no final receipt projection. Never apply this
        // legacy inference on top of the server's (possibly empty) decision.
        if (facts || !execution || !Array.isArray(event.message_sequences)) break;
        for (const sequence of event.message_sequences) {
          if (sequence < event.sequence && bySequence.get(sequence)?.execution_id === execution) removeSubmission(sequence);
        }
        break;
      case "execution_stop_requested":
        for (const id of event.execution_ids ?? []) {
          stopped.add(id);
          append(byNode, owners.get(id), event);
        }
        break;
      case "merger_continued":
      case "node_messaged":
      case "invalidated":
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
      case "routed":
        if (!serialImages && event.plan_type === "serial" && event.images?.length) serialImages = event.images;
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

  if (facts) for (const sequence of facts.withdrawnSequences) removeSubmission(sequence);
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
    withdrawals = { removed, requests, anonymous, visibleEvents, lookup: originalLookup };
  }
  const queueOwners = new Set(facts?.queueOwners);
  if (!facts) for (const { submission, status } of deliveries.values()) {
    if (status === "submitted" || status === "queued" || status === "unknown") queueOwners.add(submission.execution_id!);
  }
  function receiptFor(input: ChatMessage | GraphEvent) {
    if ("type" in input) {
      if (input.type !== "steered" || !input.execution_id || !input.request_id) return;
      const row = deliveries.get(requestKey(input.execution_id, input.request_id));
      return row?.submission === input ? row.receipt : undefined;
    }
    if (isExecutionSteer(input) && input.steerRequestId) {
      return deliveries.get(requestKey(input.executionId, input.steerRequestId))?.receipt;
    }
  }
  return { bySequence, byNode, executionId, steers, stopped, firstTurnEdits, versionSource, serialImages,
    planner, queueOwners, receiptFor, lookup, withdrawals, visibleEvents: withdrawals?.visibleEvents ?? events };
}

/** The addressed execution is the predecessor. Only the recorded opening
 * can bind this request to the new writer, including after a lost reply. */
export function mergerContinuationReceipt(snapshot: Snapshot, owner: ExecutionQueue, submission: ChatMessage) {
  if (snapshot.runId !== owner.runId || !submission.steerRequestId) return;
  const sent = indexExecutionEvents(snapshot).lookup(submission);
  if (sent?.type === "merger_continued" && sent.node === owner.node &&
      sent.previous_execution_id === owner.executionId &&
      snapshot.mergers?.some(item => item.id === sent.execution_id && item.node === owner.node)) return sent;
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

export function indexExecutionEvents(source: readonly GraphEvent[] | Pick<Snapshot, "events" | "deliveryFacts">): ExecutionEventIndex {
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
