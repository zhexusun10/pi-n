import { directSnapshot } from "./fixtures/wire-snapshot.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { isNodeWorking } from "../src/lib/nodeWorking.ts";
import { graphWorkState, isGraphScheduling, runHasActiveExecutions, runHasLiveWork } from "../src/lib/runPhase.ts";
import { permissionSource, runCapabilities, runPermissions } from "../src/lib/runCapabilities.ts";
import { mergeSummaryIndicators } from "../src/services/runIndicators.ts";
import { RunSnapshotStore } from "../src/services/runSnapshotStore.ts";
import { emptySnapshot, type ExecutionMetrics, type NodeState } from "../src/types.ts";
import { executionFixture } from "./fixtures/execution.ts";
import { planningActivity, workerActivity, runFixture } from "./fixtures/run-snapshot.ts";
import { runCapabilitiesFixture } from "./fixtures/run-capabilities.ts";
import { graphControls, manualNodeControl } from "../src/features/workbench/selectors/graphControls.ts";
import { plannerContinuation } from "../src/services/planningRecovery.ts";

const nodeState = (status: NodeState["status"]): NodeState =>
  ({ status, revision: 1, head: null, instruction: "", error: null });
import { isWaitingForBackgroundJobs } from "../src/components/views/workbench/workbenchLabels.ts";

test("Run capabilities govern work indicators, polling, editor actions and recovery even when older hints disagree", () => {
  const runId = "graph";
  const capabilities = runCapabilitiesFixture(runId, 7);
  const state = { ...emptySnapshot, ...runFixture(runId, 7), phase: "running" as const, planType: "graph" as const,
    approved: true, paused: true, canResume: true, canContinuePlanner: true, capabilities };
  assert.equal(graphWorkState(state).active, false);
  assert.equal(isGraphScheduling(state.phase, state), false);
  assert.equal(runHasLiveWork(state.phase, state), false);
  const store = new RunSnapshotStore(state);
  assert.equal(store.status(runId).live, false);
  assert.equal(store.indicators.get()[runId].working, false);
  assert.equal(manualNodeControl(state).allowed, false);
  const blocked = graphControls(state, false);
  assert.equal(blocked.canToggle, false);
  assert.ok(blocked.toggleReason);
  assert.equal(blocked.canApprove, false);
  const planning = { runId, planningId: "attempt", roles: {}, modelDuration: 0, totalPlanningDuration: 0 };
  assert.equal(plannerContinuation({ ...state, planning }), undefined);
  const grant = { allowed: true };
  const changed = { ...state, eventCursor: 9, planningId: planning.planningId, phase: "completed" as const, paused: false, planning, canResume: false, canContinuePlanner: false,
    capabilities: { ...capabilities, version: 9, live: true, scheduling: true, active: true,
      resume: grant, continuePlanner: grant, addManualNode: grant } };
  assert.equal(manualNodeControl(changed).allowed, true);
  assert.equal(graphControls(changed, false).canToggle, true);
  assert.equal(graphControls(changed, true).canToggle, true, "a local Planner indicator cannot revoke Resume");
  assert.equal(graphControls({ ...changed, phase: "awaiting_approval" }, true).footerControlKey, "execution");
  const retry = graphControls({ ...changed, capabilities: { ...changed.capabilities, retryPublication: grant } }, true);
  assert.equal(retry.canRetryPublication, true);
  assert.equal(retry.footerControlKey, "publication:failed");
  assert.equal(plannerContinuation(changed), planning);
  assert.equal(store.commit(changed), true);
  assert.equal(store.commit(state), false);
  assert.equal(store.knownSequence(runId), 9);
  const missing = { ...changed, events: [{ type: "old", sequence: 10, timestamp: 0 }] };
  Reflect.deleteProperty(missing, "capabilities");
  assert.equal(store.commit(missing), false);
  store.seedSummaries([{ runId, phase: "completed", lastSequence: 9, title: "old", repository: "/repo" }], store.capture());
  assert.equal(store.indicators.get()[runId].working, true);
  assert.equal(store.status(runId).live, true);
  store.suspend(runId);
  store.seedSummaries([{ runId, phase: "completed", lastSequence: 9, title: "back", repository: "/repo" }], store.capture());
  assert.equal(store.status(runId).suspended, false);
  assert.ok(store.status(runId).pending, "returning to the index requests a fresh projection");
  assert.equal(runHasLiveWork("paused", changed), false, "synthetic phase cannot inherit another phase's liveness");
});

test("Run capabilities fail closed for a foreign owner, superseded cursor or explicitly revoked view", () => {
  const runId = "draft";
  const planning = { runId, planningId: "attempt" } as NonNullable<typeof emptySnapshot.planning>;
  const unprojected = { ...emptySnapshot, approved: false, ...runFixture(runId, 3, { approvalSequence: 3 }), planType: "graph" as const, phase: "awaiting_approval" as const,
    events: [{ type: "created", sequence: 3, timestamp: 1 }], planning, canContinuePlanner: true, canResume: true };
  const allow = { allowed: true };
  const grants = runCapabilitiesFixture(runId, 3, {
    approve: allow, reject: allow, pause: allow, resume: allow, retryPublication: allow, continuePlanner: allow,
    editPlanner: allow, addManualNode: allow, editGraph: allow,
  });
  Reflect.deleteProperty(unprojected, "capabilities");
  assert.equal(permissionSource(unprojected), "revoked");
  assert.equal(manualNodeControl(unprojected).allowed, false);
  assert.equal(plannerContinuation(unprojected), undefined);
  assert.equal(graphControls(unprojected, false).canApprove, false);
  for (const capabilities of [{ ...grants, runId: "other" }, { ...grants, version: 2 }, undefined]) {
    const state = { ...unprojected };
    Reflect.set(state, "capabilities", capabilities);
    assert.equal(permissionSource(state), "revoked");
    assert.equal(runCapabilities(state), undefined, "no synthetic cursor or activity facts");
    assert.equal(runPermissions(state)?.editPlanner.allowed, false);
    assert.equal(runHasLiveWork("running", { ...state, phase: "running" }), false, "a phase cannot supply missing liveness");
    assert.equal(manualNodeControl(state).allowed, false);
    assert.ok(manualNodeControl(state).reason);
    assert.equal(plannerContinuation(state), undefined);
    const controls = graphControls(state, false);
    assert.equal(controls.canToggle || controls.canApprove || controls.canEditGraph || controls.canReject, false);
    assert.ok(controls.approveReason && controls.rejectReason && controls.editReason && controls.toggleReason);
    const failed = graphControls({ ...state, phase: "publication_failed" }, false);
    assert.equal(failed.canRetryPublication, false);
    assert.ok(failed.retryReason);
  }
});

test("optimistic Run changes stay revoked through spreads and revisits until the durable view returns", () => {
  const runId = "draft";
  const draft = { ...emptySnapshot, planType: "graph" as const, approved: false, runId, phase: "awaiting_approval" as const };
  const original = { ...draft, ...runFixture(runId, 5, { approvalSequence: 3, allow: ["approve"] }),
    events: [{ type: "created", sequence: 3, timestamp: 1 }] };
  assert.equal(graphControls(original, false).footerControlKey, "approval");
  assert.equal(graphControls(original, true).footerControlKey, "none", "do not approve the draft being replaced");
  const store = new RunSnapshotStore(original);
  store.updateView(previous => ({ ...previous, graph: { ...previous.graph } }));
  assert.equal(permissionSource(store.getView()), "revoked");
  store.updateView(previous => ({ ...previous, paused: true }));
  const revoked = store.getView();
  assert.equal(permissionSource(revoked), "revoked");
  for (const next of [{ ...revoked, paused: false }, { ...revoked, title: "spread" }, { ...original }, { ...draft }]) {
    store.updateView(next);
    assert.equal(permissionSource(store.getView()), "revoked");
    assert.equal(graphControls(store.getView(), false).canApprove, false);
  }
  store.updateView(emptySnapshot);
  assert.equal(permissionSource(store.getView()), "revoked");
  store.updateView({ ...draft });
  assert.equal(permissionSource(store.getView()), "revoked");
  assert.equal(store.commit(store.getView()), false);
  store.releaseDraft(runId);
  assert.equal(runPermissions(store.getView())?.approve.allowed, true);
  assert.equal(store.getView().capabilities?.version, 5);
  const other = "unseen";
  store.updateView(previous => ({ ...previous, runId: other }));
  assert.equal(permissionSource(store.getView()), "revoked");
  store.updateView(emptySnapshot);
  store.updateView({ ...draft, runId: other });
  assert.equal(permissionSource(store.getView()), "revoked");
  assert.equal(store.commit({ ...draft, ...runFixture(other, 2) }), true);
  assert.equal(permissionSource(store.getView()), "current");
});

test("optimistic Run changes shed inherited capabilities without altering the durable projection", () => {
  const runId = "source";
  const state = { ...emptySnapshot, planType: "graph" as const, approved: false, ...runFixture(runId, 2), phase: "completed" as const,
    canResume: true, canContinuePlanner: true, nodes: { task: { ...nodeState("paused"), canResume: true } } };
  for (const change of [{ runId: "other" }, { paused: true }, { approved: true }, { planningId: "attempt" },
    { phase: "planning" as const }, { events: [{ type: "paused", sequence: 3, timestamp: 1 }] }]) {
    const store = new RunSnapshotStore(state);
    store.updateView(previous => ({ ...previous, ...change }));
    assert.equal(store.getView().capabilities, undefined);
    assert.equal(permissionSource(store.getView()), "revoked");
    assert.equal(store.getView().canResume, false);
    assert.equal(store.getView().canContinuePlanner, false);
    assert.equal(store.getView().nodes.task.canResume, false);
    assert.equal(store.latest(runId)?.capabilities?.version, 2);
    assert.equal(store.latest(runId)?.nodes.task.canResume, true);
  }
});

test('background waits only change the footer for the matching execution or Planner', () => {
  const activity = [{ kind: 'bash_wait', nodes: ['first', 'second'] }];
  assert.equal(isWaitingForBackgroundJobs(activity, { id: 'second' }), true);
  assert.equal(isWaitingForBackgroundJobs(activity, { id: 'retry' }), false);
  assert.equal(isWaitingForBackgroundJobs(activity, 'planner'), false);
  activity.push({ kind: 'planner_bash_wait', nodes: [] });
  assert.equal(isWaitingForBackgroundJobs(activity, 'planner'), true);
  assert.equal(isWaitingForBackgroundJobs(activity, undefined), false);
});

function planningSnapshot(runId: string, cursor: number) {
  return { ...emptySnapshot, planType: "graph" as const, approved: false, ...runFixture(runId, cursor, planningActivity), phase: "planning" as const, planningId: "plan",
    planning: { runId, planningId: "plan", status: "running", roles: {}, totalPlanningDuration: 0, modelDuration: 0 } };
}

test('background Bash wait does not stop polling, announce completion or hide concurrent work', () => {
  const store = new RunSnapshotStore(emptySnapshot);
  const runId = 'planner';
  const activity = [{ kind: 'planner_bash_wait', nodes: [] }];
  const indicator = () => store.indicators.get()[runId];
  const snapshot = planningSnapshot(runId, 1);
  store.indicators.beginLocalWork('draft', runId);
  store.finishPoll(store.beginPoll(runId)!, { version: '1', snapshot, activity });
  assert.equal(indicator().waitingForBash, true);
  assert.equal(indicator().working, true);
  assert.equal(indicator().completion, undefined);
  const concurrent = { ...snapshot, ...runFixture(runId, 2, { active: true, live: true,
    activity: ["plannerRunning", "executionRunning", "nodeRunning"] }),
    nodes: { task: { ...nodeState("running"), canResume: false } },
    executions: [executionFixture({ status: "running", completedAt: null })] };
  store.finishPoll(store.beginPoll(runId)!, { version: '2', snapshot: concurrent, activity });
  assert.equal(indicator().waitingForBash, false);
  store.finishPoll(store.beginPoll(runId)!, { version: '3', snapshot: planningSnapshot(runId, 3), activity });
  assert.equal(indicator().waitingForBash, true);
  store.finishPoll(store.beginPoll(runId)!, { version: '3', snapshot: null, activity: [] });
  assert.equal(indicator().waitingForBash, false);
  assert.equal(indicator().working, true);
  assert.equal(indicator().completion, undefined);
});

test('a background Bash activity push during a read cannot be acknowledged by a later matching version', () => {
  const store = new RunSnapshotStore(emptySnapshot);
  const runId = 'direct';
  const ticket = store.beginPoll(runId)!;
  store.push(runId, ''); // The wait began after the server read the activity board.
  store.push(runId, 'v1');
  store.finishPoll(ticket, { version: 'v1', snapshot: planningSnapshot(runId, 1), activity: [] });
  assert.ok(store.status(runId).pending, 'activity still needs an authoritative read');
  const next = store.beginPoll(runId)!;
  store.push(runId, 'v2');
  store.finishPoll(next, { version: 'v2', snapshot: planningSnapshot(runId, 2), activity: [{ kind: 'planner_bash_wait', nodes: [] }] });
  assert.equal(store.status(runId).pending, null, 'a subsequent matching read needs no extra retry');
  assert.equal(store.indicators.get()[runId].waitingForBash, true);
});

test('background Bash activity survives snapshot eviction but not a replacement execution', () => {
  const store = new RunSnapshotStore(emptySnapshot);
  const runId = 'direct';
  const snapshot = (id: string, cursor: number) => ({ ...directSnapshot(runId, cursor), ...runFixture(runId, cursor, { ...workerActivity, direct: "none" }),
    phase: 'running' as const, planType: 'serial' as const, nodes: { direct: { ...nodeState("running"), canResume: false } },
    executions: [executionFixture({ id, node: 'direct', status: 'running', completedAt: null })] });
  const activity = [{ kind: 'bash_wait', nodes: ['first'] }];
  const waiting = () => store.indicators.get()[runId].waitingForBash;
  store.finishPoll(store.beginPoll(runId)!, { version: '1', snapshot: snapshot('first', 1), activity: [] });
  for (let i = 0; i < 70; i++) assert.ok(store.commit({ ...emptySnapshot, planType: "graph" as const, approved: false, ...runFixture(`other-${i}`, 1) }));
  assert.equal(store.latest(runId), undefined);
  store.finishPoll(store.beginPoll(runId)!, { version: '1', snapshot: null, activity });
  assert.equal(waiting(), true);
  store.finishPoll(store.beginPoll(runId)!, { version: '1', snapshot: null, activity: [] });
  assert.equal(waiting(), false);
  store.finishPoll(store.beginPoll(runId)!, { version: '2', snapshot: snapshot('second', 2), activity });
  assert.equal(waiting(), false);
  store.finishPoll(store.beginPoll(runId)!, { version: '2', snapshot: null, activity: [{ kind: 'bash_wait', nodes: ['second'] }] });
  assert.equal(waiting(), true);
  store.suspend(runId);
  store.seedSummaries([{ runId, phase: 'planning' as const, title: 'new', repository: '/repo', live: true, plannerRunning: true }], store.capture());
  assert.ok(!waiting(), 'a new Planner must not inherit the previous execution’s wait');
});

test("sidebar and snapshot agree on a Planner revision without a graph phase change", () => {
  for (const phase of ["completed", "paused", "awaiting_approval"] as const) {
    const store = new RunSnapshotStore(emptySnapshot);
    const runId = "revision";
    store.seedSummaries([{ runId, phase, title: "test", repository: "/repo", lastSequence: 5,
      live: true, hasActiveExecutions: false, plannerRunning: true }], store.capture());
    assert.equal(store.indicators.get()[runId].working, true);
    assert.equal(store.status(runId).writer, true);
    assert.ok(store.status(runId).pending);
    assert.ok(store.commit({ ...planningSnapshot(runId, 5), phase }));
    assert.equal(store.indicators.get()[runId].working, true);
    assert.ok(store.commit({ ...emptySnapshot, planType: "graph" as const, approved: false, ...runFixture(runId, 6), phase }));
    assert.equal(store.indicators.get()[runId].working, false);
  }
});

test("quota activity follows actual planner and concurrent worker models through settlement", () => {
  const store = new RunSnapshotStore(emptySnapshot);
  const runId = "quota";
  const config = { model: "openai/gpt", roleModels: { planner: { model: "anthropic/claude" } } };
  const base = { ...emptySnapshot, planType: "graph" as const, approved: false, modelConfig: { ...config, thinkingLevel: "low" as const } };
  const providers = () => store.indicators.get()[runId].usageProviders;
  assert.ok(store.commit({ ...planningSnapshot(runId, 1), modelConfig: base.modelConfig }));
  assert.deepEqual(providers(), ["anthropic"]);
  const running = { ...base, ...runFixture(runId, 2, workerActivity), phase: "running" as const, executions: [
    executionFixture({ status: "running", completedAt: null, node: "a", metrics: { model: "openai-codex/gpt" } as ExecutionMetrics }),
    executionFixture({ status: "running", completedAt: null, node: "b", id: "other" }),
  ], nodes: { b: { ...nodeState("running"), canResume: false, modelConfig: { model: "anthropic/claude" } } } };
  assert.ok(store.commit(running));
  assert.deepEqual(providers(), ["openai-codex", "anthropic"]);
  assert.ok(store.commit({ ...base, ...runFixture(runId, 3), phase: "completed" }));
  assert.deepEqual(providers(), ["openai-codex", "anthropic"]);
});

test("sidebar polling and working share backend liveness, not a phase whitelist", () => {
  const store = new RunSnapshotStore(emptySnapshot);
  store.seedSummaries([
    { runId: "drained", title: "Direct", repository: "/repo", phase: "running", live: false },
    { runId: "scheduled", title: "Compile", repository: "/repo", phase: "followup", live: true },
  ], store.capture());
  assert.equal(store.status("drained").pending, null);
  assert.equal(store.indicators.get().drained.working, false);
  assert.ok(store.status("scheduled").pending);
  assert.equal(store.indicators.get().scheduled.working, true);
});

test("bootstrap indicators preserve unread and local work across a batch of summaries", () => {
  const idle = { phase: "completed", unread: true, durableWorking: false, working: false };
  const previous = { local: idle, untouched: idle };
  const summaries: Parameters<typeof mergeSummaryIndicators>[1] = [
    { runId: "local", phase: "completed" },
    { runId: "merger", phase: "completed", live: true, hasActiveExecutions: true },
    { runId: "unknown" },
  ];
  const local = new Set(["local"]);
  const next = mergeSummaryIndicators(previous, summaries, local);
  assert.deepEqual(next.local, { ...idle, working: true });
  assert.deepEqual(next.merger, { ...idle, durableWorking: true, working: true, unread: false });
  assert.equal(next.untouched, idle);
  assert.equal(previous.local, idle);
  assert.equal(next.unknown, undefined);
  assert.equal(mergeSummaryIndicators(next, summaries, local), next);
});

test("run activity counts result launches and active planning but not queued dirty nodes or awaiting approval", () => {
  const dirty = { nodes: { task: nodeState("dirty") } };
  assert.equal(runHasActiveExecutions(dirty), false);
  assert.equal(runHasLiveWork("paused", dirty), false);
  assert.equal(runHasLiveWork("awaiting_approval", dirty), false);
  assert.equal(runHasLiveWork("launching_result", dirty), false, "no observation, no durable work");
  assert.equal(runHasLiveWork("running", {
    ...directSnapshot("serial"), ...runFixture("serial", 1, { direct: "none" }), phase: "running", planType: "serial",
    nodes: { task: nodeState("completed") },
    executions: [executionFixture()],
  }), false,
    "a settled Serial node retires live work immediately even before Settled updates phase");
  assert.equal(runHasLiveWork("running", {
    ...directSnapshot("serial", 2), ...runFixture("serial", 2, { live: true, direct: "none" }), phase: "running", planType: "serial",
    nodes: { task: nodeState("dirty") },
    executions: [executionFixture()],
  }), true,
    "a dirty Serial node awaiting redispatch stays live");
  const preview = { ...dirty, resultExecution: { status: "running" } };
  assert.equal(runHasActiveExecutions(preview), false, "display rows cannot establish a live writer");
  const launching = { ...emptySnapshot, planType: "graph" as const, approved: false, ...preview, phase: "launching_result" as const,
    ...runFixture("launch", 1, { live: true, activity: ["resultRunning"] }) };
  assert.equal(runHasActiveExecutions(launching), true);
  assert.equal(runHasLiveWork("launching_result", launching), true);
});

test("a Compile preview cannot replace the live graph between scheduling and delivery", () => {
  const graph = { nodes: [{ id: "a", task: "work", isolatedWorkspace: true }], edges: [] };
  const snapshot = { ...emptySnapshot, planType: "graph" as const, approved: true, graph };
  for (const phase of ["running", "followup"] as const) {
    const pending = { ...snapshot, ...runFixture("run", 1, { active: true, live: true, scheduling: true }), phase };
    assert.equal(runHasActiveExecutions(pending), false);
    assert.equal(graphWorkState(pending).active, true);
  }
  assert.equal(graphWorkState({ ...snapshot, phase: "completed" }).active, false);
  assert.equal(graphWorkState({ ...snapshot, phase: "followup", graph: emptySnapshot.graph }).active, false);
});

test("a pane combines local sends with projected work, not graph topology", () => {
  const previous = { status: "completed", completedAt: 1 };
  const dirty = nodeState("dirty");
  assert.equal(isNodeWorking(dirty, previous, true, {}), true);
  assert.equal(isNodeWorking(dirty, previous, true, { delivery: "steered" }), false);
  assert.equal(isNodeWorking(dirty, undefined, false), false);
  assert.equal(isNodeWorking({ ...dirty, pendingWork: "dispatch" }, previous, false), true);
  assert.equal(isNodeWorking({ ...dirty, pendingWork: "initial" }, undefined, false), true);
  assert.equal(isNodeWorking({ ...dirty, pendingWork: "initial" }, previous, false), false);
  const waiting = nodeState("waiting");
  assert.equal(isNodeWorking({ ...waiting, pendingWork: "dispatch" }, undefined, false), true);
  assert.equal(isNodeWorking(waiting, undefined, false), false);
  assert.equal(isNodeWorking(dirty, { status: "running", completedAt: null }, false), true);
});

test("only the workbench projection overrides a committed graph phase", () => {
  const state = { ...emptySnapshot, planType: "graph" as const, ...runFixture("run", 1, { active: true }), approved: true,
    phase: "needs_attention" as const, nodes: { task: nodeState("dirty") } };
  assert.equal(graphControls(state, false).graphPhase, "needs_attention");
  for (const graphOverride of ["running", "merging", "pausing", "paused"] as const) {
    const view = { ...state, workbench: { ...state.workbench, graphOverride } };
    assert.equal(graphControls(view, false).graphPhase, graphOverride);
    assert.equal(graphControls(view, false).canToggle, false);
  }
});

