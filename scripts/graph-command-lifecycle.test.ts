import assert from "node:assert/strict";
import test from "node:test";
import { defaultConfig, emptySnapshot, type Config, type Snapshot, type WireSnapshot } from "../src/types.ts";
import { jsonRequest } from "../src/services/apiClient.ts";
import { graphApi } from "../src/services/backend/graph.ts";
import { resetApiBaseForTest } from "../src/services/apiBase.ts";
import { CompletedWithoutResultError } from "../src/services/apiErrors.ts";
import { RunSnapshotStore } from "../src/services/runSnapshotStore.ts";
import { createRunPublication } from "../src/features/conversation/application/runPublication.ts";
import { captureNodeRecovery, createNodeExecutor, type NodeRecovery } from "../src/features/conversation/application/nodeCommands.ts";
import type { RunCommandPorts } from "../src/features/conversation/application/runCommands.ts";
import { createRunStarts } from "../src/features/conversation/application/runStarts.ts";
import { createForeground } from "../src/features/conversation/application/foreground.ts";
import { captureGraphCommands, createGraphExecutor, type GraphCommand } from "../src/features/planner/application/graphCommands.ts";
import { directSnapshot } from "./fixtures/wire-snapshot.ts";
import { runFixture, workerActivity } from "./fixtures/run-snapshot.ts";
import { RUN_ACTION_KEYS } from "../engine/contracts/run-vocabulary.generated.ts";
import { editableGraphDraft, graphDraft, recoveryTarget } from "../src/services/snapshotOrdering.ts";
import { createRunControl, directStopTarget, openingStop } from "../src/services/runControls.ts";
import { revokeDecisions } from "../src/lib/runCapabilities.ts";
import { canRestartDirect } from "../src/features/conversation/domain/nodeRecovery.ts";
import { executionFixture } from "./fixtures/execution.ts";

const repository = "/repo";
const allow = { allowed: true };
function draft(runId: string): WireSnapshot & { config: Config } {
  return {
    ...emptySnapshot, approved: false, config: { ...defaultConfig, repository }, phase: "awaiting_approval",
    planType: "graph", graph: { nodes: [{ id: "task", task: "work" }], edges: [] },
    nodes: { task: { status: "waiting", revision: 1, head: null, instruction: "", error: null, canResume: false } },
    events: [{ type: "created", sequence: 1, timestamp: 1 }],
    ...runFixture(runId, 1, { approvalSequence: 1, allow: ["approve", "reject", "editGraph", "addManualNode"],
      turnOutcome: { status: "awaiting_approval", sequence: 1 } }),
  };
}

function running(runId: string) {
  const initial = draft(runId);
  const approved: WireSnapshot = {
    ...initial, approved: true, phase: "running",
    events: [...initial.events, { type: "approved", sequence: 2, timestamp: 2 }],
    ...runFixture(runId, 2, { live: true, active: true, scheduling: true, allow: ["pause"] }),
  };
  const execution = executionFixture({ node: "task", status: "running", completedAt: null });
  const started: WireSnapshot = {
    ...approved, nodes: { task: { ...initial.nodes.task, status: "running" } }, executions: [execution],
    events: [...approved.events, { type: "started", sequence: 3, timestamp: 3, execution }],
    ...runFixture(runId, 3, { ...workerActivity, scheduling: true, allow: ["pause"] }),
  };
  return { approved, started };
}

function operation(action: GraphCommand["action"] | NodeRecovery["action"] = "approve", initial: Snapshot = draft("R"),
  atDispatch: Snapshot = initial) {
  const snapshots = new RunSnapshotStore(atDispatch);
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
  const ports: RunCommandPorts & { recoverStopped(snapshot: Snapshot): void } = {
    ...foreground, publishRunReceipt, snapshots, runNavigation,
    async requireRepository() {}, recoverStopped: snapshot => stops.push(snapshot),
    control: (name, input) => send({ action: name, ...input }),
  };
  const capture = captureGraphCommands(initial, "graph", "task", 0, repository);
  const command = (): GraphCommand | NodeRecovery => {
    switch (action) {
      case "save_graph": {
        const target = editableGraphDraft(initial);
        return { owner: capture.owner, action, send: () => send({ action, ...target }) };
      }
      case "create_graph":
      case "update_unstarted_node_task":
      case "add_manual_node":
        return { owner: capture.owner, action, node: "task", send: () => send({ action }) };
      case "approve": return capture.review!;
      case "resume_node": return captureNodeRecovery(initial, "task", 0, repository)!;
      default: return capture.prepare(action)!;
    }
  };
  const poll = (snapshot: WireSnapshot) => snapshots.finishPoll(snapshots.beginPoll(snapshot.runId)!,
    { snapshot, version: "poll", activity: [] });
  const captured = command();
  const result = captured.action === "resume_node" ? createNodeExecutor(ports).execute(captured)
    : createGraphExecutor(ports).execute(captured);
  return { snapshots, runNavigation, foreground, sent: sent.promise, reply, result, errors, indexed, stops, bodies, poll };
}

test("the proposal token, not the phase label, binds Compile approval and editing", () => {
  const original = draft("R");
  const view: WireSnapshot = { ...original, phase: "draft", eventCursor: 7,
    capabilities: { ...original.capabilities, version: 7 } };
  const commands = captureGraphCommands(view, "graph", "", 0, repository);
  assert.equal(commands.review?.draftSequence, 1);
  assert.deepEqual(editableGraphDraft(view), { runId: "R", draftSequence: 1 });
});

test("an editor opened after rejection preserves its original cursor across a rename", async () => {
  const rejected: WireSnapshot = { ...draft("R"), ...runFixture("R", 2, { allow: ["editGraph"] }),
    phase: "rejected", events: [...draft("R").events, { type: "rejected", sequence: 2, timestamp: 2 }] };
  const renamed: WireSnapshot = { ...rejected, ...runFixture("R", 3, { allow: ["editGraph"] }), title: "renamed",
    events: [...rejected.events, { type: "conversation_renamed", sequence: 3, timestamp: 3 }] };
  const saving = operation("save_graph", rejected, renamed);
  saving.reply.resolve(renamed);
  assert.equal((await saving.result).status, "accepted");
  assert.deepEqual(saving.bodies, [{ action: "save_graph", runId: "R", draftSequence: 2 }]);
  const replacement: WireSnapshot = { ...renamed, ...runFixture("R", 4, { allow: ["editGraph"], approvalSequence: 4 }),
    phase: "awaiting_approval", events: [...renamed.events, { type: "draft_edited", sequence: 4, timestamp: 4 }] };
  const stale = operation("save_graph", rejected, replacement);
  stale.reply.resolve(replacement);
  assert.equal((await stale.result).status, "skipped");
  assert.deepEqual(stale.bodies, []);
});

test("two windows keep their own draft even when the same Run returns to approval", async () => {
  const original = draft("R");
  const newer = { ...original, ...runFixture("R", 9, { approvalSequence: 6, allow: ["approve", "reject", "editGraph"] }),
    events: [...original.events, { type: "draft_edited", sequence: 6, timestamp: 2 }] };
  const first = operation("approve", original);
  // An approval preflight yields before dispatch; the second window replaces
  // this draft, not just the hidden cursor.
  first.poll(newer);
  assert.equal((await first.result).status, "skipped");
  assert.deepEqual(first.bodies, []);
  const second = operation("approve", newer);
  await second.sent;
  assert.deepEqual(second.bodies, [{ action: "approve", runId: "R", draftSequence: 6 }]);
  second.reply.reject(new CompletedWithoutResultError());
  assert.equal((await second.result).status, "accepted");
  assert.equal(second.bodies.length, 1);
});

test("hidden progress never refreshes recovery authority or changes the reviewed draft", async () => {
  const original = draft("R");
  const hidden = { ...original, eventCursor: 8, capabilities: { ...original.capabilities, version: 8 } };
  const approval = operation("approve", original);
  approval.poll(hidden);
  await approval.sent;
  assert.deepEqual(approval.bodies, [{ action: "approve", runId: "R", draftSequence: 1 }]);
  approval.reply.resolve(hidden);
  assert.equal((await approval.result).status, "accepted");

  const paused = { ...running("R").approved, ...runFixture("R", 7, { allow: ["resume"] }),
    paused: true, phase: "paused" as const };
  const retry = operation("resume", paused);
  const updated = { ...paused, ...runFixture("R", 8, { allow: ["resume"] }) };
  retry.poll(updated);
  retry.reply.resolve(updated);
  assert.equal((await retry.result).status, "accepted");
  assert.deepEqual(retry.bodies, [{ action: "resume", ...recoveryTarget(paused) }]);
  assert.deepEqual(recoveryTarget(paused), { runId: "R", recoverySequence: 7 });

  const denied = operation("resume", paused);
  denied.poll({ ...paused, ...runFixture("R", 8) });
  denied.reply.resolve(updated);
  assert.equal((await denied.result).status, "skipped");
  assert.deepEqual(denied.bodies, []);
});

test("a background decision can invalidate but never upgrade a visible approval", async () => {
  const fx = operation();
  const since = fx.snapshots.capture();
  assert.ok(fx.snapshots.commit(running("R").approved, { view: "background", since }));
  assert.equal(fx.snapshots.getView().approved, false);
  assert.equal((await fx.result).status, "skipped");
  assert.deepEqual(fx.bodies, []);
});

test("returning to an identical Run cannot revive a control awaiting dispatch", async () => {
  const fx = operation();
  fx.foreground.retire();
  fx.snapshots.commit(draft("other"), { view: "select" });
  fx.foreground.retire();
  fx.snapshots.commit(draft("R"), { view: "select" });
  assert.equal((await fx.result).status, "skipped");
  assert.deepEqual(fx.bodies, []);
});

test("missing or malformed decisions fail closed in both scripts and UI, even after spreads", () => {
  const initial = draft("R");
  const valid = { ...initial, eventCursor: 12, capabilities: { ...initial.capabilities, version: 12 } };
  for (const key of ["capabilities", "activityFacts", "turnOutcome", "eventCursor", "canResume", "canContinuePlanner",
    "approvalSequence", "approved", "paused", "phase", ...RUN_ACTION_KEYS, "scheduling", "live", "active"]) {
    const view = structuredClone(valid);
    assert.ok(Reflect.deleteProperty(Object.hasOwn(view, key) ? view : view.capabilities, key));
    assert.throws(() => graphDraft(view), /draft/);
    assert.throws(() => recoveryTarget(view), /decision/);
    const click = captureGraphCommands({ ...view }, "graph", "task", 0, repository);
    assert.equal(click.review, undefined, key);
    assert.equal(click.prepare("resolve"), undefined, key);
  }
  for (const view of [revokeDecisions(valid), { ...valid, eventCursor: 11 }, { ...valid, eventCursor: 13 },
    { ...valid, approvalSequence: 2 }, { ...valid, runId: "pending-12" }]) {
    assert.throws(() => graphDraft(view));
    assert.throws(() => recoveryTarget(view));
  }
  const preview = revokeDecisions(valid);
  assert.equal(preview.eventCursor, undefined);
  assert.equal(preview.turnOutcome, undefined);
  assert.equal(preview.activityFacts, undefined);
  assert.equal(valid.capabilities.approve.allowed, true);
});

test("cancel, Stop and recovery reject missing ownership or target before transport", async () => {
  const bodies: unknown[] = [];
  const control = createRunControl(async body => { bodies.push(body); return draft("R"); });
  await assert.rejects(control("cancel", { runId: "" }), /identity/);
  await assert.rejects(control("stop_planner", { runId: "R", planningId: "" }), /target/);
  await assert.rejects(control("stop", { runId: "R", node: "task", executionId: "" }), /target/);
  await assert.rejects(control("stop_merger", { runId: "R", node: "merge:task", executionId: "" }), /target/);
  // A malformed address must not lose its target when serialized and become a Run-wide Stop.
  for (const fields of [{ executionId: "" }, { executionId: undefined }, { node: "", executionId: "id" },
    { directStartIndex: -1, directStartSequence: 3 }, { directStartIndex: 1, directStartSequence: 0 },
    { directStartIndex: 1, directStartSequence: NaN }, { directStartIndex: 0, directStartSequence: 0, executionId: "id" }]) {
    await assert.rejects(control("stop", { runId: "R", ...fields } as never), /target/);
  }
  await assert.rejects(control("stop_merger", { runId: "R", node: "", executionId: "id" }), /target/);
  await assert.rejects(control("approve", { runId: "R", draftSequence: 0 }), /draft/);
  await assert.rejects(control("resume", { runId: "R", recoverySequence: Number.NaN }), /recovery/);
  assert.deepEqual(bodies, []);
  await control("cancel", { runId: "R" });
  assert.deepEqual(bodies, [{ runId: "R", action: "cancel" }]);
});

test("a foreground Compile keeps its preview when a Hook requests a new Direct", async () => {
  const starts = createRunStarts();
  const compile = starts.beginRun("graph", "existing");
  assert.equal(compile.blockedBy, undefined);
  const stream = compile.attach();
  const pending = starts.pendingStarts.get("existing")!;
  assert.equal(starts.beginRun("serial").blockedBy, "graph");
  assert.equal(starts.pendingStarts.size, 1);
  assert.equal(starts.pendingStarts.get("existing"), pending);
  assert.equal(stream.aborted, false);
  compile.confirm("existing", "review");
  assert.deepEqual(await pending.ready, { runId: "existing", planningId: "review" });
  compile.finish();
  const direct = starts.beginRun("serial");
  assert.equal(direct.blockedBy, undefined);
  direct.finish();
});

test("navigation releases the foreground without handing a detached Stop to the new opening", async () => {
  const starts = createRunStarts();
  const previous = starts.beginRun("graph");
  assert.equal(previous.blockedBy, undefined);
  const oldStop = starts.pendingStarts.get(previous.provisionalId!)!;
  const stream = previous.attach();
  starts.detach();
  assert.equal(stream.aborted, false, "navigation must not cancel an admitted Planner");
  assert.equal(previous.detached?.aborted, true);
  const current = starts.beginRun("serial");
  assert.equal(current.blockedBy, undefined);
  const newStop = starts.pendingStarts.get(current.provisionalId!)!;
  previous.confirm("compile", "turn");
  previous.finish();
  assert.equal(starts.beginRun("graph").blockedBy, "serial", "late release cannot steal the new view");
  assert.deepEqual(openingStop(oldStop.mode, (await oldStop.ready)!),
    { action: "stop_planner", fields: { runId: "compile", planningId: "turn" } });
  current.confirm("direct");
  assert.deepEqual(openingStop(newStop.mode, (await newStop.ready)!),
    { action: "stop", fields: { runId: "direct", directStartIndex: 0, directStartSequence: 0 } });
  current.finish();
  assert.equal(starts.pendingStarts.size, 0);
});

test("Direct Continue preserves the original recovery target across a rename during preflight", async () => {
  const paused = (cursor: number): WireSnapshot => ({
    ...directSnapshot("D", cursor), ...runFixture("D", cursor, { direct: "resume", allow: ["resume"], canResume: true }),
    phase: "paused", paused: true,
    nodes: { task: { status: "waiting", revision: 1, head: null, instruction: "", error: null, canResume: true } },
  });
  const fx = operation("resume_node", paused(7));
  fx.poll({ ...paused(8), title: "renamed" });
  fx.reply.resolve(directSnapshot("D", 9));
  assert.equal((await fx.result).status, "accepted");
  assert.deepEqual(fx.bodies, [{ action: "resume_node", runId: "D", node: "task", recoverySequence: 7 }]);
});

test("Direct node recovery needs no graph command and rechecks the live grant after preflight", async () => {
  const paused = (action: "resume" | "wait" | "new" | "reinvoke" | "none"): WireSnapshot => ({
    ...directSnapshot("D", 7), ...runFixture("D", 7, { direct: action, allow: ["resume"], canResume: true }),
    phase: "paused", paused: true,
    nodes: { task: { status: "waiting", revision: 1, head: null, instruction: "", error: null, canResume: true } },
  });
  const initial = paused("resume");
  const command = captureNodeRecovery(initial, "task", 0, repository);
  assert.ok(command);
  assert.equal("approvalSequence" in command.owner, false);
  assert.equal("editGraph" in command.owner, false);
  for (const action of ["wait", "new", "reinvoke", "none", "resume"] as const) {
    const snapshots = new RunSnapshotStore(initial);
    const foreground = createForeground(() => {}, () => {}, () => {});
    const runNavigation = { pendingId: null };
    const publishRunReceipt = createRunPublication({
      snapshots, repository: "/direct", recordRunToWorkspace() {},
    }, foreground.foregroundGeneration, () => false, runNavigation);
    const bodies: unknown[] = [];
    const changed = paused(action);
    const { execute } = createNodeExecutor({
      ...foreground, snapshots, runNavigation, publishRunReceipt,
      async requireRepository(path) {
        assert.equal(path, "/direct");
        if (action !== "resume") {
          assert.ok(snapshots.commit(changed, action === "wait" ? { view: "background", since: snapshots.capture() } : {}));
          if (action === "wait") assert.equal(snapshots.getView().workbench?.directRecovery?.action, "resume");
        }
      },
      control: createRunControl(async body => {
        bodies.push(body);
        return directSnapshot("D", 8);
      }),
    });
    assert.equal(!!captureNodeRecovery(changed, "task", 0, repository), action === "resume");
    const result = await execute(command);
    assert.equal(result.status, action === "resume" ? "accepted" : "skipped");
    assert.deepEqual(bodies, action === "resume" ? [
      { action: "resume_node", runId: "D", node: "task", recoverySequence: 7 },
    ] : []);
  }
});

test("Direct restart and text copy require the same current host verdict, even at the same cursor", () => {
  const lost = (direct: "new" | "reinvoke" | "wait" | "resume", cursor = 7): WireSnapshot => ({
    ...directSnapshot("R", cursor), ...runFixture("R", cursor, { direct, canResume: true, allow: ["resume"] }),
    phase: "paused", paused: true,
    nodes: { task: { status: "waiting", revision: 1, head: null, instruction: "", error: null, canResume: true } },
  });
  const prompt = lost("new"), call = lost("reinvoke");
  assert.ok(canRestartDirect(prompt, prompt, lost("new"), true));
  const fileOnly = { ...prompt, originalGoal: '@"/mock/attachment-inputs/00000000-0000-4000-8000-000000000001/notes.txt"' };
  assert.equal(canRestartDirect(fileOnly, fileOnly, fileOnly, true), false);
  assert.ok(canRestartDirect(fileOnly, fileOnly, fileOnly, false));
  assert.ok(canRestartDirect(call, call, call, false));
  assert.equal(canRestartDirect(call, call, call, true), false);
  for (const latest of [lost("wait"), lost("resume"), call, lost("new", 8), revokeDecisions(prompt), undefined]) {
    assert.equal(canRestartDirect(prompt, prompt, latest, true), false);
    assert.equal(canRestartDirect(prompt, prompt, latest, false), false);
  }
  assert.equal(canRestartDirect(prompt, call, call, false), false);
});

test("Direct Stop addresses the queued edit while its superseded writer drains", () => {
  const direct = directSnapshot("R", 4);
  const retired = executionFixture({ status: "running", completedAt: null, composer: "blocked" });
  const edited: Snapshot = {
    ...direct, nodes: { task: { ...direct.nodes.task, status: "dirty", revision: 2 } },
    executions: [retired], supersededExecutionIds: [retired.id],
    workbench: { ...direct.workbench, directStop: { directStartIndex: 1, directStartSequence: 4 } },
  };
  assert.deepEqual(directStopTarget(edited), { directStartIndex: 1, directStartSequence: 4 });

  const task = { ...edited.nodes.task, pendingWork: undefined };
  const unavailable = { ...direct.workbench, directStop: undefined };
  // Neither the pending cue nor the running transcript grants a Stop.
  assert.equal(directStopTarget({ ...edited, workbench: unavailable }), undefined);

  const next = executionFixture({ id: "next", revision: 2, status: "running", completedAt: null });
  assert.deepEqual(directStopTarget({
    ...edited, nodes: { task: { ...task, status: "running" } },
    workbench: { ...direct.workbench, directStop: { executionId: next.id } },
    executions: [{ ...retired, status: "failed", completedAt: 5 }, next],
  }), { executionId: next.id });
});

test("Compile waits for review; Direct start cancellation never borrows the next attempt", () => {
  const graph = draft("R");
  const direct = directSnapshot("R", 2);
  assert.equal(captureGraphCommands(graph, "serial", "", 0, repository).review, undefined);
  assert.equal(captureGraphCommands(direct, "graph", "", 0, repository).review, undefined);
  const commands = captureGraphCommands(direct, "serial", "", 0, repository);
  assert.equal(commands.review, undefined);
  assert.equal("direct" in commands, false);
  assert.equal(commands.prepare("reject"), undefined);
  assert.equal(directStopTarget(revokeDecisions(direct)), undefined);
  assert.equal(directStopTarget(graph), undefined);
  assert.equal(openingStop("serial", { runId: "pending-1" }), undefined);
  assert.equal(openingStop("graph", { runId: "R" }), undefined);
  assert.deepEqual(openingStop("serial", { runId: "R" }),
    { action: "stop", fields: { runId: "R", directStartIndex: 0, directStartSequence: 0 } });
  assert.deepEqual(openingStop("graph", { runId: "R", planningId: "P" }),
    { action: "stop_planner", fields: { runId: "R", planningId: "P" } });
  const { started } = running("R");
  assert.deepEqual(directStopTarget(direct),
    { directStartIndex: 0, directStartSequence: 2 });
  const writer = { executionId: started.executions[0].id };
  assert.deepEqual(directStopTarget({ ...direct, executions: started.executions,
    workbench: { ...direct.workbench, directStop: writer } }), writer);
});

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

for (const scenario of ["active", "navigated", "deleted", "newer poll", "retired read"] as const) {
  test(`desktop recovered graph creation belongs to the projection read (${scenario})`, async t => {
    const host = globalThis as typeof globalThis & { __TAURI_INTERNALS__?: { invoke: () => Promise<string> } };
    const previous = host.__TAURI_INTERNALS__;
    host.__TAURI_INTERNALS__ = { invoke: async () => "http://127.0.0.1:1421" };
    resetApiBaseForTest();
    t.after(() => { host.__TAURI_INTERNALS__ = previous; resetApiBaseForTest(); });
    const epoch = "11111111-1111-4111-8111-111111111111";
    const created = draft("created"), indexed: string[] = [], requests: string[] = [];
    const snapshots = new RunSnapshotStore(emptySnapshot);
    const connection = snapshots.connection;
    const runNavigation = { pendingId: null };
    const foreground = createForeground(() => {}, () => {}, () => {});
    const publishRunReceipt = createRunPublication({ snapshots, repository, recordRunToWorkspace: id => indexed.push(id) },
      foreground.foregroundGeneration, () => false, runNavigation);
    const { owner } = captureGraphCommands(emptySnapshot, "graph", "", 0, repository, connection);
    const { execute } = createGraphExecutor({ ...foreground, runNavigation, snapshots, publishRunReceipt,
      async requireRepository() {}, control: async () => assert.fail(), recoverStopped: () => assert.fail() });
    let token: string | null = null;
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      const command = url.split("/").at(-1)!;
      requests.push(command);
      const body = JSON.parse(String(init.body));
      if (command === "operation_epoch") return responseWithEpoch(null);
      if (command === "save_graph") {
        token = new Headers(init.headers).get("X-Pi-N-Operation");
        throw new TypeError("lost creation response");
      }
      if (command === "operation_status") {
        assert.ok(token && body.operationId === token);
        return responseWithEpoch({ state: "completed", operationId: token,
          outcome: { status: 200, runId: created.runId, projection: "snapshot" } });
      }
      assert.equal(command, "snapshot");
      assert.equal(body.runId, created.runId);
      if (scenario === "navigated") {
        foreground.retire();
        snapshots.commit(draft("other"), { view: "select" });
      }
      if (scenario === "deleted") snapshots.remove(created.runId);
      if (scenario === "newer poll") {
        snapshots.finishPoll(snapshots.beginPoll(created.runId)!, {
          snapshot: { ...created, title: "newer" }, version: "poll", activity: [],
        });
      }
      if (scenario === "retired read") resetApiBaseForTest();
      return responseWithEpoch(created);
    });
    function responseWithEpoch(result: unknown) {
      return Response.json({ result }, { headers: { "x-pi-n-instance": epoch } });
    }
    const result = await execute({ action: "create_graph", owner,
      send: () => graphApi.saveGraph(created.graph, created.config) });
    assert.deepEqual(requests, ["operation_epoch", "save_graph", "operation_status", "snapshot"]);
    assert.equal(connection.aborted, true);
    assert.equal(result.status, "accepted");
    const stale = scenario === "deleted" || scenario === "retired read";
    assert.deepEqual(indexed, stale ? [] : [created.runId]);
    assert.equal(result.missingProjection?.runId, scenario === "retired read" ? created.runId : undefined);
    assert.equal(snapshots.latest(created.runId)?.runId, stale ? undefined : created.runId);
    assert.equal(snapshots.getView().runId, stale ? "" : scenario === "navigated" ? "other" : created.runId);
    assert.equal(result.current()?.runId, stale || scenario === "navigated" ? undefined : created.runId);
    if (scenario === "newer poll") {
      assert.equal(result.published, false);
      assert.equal(result.current()?.title, "newer");
      assert.equal(snapshots.status(created.runId).version, "poll");
    }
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
  await jsonRequest("bootstrap", {});
  const template = draft("source");
  for (let i = 0; i < 5; i++) {
    const target = i === 4 ? { runId: "source", draftSequence: 1 } : undefined;
    await assert.rejects(graphApi.saveGraph(template.graph, template.config, target),
      error => error instanceof CompletedWithoutResultError && error.confirmedRunId === (i < 2 ? "new" : undefined));
  }
  assert.deepEqual(reads, ["new", "new"]);
  assert.equal(replies.length, 0);
});
