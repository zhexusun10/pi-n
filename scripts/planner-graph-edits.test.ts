import assert from "node:assert/strict";
import test from "node:test";
import { createPlannerTurn } from "../src/features/planner/domain/plannerTurn.ts";
import { decodeGraphPreview, validateSnapshot } from "../src/services/snapshotDelta.ts";
import { emptySnapshot, type Graph, type Snapshot } from "../src/types.ts";
import { fixtureGraphView } from "./fixtures/graph-view.ts";
import { wireSnapshot } from "./fixtures/wire-snapshot.ts";

const nodes = ["a", "b", "c"].map(id => ({ id, task: id }));
const edges = [{ from: "a", to: "b", feedback: false }, { from: "b", to: "c", feedback: false }];
const graph = { nodes, edges };
const frame = (graph: Graph, eventCursor: number) => ({ graph, eventCursor, graphView: fixtureGraphView(graph) });

function preview(initial: Snapshot = emptySnapshot) {
  const turn = createPlannerTurn();
  let current = initial;
  const publish = (candidate: Graph, eventCursor: number, allowed = true) => {
    const effects = turn(decodeGraphPreview(frame(candidate, eventCursor)), allowed);
    if (effects.preview) current = effects.preview(current);
    return current;
  };
  const edit = (args: unknown, id = "edit", isError = false) => {
    const before = current;
    const tool = { toolName: "edit_graph", toolCallId: id };
    const start = turn({ type: "planner", event: {
      ...tool, type: "tool_execution_start", args: args as Record<string, unknown>,
    } }, true);
    assert.equal(start.preview, undefined);
    const finish = turn({ type: "planner", event: {
      ...tool, type: "tool_execution_end", isError, result: { content: [], details: { graph } },
    } }, true);
    assert.equal(finish.preview, undefined);
    assert.equal(current, before);
  };
  return { edit, publish, read: () => current };
}

test("reasserting a node and edge displays the exact candidate order", () => {
  const view = preview({ ...emptySnapshot, graph });
  view.edit({ nodes: [nodes[0]], edges: [edges[0]] });
  const next = view.publish(graph, 1);
  assert.equal(next.graph, graph);
  assert.deepEqual(next.graph.nodes, nodes);
  assert.deepEqual(next.graph.edges, edges);
});

test("a reduced candidate replaces the whole previous graph and leaves its input untouched", () => {
  const feedback = { from: "c", to: "a", feedback: true };
  const previous = { nodes, edges: [...edges, feedback, { from: "a", to: "c", feedback: false }] };
  const view = preview({ ...emptySnapshot, graph: previous });
  view.edit({ nodes: [{ id: "b", task: "updated" }] });
  assert.equal(view.read().graph.edges.length, 4);
  const candidate = { nodes: [nodes[0], { id: "b", task: "updated" }, nodes[2]], edges: [...edges, feedback] };
  const next = view.publish(candidate, 2);
  assert.deepEqual(next.graph.edges, [...edges, feedback]);
  assert.equal(next.graph.nodes[1].task, "updated");
  assert.equal(previous.edges.length, 4);
  // No local reduction may rewrite even a shape the browser considers redundant.
  assert.equal(view.publish(previous, 3).graph, previous);
});

test("workspace choices belong to the projected candidate, including explicit false", () => {
  const view = preview();
  const update = (args: object, task: string, isolatedWorkspace: boolean, cursor: number) => {
    view.edit({ nodes: [{ id: "a", ...args }] });
    const candidate = { nodes: [{ id: "a", task, isolatedWorkspace }], edges: [] };
    assert.deepEqual(view.publish(candidate, cursor).graph.nodes, candidate.nodes);
  };
  update({ task: "A", isolatedWorkspace: true }, "A", true, 1);
  update({ task: "A2" }, "A2", true, 2);
  update({ task: "A", isolatedWorkspace: "false" }, "A", false, 3);
  update({ isolatedWorkspace: "false" }, "A", false, 4);
  update({ task: null, isolatedWorkspace: false }, "A", false, 5);
});

test("raw collections and JSON tool arguments cannot author graph previews", () => {
  const view = preview();
  const node = { id: "worker", task: "Do the work" };
  const edge = { from: "a", to: "b" };
  for (const args of [
    { nodes: [node] }, { nodes: node }, { nodes: JSON.stringify([node]) }, { nodes: JSON.stringify(node) },
    JSON.stringify({ nodes: [node] }), { edges: [edge] }, { edges: edge },
    { edges: JSON.stringify([edge]) }, { edges: JSON.stringify(edge) }, JSON.stringify({ edges: [edge] }),
  ]) view.edit(args);
  assert.equal(view.read(), emptySnapshot);
  assert.deepEqual(view.publish(graph, 1).graph, graph);
});

test("retired aliases, bare tools and unusable arguments leave the previous preview intact", () => {
  const view = preview();
  const first = view.publish(graph, 1);
  for (const raw of [
    { nodes: [{ name: "worker", task: "Old field" }] },
    { id: "worker", task: "Bare" }, [{ id: "worker", task: "Bare" }], { nodes: [], id: "worker" },
    { from: "a", to: "b" }, [{ from: "a", to: "b" }], { edges: [], from: "a", to: "b" },
    undefined, "not json", { nodes: [null, "nope", { task: "missing id" }] },
    { edges: [{ from: "a" }, { to: "b" }] },
  ]) view.edit(raw);
  assert.equal(view.read(), first);
});

test("a mixed edit replaces both collections atomically only on the server frame", () => {
  const view = preview();
  const first = view.publish({ nodes: [{ id: "old", task: "remove" }], edges: [] }, 1);
  const batch = { nodes: [{ id: "new", task: "New work" }, { id: "old", delete: true }],
    edges: [{ from: "new", to: "check" }, { from: "check", to: "new", feedback: true }] };
  view.edit(batch);
  assert.equal(view.read(), first);
  const accepted = {
    nodes: [{ id: "new", task: "New work" }, { id: "check", task: "Check" }],
    edges: [{ from: "new", to: "check", feedback: false }, { from: "check", to: "new", feedback: true }],
  };
  assert.deepEqual(view.publish(accepted, 2).graph, accepted);
});

test("Pi primitive coercion never runs a second time in the browser", () => {
  const view = preview();
  view.edit({ nodes: [{ id: 7, task: 42, delete: "true" }, { id: "x", delete: 0 }] });
  view.edit({ edges: [{ from: "a", to: "b", feedback: 1 }, { from: "b", to: "c", delete: "true" }] });
  for (const value of ["TRUE", "True", "1", "FALSE", "False", "0", null]) {
    view.edit({ nodes: [{ id: null, task: "Literal null identity", delete: value }],
      edges: [{ from: null, to: "check", feedback: value }] });
  }
  assert.equal(view.read(), emptySnapshot);
  const accepted = { nodes: [{ id: "null", task: "Literal null identity" }, { id: "check", task: "Check" }],
    edges: [{ from: "null", to: "check", feedback: false }] };
  assert.deepEqual(view.publish(accepted, 7).graph, accepted);
});

test("preview order follows the persisted cursor across duplicated and delayed tool hooks", () => {
  const view = preview();
  const old = { nodes: [{ id: "a", task: "Old" }], edges: [] };
  const newer = view.publish(graph, 12);
  view.edit(old, "first");
  assert.equal(view.publish(old, 11), newer);
  assert.equal(view.publish(old, 12), newer);
  view.edit(old, "first");
  assert.equal(view.read(), newer);
  assert.equal(preview().publish(old, 1).graph, old, "a new owner has an independent cursor");
});

test("a blocked preview cannot surface later through an older callback or duplicate", () => {
  const view = preview();
  view.edit({ nodes: [{ id: "bad" }] }, "failed", true);
  const before = view.publish(graph, 8);
  const next = { nodes: nodes.slice(1), edges: edges.slice(1) };
  assert.equal(view.publish(next, 10, false), before);
  assert.equal(view.publish(next, 10), before);
  assert.equal(view.publish(next, 9), before);
  assert.equal(view.publish(next, 11).graph, next);
});

test("preview payloads require a graph, matching presentation facts and a valid cursor", () => {
  const valid = frame(graph, 1);
  const card = valid.graphView.mergerCards[0];
  for (const bad of [
    null, {}, { graph }, { ...valid, eventCursor: 0 }, { ...valid, eventCursor: 1.3 },
    { ...valid, graphView: undefined }, { ...valid, graph: { nodes: [{ name: "bad" }], edges: [] } },
    { ...valid, graphView: { ...valid.graphView, layers: [["a"], ["a"]] } },
    { ...valid, graphView: { ...valid.graphView, layers: [["missing"]] } },
    { ...valid, graphView: { ...valid.graphView, mergerCards: [card, card] } },
  ]) assert.throws(() => decodeGraphPreview(bad));
  const fields = preview().publish(graph, 3);
  assert.equal(fields.capabilities, undefined);
  assert.equal(fields.eventCursor, undefined);
  assert.equal(fields.plan, null);
  assert.throws(() => validateSnapshot({ ...wireSnapshot("run"), previewGraphView: valid.graphView }));
});
