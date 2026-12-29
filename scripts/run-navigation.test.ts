import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ConversationIndex } from "../src/features/conversation/conversationIndex.ts";
import { useRunReceipts, type RunReceipts } from "../src/features/conversation/useRunReceipts.ts";
import { useRunInterrupt, type RunInterrupt } from "../src/features/conversation/useRunInterrupt.ts";
import { createRunStarts } from "../src/features/conversation/application/runStarts.ts";
import { createForeground } from "../src/features/conversation/application/foreground.ts";
import { createRunPublication } from "../src/features/conversation/application/runPublication.ts";
import { createRunNavigation } from "../src/services/runNavigation.ts";
import { RunSnapshotStore } from "../src/services/runSnapshotStore.ts";
import { startSnapshotPolling } from "../src/services/snapshotPolling.ts";
import { dispatchSnapshotChangedForTest, setRuntimeEventsConnectedForTest } from "../src/services/runtimeEvents.ts";
import { resetApiBaseForTest } from "../src/services/apiBase.ts";
import { applySnapshotDelta } from "../src/services/snapshotDelta.ts";
import { CompletedWithoutResultError, RunNotFoundError } from "../src/services/apiErrors.ts";
import { runQueries } from "../src/services/backend/runs.ts";
import { captureDecision, sameVisit } from "../src/lib/runCapabilities.ts";
import { plannerContinuation } from "../src/services/planningRecovery.ts";
import { directSnapshot, failedReviewSnapshot, wireSnapshot, advanceCursor, wireExecution } from "./fixtures/wire-snapshot.ts";
import { runFixture } from "./fixtures/run-snapshot.ts";
import { defaultConfig, emptySnapshot, type Snapshot, type WireSnapshot } from "../src/types.ts";

const snapshot = (runId: string, repository = "/here", cursor = 1): WireSnapshot => ({ ...wireSnapshot(runId, cursor), config: { ...defaultConfig, repository } });
function output(runId: string, outputBytes: number) {
  const base = snapshot(runId);
  return { ...base, phase: "running" as const, activityFacts: { ...base.activityFacts, executionRunning: true },
    executions: [{ ...wireExecution("task"), status: "running", completedAt: null, outputBytes }] };
}
const project = { id: "other", path: "/other", name: "Other", lastOpened: 0, branch: "", clean: false };

function fixture(initial = snapshot("initial")) {
  const store = new RunSnapshotStore(initial);
  const loading: (string | null)[] = [];
  const reads = new Map<string, { signal: AbortSignal; resolve: (s: Snapshot) => void; reject: (e: Error) => void }>();
  // A response may still resolve after an abort (or from a shared transport).
  const navigation = createRunNavigation(store, (id, signal) => new Promise((resolve, reject) => {
    reads.set(id, { signal, resolve, reject });
  }), id => loading.push(id));
  return { store, reads, navigation, loading };
}

test("returning to the same failed review cannot revive Continue or replace its refusal with a late grant", async () => {
  const eligible = failedReviewSnapshot(), blocked = failedReviewSnapshot(true);
  const foreground = createForeground(() => {}, () => {}, assert.fail);
  const generation = foreground.foregroundGeneration;
  const store = new RunSnapshotStore(eligible);
  const click = captureDecision(store.getView(), generation.current);
  assert.ok(click && plannerContinuation(store.getView()));
  const repository = eligible.config!.repository;
  const navigation = createRunNavigation(store, async id => id === eligible.runId ? blocked : snapshot(id, repository), () => {});
  for (const id of ["other", eligible.runId]) {
    foreground.retire();
    await navigation.open(id, { repository, onSelect: view => assert.equal(view.runId, id), onError: assert.fail });
  }
  assert.equal(store.commit(eligible), false);
  assert.equal(store.getView().runId, eligible.runId);
  assert.equal(sameVisit(click, store.getView(), generation.current), false);
  assert.equal(plannerContinuation(store.getView()), undefined);
  assert.deepEqual(store.getView().turnOutcome, eligible.turnOutcome);
});

test("a versioned navigation skips the duplicate full poll and drafts keep only the durable cursor", async context => {
  const previous = globalThis.document;
  Object.defineProperty(globalThis, "document", { configurable: true, value: Object.assign(new EventTarget(), { hidden: false }) });
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const opened = { ...snapshot("chosen"), phase: "completed" as const };
  const store = new RunSnapshotStore(emptySnapshot);
  store.seedSummaries([{ runId: "chosen", title: "Saved", phase: "completed", lastSequence: 1, repository: "/here" }], store.capture());
  const scheduler = startSnapshotPolling(store);
  const targets = { viewedRunId: "", runIds: ["chosen"], viewedPhase: "", viewedHasActiveExecutions: false,
    heldRunId: "", workingRunIds: [], hiddenNotifications: false };
  scheduler.update({ ...targets });
  const calls: string[] = [], versions: unknown[] = [];
  context.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push(url);
    if (url === "/api/snapshot") {
      assert.equal(body.withVersion, true);
      return Response.json({ result: { snapshot: opened, version: "v1", activity: [] } });
    }
    versions.push([body.version, body.delta]);
    return Response.json({ result: { snapshot: null, version: "v1", activity: [] } });
  });
  const tick = async () => {
    context.mock.timers.tick(5);
    await new Promise(resolve => setImmediate(resolve));
  };
  try {
    const navigation = createRunNavigation(store, runQueries.navigationSnapshot, () => {});
    await navigation.open("chosen", { repository: "/here", onSelect: () => {
      targets.viewedRunId = "chosen";
      targets.viewedPhase = "completed";
      scheduler.update({ ...targets });
    } });
    await tick();
    assert.deepEqual(calls, ["/api/snapshot"]);
    scheduler.update({ ...targets, heldRunId: "chosen" });
    store.updateView(s => ({ ...s, graph: { ...s.graph, nodes: [{ id: "preview", task: "Task" }] } }));
    dispatchSnapshotChangedForTest({ runId: "chosen", version: "v1" });
    await tick();
    assert.equal(versions.length, 0, "the durable cursor suppresses duplicate versioned hints during preview");
    for (let i = 0; i < 3; i++) {
      dispatchSnapshotChangedForTest({ runId: "chosen", version: "" });
      await tick();
    }
    assert.deepEqual(versions, Array(3).fill(["v1", true]));
    assert.equal(store.getView().graph.nodes[0].id, "preview");
    scheduler.update(targets);
    assert.deepEqual(store.getView(), opened);
    assert.equal(store.beginPoll("chosen")?.base?.version, "v1");
  } finally {
    scheduler.stop();
    if (previous) Object.defineProperty(globalThis, "document", { configurable: true, value: previous });
    else Reflect.deleteProperty(globalThis, "document");
  }
});

test("a replacement connection releases a held sidebar reconciliation without trusting its late result", async t => {
  const original = globalThis.document;
  Object.defineProperty(globalThis, "document", { configurable: true, value: Object.assign(new EventTarget(), { hidden: false }) });
  const store = new RunSnapshotStore(snapshot("front"));
  store.seedSummaries([{ runId: "idle", title: "saved", repository: "/here", phase: "completed", lastSequence: 5 }], store.capture());
  const old = Promise.withResolvers<number[]>();
  const signals: AbortSignal[] = [];
  t.mock.method(runQueries, "conversationRevisions", async (ids: string[], signal: AbortSignal) => {
    assert.deepEqual(ids, ["idle"]);
    signals.push(signal);
    return signals.length === 1 ? old.promise : [5];
  });
  const scheduler = startSnapshotPolling(store);
  try {
    scheduler.update({ viewedRunId: "front", runIds: ["idle", "front"], viewedPhase: "draft",
      viewedHasActiveExecutions: false, heldRunId: "", workingRunIds: [], hiddenNotifications: false });
    setRuntimeEventsConnectedForTest(true);
    assert.equal(signals.length, 1);
    resetApiBaseForTest();
    assert.ok(signals[0].aborted);
    setRuntimeEventsConnectedForTest(true, true);
    assert.equal(signals.length, 2);
    old.resolve([6]);
    await old.promise;
    await Promise.resolve();
    assert.equal(store.status("idle").pending, null);
  } finally {
    scheduler.stop();
    setRuntimeEventsConnectedForTest(false);
    if (original) Object.defineProperty(globalThis, "document", { configurable: true, value: original });
    else Reflect.deleteProperty(globalThis, "document");
  }
});

test("a delayed versioned navigation cannot rewind an activity-only poll", () => {
  const store = new RunSnapshotStore(emptySnapshot);
  const runId = "chosen";
  const read = { snapshot: snapshot(runId), version: "v1", activity: [] };
  store.finishPoll(store.beginPoll(runId)!, read);
  const since = store.capture();
  const activity = [{ kind: "workspace_prepare", nodes: ["task"] }];
  store.push(runId, "");
  store.finishPoll(store.beginPoll(runId)!, { version: read.version, snapshot: null, activity });
  assert.equal(store.status(runId).pending, null);
  assert.ok(store.selectRead(read, since, () => true));
  assert.deepEqual(store.getActivity(), activity);
  assert.equal(store.beginPoll(runId)?.base?.version, read.version);
});

test("an overlapping poll and navigation with different cursors at the same sequence need a conditional refresh", () => {
  const store = new RunSnapshotStore(emptySnapshot);
  const runId = "chosen";
  const poll = store.beginPoll(runId)!;
  const since = store.capture();
  // Transcript output changes the version without appending a browser event.
  const read = (version: string, outputBytes: number) => ({ version, activity: [],
    snapshot: { ...output(runId, outputBytes), events: [{ sequence: 1, type: "started", timestamp: 1 }] } });
  store.finishPoll(poll, read("first", 10));
  const opened = read("second", 20);
  store.selectRead(opened, since, () => true);
  assert.equal(store.getView().executions[0].outputBytes, 10, "an overlapping read cannot overwrite a poll");
  const refresh = store.beginPoll(runId)!;
  assert.ok(refresh.pending, "the cached poll cursor does not confirm the navigation response");
  assert.equal(refresh.version, "first");
  store.finishPoll(refresh, opened);
  assert.equal(store.getView().executions[0].outputBytes, 20);
  assert.equal(store.status(runId).pending, null);
});

test("navigation finishing first cannot discard a concurrent output poll without rechecking its cursor", () => {
  const runId = "streaming";
  const store = new RunSnapshotStore(emptySnapshot);
  const read = (version: string, outputBytes: number) => ({ version, activity: [],
    snapshot: output(runId, outputBytes) });
  store.finishPoll(store.beginPoll(runId)!, read("first", 10));
  const since = store.capture();
  // The watchdog read can observe more bytes than the navigation it overlaps.
  // Ordinary transcript chunks need not send a snapshot_changed hint.
  const watchdog = store.beginPoll(runId)!;
  store.selectRead(read("first", 10), since, () => true);
  store.finishPoll(watchdog, read("second", 20));
  const refresh = store.beginPoll(runId)!;
  assert.ok(refresh.pending, "retiring a live read must leave a conditional refresh pending");
  assert.equal(refresh.base?.version, "first");
  store.finishPoll(refresh, read("second", 20));
  assert.equal(store.getView().executions[0].outputBytes, 20);
  assert.equal(store.status(runId).pending, null);
});

test("releasing a draft without a cached projection forces a full read", () => {
  const store = new RunSnapshotStore(emptySnapshot);
  const runId = "evicted";
  store.finishPoll(store.beginPoll(runId)!, { snapshot: snapshot(runId), version: "v1", activity: [] }, runId);
  for (let i = 0; i < 64; i++) store.commit(snapshot(`other-${i}`));
  assert.equal(store.latest(runId), undefined);
  const saved = snapshot(runId);
  store.updateView({ ...saved, graph: { ...saved.graph, nodes: [{ id: "preview", task: "Task" }] } });
  const old = store.beginPoll(runId)!;
  store.releaseDraft(runId);
  store.finishPoll(old, { version: "v1", snapshot: null, activity: [] });
  const next = store.beginPoll(runId)!;
  assert.ok(next.pending);
  assert.equal(next.version, null, "an unchanged response could leave the preview visible forever");
  store.finishPoll(next, { version: "v1", snapshot: saved, activity: [] });
  assert.deepEqual(store.getView(), saved);
});

test("navigation started from an abort handler supersedes the read that triggered it", async () => {
  const { navigation, reads, store, loading } = fixture();
  const first = navigation.open("first", { repository: "/here", onSelect: () => assert.fail() });
  let last: Promise<void> | undefined;
  reads.get("first")!.signal.addEventListener("abort", () => {
    last = navigation.open("last", { repository: "/here", onSelect: () => {} });
  });
  const middle = navigation.open("middle", { repository: "/here", onSelect: () => assert.fail() });
  assert.equal(navigation.pendingId, "last");
  assert.equal(reads.has("middle"), false);
  reads.get("first")!.resolve(snapshot("first"));
  reads.get("last")!.resolve(snapshot("last"));
  await Promise.all([first, middle, last]);
  assert.deepEqual(loading, ["first", "middle", "last", null]);
  assert.equal(store.getView().runId, "last");
});

test("a late notification cannot switch workspaces or unlock a newer sidebar navigation", async () => {
  const { navigation, reads, loading, store } = fixture();
  const old = navigation.open("notification", { repository: "/here", findProject: () => project, onSelect: () => assert.fail("stale notification") });
  const next = navigation.open("chosen", { repository: "/here", onSelect: () => {} });
  assert.equal(reads.get("notification")!.signal.aborted, true);
  reads.get("notification")!.resolve(snapshot("notification", project.path));
  await old;
  assert.equal(store.getView().runId, "initial");
  assert.deepEqual(loading, ["notification", "chosen"]);
  reads.get("chosen")!.resolve(snapshot("chosen"));
  await next;
  assert.equal(store.getView().runId, "chosen");
  assert.equal(loading.at(-1), null);
});

test("only notification navigation may adopt a validated foreign workspace, using the accepted snapshot", async () => {
  const { navigation, reads, store } = fixture();
  const foreign = snapshot("foreign", project.path);
  const localOpen = navigation.open(foreign.runId, { repository: "/here", onSelect: () => assert.fail("wrong workspace") });
  reads.get("foreign")!.resolve(foreign);
  await localOpen;
  assert.equal(store.getView().runId, "initial");
  let selected: string[] = [];
  const open = navigation.open(foreign.runId, { repository: "/here", findProject: path => path === project.path ? project : undefined,
    onSelect: (s, switched, p) => { assert.ok(switched); selected = [s.phase, p!.path]; } });
  store.commit({ ...foreign, phase: "completed" }); // a newer background commit at the same event sequence
  reads.get("foreign")!.resolve(foreign);
  await open;
  assert.deepEqual(selected, ["completed", "/other"]);
  assert.equal(store.getView().runId, "foreign");
});

test("an evicted newer projection triggers a single fresh navigation read", async () => {
  for (const catchesUp of [true, false]) {
    const { navigation, reads, store, loading } = fixture();
    const stale = snapshot("chosen");
    const fresh: Snapshot = { ...stale, ...advanceCursor("chosen", 2), events: [{ type: "status", sequence: 1, timestamp: 1 }] };
    let error: string | undefined;
    const open = navigation.open("chosen", { repository: "/here", onSelect: () => {}, onError: message => { error = message; } });
    const first = reads.get("chosen")!;
    store.commit(fresh);
    for (let i = 0; i < 64; i++) store.commit(snapshot(`other-${i}`));
    assert.equal(store.latest("chosen"), undefined);

    first.resolve(stale);
    await Promise.resolve();
    const retry = reads.get("chosen")!;
    assert.notEqual(retry, first);
    assert.equal(retry.signal, first.signal);
    assert.deepEqual(loading, ["chosen"]);
    retry.resolve(catchesUp ? fresh : stale);
    await open;
    assert.equal(reads.get("chosen"), retry, "a stale backend does not cause a third read");
    assert.deepEqual(loading, ["chosen", null]);
    assert.equal(store.getView().runId, catchesUp ? "chosen" : "initial");
    if (catchesUp) assert.equal(error, undefined);
    else assert.ok(error, "the retained view must not hide the failed selection");
  }
});

test("retiring the foreground settles busy state before a new workspace can start work", async () => {
  const { navigation, reads, loading } = fixture();
  const busy: boolean[] = [], errors: string[] = [];
  const foreground = createForeground(navigation.cancel, value => busy.push(value), error => errors.push(error));
  const read = navigation.open("previous", { repository: "/here", onSelect: () => assert.fail() });
  const old = Promise.withResolvers<void>(), next = Promise.withResolvers<void>();
  const oldWork = foreground.run(() => old.promise);
  const generation = foreground.foregroundGeneration.current;
  let replacement: Promise<boolean> | undefined;
  reads.get("previous")!.signal.addEventListener("abort", () => {
    replacement = foreground.run(() => next.promise);
  });

  // Automatic workspace discovery retires a pending read and operations
  // together. Its synchronous abort handlers already see the new lifetime.
  foreground.retire();
  assert.notEqual(foreground.foregroundGeneration.current, generation);
  assert.deepEqual(busy, [true, false, true]);
  assert.deepEqual(loading, ["previous", null]);
  reads.get("previous")!.resolve(snapshot("previous"));
  old.reject(new Error("obsolete failure"));
  await read;
  assert.equal(await oldWork, false);
  assert.deepEqual(errors, ["", ""]);
  assert.deepEqual(busy, [true, false, true]);
  next.resolve();
  assert.equal(await replacement, true);
  assert.deepEqual(busy, [true, false, true, false]);
});

test("only the last current operation clears busy and read cancellation does not detach work", async () => {
  const { navigation } = fixture();
  const busy: boolean[] = [];
  const foreground = createForeground(navigation.cancel, value => busy.push(value), () => {});
  const a = Promise.withResolvers<void>(), b = Promise.withResolvers<void>();
  const first = foreground.run(() => a.promise);
  const second = foreground.run(() => b.promise);
  navigation.cancel();
  a.resolve();
  assert.equal(await first, true);
  assert.deepEqual(busy, [true]);
  b.resolve();
  assert.equal(await second, true);
  assert.deepEqual(busy, [true, false]);
  const ordinary = foreground.run(async () => true);
  const accepted = foreground.run(async () => true, { acceptWhenDetached: true });
  foreground.retire();
  assert.equal(await ordinary, false);
  assert.equal(await accepted, true);
  assert.deepEqual(busy, [true, false, true, false]);
});

test("Run receipts separate acceptance, publication and view ownership", () => {
  const { navigation, store } = fixture();
  const foreground = createForeground(navigation.cancel, () => {}, () => {});
  const indexed: string[] = [];
  let preview = true;
  const publish = createRunPublication({
    snapshots: store, repository: "/here", recordRunToWorkspace: id => indexed.push(id),
  }, foreground.foregroundGeneration, () => preview, navigation);
  const generation = foreground.foregroundGeneration.current;
  const owner = { runId: "initial", generation };
  const graph = { nodes: [{ id: "preview", task: "preview" }], edges: [] };
  store.updateView({ ...snapshot("initial"), graph });
  const fresh = { ...snapshot("initial", "/here", 2), events: [{ sequence: 2, timestamp: 1, type: "status" }] };
  const receipt = publish(fresh, owner, { mode: "composer" });
  assert.ok(receipt.published);
  assert.deepEqual(receipt.current()?.graph, graph, "a composer write preserves a Planner preview");
  const stale = publish(snapshot("initial"), owner, { mode: "composer" });
  assert.equal(stale.published, false);
  assert.equal(stale.current()?.events.at(-1)?.sequence, 2);
  assert.deepEqual(stale.current()?.graph, graph);
  assert.throws(() => publish(snapshot("other"), owner));
  assert.equal(store.latest("other"), undefined);

  preview = false;
  assert.equal(receipt.current()?.capabilities, undefined, "holding a graph never lends it the receipt's authority");
  assert.equal(store.commit(receipt.current()!), false);
  assert.ok(publish(fresh, owner, { mode: "metadata", since: store.capture() }).published);
  assert.deepEqual(store.getView().graph, fresh.graph);
  assert.equal(publish(snapshot("foreign", "/other"), owner, { mode: "create" }).current(), undefined);
  foreground.retire();
  assert.equal(receipt.current(), undefined, "a previously accepted receipt cannot retain UI ownership");
  assert.equal(publish(snapshot("old"), { runId: "old", generation }).current(), undefined);
  assert.equal(store.latest("old")?.runId, "old", "detached work still publishes to its own Run");
  store.remove("gone");
  assert.equal(publish(snapshot("gone"), {
    runId: "gone", generation: foreground.foregroundGeneration.current,
  }).current(), undefined);
  assert.deepEqual(indexed, ["initial", "foreign", "old"]);
  assert.equal(store.getView().runId, "initial");
});

test("hidden-only deltas advance the same gate as full reads and receipts, not a sidebar or preview", () => {
  const id = "hidden";
  const store = new RunSnapshotStore(emptySnapshot);
  const first = snapshot(id, "/here", 7);
  const opening = store.beginPoll(id)!;
  store.seedSummaries([{ runId: id, repository: "/here", title: "summary", lastSequence: 9, phase: "completed" }], store.capture());
  assert.equal(store.latest(id), undefined);
  assert.ok(store.current(opening), "a read-only summary cannot retire the first projection");
  assert.ok(store.selectRead({ snapshot: first, version: "z", activity: [] }, store.capture(), () => true));
  const ticket = store.beginPoll(id)!;
  const delta = { baseVersion: "z", version: "a", afterSequence: 0, set: advanceCursor(id, 10), removed: [], events: [] };
  const next = applySnapshotDelta(ticket.base!.snapshot, "z", "a", delta);
  store.finishPoll(ticket, { version: "a", activity: [], delta, snapshot: next });
  const accepted = store.latest(id)!;
  assert.equal(accepted.events, first.events);
  assert.equal(store.knownSequence(id), 10);
  const since = store.capture();
  assert.equal(store.commit(first, { since }), false);
  assert.equal(store.commit({ ...next, phase: "running" }, { since }), false);
  assert.equal(store.commit({ ...next, capabilities: { ...next.capabilities, version: 11 } }), false);
  store.updateView(view => ({ ...view, paused: true }));
  const preview = store.getView();
  assert.equal(preview.eventCursor, undefined);
  assert.equal(store.commit(preview), false);
  assert.equal(store.selectRead(preview, since, () => true), null);
  assert.equal(store.getView(), preview);
  assert.equal(store.latest(id), accepted);
  assert.equal(store.beginPoll(id)?.base?.version, "a");
  store.releaseDraft(id);
  assert.deepEqual(store.getView(), accepted);
});

test("detached Planner results without a dispatch fence are hints, not authority", () => {
  const { store } = fixture();
  const id = "initial";
  const before = store.getView();
  const ticket = store.beginPoll(id)!;
  assert.equal(store.commit(snapshot(id, "/here", 5), { view: "background" }), false);
  assert.equal(store.current(ticket), true);
  assert.equal(store.latest(id), before);
  assert.ok(store.status(id).pending);
  store.finishPoll(ticket, { snapshot: snapshot(id, "/here", 2), version: "read", activity: [] });
  assert.ok(store.status(id).pending);
  assert.equal(store.latest(id)?.eventCursor, 2);
  const since = store.capture();
  store.remove(id);
  assert.equal(store.commit(snapshot(id, "/here", 6), { view: "background", since }), false);
  assert.equal(store.latest(id), undefined);
});

test("an unchanged response for another opaque version cannot acknowledge a newer activity hint", () => {
  const id = "stream";
  const store = new RunSnapshotStore(emptySnapshot);
  store.finishPoll(store.beginPoll(id)!, { snapshot: output(id, 20), version: "new", activity: [] });
  store.push(id, "");
  const pending = store.beginPoll(id)!;
  store.finishPoll(pending, { snapshot: null, version: "other", activity: [{ kind: "bash_wait", nodes: ["task"] }] });
  assert.equal(store.status(id).pending, pending.pending);
  assert.equal(store.status(id).version, "new");
  assert.equal(store.status(id).activity.length, 0);
  assert.equal(store.latest(id)?.executions[0].outputBytes, 20);
});

test("late Stop recovery distinguishes a newer Run from an older cache and an evicted revision", () => {
  const store = new RunSnapshotStore(snapshot("other"));
  const run = "interrupted";
  const since = store.capture();
  const receipt = snapshot(run, "/here", 3);
  store.commit(snapshot(run, "/here", 2));
  assert.equal(store.commit(receipt, { since, view: "background" }), false);
  assert.equal(store.receiptOwner(receipt, since), receipt, "an older concurrent read cannot drop a confirmed draft");
  const revised = snapshot(run, "/here", 4);
  assert.ok(store.commit(revised));
  assert.equal(store.receiptOwner(receipt, since)?.eventCursor, 4);
  for (let i = 0; i < 64; i++) store.commit(snapshot(`background-${i}`));
  assert.equal(store.latest(run), undefined);
  assert.equal(store.receiptOwner(receipt, since), undefined, "eviction cannot restore the old authority");
  store.suspend(run);
  assert.equal(store.receiptOwner(revised, since), undefined);
  store.remove(run);
  assert.equal(store.receiptOwner(revised, since), undefined);
});

test("a retired connection cannot navigate, acknowledge a push or publish even a higher receipt", async () => {
  const { store, reads, navigation } = fixture();
  const id = "initial";
  const generation = { current: 1 };
  const publish = createRunPublication({ snapshots: store, repository: "/here", recordRunToWorkspace: () => assert.fail() },
    generation, () => false, navigation);
  store.finishPoll(store.beginPoll(id)!, { snapshot: snapshot(id), version: "reused", activity: [] });
  const since = store.capture();
  const ticket = store.beginPoll(id)!;
  const open = navigation.open("elsewhere", { repository: "/here", onSelect: () => assert.fail(), onError: () => assert.fail() });
  resetApiBaseForTest();
  reads.get("elsewhere")!.resolve(snapshot("elsewhere"));
  await open;
  assert.equal(store.getView().runId, id);
  assert.equal(store.latest("elsewhere"), undefined);
  store.push(id, "reused");
  store.finishPoll(ticket, { snapshot: snapshot(id, "/here", 8), version: "late", activity: [] });
  assert.equal(store.receiptOwner(snapshot(id, "/here", 9), since), undefined);
  const receipt = publish(snapshot(id, "/here", 9), { runId: id, generation: 1 }, { since });
  assert.equal(receipt.status, "accepted");
  assert.equal(receipt.published, false);
  assert.equal(receipt.current(), undefined);
  assert.equal(store.latest(id)?.eventCursor, 1);
  const fresh = store.beginPoll(id, store.status(id).retryAt)!;
  assert.equal(fresh.version, null, "the identical port/version does not identify a delta base");
  assert.ok(fresh.pending);
  store.finishPoll(fresh, { snapshot: snapshot(id, "/here", 2), version: "reused", activity: [] });
  assert.equal(store.getView().eventCursor, 2);
});

test("a new backend can project Direct recovery at the last running cursor", () => {
  const runId = "interrupted";
  const base = directSnapshot(runId, 5);
  const writer = wireExecution("writer", "task");
  const live: WireSnapshot = {
    ...base, nodes: { task: { ...base.nodes.task, status: "running", pendingWork: undefined } },
    executions: [{ ...writer, status: "running", completedAt: null }],
    activityFacts: { ...base.activityFacts, executionRunning: true, nodeRunning: true },
    workbench: { ...base.workbench, directStop: { executionId: writer.id } },
  };
  const recovery: WireSnapshot = {
    ...base, ...runFixture(runId, 5, { direct: "resume", canResume: true, allow: ["resume"] }),
    phase: "paused", paused: true, executions: [{ ...writer, status: "failed" }],
    nodes: { task: { ...base.nodes.task, status: "failed", pendingWork: undefined, canResume: true } },
  };
  const read = { snapshot: recovery, version: "recovered", activity: [] };
  for (const path of ["poll", "navigate", "contended"]) {
    const store = new RunSnapshotStore(emptySnapshot);
    assert.ok(store.selectRead({ ...read, snapshot: live, version: "old" }, store.capture(), () => true));
    const old = store.capture();
    resetApiBaseForTest();
    const since = store.capture();
    assert.equal(store.commit(directSnapshot(runId, 4), { since }), false);
    assert.equal(store.commit({ ...recovery, originalGoal: "unrelated" }, { since }), false);
    if (path === "navigate") {
      assert.ok(store.selectRead(read, since, () => true));
    } else {
      // A busy owner can return the unversioned journal before its first live poll.
      if (path === "contended") assert.ok(store.selectRead(live, since, () => true));
      const ticket = store.beginPoll(runId)!;
      assert.equal(ticket.base, undefined);
      store.finishPoll(ticket, read);
    }
    assert.equal(store.getView().phase, "paused", path);
    assert.equal(store.getView().workbench?.directRecovery?.action, "resume");
    assert.equal(store.getView().workbench?.directStop, undefined);
    assert.equal(store.status(runId).version, read.version);
    assert.equal(store.status(runId).failedPolls, 0);
    assert.equal(store.commit(live, { since: old }), false);
    assert.equal(store.commit(live), false, "the new projection is now the ordering base");
  }
});

test("Direct Stop before admission reads back a confirmed Stop without repeating it", async () => {
  const starts = createRunStarts();
  const opening = starts.beginRun("serial");
  assert.ok(opening.provisionalId);
  const preview: Snapshot = { ...emptySnapshot, planType: "serial", runId: opening.provisionalId };
  const store = new RunSnapshotStore(preview);
  const admitted = directSnapshot("admitted");
  const paused: WireSnapshot = {
    ...admitted, ...runFixture(admitted.runId, 3, { direct: "resume", canResume: true, allow: ["resume"] }),
    phase: "paused", paused: true,
    nodes: { task: { ...admitted.nodes.task, pendingWork: undefined, canResume: true } },
  };
  const calls: unknown[] = [];
  let stop!: RunInterrupt;
  function Harness() {
    stop = useRunInterrupt(preview, { starts, routeType: "serial" }, store, {
      control: async (action, fields) => {
        calls.push([action, fields]);
        throw new CompletedWithoutResultError();
      },
      snapshotForRun: async (id, signal) => {
        calls.push(["read", id]);
        assert.equal(signal, store.connection);
        return paused;
      },
    }, { foregroundGeneration: { current: 0 }, setError: error => assert.fail(String(error)) });
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  const stopping = stop();
  assert.deepEqual(calls, []);
  opening.confirm(admitted.runId);
  store.commit(admitted, { view: "select" });
  opening.finish();
  await stopping;
  assert.deepEqual(calls, [
    ["stop", { runId: admitted.runId, directStartIndex: 0, directStartSequence: 0 }],
    ["read", admitted.runId],
  ]);
  assert.equal(store.getView().phase, "paused");
});

test("Direct Stop keeps the clicked slot across a rename and Started", async () => {
  const initial = directSnapshot("direct", 5);
  const store = new RunSnapshotStore(initial);
  const foreground = createForeground(() => {}, () => {}, error => assert.fail(String(error)));
  const sent: unknown[] = [];
  let stop!: RunInterrupt;
  function Harness() {
    stop = useRunInterrupt(initial, { starts: createRunStarts(), routeType: "serial" }, store,
      { control: async (action, fields) => { sent.push([action, fields]); return store.getView(); },
        snapshotForRun: async () => assert.fail("Stop already returned its projection") },
      { ...foreground, setError: error => assert.fail(String(error)) });
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  const writer = { ...wireExecution("writer", "task"), status: "running", completedAt: null };
  const live = directSnapshot(initial.runId, 7);
  assert.ok(store.commit({
    ...live, title: "renamed", executions: [writer],
    nodes: { task: { ...live.nodes.task, status: "running", pendingWork: undefined } },
    activityFacts: { ...live.activityFacts, executionRunning: true, nodeRunning: true },
    workbench: { ...live.workbench, directStop: { executionId: writer.id } },
  }));
  await stop();
  assert.deepEqual(sent, [["stop", { runId: initial.runId, directStartIndex: 0, directStartSequence: 5 }]]);
  foreground.retire();
  await stop();
  assert.equal(sent.length, 1);
});

test("Compile Stop survives unrelated progress but never follows a replacement writer", async () => {
  const live = (cursor: number, id: string): WireSnapshot => ({
    ...snapshot("compile", "/here", cursor), phase: "running", approved: true,
    ...runFixture("compile", cursor, { live: true, active: true, activity: ["executionRunning", "nodeRunning"] }),
    graph: { nodes: [{ id: "worker", task: "work" }], edges: [] },
    nodes: { worker: { status: "running", revision: 1, head: null, instruction: "", error: null, canResume: false } },
    executions: [{ ...wireExecution(id, "worker"), status: "running", completedAt: null }],
  });
  const initial = live(5, "first");
  const store = new RunSnapshotStore(initial);
  const foreground = createForeground(() => {}, () => {}, assert.fail);
  const sent: unknown[] = [];
  let stop!: RunInterrupt;
  function Harness() {
    stop = useRunInterrupt(initial, { starts: createRunStarts(), routeType: "graph" }, store,
      { control: async (action, fields) => { sent.push([action, fields]); return store.getView(); },
        snapshotForRun: async () => assert.fail("Stop already returned its projection") },
      { ...foreground, setError: error => assert.fail(String(error)) });
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  assert.ok(store.commit({ ...live(6, "first"), title: "renamed" }));
  await stop("worker", "first", "node");
  assert.ok(store.commit(live(7, "second")));
  await stop("worker", "first", "node");
  assert.deepEqual(sent, [["stop", { runId: "compile", node: "worker", executionId: "first" }]]);
});

test("a Direct intervention can resume once when polling observes its receipt first", async () => {
  const runId = "direct";
  const { store, navigation } = fixture(directSnapshot(runId));
  const index = new ConversationIndex(store);
  index.recordRunToWorkspace = () => {};
  const foreground = createForeground(navigation.cancel, () => {}, () => {});
  const owner = { runId, generation: foreground.foregroundGeneration.current };
  const sent: unknown[] = [];
  let actions!: RunReceipts;
  function Harness() {
    actions = useRunReceipts({ snapshots: store, index, config: { ...defaultConfig, repository: "/direct" } },
      { ...foreground, runNavigation: navigation, error: "", setError: message => assert.fail(String(message)) },
      { control: async (action, fields) => { sent.push([action, fields]); return directSnapshot(runId, 3); } }, () => false);
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  const accepted: WireSnapshot = {
    ...directSnapshot(runId, 2), ...runFixture(runId, 2, { direct: "resume", canResume: true, allow: ["resume"] }),
    phase: "paused", paused: true,
    nodes: { task: { status: "dirty", revision: 2, head: null, instruction: "next", error: null, canResume: true } },
  };
  store.finishPoll(store.beginPoll(runId)!, { snapshot: structuredClone(accepted), version: "poll", activity: [] });
  assert.equal(actions.publishRunReceipt(accepted, owner).published, false);
  const target = { runId, recoverySequence: 1 };
  await actions.resumeAcceptedConversation(accepted, owner.generation, target, true);
  await actions.resumeAcceptedConversation(accepted, owner.generation, target, true);
  assert.deepEqual(sent, [["resume_after_intervention", target]]);
});

test("a same-cursor Direct host check can revoke an intervention's automatic resume", async () => {
  const runId = "direct";
  const { store, navigation } = fixture(directSnapshot(runId));
  const index = new ConversationIndex(store);
  index.recordRunToWorkspace = () => {};
  const foreground = createForeground(navigation.cancel, () => {}, () => {});
  const owner = { runId, generation: foreground.foregroundGeneration.current };
  const sent: string[] = [];
  let actions!: RunReceipts;
  function Harness() {
    actions = useRunReceipts({ snapshots: store, index, config: { ...defaultConfig, repository: "/direct" } },
      { ...foreground, runNavigation: navigation, error: "", setError: message => assert.fail(String(message)) },
      { control: async action => { sent.push(action); return directSnapshot(runId, 3); } }, () => false);
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  const paused = (direct: "resume" | "wait"): WireSnapshot => ({
    ...directSnapshot(runId, 2), ...runFixture(runId, 2, { direct, canResume: true, allow: ["resume"] }),
    phase: "paused", paused: true,
    nodes: { task: { status: "waiting", revision: 1, head: null, instruction: "", error: null, canResume: true } },
  });
  const accepted = paused("resume");
  assert.ok(actions.publishRunReceipt(accepted, owner).published);
  assert.ok(store.commit(paused("wait"), { view: "background", since: store.capture() }));
  assert.equal(store.getView().workbench?.directRecovery?.action, "resume");
  assert.equal(store.latest(runId)?.workbench?.directRecovery?.action, "wait");
  await actions.resumeAcceptedConversation(accepted, owner.generation, { runId, recoverySequence: 1 }, true);
  assert.deepEqual(sent, []);
});

test("only an applied intervention in the same visit may resume once, never a stale or missing receipt", async () => {
  const { navigation, store } = fixture();
  const foreground = createForeground(navigation.cancel, () => {}, () => {});
  const index = new ConversationIndex(store);
  index.recordRunToWorkspace = () => {};
  const sent: unknown[] = [];
  const errors: unknown[] = [];
  const result = Promise.withResolvers<Snapshot>();
  let actions!: RunReceipts;
  function Harness() {
    actions = useRunReceipts({ snapshots: store, index, config: { ...defaultConfig, repository: "/here" } },
      { ...foreground, runNavigation: navigation, error: "", setError: message => errors.push(message) },
      { control: async (action, fields) => { sent.push([action, fields]); return result.promise; } }, () => false);
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  const owner = { runId: "initial", generation: foreground.foregroundGeneration.current };
  const pause = (cursor: number) => {
    const view = snapshot(owner.runId, "/here", cursor);
    return { ...view, phase: "paused" as const, paused: true, capabilities: { ...view.capabilities, resume: { allowed: true } } };
  };
  const resume = (receipt: Snapshot) => actions.resumeAcceptedConversation(receipt, owner.generation,
    { runId: owner.runId, recoverySequence: 1 }, true);
  const first = pause(2);
  assert.ok(actions.publishRunReceipt(first, owner).published);
  const latest = pause(3);
  store.finishPoll(store.beginPoll(owner.runId)!, { snapshot: latest, activity: [], version: "new" });
  await resume(first);
  const late = pause(2);
  const superseded = actions.publishRunReceipt(late, owner);
  assert.equal(superseded.published, false);
  assert.equal(superseded.current()?.eventCursor, 3);
  await resume(late);
  await resume(latest);
  assert.deepEqual(sent, []);
  // A background receipt can invalidate a still-visible click. It cannot
  // turn that old editor into the owner of a newer pause.
  const visible = pause(4);
  assert.ok(actions.publishRunReceipt(visible, owner).published);
  assert.ok(store.commit(pause(5), { view: "background", since: store.capture() }));
  assert.equal(store.getView().eventCursor, 4);
  const obsolete = resume(visible);
  assert.deepEqual(sent, []);
  await obsolete;
  const beforeReconnect = pause(6);
  assert.ok(actions.publishRunReceipt(beforeReconnect, owner).published);
  resetApiBaseForTest();
  assert.ok(store.commit(pause(6)));
  const retired = resume(beforeReconnect);
  assert.deepEqual(sent, []);
  await retired;

  renderToStaticMarkup(createElement(Harness));
  const accepted = pause(7);
  // The same accepted Compile intervention can arrive by poll before HTTP.
  store.finishPoll(store.beginPoll(owner.runId)!, { snapshot: structuredClone(accepted), activity: [], version: "first" });
  assert.equal(actions.publishRunReceipt(accepted, owner).published, false);
  const pending = resume(accepted);
  await resume(accepted);
  assert.deepEqual(sent, [["resume_after_intervention", { runId: owner.runId, recoverySequence: 1 }]]);
  foreground.retire();
  store.commit(pause(8));
  result.reject(new Error("obsolete failure"));
  await pending;
  assert.deepEqual(errors, []);
  assert.equal(store.latest(owner.runId)?.eventCursor, 8);
});

test("synchronous observers cannot resurrect deleted shards or overwrite a nested poll cursor", () => {
  const id = "observed";
  const store = new RunSnapshotStore(emptySnapshot);
  let commits = 0;
  store.onCommit(() => {
    if (++commits === 1) {
      store.finishPoll(store.beginPoll(id)!, { snapshot: snapshot(id, "/here", 2), version: "nested", activity: [] });
    } else if (commits === 3) store.remove(id);
  });
  store.finishPoll(store.beginPoll(id)!, { snapshot: snapshot(id), version: "old", activity: [] });
  assert.equal(store.status(id).version, "nested");
  assert.equal(store.latest(id)?.eventCursor, 2);
  assert.equal(store.status(id).failedPolls, 0);
  store.finishPoll(store.beginPoll(id)!, { snapshot: snapshot(id, "/here", 3), version: "gone", activity: [] });
  assert.equal(store.latest(id), undefined);
  assert.equal(store.indicators.get()[id], undefined);
  assert.equal(store.beginPoll(id), null);
});

test("a stale workspace lookup cannot move a newer Run card", async () => {
  const { navigation, reads, store } = fixture();
  let selected = "";
  const open = navigation.open("chosen", { repository: "/here", onSelect: view => { selected = view.runId; },
    onForeignOwner: () => assert.fail(), onError: () => assert.fail() });
  const own = snapshot("chosen", "/here", 3);
  store.commit(own);
  const first = reads.get("chosen")!;
  first.resolve(snapshot("chosen", "/other"));
  await Promise.resolve();
  assert.notEqual(reads.get("chosen"), first);
  reads.get("chosen")!.resolve(own);
  await open;
  assert.equal(selected, "chosen");
  assert.equal(store.getView().config?.repository, "/here");
});

test("retired polls and a late not-found cannot remove a newer selection", async () => {
  const { store, reads, navigation } = fixture();
  const open = navigation.open("initial", { repository: "/here", onSelect: () => assert.fail(), onMissing: store.remove });
  const old = store.beginPoll("initial")!;
  store.cancelPoll(old);
  const current = store.beginPoll("initial")!;
  store.finishPoll(current, { snapshot: { ...output("initial", 30), ...advanceCursor("initial", 2) }, version: "winner", activity: [] });
  store.finishPoll(old, { snapshot: snapshot("initial", "/here", 99), version: "late", activity: [] });
  reads.get("initial")!.reject(new RunNotFoundError("initial"));
  await open;
  assert.equal(store.isDeleted("initial"), false);
  assert.equal(store.status("initial").version, "winner");
  assert.equal(store.latest("initial")?.executions[0].outputBytes, 30);
});

test("reopening a Run protects the new editor, draft and poll from the previous visit's receipt", () => {
  const { navigation, store } = fixture();
  const foreground = createForeground(navigation.cancel, () => {}, () => {});
  const publish = createRunPublication({ snapshots: store, repository: "/here", recordRunToWorkspace: () => assert.fail() },
    foreground.foregroundGeneration, () => false, navigation);
  const owner = { runId: "initial", generation: foreground.foregroundGeneration.current };
  const since = store.capture();
  foreground.retire();
  store.commit(snapshot("other"), { view: "select" });
  foreground.retire();
  store.selectRead({ snapshot: snapshot("initial", "/here", 2), version: "new", activity: [] }, store.capture(), () => true);
  store.updateView(view => ({ ...view, graph: { nodes: [{ id: "draft", task: "unsaved" }], edges: [] } }));
  const draft = store.getView();
  const poll = store.beginPoll("initial")!;
  const late = publish(snapshot("initial", "/here", 3), owner, { since, mode: "composer" });
  assert.equal(late.status, "accepted");
  assert.equal(late.published, false);
  assert.equal(late.current(), undefined);
  assert.equal(store.getView(), draft);
  assert.equal(store.current(poll), true);
  assert.equal(store.latest("initial")?.eventCursor, 2);
});

test("leaving the view retires an obsolete not-found error without pruning the card", async () => {
  const { navigation, reads, store } = fixture();
  const open = navigation.open("old", { repository: "/here", onSelect: () => assert.fail(), onMissing: store.remove });
  createForeground(navigation.cancel, () => {}, () => {}).retire();
  reads.get("old")!.reject(new RunNotFoundError("old"));
  await open;
  assert.equal(navigation.pendingId, null);
  assert.equal(store.isDeleted("old"), false);
  assert.equal(store.getView().runId, "initial");
});

test("navigation refetches a newer snapshot evicted while its first read was pending", async () => {
  const store = new RunSnapshotStore(snapshot("initial"));
  const stale = { ...snapshot("target"), events: [{ sequence: 1, timestamp: 1, type: "status" }] };
  const fresh = { ...stale, ...advanceCursor("target", 2), phase: "completed" as const, title: "Latest result", events: [{ sequence: 2, timestamp: 2, type: "status" }] };
  let reads = 0;
  const navigation = createRunNavigation(store, async () => {
    if (++reads > 1) return fresh;
    store.commit(fresh);
    for (let i = 0; i < 64; i++) store.commit(snapshot(`background-${i}`));
    assert.equal(store.latest("target"), undefined, "the newer response has left the bounded cache");
    return stale;
  }, () => {});
  let selected: Snapshot | undefined;
  await navigation.open("target", { repository: "/here", onSelect: s => { selected = s; } });
  assert.equal(reads, 2);
  assert.equal(selected?.title, "Latest result");
  assert.equal(store.getView().runId, "target");
});

for (const outcome of ["cancel", "missing", "foreign", "stale"] as const) {
  test(`a navigation refetch handles ${outcome} without selecting an obsolete response`, async () => {
    const store = new RunSnapshotStore(snapshot("initial"));
    const stale = snapshot("target");
    const fresh = { ...stale, ...advanceCursor("target", 2), events: [{ sequence: 2, timestamp: 2, type: "status" }] };
    const started = Promise.withResolvers<void>(), gate = Promise.withResolvers<Snapshot>();
    let reads = 0, errors = 0, missing = 0;
    const navigation = createRunNavigation(store, async id => {
      if (id === "chosen") return snapshot(id);
      if (++reads === 1) {
        store.commit(fresh);
        for (let i = 0; i < 64; i++) store.commit(snapshot(`other-${i}`));
        return stale;
      }
      started.resolve();
      if (outcome === "cancel") return gate.promise;
      if (outcome === "missing") throw new RunNotFoundError(id);
      return outcome === "foreign" ? snapshot(id, "/other") : stale;
    }, () => {});
    const open = navigation.open("target", { repository: "/here", onSelect: () => assert.fail("obsolete selection"),
      onError: () => { errors++; }, onMissing: id => { missing++; store.remove(id); } });
    await started.promise;
    if (outcome === "cancel") {
      await navigation.open("chosen", { repository: "/here", onSelect: () => {} });
      gate.resolve(fresh);
    }
    await open;
    assert.equal(reads, 2, "refetches are bounded");
    assert.equal(navigation.pendingId, null);
    assert.equal(store.getView().runId, outcome === "cancel" ? "chosen" : "initial");
    assert.equal(missing, outcome === "missing" ? 1 : 0);
    assert.equal(errors, outcome === "foreign" || outcome === "stale" ? 1 : 0);
  });
}
