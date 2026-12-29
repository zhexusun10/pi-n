import type { Graph, GraphView, MergerTarget } from "../../src/services/apiContract.generated.ts";

type ProjectionOptions = Pick<Partial<GraphView>, "layers" | "publication">;

// Synthetic backend reply for UI scenarios without a running compiler.
// Chain and fork fixtures can also supply specific layers independently.
function fixtureLayers(graph: Graph): string[][] {
  const pending = new Set(graph.nodes.map(node => node.id));
  const parents = new Map<string, string[]>();
  for (const { from, to, feedback } of graph.edges) {
    if (feedback) continue;
    const inputs = parents.get(to) ?? [];
    inputs.push(from);
    parents.set(to, inputs);
  }
  const layers: string[][] = [];
  while (pending.size) {
    const layer = [...pending].filter(id => !parents.get(id)?.some(input => pending.has(input)));
    if (!layer.length) return [...layers, [...pending]];
    layers.push(layer);
    for (const id of layer) pending.delete(id);
  }
  return layers;
}

export function fixtureGraphView(graph: Graph, { layers, publication }: ProjectionOptions = {}): GraphView {
  const ids = graph.nodes.map(node => node.id).sort();
  const occupied = new Set(ids);
  const card = (suggestion: string, target: MergerTarget) => {
    let id = suggestion;
    while (occupied.has(id)) id += "#";
    occupied.add(id);
    return { id, target };
  };
  const mergerCards = [
    card("merger:publication", { kind: "publication" }),
    ...ids.map(value => card(`merger:${value}`, { kind: "node", value })),
  ];
  return { layers: layers ?? fixtureLayers(graph), mergerCards, ...(publication && { publication }) };
}
