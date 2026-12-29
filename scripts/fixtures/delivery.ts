import type { DeliveryFacts, DeliveryRow } from "../../src/services/apiContract.generated.ts";
import type { GraphEvent } from "../../src/types.ts";

// Browser tests script already-admitted events. Supply their mock server
// projections explicitly; diagnostic traces themselves never grant actions.
export function fixtureDeliveries(events: readonly GraphEvent[], owners: readonly string[]): DeliveryFacts {
  const rows: DeliveryRow[] = [];
  const withdrawnSequences: number[] = [];
  const live = new Set(owners);
  for (const input of events) {
    const planner = input.type === "planner_steer_submitted";
    if (!planner && input.type !== "steered") continue;
    const owner = planner ? input.planning_id : input.execution_id;
    if (!owner || !input.request_id) continue;
    const receipt = events.findLast(event => event.sequence > input.sequence &&
      event.type === (planner ? "planner_steer_status" : "node_steer_status") &&
      event.request_id === input.request_id && (planner ? event.planning_id : event.execution_id) === owner);
    const status = receipt?.status ?? "submitted";
    const row: DeliveryRow = { submission: input.sequence, receipt: receipt?.sequence };
    if (status === "consumed" || status === "failed" || status === "handled") row.display = status;
    if (live.has(owner) && (status === "queued" || status === "accepted" || status === "submitted")) row.display = status;
    if (!planner && status === "withdrawn") withdrawnSequences.push(input.sequence);
    rows.push(row);
  }
  return { rows, withdrawnSequences, stoppedQueues: [] };
}
