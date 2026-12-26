import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import type { GitBranchStatus } from "../src/types.ts";
import { connectionApi } from "../src/services/backend/connection.ts";
import { repositoryApi } from "../src/services/backend/repositories.ts";
import { fileApi } from "../src/services/backend/files.ts";
import { cachedLocalChanges, forgetLocalChanges, readLocalChangeCount, readLocalChanges } from "../src/services/localChanges.ts";
import { combineAbortSignals } from "../src/services/requestTimeout.ts";
import { observeWorkspaceBranch } from "../src/services/workspaceBranch.ts";
import { fetchBranchUpstream } from "../src/services/workspaceGit.ts";

const main: GitBranchStatus = {
  branch: "main", upstream: "origin/main", commit: "abc", ahead: 1, behind: 0, defaultBranch: "main",
};
const topic = { ...main, branch: "topic", upstream: "origin/topic", commit: "def" };

for (const trigger of ["open", "preview", "restore"] as const) {
  test(`a hover during the ${trigger} read starts its own local sample before any fetch`, async t => {
    const path = "/repo/" + trigger;
    t.after(() => forgetLocalChanges(path));
    const local = Promise.withResolvers<GitBranchStatus>();
    const remote = t.mock.method(repositoryApi, "syncWorkspaceBranch", async () => ({ ...topic, behind: 2 }));
    let reads = 0;
    const wake = t.mock.fn();
    const session = observeWorkspaceBranch(path, () => {}, {
      read: async () => ++reads === 1 ? local.promise : topic, wake,
    });
    if (trigger !== "open") session.refresh(trigger);
    const first = session.poll();
    session.refresh("preview");
    local.resolve(main);
    assert.equal(await first, 0);
    assert.ok(wake.mock.callCount() > 0);
    assert.equal(cachedLocalChanges(path), undefined);
    assert.equal(remote.mock.callCount(), 0);
    await session.poll();
    await flush();
    assert.equal(reads, 2);
    assert.equal(remote.mock.callCount(), 1);
    assert.deepEqual(remote.mock.calls[0].arguments.slice(0, 4), [path, "topic", "origin/topic", "fetch"]);
    assert.deepEqual(session.snapshot().status, { ...topic, behind: 2 });
  });
}

for (const [change, local, fetches] of [
  ["commit", { ...main, commit: "new" }, 1],
  ["branch", topic, 2],
  ["upstream", { ...main, upstream: "other/main" }, 2],
  ["detached", { ...main, branch: null, upstream: null }, 1],
  ["untracked", { ...main, upstream: null }, 1],
  ["non-Git", null, 1],
] as const) {
  test(`a slow fetch cannot replace a new ${change} observation`, async t => {
    const path = "/repo/" + change;
    t.after(() => forgetLocalChanges(path));
    const first = Promise.withResolvers<GitBranchStatus>();
    let requests = 0, reads = 0;
    const wake = t.mock.fn();
    t.mock.method(repositoryApi, "syncWorkspaceBranch", () =>
      ++requests === 1 ? first.promise : Promise.resolve({ ...local, behind: 2 }));
    const session = observeWorkspaceBranch(path, () => {}, { read: async () => ++reads === 1 ? main : local, wake });
    await session.poll();
    assert.equal(session.snapshot().phase, "fetch");
    session.refresh("preview");
    await session.poll();
    await flush();
    const expected = requests === 2 ? { ...local, behind: 2 } : local;
    assert.equal(requests, fetches);
    assert.deepEqual(session.snapshot().status, expected);
    first.resolve({ ...main, behind: 99 });
    await flush();
    assert.equal(session.snapshot().phase, null);
    assert.deepEqual(session.snapshot().status, expected);
    assert.deepEqual(cachedLocalChanges(path)?.branch, expected);
    if (change === "commit") assert.equal(wake.mock.callCount(), 2, "resample the new HEAD after fetch");
  });
}

for (const retire of ["close", "delete", "backend"] as const) {
  test(`a local lookup ignores late responses after ${retire === "backend" ? "backend replacement" : retire}`, async t => {
    const path = "C:/Workspace/" + retire;
    t.after(() => forgetLocalChanges(path));
    const backend = new AbortController();
    t.mock.method(connectionApi, "untilBackendChange", (signal: AbortSignal) => combineAbortSignals(signal, backend.signal));
    const entered = Promise.withResolvers<GitBranchStatus>();
    const read = t.mock.fn(async () => entered.promise);
    const remote = t.mock.method(repositoryApi, "syncWorkspaceBranch", async () => main);
    const publish = t.mock.fn();
    const session = observeWorkspaceBranch(path, publish, { read, wake: () => {} });
    const poll = session.poll();
    assert.equal(read.mock.callCount(), 1);
    if (retire === "close") session.close();
    else if (retire === "delete") forgetLocalChanges(path.toUpperCase().replaceAll("/", "\\"));
    else backend.abort();
    const first = await poll; // transport deliberately ignores cancellation
    entered.resolve(main);
    await flush();
    if (retire !== "backend") assert.equal(first, null);
    assert.equal(publish.mock.callCount(), 0);
    assert.equal(remote.mock.callCount(), 0);
    assert.equal(cachedLocalChanges(path), undefined);
  });

  test(`an upstream fetch respects checkout ownership after ${retire === "backend" ? "backend replacement" : retire}`, async t => {
    const path = "/repo/" + retire;
    t.after(() => forgetLocalChanges(path));
    let backend = new AbortController();
    t.mock.method(connectionApi, "untilBackendChange", (signal: AbortSignal) => combineAbortSignals(signal, backend.signal));
    const pending = Promise.withResolvers<GitBranchStatus>();
    const fetch = t.mock.method(repositoryApi, "syncWorkspaceBranch", () => pending.promise);
    const old = observeWorkspaceBranch(path, () => {}, { read: async () => main, wake: () => {} });
    await old.poll();
    assert.equal(old.snapshot().phase, "fetch");
    const shared = fetch.mock.calls[0].arguments[4] as AbortSignal;
    if (retire === "close") old.close();
    else if (retire === "delete") forgetLocalChanges(path);
    else { backend.abort(); backend = new AbortController(); }
    assert.equal(shared.aborted, retire !== "close");
    if (retire !== "close") assert.equal(cachedLocalChanges(path), undefined);
    const next = observeWorkspaceBranch(path, () => {}, { read: async () => main, wake: () => {} });
    await next.poll();
    assert.equal(fetch.mock.callCount(), retire === "close" ? 1 : 2);
    pending.resolve({ ...main, behind: 5 });
    await flush();
    assert.deepEqual(old.snapshot().status, main);
    assert.deepEqual(next.snapshot().status, { ...main, behind: 5 });
    assert.deepEqual(cachedLocalChanges(path)?.branch, next.snapshot().status);
  });
}

test("closing a preview leaves a shared fetch available to a newly active checkout", async t => {
  const path = "/repo/handoff";
  t.after(() => forgetLocalChanges(path));
  const pending = Promise.withResolvers<GitBranchStatus>();
  t.mock.method(repositoryApi, "repositoryStatus", async () => ({ repository: path, valid: true, branchStatus: main }));
  const remote = t.mock.method(repositoryApi, "syncWorkspaceBranch", () => pending.promise);
  const preview = observeWorkspaceBranch(path, () => {});
  await preview.poll();
  assert.equal(preview.snapshot().phase, "fetch");
  preview.close();
  const active = observeWorkspaceBranch(path, () => {}, { read: async () => main, wake: () => {} });
  await active.poll();
  pending.resolve({ ...main, behind: 3 });
  await flush();
  assert.equal(remote.mock.callCount(), 1);
  assert.equal(active.snapshot().status?.behind, 3);
  assert.equal(preview.snapshot().status?.behind, 0);
});

test("a pull owns the checkout until settlement and retires an older local poll", async t => {
  const path = "/repo/pull";
  t.after(() => forgetLocalChanges(path));
  const sync = t.mock.method(repositoryApi, "syncWorkspaceBranch", async () => main);
  await fetchBranchUpstream(path, main, "if-stale");
  sync.mock.restore();
  const reads: (boolean | undefined)[] = [];
  const slow = Promise.withResolvers<GitBranchStatus>();
  const pull = Promise.withResolvers<GitBranchStatus>();
  const remote = t.mock.method(repositoryApi, "syncWorkspaceBranch", () => pull.promise);
  const active = observeWorkspaceBranch(path, () => {}, {
    read: async (_path, _signal, refs) => { reads.push(refs); return reads.length === 2 ? slow.promise : main; },
    wake: () => {},
  });
  await active.poll();
  await flush();
  const before = active.poll();
  const result = active.sync("pull");
  assert.equal(active.snapshot().phase, "pull");
  assert.equal(await active.sync("refresh"), null);
  active.refresh("preview");
  await active.poll();
  assert.deepEqual(reads, [true, true, false], "binding only during pull");
  assert.equal(remote.mock.callCount(), 1);
  assert.equal(remote.mock.calls[0].arguments[3], "pull");
  pull.resolve({ ...main, commit: "pulled" });
  assert.equal((await result)?.status?.commit, "pulled");
  slow.resolve(topic);
  await before;
  assert.equal(active.snapshot().status?.commit, "pulled");
  assert.equal(cachedLocalChanges(path)?.branch?.commit, "pulled");
});

test("forgetting a checkout cancels both count and page even if a transport ignores abort", async t => {
  const path = "/repo/forgotten";
  t.after(() => forgetLocalChanges(path));
  const count = Promise.withResolvers<number>();
  const page = Promise.withResolvers<null>();
  t.mock.method(repositoryApi, "localChangeCount", () => count.promise);
  t.mock.method(fileApi, "getLocalFileChanges", () => page.promise);
  const oldCount = assert.rejects(readLocalChangeCount(path, new AbortController().signal), { name: "AbortError" });
  const oldPage = assert.rejects(readLocalChanges(path), { name: "AbortError" });
  forgetLocalChanges(path);
  await Promise.all([oldCount, oldPage]);
  count.resolve(4);
  page.resolve(null);
  await flush();
  assert.equal(cachedLocalChanges(path), undefined);
});
