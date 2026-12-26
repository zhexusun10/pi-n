import type { GraphEdge } from "../types";

export const NODE_WIDTH = 260;
export const PADDING_X = 160;
const NODE_HEIGHT = Math.round(NODE_WIDTH / 1.4);
const PADDING_Y = 24;
const BASE_ROW_PITCH = 264;
const COLUMN_PITCH = 300;
const FLOW_GAP = 112;
const LANE_PITCH = 18;
const LANE_INSET = 24;
const INNER_LANE_LIMIT = FLOW_GAP / 2 - 8;

type FlowRows = Map<number, string[]>;
type Bounds = { minX: number; maxX: number };
type Flow = Bounds & { rows: Bounds[]; first: boolean; last: boolean };
// Only the shared publication card has no flow of its own.
type Column = { x: number; flow?: Flow; flowRow?: number; leftmost?: boolean; rightmost?: boolean };
export type GraphPosition = Column & { layer: number };

/** Group by dependency connectivity, not by root: several roots can join later.
 * Keep the original layer numbers, including gaps, and use first appearance in
 * the plan for stable left-to-right order. Feedback never changes scheduling. */
function orderGraphFlows(layers: string[][], edges: readonly GraphEdge[]) {
  const layerOf = new Map<string, number>();
  const incoming = new Map<string, string[]>();
  const outgoing = new Map<string, string[]>();
  layers.forEach((layer, i) => layer.forEach(id => {
    layerOf.set(id, i);
    incoming.set(id, []);
    outgoing.set(id, []);
  }));
  for (const { from, to, feedback } of edges) {
    if (feedback || !layerOf.has(from) || !layerOf.has(to)) continue;
    incoming.get(to)!.push(from);
    outgoing.get(from)!.push(to);
  }

  const flows: FlowRows[] = [];
  const flowOf = new Map<string, FlowRows>();
  // Unconnected cards (common while streaming a plan) share one compact block.
  const isolated: FlowRows = new Map();
  for (const [id, layer] of layerOf) {
    let rows = flowOf.get(id);
    if (!rows) {
      rows = incoming.get(id)!.length || outgoing.get(id)!.length ? new Map() : isolated;
      if (rows !== isolated) flows.push(rows);
      const connected = new Set([id]);
      for (const node of connected) {
        flowOf.set(node, rows);
        for (const parent of incoming.get(node)!) connected.add(parent);
        for (const child of outgoing.get(node)!) connected.add(child);
      }
    }
    const row = rows.get(layer);
    if (row) row.push(id); else rows.set(layer, [id]);
  }

  // Two median sweeps within each flow. Indexes are local to the row so a
  // wider neighboring flow can't shuffle siblings or break a tie.
  const indexes = new Map<string, number>();
  const original = new Map<string, number>();
  const sweep = (row: string[], neighbors: Map<string, string[]>, direction: -1 | 1) => {
    if (row.length < 2) return;
    const scores = new Map<string, number>();
    for (const id of row) {
      const values = neighbors.get(id)!
        .filter(other => (layerOf.get(other)! - layerOf.get(id)!) * direction > 0)
        .map(other => indexes.get(other)!).sort((a, b) => a - b);
      if (!values.length) values.push(indexes.get(id)!);
      const mid = Math.floor(values.length / 2);
      scores.set(id, values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2);
    }
    row.sort((a, b) => scores.get(a)! - scores.get(b)! || original.get(a)! - original.get(b)!);
    row.forEach((id, index) => indexes.set(id, index));
  };
  for (const flow of flows) {
    const rows = [...flow.values()];
    for (const row of rows) row.forEach((id, i) => { indexes.set(id, i); original.set(id, i); });
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 1; i < rows.length; i++) sweep(rows[i], incoming, -1);
      for (let i = rows.length - 2; i >= 0; i--) sweep(rows[i], outgoing, 1);
    }
  }
  return { flows, isolated };
}

const rowWidth = (count: number) => NODE_WIDTH + (count - 1) * COLUMN_PITCH;

/** Keep narrow trunks near their shared gutter. Broad rows grow outwards,
 * rather than pushing every row apart for the full height of the graph. */
export function layoutGraphColumns(layers: string[][], edges: readonly GraphEdge[]) {
  const { flows, isolated } = orderGraphFlows(layers, edges);
  const connectedCount = flows.length;
  if (isolated.size) flows.push(isolated);
  // Once only one flow remains, its forks can spread to both sides again.
  const lastShared = flows.map(rows => Math.max(...rows.keys())).sort((a, b) => b - a)[1] ?? -1;
  const widths = flows.map(rows => rowWidth(Math.max(...Array.from(rows.values(), row => row.length))));
  const width = widths.reduce((sum, w) => sum + w, 0) + Math.max(0, flows.length - 1) * FLOW_GAP;
  const columns = new Map<string, Column>();
  const ordered = layers.map(() => [] as string[]);
  let x = PADDING_X + (NODE_WIDTH - width) / 2;
  flows.forEach((rows, index) => {
    const flow: Flow = { minX: x, maxX: x + widths[index], rows: [], first: index === 0, last: index === flows.length - 1 };
    // Leave room for a centered two-way fork, but don't let a large fan-in
    // or a block of disconnected cards dictate the distance between trunks.
    const onLeft = connectedCount > 1 && index === 0;
    const onRight = connectedCount > 1 && index === connectedCount - 1;
    const trunkWidth = Math.min(widths[index], rowWidth(2));
    const center = onLeft ? flow.maxX - trunkWidth / 2 : onRight ? flow.minX + trunkWidth / 2 : (flow.minX + flow.maxX) / 2;
    for (const [layer, row] of rows) {
      const span = rowWidth(row.length);
      const centered = center - span / 2;
      const start = layer > lastShared ? centered : Math.max(flow.minX, Math.min(centered, flow.maxX - span));
      const flowRow = flow.rows.length;
      flow.rows.push({ minX: start, maxX: start + span });
      row.forEach((id, i) => {
        columns.set(id, { x: start + i * COLUMN_PITCH, flow, flowRow, leftmost: i === 0, rightmost: i === row.length - 1 });
        ordered[layer].push(id);
      });
    }
    x += widths[index] + FLOW_GAP;
  });
  return { columns, layers: ordered };
}

export type DependencyBus = { y: number; trunk?: { x: number; halfHeight: number }; offsetTarget?: boolean };
type Route = { sourceHandle: string; targetHandle: string; routeX?: number; routeSide?: string; bus?: DependencyBus };
type Link = { id: string; from?: GraphPosition; to?: GraphPosition; feedback?: boolean };
type Branch = { x: number; route: Route };

// Within one pair of rows, X uniquely identifies a card. Only destinations
// with identical parents can share a trunk without implying extra dependencies.
function routeRow(incoming: Map<number, Branch[]>, previousY: number) {
  type Group = Bounds & { sources: number; targets: number; routes: Route[]; track: number };
  const groups = new Map<string, Group>();
  // A straight line needs no horizontal track but still owns its column.
  // Reserve both ends of other buses too: their vertical leads can cross a trunk.
  const columns = new Map<number, Group | null>();
  function reserve(x: number, group: Group) {
    const owner = columns.get(x);
    columns.set(x, owner === undefined || owner === group ? group : null);
  }
  for (const [target, branches] of incoming) {
    const parents = branches.map(branch => branch.x).sort((a, b) => a - b);
    const key = parents.join(",");
    let group = groups.get(key);
    if (!group) {
      group = { minX: parents[0], maxX: parents[parents.length - 1], sources: parents.length, targets: 0, routes: [], track: 0 };
      groups.set(key, group);
    }
    group.minX = Math.min(group.minX, target);
    group.maxX = Math.max(group.maxX, target);
    group.targets++;
    reserve(target, group);
    for (const branch of branches) {
      reserve(branch.x, group);
      group.routes.push(branch.route);
    }
  }

  // Reuse a horizontal track for disjoint spans, but separate overlapping
  // ones. Straight links don't consume a track. Leave more room for wide forks.
  const tracks: number[] = [];
  const spans = [...groups.values()].filter(group => group.minX !== group.maxX).sort((a, b) => a.minX - b.minX);
  let breadth = 0;
  for (const group of spans) {
    let track = 0;
    while (track < tracks.length && tracks[track] >= group.minX) track++;
    tracks[track] = group.maxX;
    group.track = track;
    breadth = Math.max(breadth, group.sources, group.targets);
  }
  const extra = Math.max(0, breadth - 2, tracks.length - 1);
  const pitch = BASE_ROW_PITCH + Math.min(extra, 3) * 24;
  // Reserve a lead at each card. Use the central 80% of a track for
  // joining and splitting so neighboring bundles never share a crossbar.
  const step = Math.min(60, (pitch - NODE_HEIGHT - 32) / Math.max(1, tracks.length));
  for (const group of spans) {
    const y = previousY + pitch / 2 + (group.track - (tracks.length - 1) / 2) * step;
    const bus: DependencyBus = { y };
    if (group.sources > 1 && group.targets > 1) {
      const center = (group.minX + group.maxX) / 2;
      const owner = columns.get(center);
      // Rows within a flow are aligned on a half-pitch grid. If the middle
      // column is occupied, use the gap halfway to the next possible port.
      const offset = owner === undefined || owner === group ? 0 : COLUMN_PITCH / 4;
      bus.trunk = { x: center + offset + NODE_WIDTH / 2, halfHeight: step * 0.4 };
    }
    for (const route of group.routes) route.bus = bus;
  }
  // A source running down to a lower track can meet the vertical lead
  // from an upper track into an unrelated target in the same column.
  // Offset just that target's approach, keeping its shared track intact.
  if (tracks.length > 1) {
    const exits = new Map<number, number>();
    for (const branches of incoming.values()) {
      for (const { x, route: { bus } } of branches) {
        if (bus) exits.set(x, Math.max(exits.get(x) ?? 0, bus.y - (bus.trunk?.halfHeight ?? 0)));
      }
    }
    for (const [target, branches] of incoming) {
      const bus = branches[0].route.bus;
      if (!bus || (exits.get(target) ?? 0) <= bus.y + (bus.trunk?.halfHeight ?? 0) ||
          branches.some(branch => branch.x === target)) continue;
      const offset = { ...bus, offsetTarget: true };
      for (const branch of branches) branch.route.bus = offset;
    }
  }
  return previousY + pitch;
}

/** Each side owns half the gap to its neighbor. Collect lanes before spacing
 * them so even dense feedback or long-range dependencies stay in that half. */
export function routeGraphEdges(links: Link[], rowCount: number, publication?: GraphPosition) {
  const routing = new Map<string, Route>();
  const rows = Array.from({ length: rowCount }, () => new Map<number, Branch[]>());
  const lanes = new Map<number, { direction: number; outside: boolean; routes: Route[] }>();
  // A short flow can still have a link to the final publication below a
  // sibling's wider, centered tail. Keep that link outside the expanded row.
  const expanded = new Map<number, Bounds>();
  if (publication) {
    for (const { from, to } of links) {
      for (const card of [from, to]) {
        if (card?.flow && (card.x < card.flow.minX || card.x + NODE_WIDTH > card.flow.maxX)) {
          expanded.set(card.layer, card.flow.rows[card.flowRow!]);
        }
      }
    }
  }
  for (const { id, from, to, feedback } of links) {
    const route: Route = { sourceHandle: "bottom", targetHandle: "top" };
    routing.set(id, route);
    if (!from || !to) continue;
    if (!feedback && to.layer - from.layer <= 1) {
      if (to.layer === from.layer + 1) {
        const row = rows[to.layer];
        const branches = row.get(to.x) ?? [];
        branches.push({ x: from.x, route });
        row.set(to.x, branches);
      }
      continue;
    }
    const flow = from.flow ?? to.flow;
    if (!flow) continue;
    const crossesPublication = publication && Math.min(from.layer, to.layer) < publication.layer &&
      publication.layer < Math.max(from.layer, to.layer);
    // A row inserted for another flow's Merger doesn't block a straight line.
    if (!feedback && from.x === to.x && from.flowRow !== undefined && to.flowRow === from.flowRow + 1 &&
        (!crossesPublication || Math.abs(publication.x - from.x) > NODE_WIDTH / 2)) continue;

    // Only rows traversed by this edge can obstruct its lane. A wide fork
    // elsewhere in the flow should not send a short detour across the canvas.
    const first = from.flowRow ?? 0;
    const last = to.flow === flow ? to.flowRow! : flow.rows.length - 1;
    let minX = Infinity, maxX = -Infinity;
    for (let i = Math.min(first, last); i <= Math.max(first, last); i++) {
      minX = Math.min(minX, flow.rows[i].minX);
      maxX = Math.max(maxX, flow.rows[i].maxX);
    }
    if (to === publication) {
      for (const [layer, row] of expanded) {
        if (from.layer < layer && layer < to.layer) {
          minX = Math.min(minX, row.minX);
          maxX = Math.max(maxX, row.maxX);
        }
      }
    }
    let right = from.x + to.x + NODE_WIDTH > minX + maxX;
    // A publication can be shared across flows. Keep the vertical run beside
    // the task, with the horizontal span on the publication's dedicated row.
    if (minX < flow.minX || Math.min(from.x, to.x) < minX) right = true;
    if (maxX > flow.maxX || Math.max(from.x, to.x) + NODE_WIDTH > maxX) right = false;
    if (crossesPublication) {
      const left = publication.x, end = left + NODE_WIDTH;
      if (left < maxX + INNER_LANE_LIMIT && end > maxX) right = false;
      if (left < minX && end > minX - INNER_LANE_LIMIT) right = true;
    }
    const side = right ? "right" : "left";
    const outer = right ? "rightmost" : "leftmost";
    if (feedback && from[outer] && to[outer]) {
      route.sourceHandle = `${side}-source`;
      route.targetHandle = `${side}-target`;
      route.routeSide = side;
    }
    const boundary = right ? maxX : minX;
    const lane = lanes.get(boundary) ?? { direction: right ? 1 : -1, outside: right ? flow.last : flow.first, routes: [] };
    lane.routes.push(route);
    lanes.set(boundary, lane);
  }
  for (const [boundary, { direction, outside, routes }] of lanes) {
    const spacing = outside ? LANE_PITCH : Math.min(LANE_PITCH, (INNER_LANE_LIMIT - LANE_INSET) / Math.max(1, routes.length - 1));
    const inset = outside ? 36 : LANE_INSET;
    routes.forEach((route, i) => { route.routeX = boundary + direction * (inset + i * spacing); });
  }
  const rowY: number[] = [];
  for (const [i, row] of rows.entries()) {
    rowY.push(i === 0 ? PADDING_Y + NODE_HEIGHT / 2 : routeRow(row, rowY[i - 1]));
  }
  return { routing, rowY };
}
