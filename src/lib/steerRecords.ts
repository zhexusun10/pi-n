import type { ChatMessage, GraphEvent } from "../types";

export type SteerReceipt = Exclude<NonNullable<ChatMessage["plannerSteerStatus"]>, "submitting" | "submitted">;

export function isSteerReceipt(status: unknown): status is SteerReceipt {
  return status === "queued" || status === "accepted" || status === "consumed" || status === "handled"
    || status === "failed" || status === "unknown" || status === "withdrawn";
}

/** Applies to both wire snapshots and standalone execution histories. */
export function requireExecutionDelivery<T extends { execution_id?: unknown; request_id?: unknown }>(
  event: T,
): asserts event is T & { execution_id: string; request_id: string } {
  if (typeof event.execution_id !== "string" || !event.execution_id ||
      typeof event.request_id !== "string" || !event.request_id) {
    throw new Error("Unsupported node steer: missing delivery identity");
  }
}

/** Queued input is claimed by a subsequent Started event. Require the
 * same positive evidence for snapshots, deltas and standalone histories. */
export function requireQueuedInput(event: { queued?: unknown; node?: unknown; instruction?: unknown; images?: unknown }) {
  if (!Object.hasOwn(event, "queued") || event.queued !== true ||
      typeof event.node !== "string" || !event.node || typeof event.instruction !== "string" ||
      (!event.instruction && !(Array.isArray(event.images) && event.images.length))) {
    throw new Error("Invalid queued node input");
  }
}

export function requestKey(owner: string, request: string) {
  return JSON.stringify([owner, request]);
}

export function isExecutionSteer(message: ChatMessage): message is ChatMessage & { executionId: string; delivery: "steered" } {
  return message.role === "user" && !message.plannerSteerId && !message.plannerSource &&
    message.delivery === "steered" && !!message.executionId;
}

type ExecutionOf = (event: GraphEvent) => string | undefined;
const direct: ExecutionOf = event => event.execution_id;

/** Only submissions identify messages. A request without an execution can
 * race dispatch, but cannot choose between multiple owners of the same ID. */
export function recordedInputs() {
  const requests = new Map<string, GraphEvent[]>();
  const sequences = new Map<string, GraphEvent>();
  function add(event: GraphEvent, id?: string) {
    sequences.set(`event-${event.sequence}`, event);
    if (!id || event.human === false) return;
    const list = requests.get(id);
    if (list) list.push(event);
    else requests.set(id, [event]);
  }

  function finish(removed: ReadonlySet<number>) {
    // Projection needs the original evidence to retire local copies. Only
    // requests affected by a withdrawal can differ in the visible lookup.
    const original = new Map<string, GraphEvent[]>();
    for (const sequence of removed) {
      const id = sequences.get(`event-${sequence}`)?.request_id;
      if (!id || original.has(id)) continue;
      const rows = requests.get(id);
      if (!rows) continue;
      original.set(id, rows);
      requests.set(id, rows.filter(row => !removed.has(row.sequence)));
    }
    function lookup(message: ChatMessage, executionOf = direct, raw = false) {
      if (message.role !== "user" || message.plannerSteerId || message.plannerSource) return;
      const { executionId, steerRequestId: id, delivery, node } = message;
      let event: GraphEvent | undefined;
      if (!id) event = sequences.get(message.id);
      else {
        const rows = raw ? original.get(id) ?? requests.get(id) : requests.get(id);
        if (rows?.length === 1) event = rows[0];
        else if (executionId && rows) {
          // Only colliding IDs need a scope check. Passive claims depend on
          // the current snapshot, not a second, permanently bound index.
          event = rows.find(row => row.execution_id === executionId);
          if (!event && executionOf !== direct) event = rows.find(row => executionOf(row) === executionId);
        }
      }
      if (!event || (!raw && removed.has(event.sequence))) return;
      const target = event.target ?? event.node;
      if (message.mergerPredecessorId && (event.type !== "merger_continued" ||
          event.previous_execution_id !== message.mergerPredecessorId)) return;
      if (node && target && node !== target && message.conversationKind !== "merger") return;
      if (executionId && executionOf(event) !== executionId) return;
      if (delivery && event.type !== delivery && !(id && delivery === "node_messaged" && event.type === "steered")) return;
      return event;
    }
    return { lookup, originalLookup: (message: ChatMessage) => lookup(message, direct, true) };
  }
  return { add, finish };
}
