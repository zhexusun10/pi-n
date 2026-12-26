import assert from "node:assert/strict";
import test from "node:test";
import { defaultConfig, emptySnapshot, type Snapshot } from "../src/types.ts";
import { jsonRequest } from "../src/services/apiClient.ts";
import { graphApi } from "../src/services/backend/graph.ts";
import { resetApiBaseForTest } from "../src/services/apiBase.ts";
import { CompletedWithoutResultError } from "../src/services/apiErrors.ts";
import { RunSnapshotStore } from "../src/services/runSnapshotStore.ts";
import { createRunPublication } from "../src/features/conversation/application/runPublication.ts";
import { createForeground } from "../src/features/conversation/application/foreground.ts";
import { captureGraphCommands, createGraphExecutor, type GraphCommand } from "../src/features/planner/application/graphCommands.ts";
import { runCapabilitiesFixture } from "./fixtures/run-capabilities.ts";
import { executionFixture } from "./fixtures/execution.ts";

const repository = "/repo";
const allow = { allowed: true };
function draft(runId: string): Snapshot {
  return {
    ...emptySnapshot, runId, config: { ...defaultConfig, repository }, phase: "awaiting_approval",
    planType: "graph", approvalSequence: 1, graph: { nodes: [{ id: "task", task: "work" }], edges: [] },
    nodes: { task: { status: "waiting", revision: 1, head: null, instruction: "", error: null } },
    events: [{ type: "created", sequence: 1, timestamp: 1 }],
    capabilities: runCapabilitiesFixture(runId, 1, { approve: allow, reject: allow, editGraph: allow, addManualNode: allow }),
  };
}

function running(runId: string) {
  const initial = draft(runId);
  const approved: Snapshot = {
    ...initial, approved: true, phase: "running", approvalSequence: undefined,
    events: [...initial.events, { type: "approved", sequence: 2, timestamp: 2 }],
    capabilities: runCapabilitiesFixture(runId, 2, { live: true, active: true, scheduling: true, pause: allow }),
  };
  const execution = executionFixture({ node: "task", status: "running", completedAt: null });
  const started: Snapshot = {
    ...approved, nodes: { task: { ...initial.nodes.task, status: "running" } }, executions: [execution],
    events: [...approved.events, { type: "started", sequence: 3, timestamp: 3, execution }],
    capabilities: { ...approved.capabilities!, version: 3 },
  };
  return { approved, started };
}

function operation(action: GraphCommand["action"] = "approve", initial = draft("R")) {
  const snapshots = new RunSnapshotStore(initial);
  const runNavigation = { pendingId: null as string | null };
  const errors: string[] = [], indexed: string[] = [], stops: Snapshot[] = [], bodies: unknown[] = [];
  const foreground = createForeground(() => {}, () => {}, error => { if (error) errors.push(error); });
  const publishRunReceipt = createRunPublication({ snapshots, repository, recordRunToWorkspace: id => indexed.push(id) },
    foreground.foregroundGeneration, () => false, runNavigation);
  const sent = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<Snapshot>();
  const send = (body: unknown) => {
    bodies.push(body);
    sent.resolve();
    return reply.promise;
  };
  const executor = createGraphExecutor({
    ...foreground, publishRunReceipt, snapshots, runNavigation,
    async requireRepository() {}, recoverStopped: snapshot => stops.push(snapshot),
    control: (name, input) => send({ action: name, ...input }),
  });
  const capture = captureGraphCommands(initial, "graph", "task", 0, repository);
  const command = (): GraphCommand => {
    switch (action) {
      case "create_graph":
      case "save_graph":
      case "update_unstarted_node_task":
      case "add_manual_node":
        return { owner: capture.owner, action, send: () => send({ action }) };
      case "approve": return capture.review!;
      default: return capture.prepare(action)!;
    }
  };
  const poll = (snapshot: Snapshot) => snapshots.finishPoll(snapshots.beginPoll(snapshot.runId)!,
    { snapshot, version: "poll", activity: [] });
  const result = executor.execute(command());
  return { snapshots, runNavigation, foreground, sent: sent.promise, reply, result, errors, indexed, stops, bodies, poll };
}

for (const pollFirst of [false, true]) {
  test(`approve succeeds when Started arrives ${pollFirst ? "before" : "after"} the acknowledgement`, async () => {
    const fx = operation();
    const { approved, started } = running("R");
    await fx.sent;
    // Rust clones the acknowledgement before starting the worker. A newer
    // poll can arrive while the client is still reading that HTTP response.
    if (pollFirst) fx.poll(started);
    fx.reply.resolve(approved);
    const result = await fx.result;
    assert.equal(result.status, "accepted");
    assert.equal(result.published, !pollFirst);
    assert.ok(result.current(), "the approval dialog still owns its close callback");
    if (!pollFirst) fx.poll(started);
    assert.equal(result.current()?.capabilities?.version, 3);
    assert.equal(result.current()?.approved, true);
    assert.deepEqual(fx.bodies, [{ action: "approve", runId: "R", draftSequence: 1 }]);
    assert.equal(fx.snapshots.status("R").version, "poll");
    assert.deepEqual(fx.errors, []);
  });
}

for (const action of ["reject", "save_graph", "update_unstarted_node_task", "add_manual_node",
  "create_graph", "resume", "resume_node", "retry_publication", "resolve", "pause"] as const) {
  test(`${action} settles once without rolling back a newer projection`, async () => {
    const initial = draft("R");
    initial.capabilities = { ...initial.capabilities!, pause: allow, resume: allow, retryPublication: allow };
    initial.nodes.task.canResume = true;
    const fx = operation(action, initial);
    const target = action === "create_graph" ? "created" : "R";
    const { approved, started } = running(target);
    await fx.sent;
    fx.poll(started);
    fx.reply.resolve(approved);
    const result = await fx.result;
    assert.equal(result.status, "accepted");
    assert.equal(result.published, false);
    assert.equal(result.current()?.runId, target);
    assert.equal(result.current()?.capabilities?.version, 3);
    assert.equal(fx.snapshots.status(target).version, "poll");
    assert.deepEqual(fx.stops, action === "pause" ? [approved] : []);
    assert.equal(fx.bodies.length, 1);
    assert.deepEqual(fx.errors, []);
  });
}

for (const change of ["navigate", "pending", "reopen", "deleted", "other-view"] as const) {
  test(`a dispatched approval remains accepted without touching a detached view (${change})`, async () => {
    const fx = operation();
    await fx.sent;
    if (change === "navigate" || change === "reopen") fx.foreground.retire();
    if (change === "pending") fx.runNavigation.pendingId = "next";
    if (change === "deleted") fx.snapshots.remove("R");
    if (change === "navigate" || change === "other-view") fx.snapshots.commit(draft("next"), { view: "select" });
    const before = fx.snapshots.getView();
    fx.reply.resolve(running("R").approved);
    const result = await fx.result;
    assert.equal(result.status, "accepted");
    assert.equal(result.current(), undefined);
    assert.equal(result.published, change !== "deleted");
    assert.equal(fx.snapshots.getView(), before);
    assert.deepEqual(fx.indexed, change === "deleted" ? [] : ["R"]);
    assert.equal(fx.bodies.length, 1);
    assert.deepEqual(fx.errors, []);
  });
}

test("a late creation can index the new Run but cannot steal navigation from Home", async () => {
  const fx = operation("create_graph", emptySnapshot);
  await fx.sent;
  fx.foreground.retire();
  fx.snapshots.commit(draft("other"), { view: "select" });
  fx.reply.resolve(draft("created"));
  const result = await fx.result;
  assert.equal(result.status, "accepted");
  assert.equal(result.current(), undefined);
  assert.equal(fx.snapshots.getView().runId, "other");
  assert.deepEqual(fx.indexed, ["created"]);
});

test("the latest foreground owner is rechecked after publication listeners and after awaiting completion", async () => {
  for (const retireDuringCommit of [false, true]) {
    const fx = operation();
    await fx.sent;
    if (retireDuringCommit) fx.snapshots.onCommit(fx.foreground.retire);
    fx.reply.resolve(running("R").approved);
    const result = await fx.result;
    assert.equal(result.status, "accepted");
    assert.equal(result.published, true);
    if (!retireDuringCommit) {
      assert.equal(result.current()?.runId, "R");
      fx.foreground.retire();
    }
    assert.equal(result.current(), undefined);
  }
});

test("a newer output-only poll wins even at an equal decision version", async () => {
  const { started } = running("R");
  const fx = operation("pause", started);
  await fx.sent;
  fx.poll({ ...started, executions: [{ ...started.executions[0], outputBytes: 4096 }] });
  fx.reply.resolve(started);
  const result = await fx.result;
  assert.equal(result.status, "accepted");
  assert.equal(result.published, false);
  assert.equal(result.current()?.executions[0].outputBytes, 4096);
});

test("wrong Run replies cannot settle a graph operation or trigger stop recovery", async () => {
  for (const action of ["approve", "create_graph", "pause"] as const) {
    const initial = action === "pause" ? running("R").started : draft("R");
    const fx = operation(action, initial);
    await fx.sent;
    fx.reply.resolve(draft(action === "create_graph" ? "R" : "wrong"));
    assert.equal((await fx.result).status, "refused");
    assert.equal(fx.snapshots.getView().runId, "R");
    assert.equal(fx.snapshots.latest("wrong"), undefined);
    assert.deepEqual(fx.stops, []);
    assert.deepEqual(fx.indexed, []);
    assert.equal(fx.errors.length, 1);
  }
});


for (const confirmed of [true, false]) {
  test(`a ${confirmed ? "confirmed" : "lost"} approval without a usable response triggers a read, never another write`, async () => {
    const fx = operation();
    await fx.sent;
    fx.reply.reject(confirmed ? new CompletedWithoutResultError()
      : Object.assign(new Error("reply lost"), { outcomeUnknown: true }));
    const result = await fx.result;
    assert.equal(result.status, confirmed ? "accepted" : "unknown");
    if (result.status === "accepted") {
      assert.equal(result.current(), undefined, "no current projection to apply");
      assert.equal(result.published, false);
    }
    assert.ok(fx.snapshots.status("R").pending);
    assert.equal(fx.bodies.length, 1);
    assert.equal(fx.errors.length, 1);
  });
}

test("only validated new graph receipts identify a Run after a failed projection read", async t => {
  resetApiBaseForTest();
  t.after(resetApiBaseForTest);
  const epoch = "11111111-1111-4111-8111-111111111111";
  const replies = [
    { response: { status: 200, body: { result: draft("new") } } },
    { outcome: { status: 200, runId: "new", projection: "snapshot" } },
    { outcome: { status: 200, runId: "new", projection: "bootstrap" } },
    { outcome: { status: 200, runId: "", projection: "snapshot" } },
    { outcome: { status: 200, runId: "foreign", projection: "snapshot" } },
  ];
  const reads: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (url.endsWith("/bootstrap")) return Response.json({ result: {} }, { headers: { "x-pi-n-instance": epoch } });
    if (url.endsWith("/save_graph")) throw new TypeError("lost response");
    if (url.endsWith("/operation_status")) return Response.json({
      result: { operationId: body.operationId, state: "completed", ...replies.shift() },
    });
    assert.ok(url.endsWith("/snapshot"));
    reads.push(body.runId);
    return Response.json({ error: "read unavailable" }, { status: 503 });
  });
  await jsonRequest("bootstrap");
  const template = draft("source");
  for (let i = 0; i < 5; i++) {
    const target = i === 4 ? { runId: "source", draftSequence: 1 } : undefined;
    await assert.rejects(graphApi.saveGraph(template.graph, template.config!, target),
      error => error instanceof CompletedWithoutResultError && error.confirmedRunId === (i < 2 ? "new" : undefined));
  }
  assert.deepEqual(reads, ["new", "new"]);
  assert.equal(replies.length, 0);
});
