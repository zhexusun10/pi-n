import type { GraphEvent, Snapshot } from "../types";
import { nodeSteerReceipts } from "../lib/steerDelivery";

/** Index the projected (withdrawals already removed) log. Pending messages
 * belong to the current node snapshot, not to this event-array lifetime. */
export function indexExecutionEvents(events: readonly GraphEvent[]) {
  const bySequence = new Map<number, GraphEvent>();
  const claims = new Map<string, Map<number, string>>();
  const starts = new Map<string, GraphEvent[]>();
  const steers = new Map<string, GraphEvent[]>();
  const stopped = new Set<string>();
  const firstTurnEdits = new Map<string, GraphEvent>();
  const editRoots = new Map<number, number>();
  const latestVersion = new Map<number, GraphEvent>();
  const versionSource = new Map<number, GraphEvent>();
  let serialImages: GraphEvent["images"];
  for (const event of events) {
    bySequence.set(event.sequence, event);
    switch (event.type) {
      case "started": {
        if (!event.execution) break;
        const { node } = event.execution;
        const list = starts.get(node);
        if (list) list.push(event);
        else starts.set(node, [event]);
        if (event.message_sequences?.length) {
          const claimed = claims.get(node) ?? new Map<number, string>();
          // A task edit can return the same queued messages to the replacement turn.
          for (const sequence of event.message_sequences) claimed.set(sequence, event.execution.id);
          claims.set(node, claimed);
        }
        break;
      }
      case "steered": {
        if (!event.execution_id) break;
        const list = steers.get(event.execution_id);
        if (list) list.push(event);
        else steers.set(event.execution_id, [event]);
        break;
      }
      case "execution_stop_requested":
        for (const id of event.execution_ids ?? []) stopped.add(id);
        break;
      case "conversation_edited": {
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
    // Only edits can fall back to the next start. A restored message is
    // unbound until a new Started explicitly claims it.
    if (!claim && event.type !== "conversation_edited") return;
    if (nodes[node]?.pendingMessages?.some(m => m.sequence === event.sequence)) return;
    return claim ?? starts.get(node)?.find(start => start.sequence > event.sequence)?.execution?.id;
  }
  return { bySequence, executionId, steers, stopped, firstTurnEdits, versionSource, serialImages, receiptFor: nodeSteerReceipts(events) };
}

export type ExecutionEventIndex = ReturnType<typeof indexExecutionEvents>;
