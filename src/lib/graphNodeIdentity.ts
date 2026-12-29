import type { GraphView } from "../services/apiContract.generated";
import type { Execution, Graph, MergerTarget, Snapshot } from "../types";
import { sameMergerTarget } from "./actor";

type GraphOwner = Pick<Snapshot, "mergers" | "workbench" | "graph"> & { previewGraphView?: GraphView };

export function workbenchGraph(state: GraphOwner) {
  return state.previewGraphView ?? state.workbench?.graphView;
}

export function graphEdgeId(edge: Pick<Graph["edges"][number], "from" | "to" | "feedback">): string {
  return JSON.stringify([edge.from, edge.feedback ? "fb" : "dep", edge.to]);
}

/** Task IDs are literal. Only the backend can assign helpers or bind
 * a card to a conflict. These indexes contain no naming convention. */
export function graphCardIds(view?: GraphView, graph?: Graph) {
  let publication: string | undefined;
  const mergers = new Map<string, string>();
  const targets = new Map<string, MergerTarget>();
  // An uncommitted preview can claim an existing ID or remove its target.
  // Wait for the next backend projection instead of reassigning the card.
  const tasks = graph && new Set(graph.nodes.map(node => node.id));
  for (const { id, target } of view?.mergerCards ?? []) {
    if (tasks && (tasks.has(id) || (target.kind === "node" && !tasks.has(target.value)))) continue;
    targets.set(id, target);
    if (target.kind === "publication") publication = id;
    else mergers.set(target.value, id);
  }
  return { publication, mergers, targets };
}

export function mergerTargetFor(state: Pick<Snapshot, "mergers">, executionId: string) {
  return state.mergers?.find(row => row.id === executionId)?.mergerTarget;
}

/** A graph revision can reassign the previous card. A pinned execution
 * continues to own the selection, including when that card disappears. */
export function selectedMergerTarget(
  state: GraphOwner,
  selected: string,
  selectedMergerId: string,
  cards = graphCardIds(workbenchGraph(state), state.graph),
): MergerTarget | undefined {
  if (!selected) return;
  if (selectedMergerId) return mergerTargetFor(state, selectedMergerId);
  return cards.targets.get(selected);
}

export function mergerAttemptsFor(rows: Execution[] | undefined, target?: MergerTarget) {
  if (!target) return [];
  return rows?.filter(row => row.mergerTarget && sameMergerTarget(row.mergerTarget, target)) ?? [];
}

export function latestMergerFor(state: Pick<Snapshot, "mergers">, executionId: string) {
  return mergerAttemptsFor(state.mergers, mergerTargetFor(state, executionId)).at(-1);
}
