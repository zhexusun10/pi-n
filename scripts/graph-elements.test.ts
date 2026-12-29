import { fixtureGraphView } from "./fixtures/graph-view.ts";
import { homeFixture } from "./fixtures/run-snapshot.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Node, ReactFlowInstance } from "@xyflow/react";
import { displayRows, graphFeedbackEnabled, indexFeedbackExhaustion, indexGraphInputs, orderGraphLayers, useGraphElements } from "../src/hooks/useGraphElements.ts";
import { runningGraphFitViewport, runningViewportForGraph, taskNodeStrokeMetrics } from "../src/lib/graphFit.ts";
import { defaultConfig, emptySnapshot, type Execution, type Graph, type Plan, type RuntimeActivity, type Snapshot } from "../src/types.ts";
import { t } from "../src/i18n/index.ts";
import { graphCardIds, graphEdgeId, selectedMergerTarget } from "../src/lib/graphNodeIdentity.ts";
import { filterGraph } from "../src/lib/graphInspection.ts";

const graph: Graph = {
  nodes: ["a", "b", "c"].map(name => ({ id: name, task: name })),
  edges: [{ from: "a", to: "b", feedback: false }, { from: "b", to: "c", feedback: false }],
};

test("running focus only replaces whole-graph fit when the minimum zoom actually clips nodes", () => {
  const running = [{ x: 800, y: 0, width: 100, height: 100 }];
  assert.equal(runningGraphFitViewport({ x: 0, y: 0, width: 1000, height: 100 }, running, 300, 300), null);
  assert.equal(runningGraphFitViewport({ x: 0, y: 0, width: 2000, height: 100 }, [], 300, 300), null);
  assert.equal(runningGraphFitViewport({ x: 0, y: 0, width: 2000, height: 100 }, running, 0, 300), null);
  assert.deepEqual(runningGraphFitViewport({ x: 0, y: 0, width: 2000, height: 100 }, running, 300, 300),
    { x: -105, y: 135, zoom: 0.3 });
  assert.deepEqual(runningGraphFitViewport({ x: 0, y: 0, width: 100, height: 2000 },
    [{ x: 0, y: 1500, width: 100, height: 100 }], 300, 300), { x: 135, y: -315, zoom: 0.3 });
});

test("running focus uses only visible, measured cards", () => {
  const nodes: Node[] = [
    { id: "a", position: { x: 0, y: 0 }, data: { status: "waiting" } },
    { id: "b", position: { x: 2000, y: 0 }, data: { status: "completed" } },
    { id: "hidden", position: { x: 4000, y: 0 }, data: { status: "running" }, hidden: true },
    { id: "unmeasured", position: { x: 5000, y: 0 }, data: { status: "running" } },
  ];
  const instance = {
    getNodes: () => nodes,
    getInternalNode: (id: string) => ({ measured: { width: id === "unmeasured" ? 0 : 100, height: 100 } }),
    getNodesBounds: (items: Node[]) => {
      const left = Math.min(...items.map(node => node.position.x)), right = Math.max(...items.map(node => node.position.x + 100));
      return { x: left, y: 0, width: right - left, height: 100 };
    },
  } as unknown as ReactFlowInstance;
  assert.equal(runningViewportForGraph(instance, 300, 300), null, "hidden and unmeasured running cards are ignored");
  nodes[1].data.status = "running";
  assert.deepEqual(runningViewportForGraph(instance, 300, 300), { x: -465, y: 135, zoom: 0.3 });
  nodes[1].position.x = 500;
  assert.equal(runningViewportForGraph(instance, 300, 300), null, "hidden and unmeasured cards do not make the graph overflow");
});

test("running focus fits all nearby cards or a visible cluster when they are far apart", () => {
  const bounds = { x: 0, y: 0, width: 5000, height: 100 };
  const left = { x: 0, y: 0, width: 100, height: 100 };
  const near = { x: 1600, y: 0, width: 100, height: 100 };
  const right = { x: 2000, y: 0, width: 100, height: 100 };
  assert.deepEqual(runningGraphFitViewport(bounds, [near, right], 300, 300), { x: -405, y: 135, zoom: 0.3 });
  assert.deepEqual(runningGraphFitViewport(bounds, [left, near, right], 300, 300), { x: -405, y: 135, zoom: 0.3 });
  // Even an individually oversized card is centered instead of disappearing.
  assert.deepEqual(runningGraphFitViewport(bounds, [{ x: 0, y: 0, width: 1200, height: 100 }], 300, 300),
    { x: -30, y: 135, zoom: 0.3 });
});

test("edge identities are unambiguous and distinguish feedback", () => {
  const edges = [
    { from: "a", to: "b-dep-c", feedback: false },
    { from: "a-dep-b", to: "c", feedback: false },
    { from: "a", to: "b-dep-c", feedback: true },
    { from: 'a\"', to: "b,c", feedback: false },
  ];
  assert.equal(new Set(edges.map(graphEdgeId)).size, edges.length);
  assert.equal(graphEdgeId(edges[0]), graphEdgeId({ ...edges[0] }));
});

test("node indexes match scans and preserve hint and attempt order", () => {
  const g = { ...graph, edges: [...graph.edges, { from: "c", to: "a", feedback: true }] } as Graph;
  const executions = [{ node: "a", id: "1" }, { node: "c", id: "2" }, { node: "a", id: "3" }] as Snapshot["executions"];
  const indexes = indexGraphInputs(g, executions);
  for (const { id: name } of g.nodes) {
    assert.deepEqual(indexes.incoming.get(name) ?? [], g.edges.filter(e => e.to === name));
    assert.deepEqual(indexes.outgoing.get(name) ?? [], g.edges.filter(e => e.from === name));
    assert.deepEqual(indexes.hints.get(name) ?? [], g.edges.filter(e => e.to === name || (e.from === name && e.feedback)));
    assert.deepEqual(indexes.attempts.get(name) ?? [], executions.filter(e => e.node === name));
  }
});

test("graph projections use endpoints and feedback without relation labels", () => {
  const state = { ...emptySnapshot, config: { ...defaultConfig, feedbackEnabled: true }, graph: { ...graph, edges: [...graph.edges, { from: "c", to: "a", feedback: true }] } };
  let elements: ReturnType<typeof useGraphElements> | undefined;
  function Projection() {
    elements = useGraphElements(state, "", new Set());
    return null;
  }
  renderToStaticMarkup(createElement(Projection));
  assert.deepEqual(elements!.nodes.map(node => node.data.hint), [
    "c → a (feedback)", "a → b", "b → c\nc → a (feedback)",
  ]);
  assert.ok(elements!.edges.every(edge => !Object.hasOwn(edge.data!, "relation")));
  assert.equal(elements!.edges[0].markerEnd, "workflow-arrow-default");
  assert.equal(elements!.edges[1].markerEnd, "workflow-arrow-default");
  assert.equal(elements!.edges[2].markerEnd, "workflow-arrow-feedback");
});

test("retained feedback routes, ports and verdict indicators survive settings changes and legacy configs", () => {
  const state = skippedFeedbackState();
  const stored = structuredClone(state);
  for (const feedbackEnabled of [undefined, false, true, false]) {
    state.config = { ...defaultConfig, feedbackEnabled };
    const elements = projectGraph(state, "");
    assert.equal(elements.edges.length, 3);
    assert.equal(elements.edges[2].markerEnd, "workflow-arrow-feedback");
    const reviewer = elements.nodes.find(node => node.id === "c")!;
    assert.equal(reviewer.data.reviewer, true);
    assert.ok(reviewer.data.hint?.includes("feedback"));
    assert.ok(reviewer.data.feedbackExhaustion);
    assert.ok(reviewer.data.hasLeftSource || reviewer.data.hasRightSource || reviewer.data.hasBottom);
    assert.equal(graphFeedbackEnabled(state, false), true);
  }
  assert.deepEqual(state.graph, stored.graph);
  assert.deepEqual(state.events, stored.events);
});

test("edge legends follow session capability and retained routes rather than future-run defaults", () => {
  const state = { ...emptySnapshot, graph, config: { ...defaultConfig, feedbackEnabled: false } };
  assert.equal(graphFeedbackEnabled(state, false), false);
  assert.equal(graphFeedbackEnabled(state, true), false, "enabling the default does not rewrite older disabled sessions");
  const { feedbackEnabled: _enabled, ...legacyConfig } = state.config;
  for (const defaultEnabled of [false, true, false]) {
    assert.equal(graphFeedbackEnabled({ ...state, config: legacyConfig }, defaultEnabled), false,
      "a saved legacy session without the field defaults off, not to the current global setting");
  }
  state.config.feedbackEnabled = true;
  assert.equal(graphFeedbackEnabled(state, false), true, "an unaffected opted-in session retains its legend");
  assert.equal(graphFeedbackEnabled({ ...state, config: null }, false), false);
  assert.equal(graphFeedbackEnabled({ ...state, config: null }, true), true, "uncommitted planning uses the current default");
});

test("node attempt badges use recorded numbers rather than pause/resume execution counts", () => {
  const state: Snapshot = {
    ...emptySnapshot,
    graph,
    executions: [
      { id: "a-paused", node: "a", attempt: 1, status: "paused" },
      { id: "a-resumed", node: "a", attempt: 1, status: "running" },
      { id: "b-failed", node: "b", attempt: 1, status: "failed" },
      { id: "b-paused", node: "b", attempt: 2, status: "paused" },
      { id: "b-resumed", node: "b", attempt: 2, status: "running" },
    ] as Execution[],
  };
  const elements = projectGraph(state, "");
  assert.deepEqual(elements.nodes.map(node => node.data.attempts), [1, 2, 0]);
  assert.equal(state.executions.length, 5, "all execution records remain available");
});

test("graph card clocks add prior active time across retries and resumes without counting gaps or the latest execution twice", () => {
  const state: Snapshot = {
    ...emptySnapshot, graph,
    executions: [
      { id: "failed", node: "a", attempt: 1, sessionId: "first", status: "failed", startedAt: 1000, completedAt: 2500 },
      { id: "other", node: "b", attempt: 1, status: "completed", startedAt: 1000, completedAt: 9000 },
      { id: "paused", node: "a", attempt: 2, sessionId: "second", status: "paused", startedAt: 10000, completedAt: 12250 },
      { id: "resumed", node: "a", attempt: 2, sessionId: "second", status: "running", startedAt: 20000, completedAt: null },
    ] as Execution[],
  };
  const [a, b, c] = projectGraph(state, "").nodes;
  assert.equal(a.data.priorDurationSeconds, 3.75);
  assert.equal(a.data.execution?.id, "resumed");
  assert.equal(b.data.priorDurationSeconds, 0);
  assert.equal(c.data.execution, undefined);
  Object.assign(state.executions.at(-1)!, { status: "completed", completedAt: 22250 });
  const settled = projectGraph(state, "").nodes[0].data;
  assert.equal(settled.priorDurationSeconds, 3.75);
  assert.equal(settled.execution?.completedAt, 22250);
});

test("graph merger clocks keep fan-in and publication attempts separate", () => {
  const state = mergerState();
  const join = state.mergers![0];
  const publish = publicationMergerState().mergers![0];
  state.mergers = [
    { ...join, completedAt: join.startedAt + 2000 },
    { ...publish, completedAt: publish.startedAt + 4000 },
    { ...join, id: "join-retry", startedAt: 5000, completedAt: 6000 },
    { ...publish, id: "publish-retry", startedAt: 7000, completedAt: 8000 },
  ];
  const { nodes } = projectGraph(state, "");
  assert.equal(nodes.find(node => node.data.execution?.id === "join-retry")?.data.priorDurationSeconds, 2);
  assert.equal(nodes.find(node => node.data.execution?.id === "publish-retry")?.data.priorDurationSeconds, 4);
});

test("visual layer ordering follows dependency medians", () => {
  const layered = [
    ["p1", "p2"],
    ["q1", "q2"],
  ];
  const edges = [
    { from: "p1", to: "q2", feedback: false },
    { from: "p2", to: "q1", feedback: false },
  ] as Graph["edges"];
  assert.deepEqual(orderGraphLayers(layered, edges), [["p1", "p2"], ["q2", "q1"]]);
  assert.deepEqual(orderGraphLayers([["start"], ...layered, ["end"]], edges),
    [["start"], ["p1", "p2"], ["q2", "q1"], ["end"]]);
  assert.deepEqual(orderGraphLayers(layered, [...edges, { from: "q2", to: "p1", feedback: true }]),
    [["p1", "p2"], ["q2", "q1"]], "feedback edges do not disturb dependency ordering");
});

test("independent flows keep their own columns through interleaved fan-outs, joins and uneven depths", () => {
  const batches = [["a", "b"], ["b1", "a1", "b2", "a2", "b3"], ["b4", "a3"], ["b5"]];
  const edges = [
    ...["a1", "a2"].flatMap(id => [{ from: "a", to: id }, { from: id, to: "a3" }]),
    ...["b1", "b2", "b3"].flatMap(id => [{ from: "b", to: id }, { from: id, to: "b4" }]),
    { from: "b4", to: "b5" },
  ].map(edge => ({ ...edge, feedback: false }));
  const state: Snapshot = {
    ...emptySnapshot,
    graph: { nodes: batches.flat().map(id => ({ id, task: id })), edges },
    plan: { executionBatches: batches, rootNodes: ["a", "b"], terminals: ["a3", "b5"], warnings: [] },
  };
  const before = structuredClone(state.plan);
  const { nodes } = projectGraph(state, "");
  const x = (id: string) => nodes.find(node => node.id === id)!.position.x;
  const left = nodes.filter(node => node.id.startsWith("a"));
  const right = nodes.filter(node => node.id.startsWith("b"));
  assert.ok(Math.max(...left.map(node => node.position.x + node.width!)) < Math.min(...right.map(node => node.position.x)));
  assert.equal(x("a"), (x("a1") + x("a2")) / 2);
  assert.equal(x("a3"), x("a"));
  assert.equal(x("b4"), x("b"));
  assert.equal(x("b5"), x("b"), "the longer flow does not jump to the canvas center");
  assert.deepEqual(orderGraphLayers(batches, edges), [["a", "b"], ["a1", "a2", "b1", "b2", "b3"], ["a3", "b4"], ["b5"]]);
  assert.deepEqual(state.plan, before, "visual ordering does not change the planned layers");
});

test("wide fan-outs and detached cards do not leave a full-width void between narrow trunks", () => {
  const roots = ["b1", "b2", "b3", "b4", "b5"];
  const leaves = Array.from({ length: 7 }, (_, i) => `leaf${i}`);
  const batches = [["a", ...roots, "note", "reference"], ["a-mid", "b-mid"], ["a-end", "b-end"], leaves];
  const state: Snapshot = {
    ...emptySnapshot,
    graph: {
      nodes: batches.flat().map(id => ({ id, task: id })),
      edges: [
        { from: "a", to: "a-mid" }, { from: "a-mid", to: "a-end" },
        ...leaves.map(to => ({ from: "a-end", to })),
        ...roots.map(from => ({ from, to: "b-mid" })), { from: "b-mid", to: "b-end" },
      ].map(edge => ({ ...edge, feedback: false })),
    },
  };
  const { nodes } = projectGraph(state, "");
  const x = (id: string) => nodes.find(node => node.id === id)!.position.x;
  const width = nodes[0].width!;
  const gap = x("b-mid") - x("a-mid") - width;
  assert.ok(gap > 0 && gap < 2 * width, `narrow rows should stay close, got a ${gap}px gap`);
  assert.equal(x("a-mid"), x("a-end"));
  assert.equal(x("b-mid"), x("b-end"));
  assert.ok(x("a") + width < Math.min(...roots.map(x)));
  assert.ok(Math.max(...roots.map(x)) + width < x("note"));
  assert.equal(new Set(leaves.map(x)).size, leaves.length);
  assert.equal((x(leaves[0]) + x(leaves.at(-1)!)) / 2, x("a-end"), "the last fork can use both sides of its parent");

  showPublication(state, ["b-end", "note", "reference", ...leaves]);
  const published = projectGraph({ ...state, mergers: publicationMergerState().mergers }, "");
  const lane = published.edges.find(edge => edge.source === "b-end" && edge.target === "merger:publication")!.data?.routeX as number;
  assert.ok(lane > Math.max(...leaves.map(x)) + width, "publication wiring clears the widened final fork");
});

test("each parent has its own rail and arrow, including when targets share every parent", () => {
  const project = (pairs: string[][]) => projectGraph({ ...emptySnapshot, graph: {
    nodes: ["a", "b", "x", "y", "z", "join", "tail"].map(id => ({ id, task: id })),
    edges: [
      ...pairs.map(([from, to]) => ({ from, to, feedback: false })),
      ...["x", "y", "z"].map(from => ({ from, to: "join", feedback: false })),
      { from: "join", to: "tail", feedback: false }, { from: "join", to: "z", feedback: true },
    ],
  } }, "");
  const pairs = [["a", "x"], ["b", "x"], ["b", "y"], ["a", "y"], ["a", "z"], ["b", "z"]];
  const { nodes, edges } = project(pairs);
  const card = (id: string) => nodes.find(node => node.id === id)!;
  const fork = edges.filter(edge => edge.source === "a" || edge.source === "b");
  assert.equal(fork.length, 6, "each logical dependency retains its identity");
  const branch = (source: string, target: string) => fork.find(edge => edge.source === source && edge.target === target)!;
  const tracks = (source: string) => new Set(fork.filter(edge => edge.source === source).map(edge => edge.data?.exitY));
  assert.equal(tracks("a").size, 1);
  assert.equal(tracks("b").size, 1);
  assert.notEqual(branch("a", "x").data?.exitY, branch("b", "x").data?.exitY);
  for (const target of ["x", "y", "z"]) {
    assert.ok(Number(branch("a", target).data?.targetOffset) < 0);
    assert.ok(Number(branch("b", target).data?.targetOffset) > 0);
  }
  const pitch = (from: string, to: string) => card(to).position.y - card(from).position.y;
  assert.ok(pitch("join", "tail") < pitch("x", "join"));
  assert.ok(pitch("join", "tail") > card("tail").width! / 1.4);

  const partial = project(pairs.slice(0, -1));
  assert.equal(partial.edges.filter(edge => edge.target === "z" && !edge.data?.isFeedback).length, 1);
  assert.equal(partial.edges.find(edge => edge.target === "z" && edge.source === "a")!.data?.targetOffset, undefined);
});

test("independent rails crossing a straight dependency do not adopt its center column", () => {
  const batches = [["a", "b", "c"], ["v", "w", "x"], ["join"]];
  const { nodes, edges } = projectGraph({
    ...emptySnapshot,
    graph: {
      nodes: batches.flat().map(id => ({ id, task: id })),
      edges: [["a", "v"], ["a", "x"], ["b", "w"], ["c", "v"], ["c", "x"],
        ["v", "join"], ["w", "join"], ["x", "join"]].map(([from, to]) => ({ from, to, feedback: false })),
    },
    plan: { executionBatches: batches, rootNodes: batches[0], terminals: ["join"], warnings: [] },
  }, "");
  const center = (id: string) => {
    const card = nodes.find(node => node.id === id)!;
    return card.position.x + card.width! / 2;
  };
  assert.equal(center("b"), center("w"));
  assert.equal(center("b"), (center("a") + center("c")) / 2);
  const straight = edges.find(edge => edge.source === "b")!;
  assert.equal(straight.data?.exitY, undefined);
  assert.equal(straight.data?.targetOffset, undefined);
  for (const target of ["v", "x"]) {
    const inputs = edges.filter(edge => edge.target === target);
    assert.equal(new Set(inputs.map(edge => edge.data?.exitY)).size, 2);
    assert.equal(new Set(inputs.map(edge => edge.data?.targetOffset)).size, 2);
  }
});

test("long dependencies reserve distinct exits and arrivals alongside adjacent inputs", () => {
  const batches = [["a", "b", "c"], ["middle"], ["join"]];
  const project = (pairs: string[][]) => projectGraph({
    ...emptySnapshot,
    graph: {
      nodes: batches.flat().map(id => ({ id, task: id })),
      edges: pairs.map(([from, to]) => ({ from, to, feedback: false })),
    },
    plan: { executionBatches: batches, rootNodes: batches[0], terminals: ["join"], warnings: [] },
  }, "").edges;
  const pairs = [["a", "join"], ["b", "join"], ["c", "middle"], ["middle", "join"]];
  const edges = project(pairs);
  const long = edges.filter(edge => edge.data?.routeX !== undefined);
  assert.equal(long.length, 2);
  for (const key of ["exitY", "entryY", "routeX"]) {
    assert.equal(new Set(long.map(edge => edge.data?.[key])).size, 2, key);
  }
  const inputs = edges.filter(edge => edge.target === "join");
  const offsets = inputs.map(edge => Number(edge.data?.targetOffset ?? 0)).sort((a, b) => a - b);
  assert.deepEqual(offsets, [-38, 0, 38], "an aligned parent must not shift the group toward the long inputs");
  for (const edge of project([...pairs].reverse())) {
    assert.deepEqual(edge.data, edges.find(original => original.id === edge.id)!.data);
  }
});

test("long dependencies and feedback stay in separate lanes between neighboring flows", () => {
  const flows = ["a", "b", "c"];
  const nodes = flows.flatMap(flow => ["left", "right", "mid", "end"].map(name => ({ id: flow + name, task: name })));
  const edges = flows.flatMap(flow => {
    const near = flow + (flow === "a" ? "right" : "left");
    const far = flow + (flow === "a" ? "left" : "right");
    return [
      { from: far, to: flow + "mid", feedback: false },
      { from: flow + "mid", to: flow + "end", feedback: false },
      { from: near, to: flow + "end", feedback: false },
      { from: flow + "end", to: near, feedback: true },
    ];
  });
  const projected = projectGraph({ ...emptySnapshot, graph: { nodes, edges } }, "");
  const card = (id: string) => projected.nodes.find(node => node.id === id)!;
  const lanes = (flow: string) => projected.edges.filter(edge => edge.source.startsWith(flow) && edge.data?.routeX !== undefined)
    .map(edge => edge.data!.routeX as number);
  for (const flow of flows) {
    assert.equal(new Set(lanes(flow)).size, 2, "feedback does not overlap the long dependency");
    const feedback = projected.edges.find(edge => edge.source === flow + "end")!;
    const side = flow === "a" ? "right" : "left";
    assert.equal(feedback.sourceHandle, `${side}-source`);
    assert.equal(feedback.targetHandle, `${side}-target`);
  }
  assert.ok(card("aright").position.x + card("aright").width! < Math.min(...lanes("a")));
  assert.ok(Math.max(...lanes("a")) < Math.min(...lanes("b")));
  assert.ok(Math.max(...lanes("b")) < card("bleft").position.x);
  assert.ok(card("bright").position.x + card("bright").width! < Math.min(...lanes("c")));
  assert.ok(Math.max(...lanes("c")) < card("cleft").position.x);
});

test("dependency layers follow the DAG", () => {
  assert.deepEqual(displayRows(graph, fixtureGraphView(graph).layers), [["a"], ["b"], ["c"]]);
});

test("feedback edges do not impose dependencies", () => {
  const withFeedback = { ...graph, edges: [...graph.edges, { from: "c", to: "a", feedback: true }] } as Graph;
  assert.deepEqual(displayRows(withFeedback, fixtureGraphView(withFeedback).layers), [["a"], ["b"], ["c"]]);
});

test("explicit topology layers include unscheduled nodes", () => {
  const plan = { executionBatches: [["a"], ["b"]] } as Plan;
  assert.deepEqual(displayRows(graph, plan.executionBatches), [["a"], ["b"], ["c"]]);
});

function skippedFeedbackState(): Snapshot {
  return {
    ...emptySnapshot,
    config: { ...defaultConfig, feedbackEnabled: true },
    graph: { ...graph, edges: [...graph.edges, { from: "c", to: "a", feedback: true }] },
    nodes: { c: { status: "completed", revision: 1, head: "head", instruction: "", error: null } },
    executions: [{ node: "c", id: "review-1", status: "completed" } as Execution],
    feedbackCounts: { "c->a": 3 },
    events: [{ sequence: 1, timestamp: 1, type: "feedback_exhausted", from: "c", to: "a", count: 3, limit: 3, execution_id: "review-1" }],
  };
}

test("cards show recorded skipped feedback, including a zero budget", () => {
  const state = skippedFeedbackState();
  assert.deepEqual(indexFeedbackExhaustion(state).get("c"), { from: "c", to: "a", count: 3, limit: 3 });
  state.feedbackCounts = {};
  state.events[0] = { ...state.events[0], count: 0, limit: 0 };
  assert.deepEqual(indexFeedbackExhaustion(state).get("c"), { from: "c", to: "a", count: 0, limit: 0 });
});

test("reaching the count or accepting a verdict is not exhaustion", () => {
  const state = skippedFeedbackState();
  state.events = [{ sequence: 1, timestamp: 1, type: "feedback", from: "c", to: "a", accepted: true }];
  assert.equal(indexFeedbackExhaustion(state).size, 0);
  state.events = [];
  assert.equal(indexFeedbackExhaustion(state).size, 0);
});

function mergerState(): Snapshot {
  return {
    ...emptySnapshot,
    graph: { nodes: [{ id: "join", task: "join task" }], edges: [] },
    nodes: { join: { status: "blocked", revision: 1, head: null, instruction: "", error: "conflict" } },
    mergers: [{
      id: "merger-1", node: "merge:join", mergerTarget: { kind: "node", value: "join" }, revision: 1, attempt: 1, sessionId: "merger-1",
      worktree: "/worktrees/join", before: "base", after: null, status: "failed",
      output: "", startedAt: 1, completedAt: 2,
    } as Execution],
  };
}

function showPublication(state: Snapshot, producers: string[], consumers?: string[]) {
  state.workbench = { ...homeFixture().workbench, graphView: fixtureGraphView(state.graph, {
    publication: { producers, consumers: consumers ?? [], handoff: consumers !== undefined },
  }) };
}

function projectGraph(state: Snapshot, selected: string, selectedMergerId = "", activity: RuntimeActivity[] = []) {
  let elements: ReturnType<typeof useGraphElements> | undefined;
  function Projection() {
    const graphView = fixtureGraphView(state.graph, {
      layers: state.plan?.executionBatches, publication: state.workbench?.graphView?.publication,
    });
    elements = useGraphElements({ ...state, workbench: { ...homeFixture().workbench, graphView } },
      selected, new Set(), selectedMergerId, activity);
    return null;
  }
  renderToStaticMarkup(createElement(Projection));
  return elements!;
}

test("Waiting graph filter keeps only edges between waiting nodes", () => {
  const node = (status: "waiting" | "completed") => ({ status, revision: 1, head: null, instruction: "", error: null });
  const state: Snapshot = {
    ...emptySnapshot, phase: "running", approved: true,
    graph: { ...graph, edges: [...graph.edges, { from: "c", to: "a", feedback: true }] },
    nodes: { a: node("waiting"), b: node("waiting"), c: node("completed") },
  };
  const { nodes, edges } = projectGraph(state, "");
  const endpoints = (links: typeof edges) => links.map(({ source, target }) => [source, target]);
  assert.deepEqual(endpoints(edges).sort(), [["a", "b"], ["b", "c"], ["c", "a"]], "fixture includes both directions to the hidden card");
  const waiting = filterGraph(nodes, edges, "waiting");
  assert.deepEqual(waiting.nodes.map(({ id }) => id).sort(), ["a", "b"]);
  assert.deepEqual(endpoints(waiting.edges), [["a", "b"]]);
});

function publicationMergerState(): Snapshot {
  const state: Snapshot = {
    ...emptySnapshot,
    graph: { nodes: [{ id: "a", task: "a" }, { id: "b", task: "b" }],
      edges: [{ from: "a", to: "b", feedback: false }] },
    plan: { executionBatches: [["a"], ["b"]], rootNodes: ["a"], terminals: ["b"], warnings: [] },
    nodes: { a: { status: "completed", revision: 1, head: "ha", instruction: "", error: null },
      b: { status: "completed", revision: 1, head: "hb", instruction: "", error: null } },
    mergers: [{
      id: "publish-merger", node: "merger", mergerTarget: { kind: "publication" }, revision: 1, attempt: 1, sessionId: "publish-merger",
      worktree: "/source", before: "hb", after: "hc", status: "completed",
      output: "", startedAt: 3, completedAt: 4,
    } as Execution],
  };
  showPublication(state, ["b"]);
  return state;
}

test("a publication merger is a card below the terminal layer", () => {
  const state = publicationMergerState();
  const idle = projectGraph(state, "");
  const card = idle.nodes.find(node => node.id === "merger:publication");
  assert.ok(card, "publication merger card must exist once invoked");
  assert.equal(card!.data.id, "merger");
  assert.equal(card!.data.kind, "merger");
  assert.equal(card!.data.status, "completed");
  assert.equal(card!.data.selected, false);
  // The publication card shares task geometry and sits one row below its terminal.
  const terminal = idle.nodes.find(node => node.id === "b")!;
  assert.equal(card!.width, terminal.width);
  assert.equal(card!.position.y - terminal.position.y, terminal.position.y - idle.nodes.find(node => node.id === "a")!.position.y);
  assert.equal(card!.data.hasBottom, false);
  assert.equal(terminal.data.hasBottom, true);
  const publicationEdges = idle.edges.filter(edge => edge.target === "merger:publication");
  assert.deepEqual(publicationEdges.map(edge => edge.source), ["b"]);
  assert.equal(publicationEdges[0].markerEnd, "workflow-arrow-default");
  assert.ok(!idle.edges.some(edge => edge.source === "a" && edge.target === "merger:publication"));

  const selected = projectGraph(state, "merger:publication", "publish-merger");
  const selectedCard = selected.nodes.find(node => node.id === "merger:publication")!;
  assert.equal(selectedCard.data.selected, true);
  assert.equal(selected.nodes.find(node => node.id === "b")!.data.selected, false);

  // Without a recorded publication merger the synthetic card does not render.
  const plain = publicationMergerState();
  plain.mergers = [];
  assert.ok(!projectGraph(plain, "").nodes.some(node => node.id === "merger:publication"));
  assert.ok(!projectGraph(plain, "").edges.some(edge => edge.target === "merger:publication"));
});

test("a DAG write-back routes only its shared readers through the Merger, including on replay", () => {
  const state = publicationMergerState();
  state.phase = "merging";
  state.graph.nodes = ["a", "b", "c", "d", "later"].map(id => ({
    id, task: id, isolatedWorkspace: !["c", "later"].includes(id),
  }));
  state.graph.edges.push(
    { from: "a", to: "c", feedback: false }, { from: "d", to: "c", feedback: false },
    { from: "a", to: "later", feedback: false },
  );
  state.plan = null;
  state.nodes.b = { ...state.nodes.b, status: "running", head: null };
  state.nodes.c = state.nodes.later = { ...state.nodes.b, status: "waiting" };
  state.nodes.d = { ...state.nodes.a, head: "hd" };
  state.mergers![0] = { ...state.mergers![0], status: "running", after: null, completedAt: null, startedAt: 4 };
  state.publication = { repository: "/source", heads: ["ha", "hd"], status: "merging",
    head: null, error: null, startedAt: 4, completedAt: null };
  state.batchHandoff = { recoveryExecutionIds: [], consumers: ["c"] };
  state.executions = ["a", "b", "d"].map(node => ({
    ...state.mergers![0], id: "worker-" + node, node, worktree: "/private/" + node,
    status: node === "b" ? "running" : "completed", after: state.nodes[node].head,
    startedAt: node === "b" ? 2 : 1, completedAt: node === "b" ? null : node === "d" ? 3 : 2,
  }));
  showPublication(state, ["a", "d"], ["c"]);
  const incoming = () => projectGraph(state, "").edges
    .filter(edge => ["b", "c", "later"].includes(edge.target)).map(edge => `${edge.source}->${edge.target}`).sort();
  const expected = ["a->b", "a->later", "merger:publication->c"];
  assert.deepEqual(incoming(), expected);
  state.events = [
    { sequence: 1, timestamp: 2, type: "started", execution: { id: "worker-b", node: "b" } },
    { sequence: 2, timestamp: 4, type: "batch_handoff_requested", consumers: ["c"] },
    { sequence: 3, timestamp: 4, type: "publication_started", heads: ["ha", "hd"] },
    { sequence: 4, timestamp: 4, type: "merger_started", execution: { id: "publish-merger", node: "merger" } },
    { sequence: 5, timestamp: 5, type: "publication_completed" },
  ];
  state.mergers![0].status = "completed";
  state.publication = null;
  state.batchHandoff = null;
  assert.deepEqual(incoming(), expected);
  state.events[1].consumers = [];
  showPublication(state, ["a", "d"], []);
  assert.deepEqual(incoming(), ["a->b", "a->c", "a->later", "d->c"], "settlement leaves all dependencies intact");
  delete state.events[1].consumers;
  assert.deepEqual(incoming(), ["a->b", "a->c", "a->later", "d->c"], "absent evidence must not infer readers");
});

test("a single DAG write-back can serve readers at different topology depths", () => {
  const state = publicationMergerState();
  const layers = [["a", "root"], ["b", "d"], ["after-b", "later"]];
  state.plan = { executionBatches: layers, rootNodes: layers[0], terminals: layers[2], warnings: [] };
  state.graph.nodes = layers.flat().map(id => ({ id, task: id, isolatedWorkspace: ["a", "root", "d"].includes(id) }));
  state.graph.edges.push(
    { from: "root", to: "d", feedback: false }, { from: "d", to: "later", feedback: false },
    { from: "b", to: "after-b", feedback: false },
  );
  for (const id of ["root", "d"]) state.nodes[id] = { ...state.nodes.a, head: "h-" + id };
  for (const id of ["b", "later", "after-b"]) state.nodes[id] = { ...state.nodes.b, status: "waiting", head: null };
  state.batchHandoff = { recoveryExecutionIds: [], consumers: ["b", "later"] };
  state.publication = { repository: "/source", heads: ["ha", "h-root", "h-d"], status: "merging",
    head: null, error: null, startedAt: 3, completedAt: null };
  showPublication(state, ["a", "root", "d"], ["b", "later"]);
  const plan = structuredClone(state.plan);
  const { nodes, edges } = projectGraph(state, "");
  const y = (id: string) => nodes.find(node => node.id === id)!.position.y;
  assert.deepEqual(edges.filter(edge => edge.source === "merger:publication").map(edge => edge.target).sort(), ["b", "later"]);
  assert.ok(y("d") < y("merger:publication") && y("merger:publication") < y("b"));
  assert.ok(y("b") < y("after-b"));
  assert.deepEqual(state.plan, plan, "only the displayed rows move");
});

test("a revised dependency invalidates only the handoff reader that would create a cycle", () => {
  const state = publicationMergerState();
  state.plan = null;
  state.graph.nodes = ["a", "b", "x", "y", "d", "later"].map(id => ({
    id, task: id, isolatedWorkspace: ["a", "x", "d"].includes(id),
  }));
  state.graph.edges.push(
    { from: "x", to: "y", feedback: false },
    { from: "d", to: "later", feedback: false },
    { from: "b", to: "d", feedback: false }, // Added after publication.
  );
  state.executions = ["a", "x", "d"].map(node => ({
    ...state.mergers![0], node, id: "worker-" + node, after: "h-" + node,
  }));
  state.events = [
    { sequence: 1, timestamp: 1, type: "batch_handoff_requested", consumers: ["b", "y", "later"] },
    { sequence: 2, timestamp: 2, type: "publication_started", heads: ["h-a", "h-x", "h-d"] },
    { sequence: 3, timestamp: 3, type: "merger_started", execution: { id: "publish-merger", node: "merger" } },
    { sequence: 4, timestamp: 4, type: "publication_completed" },
    { sequence: 5, timestamp: 5, type: "graph_revised" },
  ];
  showPublication(state, ["a", "x", "d"], ["b", "y", "later"]);
  const { edges } = projectGraph(state, "");
  assert.deepEqual(edges.filter(edge => edge.source === "merger:publication").map(edge => edge.target).sort(), ["later", "y"]);
  assert.ok(edges.some(edge => edge.source === "a" && edge.target === "b"));
  assert.ok(edges.some(edge => edge.source === "b" && edge.target === "d"));
});

test("a recorded handoff merger replaces delivered producers' downstream connections", () => {
  const state = publicationMergerState();
  state.batchHandoff = { recoveryExecutionIds: [], consumers: ["b"] };
  state.phase = 'merging';
  state.nodes.b.status = 'waiting';
  state.nodes.b.head = null;
  state.publication = { repository: '/source', heads: ['ha'], status: 'merging', head: null, error: null, startedAt: 1, completedAt: null };
  state.mergers![0].status = 'running';
  showPublication(state, ["a"], ["b"]);
  const projected = projectGraph(state, '');
  const edges = projected.edges.filter(edge => edge.target === 'merger:publication');
  assert.deepEqual(edges.map(edge => edge.source), ['a']);
  assert.equal(projected.nodes.find(node => node.id === 'b')!.data.hasBottom, false);
  const card = projected.nodes.find(node => node.id === 'merger:publication')!;
  assert.equal(card.data.id, 'merger');
  const producer = projected.nodes.find(node => node.id === 'a')!;
  const downstream = projected.nodes.find(node => node.id === 'b')!;
  assert.ok(card.position.y > producer.position.y);
  assert.ok(card.position.y < downstream.position.y);
  assert.equal(card.position.x + card.width! / 2, producer.position.x + producer.width! / 2);
  assert.equal(edges[0].sourceHandle, 'bottom');
  assert.equal(edges[0].targetHandle, 'top');
  assert.equal(producer.data.hasBottom, true);
  assert.equal(card.data.hasBottom, true);
  assert.equal(card.position.y - producer.position.y, downstream.position.y - card.position.y);
  const downstreamEdges = projected.edges.filter(edge => edge.target === downstream.id);
  assert.equal(downstreamEdges.length, 1);
  assert.equal(downstreamEdges[0].source, card.id);
  assert.equal(downstreamEdges[0].sourceHandle, 'bottom');
  assert.equal(downstreamEdges[0].targetHandle, 'top');
  assert.equal(downstreamEdges[0].data?.routeX, undefined, 'adjacent Merger-to-task edges connect directly');
  assert.equal(downstreamEdges[0].animated, false, 'downstream transfer waits for publication to complete');
  assert.ok(!projected.edges.some(edge => edge.source === 'a' && edge.target === 'b'));
  state.mergers![0].status = 'completed';
  const completed = projectGraph(state, '');
  assert.equal(completed.edges.find(edge => edge.source === card.id && edge.target === 'b')!.animated, true);
});

test('historical final publication merger does not claim the revised terminal', () => {
  const state = publicationMergerState();
  state.nodes.b.status = 'waiting';
  state.executions = [{ ...state.mergers![0], id: 'first', node: 'a', after: 'ha', completedAt: 1 }];
  state.events = [
    { sequence: 1, timestamp: 1, type: 'publication_started', heads: ['ha'] },
    { sequence: 2, timestamp: 2, type: 'merger_started', execution: { id: 'publish-merger', node: 'merger' } },
    { sequence: 3, timestamp: 3, type: 'publication_completed' },
    { sequence: 4, timestamp: 4, type: 'graph_revised' },
  ];
  showPublication(state, ["a"]);
  const inputs = projectGraph(state, '').edges.filter(edge => edge.target === 'merger:publication');
  assert.deepEqual(inputs.map(edge => edge.source), ['a']);
});

test('publication merger links only the terminal producer on lineage-shared chains and falls back when publication_started is absent', () => {
  const inherited = publicationMergerState();
  inherited.nodes.a.head = 'hb';
  inherited.nodes.b.head = 'hb';
  inherited.executions = [
    { ...inherited.mergers![0], id: 'exec-a', node: 'a', after: 'ha', completedAt: 1 },
    { ...inherited.mergers![0], id: 'exec-b', node: 'b', after: 'hb', completedAt: 2 },
  ];
  inherited.events = [
    { sequence: 1, timestamp: 1, type: 'publication_started', heads: ['hb'] },
    { sequence: 2, timestamp: 2, type: 'merger_started', execution: { id: 'publish-merger', node: 'merger' } },
  ];
  assert.deepEqual(
    projectGraph(inherited, '').edges.filter(edge => edge.target === 'merger:publication').map(edge => edge.source),
    ['b'],
  );

  const withoutStart = publicationMergerState();
  withoutStart.events = [
    { sequence: 1, timestamp: 1, type: 'merger_started', execution: { id: 'publish-merger', node: 'merger' } },
  ];
  assert.deepEqual(
    projectGraph(withoutStart, '').edges.filter(edge => edge.target === 'merger:publication').map(edge => edge.source),
    ['b'],
  );
});

test('historical batch merger stays attached to its producers after publication clears and nodes advance', () => {
  const state = publicationMergerState();
  state.phase = 'running';
  state.publication = null;
  state.batchHandoff = null;
  state.nodes.a.head = 'new-head';
  state.nodes.b.status = 'waiting';
  state.executions = [{ ...state.mergers![0], id: 'old-producer', node: 'a', after: 'ha' }];
  state.events = [
    { sequence: 1, timestamp: 1, type: 'batch_handoff_requested', consumers: ['b'] },
    { sequence: 2, timestamp: 2, type: 'publication_started', heads: ['ha'] },
    { sequence: 3, timestamp: 3, type: 'merger_started', execution: { id: 'publish-merger', node: 'merger' } },
    { sequence: 4, timestamp: 4, type: 'merger_finished', execution_id: 'publish-merger' },
    { sequence: 5, timestamp: 5, type: 'publication_completed' },
    { sequence: 6, timestamp: 6, type: 'execution_batch_started', nodes: ['b'] },
  ];
  showPublication(state, ["a"], ["b"]);
  const projected = projectGraph(state, '');
  const card = projected.nodes.find(node => node.id === 'merger:publication')!;
  assert.equal(card.data.status, 'completed');
  assert.equal(card.data.id, 'merger');
  assert.equal(card.data.hint, t('合并至源目录'));
  assert.ok(card.position.y > projected.nodes.find(node => node.id === 'a')!.position.y);
  assert.ok(card.position.y < projected.nodes.find(node => node.id === 'b')!.position.y);
  assert.deepEqual(projected.edges.filter(edge => edge.target === card.id).map(edge => edge.source), ['a']);
  assert.deepEqual(projected.edges.filter(edge => edge.target === 'b').map(edge => edge.source), [card.id]);
  assert.ok(!projected.edges.some(edge => edge.source === 'a' && edge.target === 'b'));
  assert.equal(projected.nodes.find(node => node.id === 'b')!.data.hasBottom, false);
});

test('batch publication coalesces shared destinations and chains into node Mergers', () => {
  const state = publicationMergerState();
  state.graph = {
    nodes: ['a', 'b', 'external', 'join', 'tail'].map(id => ({ id, task: id })),
    edges: [
      { from: 'a', to: 'b', feedback: false },
      ...['a', 'b', 'external'].map(from => ({ from, to: 'join', feedback: false })),
      { from: 'join', to: 'tail', feedback: false },
      { from: 'tail', to: 'a', feedback: true },
    ],
  };
  state.plan = { executionBatches: [['a'], ['b', 'external'], ['join'], ['tail']], rootNodes: ['a', 'external'], terminals: ['tail'], warnings: [] };
  for (const id of ['external', 'join', 'tail']) {
    state.nodes[id] = { status: 'waiting', revision: 1, head: null, instruction: '', error: null };
  }
  state.batchHandoff = { recoveryExecutionIds: [], consumers: ["join"] };
  state.publication = { repository: '/source', heads: ['ha', 'hb'], status: 'merging', head: null, error: null, startedAt: 1, completedAt: null };
  state.mergers!.push({ ...state.mergers![0], id: 'join-merger', node: 'merge:join', mergerTarget: { kind: "node", value: "join" }, status: 'running' });
  showPublication(state, ["a", "b"], ["join"]);
  const originalGraph = structuredClone(state.graph);
  const projected = projectGraph(state, '');
  const cards = graphCardIds(fixtureGraphView(state.graph));
  const helper = cards.mergers.get('join')!;
  const publication = cards.publication;
  assert.deepEqual(projected.edges.map(edge => [edge.source, edge.target]).sort(), [
    ['a', 'b'], ['a', publication], ['b', publication],
    [publication, helper], ['external', helper], [helper, 'join'],
    ['join', 'tail'], ['tail', 'a'],
  ].sort());
  assert.equal(new Set(projected.edges.map(edge => edge.id)).size, projected.edges.length);
  assert.equal(projected.edges.find(edge => edge.source === publication && edge.target === helper)!.animated, true);
  const feedback = projected.edges.find(edge => edge.source === 'tail' && edge.target === 'a')!;
  assert.equal(feedback.markerEnd, 'workflow-arrow-feedback');
  assert.deepEqual(state.graph, originalGraph, 'projection preserves the authoritative graph');
  const restored = projectGraph({ ...state, mergers: [] }, '');
  assert.deepEqual(restored.edges.map(edge => [edge.source, edge.target]).sort(),
    state.graph.edges.map(edge => [edge.from, edge.to]).sort(), 'without Merger cards the original connections return');
});

test("literal graph ids cannot collide with node or publication Merger cards", () => {
  const state = publicationMergerState();
  const extraIds = ["join", "publication", "merger:join", "merger:publication"];
  state.graph.nodes.push(...extraIds.map(id => ({ id, task: `Task ${id}` })));
  for (const id of extraIds) state.nodes[id] = { status: "waiting", revision: 1, head: null, instruction: "", error: null };
  state.graph.edges.push({ from: "a", to: "join", feedback: false }, { from: "join", to: "publication", feedback: false });
  state.mergers!.push(
    { ...state.mergers![0], id: "join-merger", node: "merge:join", mergerTarget: { kind: "node", value: "join" } },
    { ...state.mergers![0], id: "publication-node-merger", node: "merge:publication", mergerTarget: { kind: "node", value: "publication" } },
  );
  const projected = projectGraph(state, "");
  const ids = projected.nodes.map(node => node.id);
  assert.equal(new Set(ids).size, ids.length, "task IDs and helper-card IDs must be disjoint");
  for (const node of state.graph.nodes) {
    const card = projected.nodes.find(card => card.id === node.id)!;
    assert.ok(card && card.data.kind !== "merger", `literal task ${node.id} keeps its own card`);
    assert.equal(card.data.task, node.task);
  }
  const helpers = projected.nodes.filter(card => card.data.kind === "merger");
  assert.equal(helpers.length, 3, "publication and both node-composition helpers remain visible");
  const cards = graphCardIds(fixtureGraphView(state.graph));
  assert.equal(projected.edges.find(edge => edge.id === graphEdgeId({ from: "a", to: "join", feedback: false }))!.target, cards.mergers.get("join"));
  assert.equal(projected.edges.find(edge => edge.id === "merger:join->join")!.source, cards.mergers.get("join"));
  const publicationEdges = projected.edges.filter(edge => edge.id.startsWith("publication:"));
  assert.deepEqual(publicationEdges.map(({ source, target }) => [source, target]), [["b", cards.publication]],
      "the terminal must link to the synthetic publication card, not the literal task");
  for (const id of ["merger:join", "merger:publication"]) {
    const selected = projectGraph(state, id);
    assert.deepEqual(selected.nodes.map(node => node.id).sort(), [...ids].sort(), "selection must not remove any cards");
    assert.deepEqual(selected.nodes.filter(node => node.data.selected).map(node => node.id), [id],
      "select only the literal task, not a synthetic Merger card");
  }
  for (const edge of projected.edges) {
    assert.ok(ids.includes(edge.source) && ids.includes(edge.target), "every edge references a unique rendered card");
  }
});

test("task and helper conversations are resolved by identity rather than ID prefixes", () => {
  const state = mergerState();
  state.mergers!.push({ ...state.mergers![0], id: "publish-merger", node: "merger", mergerTarget: { kind: "publication" } });
  state.graph.nodes.push(...["merger", "merge:join", "merger:join", "merger:publication", "merger:publication#", "publication"]
    .map(id => ({ id, task: id })));
  const cards = graphCardIds(fixtureGraphView(state.graph));
  assert.deepEqual(graphCardIds(fixtureGraphView({ ...state.graph, nodes: [...state.graph.nodes].reverse() })), cards, "card identities survive node-array reordering and reload");
  for (const node of state.graph.nodes) {
    assert.deepEqual(selectedMergerTarget(state, node.id, "", cards), undefined, `${node.id} is an ordinary task`);
  }
  assert.deepEqual(selectedMergerTarget(state, cards.mergers.get("join")!, "", cards), { kind: "node", value: "join" });
  assert.deepEqual(selectedMergerTarget(state, cards.publication!, "", cards), { kind: "publication" });
  assert.deepEqual(selectedMergerTarget(state, cards.mergers.get("publication")!, "", cards), { kind: "node", value: "publication" });
  assert.notEqual(cards.publication, cards.mergers.get("publication"));
  // A graph edit may reclaim an old card spelling. The chosen execution still
  // identifies the helper conversation instead of switching to the new task.
  assert.deepEqual(selectedMergerTarget(state, "merger:join", "merger-1", cards), { kind: "node", value: "join" });
  assert.deepEqual(selectedMergerTarget(state, "merger:publication", "publish-merger", cards), { kind: "publication" });
  assert.deepEqual(selectedMergerTarget(state, "", "publish-merger", cards), undefined);
});

test("a reassigned helper card ID cannot select two Merger conversations", () => {
  const state = mergerState();
  state.graph.nodes.push({ id: "join#", task: "other join" }, { id: "merger:join", task: "literal" });
  state.mergers!.push({ ...state.mergers![0], id: "second-helper", node: "merge:join#", mergerTarget: { kind: "node", value: "join#" } });
  const oldCard = graphCardIds(fixtureGraphView(state.graph)).mergers.get("join")!;
  state.graph.nodes.pop();
  const cards = graphCardIds(fixtureGraphView(state.graph));
  assert.equal(cards.mergers.get("join#"), oldCard);
  const selected = projectGraph(state, oldCard, "merger-1").nodes.filter(node => node.data.selected);
  assert.deepEqual(selected.map(node => node.id), [cards.mergers.get("join")]);
});

test("a recreated node does not inherit a retired Merger, attempt clock or workspace", () => {
  const state = mergerState();
  const old = state.mergers![0];
  state.graph.nodes.push({ id: "input", task: "new input" });
  state.graph.edges.push({ from: "input", to: "join", feedback: false });
  state.executions = [{ ...old, id: "old-task", node: "join" }];
  state.supersededExecutionIds = ["old-task"];
  state.executionHistory = { retiredIds: [old.id], editSequences: [], removedInputSequences: [], prefixes: [] };
  const projected = projectGraph(state, "");
  assert.deepEqual(projected.edges.map(edge => [edge.source, edge.target]), [["input", "join"]]);
  const task = projected.nodes.find(node => node.id === "join")!;
  assert.equal(task.data.attempts, 0);
  assert.equal(task.data.execution, undefined);
  assert.equal(task.data.worktree, "");

  state.mergers!.push({ ...old, id: "new-merger" });
  const helper = projectGraph(state, "").nodes.find(node => node.data.kind === "merger")!;
  assert.equal(helper.data.execution?.id, "new-merger");
  assert.equal(helper.data.attempts, 1);
  assert.equal(helper.data.priorDurationSeconds, 0);
});

test("a node-composition merger is a selectable card in the topology", () => {
  const state = mergerState();
  const idle = projectGraph(state, "");
  assert.deepEqual(idle.nodes.map(node => node.id).sort(), ["join", "merger:join"]);
  const nodeCard = idle.nodes.find(node => node.id === "join")!;
  const mergerCard = idle.nodes.find(node => node.id === "merger:join")!;
  assert.equal(mergerCard.data.kind, "merger");
  assert.equal(mergerCard.data.status, "failed");
  assert.equal(mergerCard.width, nodeCard.width);
  assert.deepEqual(mergerCard.origin, nodeCard.origin);
  assert.ok(mergerCard.position.y < nodeCard.position.y);
  assert.equal(mergerCard.position.x + mergerCard.width! / 2, nodeCard.position.x + nodeCard.width! / 2);
  // The Merger connects vertically into its target, following execution order.
  const mergerEdge = idle.edges.find(edge => edge.id === "merger:join->join")!;
  assert.equal(mergerEdge.sourceHandle, "bottom");
  assert.equal(mergerEdge.targetHandle, "top");
  assert.equal(nodeCard.data.hasTop, true);
  assert.equal(mergerCard.data.hasBottom, true);
  assert.equal(mergerEdge.markerEnd, "workflow-arrow-default");

  // Selecting the merger card highlights it without highlighting the node card.
  const mergerSelected = projectGraph(state, "join", "merger-1");
  assert.equal(mergerSelected.nodes.find(node => node.id === "merger:join")!.data.selected, true);
  assert.equal(mergerSelected.nodes.find(node => node.id === "join")!.data.selected, false);

  // Selecting the node card leaves the merger card unselected.
  const nodeSelected = projectGraph(state, "join");
  assert.equal(nodeSelected.nodes.find(node => node.id === "merger:join")!.data.selected, false);
  assert.equal(nodeSelected.nodes.find(node => node.id === "join")!.data.selected, true);

  // A publication target remains independent of its display name.
  const publication = mergerState();
  publication.mergers![0].node = "join";
  publication.mergers![0].mergerTarget = { kind: "publication" };
  assert.deepEqual(projectGraph(publication, "").nodes.map(node => node.id).sort(), ["join", "merger:publication"]);
});

test("Merger rows preserve task columns and keep multiple fan-in helpers between their parents and targets", () => {
  const state = mergerState();
  state.graph = { nodes: ['a', 'b', 'join', 'other'].map(name => ({ id: name, task: name })),
    edges: ['join', 'other'].flatMap(to => ['a', 'b'].map(from => ({ from, to, feedback: false }))) };
  state.mergers!.push({ ...state.mergers![0], id: 'merger-2', node: 'merge:other', mergerTarget: { kind: "node", value: "other" } });
  const plain = projectGraph({ ...state, mergers: [] }, '');
  const projected = projectGraph(state, '');
  const byName = new Map(projected.nodes.map(node => [node.id, node]));
  for (const node of plain.nodes) assert.equal(byName.get(node.id)!.position.x, node.position.x, 'task columns do not shift');
  for (const name of ['join', 'other']) {
    const target = byName.get(name)!, merger = byName.get(`merger:${name}`)!;
    assert.equal(merger.position.x + merger.width! / 2, target.position.x + target.width! / 2);
    assert.ok(merger.position.y + 98 < target.position.y - 98, 'cards have a clear vertical gap');
    for (const parent of ['a', 'b']) {
      const parentCard = byName.get(parent)!;
      assert.ok(parentCard.position.y + 98 < merger.position.y - 98);
      assert.equal(merger.position.y - parentCard.position.y, target.position.y - merger.position.y,
        'task and Merger rows use the same pitch');
      assert.ok(!projected.edges.some(edge => edge.source === parent && edge.target === target.id),
        'upstream dependencies enter the Merger without a parallel task connection');
      const edge = projected.edges.find(edge => edge.source === parent && edge.target === merger.id)!;
      assert.equal(edge.sourceHandle, 'bottom');
      assert.equal(edge.targetHandle, 'top');
      assert.equal(edge.data?.routeX, undefined, 'adjacent parent-to-Merger edges need no outer detour');
    }
  }
  const left = byName.get('merger:join')!, right = byName.get('merger:other')!;
  assert.equal(left.position.y, right.position.y);
  assert.ok(left.position.x + left.width! < right.position.x);
});

test("a flow only detours around a Merger row when the card blocks its path", () => {
  const state = publicationMergerState();
  state.graph.nodes.push(...["c", "d", "e", "f"].map(id => ({ id, task: id })));
  state.graph.edges.push({ from: "c", to: "d", feedback: false }, { from: "e", to: "f", feedback: false });
  state.plan!.executionBatches = [["a", "c", "e"], ["b", "d", "f"]];
  state.batchHandoff = { recoveryExecutionIds: [], consumers: ["b","f"] };
  state.publication = { repository: "/source", heads: ["ha", "he"], status: "merging", head: null, error: null, startedAt: 1, completedAt: null };
  showPublication(state, ["a"], ["b", "f"]);
  const middleLink = () => projectGraph(state, "").edges.find(edge => edge.source === "c" && edge.target === "d")!;
  assert.equal(middleLink().data?.routeX, undefined, "the publication is in the left flow");
  state.nodes.e = { ...state.nodes.a, head: "he" };
  showPublication(state, ["a", "e"], ["b", "f"]);
  const shared = projectGraph(state, "");
  const publication = shared.nodes.find(node => node.id === "merger:publication")!;
  const center = shared.nodes.find(node => node.id === "c")!;
  assert.equal(publication.position.x, center.position.x, "the outer flows now share a publication over the middle flow");
  const lane = middleLink().data?.routeX as number;
  assert.ok(lane < publication.position.x || lane > publication.position.x + publication.width!);
});

test('batch Merger centers on its producers rather than a wider unrelated layer', () => {
  const state = publicationMergerState();
  state.graph.nodes.push(...['c', 'd', 'e'].map(name => ({ id: name, task: name })));
  state.plan!.executionBatches = [['a', 'b'], ['c', 'd', 'e']];
  state.batchHandoff = { recoveryExecutionIds: [], consumers: [] };
  state.publication = { repository: '/source', heads: ['ha'], status: 'merging', head: null, error: null, startedAt: 1, completedAt: null };
  showPublication(state, ["a"], []);
  const projected = projectGraph(state, '');
  const card = projected.nodes.find(node => node.id === 'merger:publication')!;
  const producer = projected.nodes.find(node => node.id === 'a')!;
  assert.equal(card.position.x + card.width! / 2, producer.position.x + producer.width! / 2);
  assert.ok(card.position.y > producer.position.y);
  assert.ok(card.position.y < projected.nodes.find(node => node.id === 'c')!.position.y);
  assert.deepEqual(projected.edges.filter(edge => edge.target === card.id).map(edge => edge.source), ['a']);
  assert.equal(card.data.hasBottom, false, 'unrelated later tasks do not acquire a publication dependency');
  assert.ok(!projected.edges.some(edge => edge.source === card.id));
});

test("stale, superseded, invalidated, and removed-route warnings are hidden", () => {
  for (const status of ["waiting", "dirty", "running", "failed", "blocked"] as const) {
    const state = skippedFeedbackState();
    state.nodes.c.status = status;
    assert.equal(indexFeedbackExhaustion(state).size, 0, status);
  }
  const rerun = skippedFeedbackState();
  rerun.executions.push({ node: "c", id: "review-2", status: "completed" } as Execution);
  assert.equal(indexFeedbackExhaustion(rerun).size, 0);
  const superseded = skippedFeedbackState();
  superseded.supersededExecutionIds = ["review-1"];
  assert.equal(indexFeedbackExhaustion(superseded).size, 0);
  const removed = skippedFeedbackState();
  removed.graph.edges = removed.graph.edges.filter(edge => !edge.feedback);
  assert.equal(indexFeedbackExhaustion(removed).size, 0);
});

test("downstream edge is dashed only during workspace transfer and immediately turns solid once transfer completes without waiting for node completion", () => {
  const testGraph: Graph = {
    nodes: [{ id: "a", task: "a" }, { id: "b", task: "b" }, { id: "c", task: "c" }],
    edges: [
      { from: "a", to: "b", feedback: false },
      { from: "b", to: "c", feedback: false },
    ],
  };

  // 1. Initial state: a is running, b is waiting.
  // Downstream edge a -> b should NOT be animated (not dashed) while a is running.
  const stateRunningA: Snapshot = {
    ...emptySnapshot,
    graph: testGraph,
    nodes: {
      a: { status: "running", revision: 1, head: null, instruction: "", error: null },
      b: { status: "waiting", revision: 1, head: null, instruction: "", error: null },
      c: { status: "waiting", revision: 1, head: null, instruction: "", error: null },
    },
  };
  const projA = projectGraph(stateRunningA, "");
  const edgeAB_running = projA.edges.find(e => e.source === "a" && e.target === "b")!;
  const edgeBC_running = projA.edges.find(e => e.source === "b" && e.target === "c")!;
  assert.equal(edgeAB_running.animated, false, "downstream edge must not be animated/dashed while upstream node is running");
  assert.equal(edgeBC_running.animated, false);

  // 2. a is completed, workspace starts passing to b.
  // Downstream edge a -> b should be animated (dashed).
  const stateTransferringB: Snapshot = {
    ...emptySnapshot,
    graph: testGraph,
    nodes: {
      a: { status: "completed", revision: 1, head: "ha", instruction: "", error: null },
      b: { status: "running", revision: 1, head: null, instruction: "", error: null },
      c: { status: "waiting", revision: 1, head: null, instruction: "", error: null },
    },
    executions: [{
      id: "exec-b-1", node: "b", revision: 1, attempt: 1, sessionId: "s-b-1",
      worktree: "/wt/b", before: "ha", after: null, status: "running",
      output: "", outputBytes: 0, startedAt: 1, completedAt: null,
    } as Execution],
    events: [{ sequence: 1, timestamp: 1, type: "started", node: "b", execution_id: "exec-b-1" }],
  };
  const projTransferring = projectGraph(stateTransferringB, "", "", [{ kind: "workspace_prepare", nodes: ["b"] }]);
  const edgeAB_passing = projTransferring.edges.find(e => e.source === "a" && e.target === "b")!;
  assert.equal(edgeAB_passing.animated, true, "edge must turn dashed while workspace is transferring to b");

  // 3. Workspace transfer completes (prepared event emitted), but b is STILL RUNNING!
  // The edge a -> b must IMMEDIATELY turn into a solid line (animated: false),
  // without waiting for b to finish (status === "completed").
  const statePreparedB: Snapshot = {
    ...stateTransferringB,
    events: [
      { sequence: 1, timestamp: 1, type: "started", node: "b", execution_id: "exec-b-1" },
      { sequence: 2, timestamp: 2, type: "prepared", node: "b", execution_id: "exec-b-1" },
    ],
  };
  const projPrepared = projectGraph(statePreparedB, "", "", []);
  const edgeAB_prepared = projPrepared.edges.find(e => e.source === "a" && e.target === "b")!;
  const edgeBC_stillWaiting = projPrepared.edges.find(e => e.source === "b" && e.target === "c")!;
  assert.equal(edgeAB_prepared.animated, false, "edge a -> b must immediately turn solid once workspace transfer completes, even though b is still running");
  assert.equal(edgeBC_stillWaiting.animated, false, "edge b -> c must not be dashed while b is running");

  // 4. b completes: workspace starts passing to c (c is preparing, not yet prepared).
  // a -> b stays solid, b -> c becomes dashed.
  const stateTransferringC: Snapshot = {
    ...emptySnapshot,
    graph: testGraph,
    nodes: {
      a: { status: "completed", revision: 1, head: "ha", instruction: "", error: null },
      b: { status: "completed", revision: 1, head: "hb", instruction: "", error: null },
      c: { status: "running", revision: 1, head: null, instruction: "", error: null },
    },
    executions: [
      { id: "exec-b-1", node: "b", status: "completed", completedAt: 3 } as Execution,
      { id: "exec-c-1", node: "c", status: "running", startedAt: 4, completedAt: null, output: "", outputBytes: 0 } as Execution,
    ],
    events: [
      { sequence: 3, timestamp: 3, type: "finished", node: "b", execution_id: "exec-b-1" },
      { sequence: 4, timestamp: 4, type: "started", node: "c", execution_id: "exec-c-1" },
    ],
  };
  const projTransferringC = projectGraph(stateTransferringC, "", "", [{ kind: "workspace_prepare", nodes: ["c"] }]);
  const edgeAB_afterB = projTransferringC.edges.find(e => e.source === "a" && e.target === "b")!;
  const edgeBC_passing = projTransferringC.edges.find(e => e.source === "b" && e.target === "c")!;
  assert.equal(edgeAB_afterB.animated, false, "edge a -> b must remain solid");
  assert.equal(edgeBC_passing.animated, true, "edge b -> c must turn dashed while workspace is transferring to c");

  // 5. c completes workspace transfer: b -> c immediately turns solid while c runs its task.
  const statePreparedC: Snapshot = {
    ...stateTransferringC,
    events: [
      ...stateTransferringC.events,
      { sequence: 5, timestamp: 5, type: "prepared", node: "c", execution_id: "exec-c-1" },
    ],
  };
  const projPreparedC = projectGraph(statePreparedC, "", "", []);
  const edgeBC_prepared = projPreparedC.edges.find(e => e.source === "b" && e.target === "c")!;
  assert.equal(edgeBC_prepared.animated, false, "edge b -> c must immediately turn solid once workspace transfer completes");

  // 6. c completes: all nodes completed, all edges solid.
  const stateAllCompleted: Snapshot = {
    ...emptySnapshot,
    graph: testGraph,
    nodes: {
      a: { status: "completed", revision: 1, head: "ha", instruction: "", error: null },
      b: { status: "completed", revision: 1, head: "hb", instruction: "", error: null },
      c: { status: "completed", revision: 1, head: "hc", instruction: "", error: null },
    },
  };
  const projAllCompleted = projectGraph(stateAllCompleted, "");
  assert.deepEqual(projAllCompleted.edges.map(({ source, target, animated }) => [source, target, animated]).sort(),
    [["a", "b", false], ["b", "c", false]], "both edges must remain visible and solid once all nodes are completed");
});

test("fan-in dependency edges only turn dashed once all upstream parents are completed and turn solid once prepared", () => {
  const fanInGraph: Graph = {
    nodes: [{ id: "a", task: "a" }, { id: "b", task: "b" }, { id: "c", task: "c" }],
    edges: [
      { from: "a", to: "c", feedback: false },
      { from: "b", to: "c", feedback: false },
    ],
  };

  // a is completed, but b is still running. c cannot receive workspace yet.
  const statePartial: Snapshot = {
    ...emptySnapshot,
    graph: fanInGraph,
    nodes: {
      a: { status: "completed", revision: 1, head: "ha", instruction: "", error: null },
      b: { status: "running", revision: 1, head: null, instruction: "", error: null },
      c: { status: "waiting", revision: 1, head: null, instruction: "", error: null },
    },
  };
  const projPartial = projectGraph(statePartial, "");
  const edgeAC_partial = projPartial.edges.find(e => e.source === "a" && e.target === "c")!;
  const edgeBC_partial = projPartial.edges.find(e => e.source === "b" && e.target === "c")!;
  assert.equal(edgeAC_partial.animated, false, "edge a -> c must not animate while b is still running");
  assert.equal(edgeBC_partial.animated, false, "edge b -> c must not animate while b is running");

  // Both a and b are completed, c starts workspace transfer. Both edges turn dashed.
  const stateBothCompletedTransferring: Snapshot = {
    ...emptySnapshot,
    graph: fanInGraph,
    nodes: {
      a: { status: "completed", revision: 1, head: "ha", instruction: "", error: null },
      b: { status: "completed", revision: 1, head: "hb", instruction: "", error: null },
      c: { status: "running", revision: 1, head: null, instruction: "", error: null },
    },
    executions: [{
      id: "exec-c-1", node: "c", revision: 1, attempt: 1, sessionId: "s-c-1",
      worktree: "/wt/c", before: "hb", after: null, status: "running",
      output: "", outputBytes: 0, startedAt: 1, completedAt: null,
    } as Execution],
    events: [{ sequence: 1, timestamp: 1, type: "started", node: "c", execution_id: "exec-c-1" }],
  };
  const projBothCompleted = projectGraph(stateBothCompletedTransferring, "", "", [{ kind: "workspace_prepare", nodes: ["c"] }]);
  const edgeAC_transferring = projBothCompleted.edges.find(e => e.source === "a" && e.target === "c")!;
  const edgeBC_transferring = projBothCompleted.edges.find(e => e.source === "b" && e.target === "c")!;
  assert.equal(edgeAC_transferring.animated, true, "edge a -> c must turn dashed during workspace transfer to c");
  assert.equal(edgeBC_transferring.animated, true, "edge b -> c must turn dashed during workspace transfer to c");

  // c completes workspace preparation (prepared event emitted), but c is STILL RUNNING.
  // Both edges IMMEDIATELY turn back to solid!
  const stateBothCompletedPrepared: Snapshot = {
    ...stateBothCompletedTransferring,
    events: [
      { sequence: 1, timestamp: 1, type: "started", node: "c", execution_id: "exec-c-1" },
      { sequence: 2, timestamp: 2, type: "prepared", node: "c", execution_id: "exec-c-1" },
    ],
  };
  const projPrepared = projectGraph(stateBothCompletedPrepared, "", "", []);
  const edgeAC_prepared = projPrepared.edges.find(e => e.source === "a" && e.target === "c")!;
  const edgeBC_prepared = projPrepared.edges.find(e => e.source === "b" && e.target === "c")!;
  assert.equal(edgeAC_prepared.animated, false, "edge a -> c must immediately turn solid once workspace transfer completes");
  assert.equal(edgeBC_prepared.animated, false, "edge b -> c must immediately turn solid once workspace transfer completes");
});

test("a node displays waiting while its node-composition merger is running", () => {
  const runningMerger: Snapshot = {
    ...mergerState(),
    nodes: { join: { status: "running", revision: 1, head: null, instruction: "", error: null } },
    mergers: [{
      id: "merger-1", node: "merge:join", mergerTarget: { kind: "node", value: "join" }, revision: 1, attempt: 1, sessionId: "merger-1",
      worktree: "/worktrees/join", before: "base", after: null, status: "running",
      output: "", startedAt: 1, completedAt: null,
    } as Execution],
  };
  const projected = projectGraph(runningMerger, "");
  assert.equal(projected.nodes.find(node => node.id === "merger:join")!.data.status, "running");
  assert.equal(projected.nodes.find(node => node.id === "join")!.data.status, "waiting");

  const completedMerger: Snapshot = {
    ...runningMerger,
    mergers: [{ ...runningMerger.mergers![0], status: "completed", completedAt: 2 }],
  };
  const afterMerge = projectGraph(completedMerger, "");
  assert.equal(afterMerge.nodes.find(node => node.id === "merger:join")!.data.status, "completed");
  assert.equal(afterMerge.nodes.find(node => node.id === "join")!.data.status, "running");

  // A blocked node whose failed merger is being retried stays blocked.
  const retryingBlocked: Snapshot = {
    ...mergerState(),
    nodes: { join: { status: "blocked", revision: 1, head: null, instruction: "", error: "conflict" } },
    mergers: [{
      id: "merger-2", node: "merge:join", mergerTarget: { kind: "node", value: "join" }, revision: 1, attempt: 2, sessionId: "merger-1",
      worktree: "/worktrees/join", before: "base", after: null, status: "running",
      output: "", startedAt: 3, completedAt: null,
    } as Execution],
  };
  const duringRetry = projectGraph(retryingBlocked, "");
  assert.equal(duringRetry.nodes.find(node => node.id === "merger:join")!.data.status, "running");
  assert.equal(duringRetry.nodes.find(node => node.id === "join")!.data.status, "blocked");
});

test("taskNodeStrokeMetrics keeps node strokes crisp below 1x zoom and unchanged at or above 1x", () => {
  for (const zoom of [1.6, 1, 0, Number.NaN]) {
    assert.deepEqual(taskNodeStrokeMetrics(zoom), { borderScale: 1, selectedRingWidth: "3px" });
  }
  assert.deepEqual(taskNodeStrokeMetrics(0.5), { borderScale: 2, selectedRingWidth: "4px" });
  assert.deepEqual(taskNodeStrokeMetrics(0.3), { borderScale: 3.333, selectedRingWidth: "6.667px" });
});
