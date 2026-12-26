import assert from "node:assert/strict";
import test from "node:test";
import { createForeground } from "../src/features/conversation/application/foreground.ts";
import { createRunPublication } from "../src/features/conversation/application/runPublication.ts";
import { createRunNavigation } from "../src/services/runNavigation.ts";
import { RunSnapshotStore } from "../src/services/runSnapshotStore.ts";
import { startSnapshotPolling } from "../src/services/snapshotPolling.ts";
import { dispatchSnapshotChangedForTest } from "../src/services/runtimeEvents.ts";
import { RunNotFoundError } from "../src/services/apiErrors.ts";
import { runQueries } from "../src/services/backend/runs.ts";
import { defaultConfig, emptySnapshot, type Snapshot } from "../src/types.ts";

const snapshot = (runId: string, repository = "/here"): Snapshot => ({ ...emptySnapshot, runId, config: { ...defaultConfig, repository } });
const project = { id: "other", path: "/other", name: "Other", lastOpened: 0, branch: "", clean: false };

function fixture() {
  const store = new RunSnapshotStore(snapshot("initial"));
  const loading: (string | null)[] = [];
  const reads = new Map<string, { signal: AbortSignal; resolve: (s: Snapshot) => void; reject: (e: Error) => void }>();
  // A response may still resolve after an abort (or from a shared transport).
  const navigation = createRunNavigation(store, (id, signal) => new Promise((resolve, reject) => {
    reads.set(id, { signal, resolve, reject });
  }), id => loading.push(id));
  return { store, reads, navigation, loading };
}

test("a versioned navigation skips the duplicate full poll and drafts keep only the durable cursor", async context => {
  const previous = globalThis.document;
  Object.defineProperty(globalThis, "document", { configurable: true, value: Object.assign(new EventTarget(), { hidden: false }) });
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const opened = { ...snapshot("chosen"), phase: "completed" };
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
  const state = { ...snapshot(runId), phase: "running" as const, events: [{ sequence: 1, type: "started", timestamp: 1 }] };
  const poll = store.beginPoll(runId)!;
  const since = store.capture();
  // Transcript output changes the version without appending a browser event.
  const read = (version: string, outputBytes: number) => ({ version, activity: [],
    snapshot: { ...state, executions: [{ id: "task", status: "running", outputBytes } as Snapshot["executions"][number]] } });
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
    snapshot: { ...snapshot(runId), phase: "running" as const,
      executions: [{ id: "task", status: "running", outputBytes } as Snapshot["executions"][number]] } });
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
    const fresh: Snapshot = { ...stale, events: [{ type: "status", sequence: 1, timestamp: 1 }] };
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
  const fresh = { ...snapshot("initial"), events: [{ sequence: 2, timestamp: 1, type: "status" }] };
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
  assert.ok(publish(fresh, owner, { mode: "metadata" }).published);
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
  const fresh = { ...stale, phase: "completed" as const, title: "Latest result", events: [{ sequence: 2, timestamp: 2, type: "status" }] };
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
    const fresh = { ...stale, events: [{ sequence: 2, timestamp: 2, type: "status" }] };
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
