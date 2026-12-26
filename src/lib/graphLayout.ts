import type { GraphEdge } from "../types";

export const NODE_WIDTH = 260;
export const PADDING_X = 160;
const NODE_HEIGHT = Math.round(NODE_WIDTH / 1.4);
const PADDING_Y = 24;
const BASE_ROW_PITCH = 264;
const COLUMN_PITCH = 300;
const FLOW_GAP = 112;
const TRACK_PITCH = 24;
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

type Route = {
  sourceHandle: string;
  targetHandle: string;
  routeX?: number;
  routeSide?: string;
  targetOffset?: number;
  approachOffset?: number;
  sharedExit?: boolean;
  exitY?: number;
  entryY?: number;
};
type Link = { id: string; from?: GraphPosition; to?: GraphPosition; feedback?: boolean };
type Segment = { route: Route; end: "exitY" | "entryY" };
type Rail = Bounds & { segments: Segment[] };

const portSpacing = (count: number) => Math.min(38, (NODE_WIDTH - 2 * 28) / Math.max(1, count - 1));

// Each source owns a horizontal rail. Children may branch off it, but two
// different parents must never share a stretch of wire, even on a detour.
function routeTracks(links: Link[], routing: Map<string, Route>, rowCount: number) {
  // Include the space above and below the graph for feedback on inner cards.
  const gaps = Array.from({ length: rowCount + 1 }, () => ({
    rails: new Map<number, Rail>(), breadth: 0,
  }));
  const inputs = new Map<GraphPosition, { x: number; route: Route }[]>();
  for (const { id, from, to } of links) {
    const route = routing.get(id)!;
    if (!from || !to || route.routeSide) continue;
    const entries = inputs.get(to) ?? [];
    entries.push({ x: route.routeX ?? from.x + NODE_WIDTH / 2, route });
    inputs.set(to, entries);
  }
  // The last approach determines order, never the anchor. Center the whole
  // set of arrowheads even when most parents approach from one side.
  for (const [to, entries] of inputs) {
    const gap = gaps[to.layer];
    gap.breadth = Math.max(gap.breadth, entries.length);
    entries.sort((a, b) => a.x - b.x);
    const mid = (entries.length - 1) / 2;
    const spacing = portSpacing(entries.length);
    entries.forEach(({ route }, index) => {
      const offset = (index - mid) * spacing;
      if (offset) route.targetOffset = offset;
    });
  }

  function add(gap: number, x: number, dest: number, route: Route, end: Segment["end"]) {
    const { rails } = gaps[gap];
    const rail: Rail = rails.get(x) ?? { minX: x, maxX: x, segments: [] };
    rail.minX = Math.min(rail.minX, dest);
    rail.maxX = Math.max(rail.maxX, dest);
    rail.segments.push({ route, end });
    rails.set(x, rail);
  }
  for (const { id, from, to } of links) {
    const route = routing.get(id)!;
    if (!from || !to || route.routeSide) continue;
    const sx = from.x + NODE_WIDTH / 2;
    const tx = to.x + NODE_WIDTH / 2 + (route.targetOffset ?? 0);
    if (route.routeX !== undefined) {
      add(from.layer + 1, sx, route.routeX, route, "exitY");
      add(to.layer, route.routeX, tx, route, "entryY");
    } else if (to.layer === from.layer + 1) {
      add(to.layer, sx, tx, route, "exitY");
    }
  }

  const rowY: number[] = [];
  for (const [i, { rails, breadth }] of gaps.entries()) {
    const tracks: Rail[][] = [];
    const spans = [...rails.values()].filter(rail => rail.maxX > rail.minX);
    for (const rail of spans.sort((a, b) => a.minX - b.minX || b.maxX - a.maxX)) {
      const track = tracks.find(group => group[group.length - 1].maxX + 12 < rail.minX);
      if (track) track.push(rail);
      else tracks.push([rail]);
    }
    // Two rails fit the standard gap. Keep extra breathing room for wide
    // forks and joins, even when some arrows can travel straight down.
    const fan = spans.reduce((max, rail) => Math.max(max, rail.segments.length), breadth);
    const pitch = BASE_ROW_PITCH + Math.max(0, tracks.length - 2, Math.min(5, fan) - 2) * TRACK_PITCH;
    const center = i ? rowY[i - 1] + pitch / 2 : PADDING_Y + NODE_HEIGHT / 2 - pitch / 2;
    if (i < rowCount) rowY.push(center + pitch / 2);
    tracks.forEach((track, index) => {
      const y = center + (index - (tracks.length - 1) / 2) * TRACK_PITCH;
      for (const rail of track) {
        for (const { route, end } of rail.segments) {
          route[end] = y;
          if (end === "exitY" && rail.segments.length > 1) route.sharedExit = true;
        }
      }
    });
  }
  // If a centered arrival would run into a different exit in the same
  // column, bend just its stem back to center below that exit.
  for (const [to, entries] of inputs) {
    if (entries.length % 2 === 0) continue;
    const { x, route } = entries[Math.floor(entries.length / 2)];
    const center = to.x + NODE_WIDTH / 2;
    const arrival = route.entryY ?? route.exitY;
    const departure = gaps[to.layer].rails.get(center)?.segments[0].route.exitY;
    if (x !== center && arrival !== undefined && departure !== undefined && arrival < departure) {
      route.approachOffset = Math.sign(x - center) * portSpacing(entries.length) / 2;
    }
  }
  return rowY;
}

/** Each side owns half the gap to its neighbor. Collect lanes before spacing
 * them so even dense feedback or long-range dependencies stay in that half. */
export function routeGraphEdges(links: Link[], rowCount: number, publication?: GraphPosition) {
  const routing = new Map<string, Route>();
  type Lane = { route: Route; from: GraphPosition; to: GraphPosition };
  const lanes = new Map<number, { direction: number; outside: boolean; routes: Lane[] }>();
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
    if (!feedback && to.layer - from.layer <= 1) continue;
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
    lane.routes.push({ route, from, to });
    lanes.set(boundary, lane);
  }
  for (const [boundary, { direction, outside, routes }] of lanes) {
    const spacing = outside ? LANE_PITCH : Math.min(LANE_PITCH, (INNER_LANE_LIMIT - LANE_INSET) / Math.max(1, routes.length - 1));
    const inset = outside ? 36 : LANE_INSET;
    // Keep lane and arrow order stable if the planner reorders its edges.
    routes.sort((a, b) => b.from.layer - a.from.layer || direction * (b.from.x - a.from.x) ||
      a.to.layer - b.to.layer || direction * (b.to.x - a.to.x));
    routes.forEach(({ route }, i) => { route.routeX = boundary + direction * (inset + i * spacing); });
  }
  return { routing, rowY: routeTracks(links, routing, rowCount) };
}
