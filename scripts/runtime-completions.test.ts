import assert from "node:assert/strict";
import test from "node:test";
import { resetApiBaseForTest } from "../src/services/apiBase.ts";
import { wireSnapshot } from "./fixtures/wire-snapshot.ts";
import { CompletedWithoutResultError, RunNotFoundError } from "../src/services/apiErrors.ts";
import { attachmentApi } from "../src/services/backend/attachments.ts";
import { workspaceCatalog } from "../src/services/backend/catalog.ts";
import { conversationApi } from "../src/services/backend/conversation.ts";
import { graphApi } from "../src/services/backend/graph.ts";
import { historyApi } from "../src/services/backend/history.ts";
import { plannerApi } from "../src/services/backend/planner.ts";
import { repositoryApi } from "../src/services/backend/repositories.ts";
import { emptyFileChangeSummary } from "../src/services/fileChanges.ts";
import { cachedLocalChanges, readLocalChangeCount, readLocalChanges } from "../src/services/localChanges.ts";
import { retentionApi } from "../src/services/backend/retention.ts";
import { runQueries } from "../src/services/backend/runs.ts";
import { settingsApi } from "../src/services/backend/settings.ts";
import { transcriptApi } from "../src/services/backend/transcripts.ts";
import { executionTranscriptCache } from "../src/services/transcriptCache.ts";
import { hasCurrentPlanningRun } from "../src/services/planningRecovery.ts";
import { emptySnapshot, defaultConfig, type Snapshot } from "../src/types.ts";

const response = (result: unknown) => new Response(JSON.stringify({ result }), {
  headers: { "Content-Type": "application/json", "X-Pi-N-Instance": "11111111-1111-4111-8111-111111111111" },
});

// Each test gets its own connected, empty browser. In particular, stream
// framing tests must not depend on a previous case having done a read.
test.beforeEach(async () => {
  resetApiBaseForTest();
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async input => {
      assert.equal(String(input), "/api/snapshot");
      return response(wireSnapshot(""));
    };
    await runQueries.snapshot();
  } finally { globalThis.fetch = original; }
});

test("repository status only validates the requested binding, with or without branch data", async t => {
  let result: unknown;
  t.mock.method(globalThis, "fetch", async () => response(result));
  for (const includeBranch of [false, true]) {
    const read = () => repositoryApi.repositoryStatus("/requested", undefined, includeBranch);
    for (result of [null, { repository: "/other", valid: true }, { repository: "/requested", valid: "true" }]) {
      await assert.rejects(read(), /Unexpected repository status/);
    }
    result = { repository: "/requested", valid: false, missing: true };
    assert.deepEqual(await read(), result);
  }
});

test("workspace counts ignore missing status fields without a second checkout scan", async t => {
  const repository = "/checkout";
  const read = () => readLocalChangeCount(repository, new AbortController().signal);
  let status: Record<string, unknown> = { repository, valid: true };
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    assert.ok(String(input).endsWith("/repository_status"));
    return response(status);
  });
  assert.equal(await read(), null);
  status.localChangeCount = 0;
  assert.equal(await read(), 0);
  status.localChangeCount = null;
  assert.equal(await read(), null);
  status = { repository: "/other", valid: true };
  assert.equal(await read(), null);
});

test("refreshing local changes supersedes a slow read without losing the new page to its late result", async t => {
  const repository = "/refresh";
  const slow = Promise.withResolvers<Response>();
  const page = (branch: string) => response({ repository, branch, totalFiles: 0, staged: emptyFileChangeSummary, unstaged: emptyFileChangeSummary });
  let reads = 0;
  t.mock.method(globalThis, "fetch", async () => ++reads === 1 ? slow.promise : page("current"));
  const first = readLocalChanges(repository);
  const refreshed = readLocalChanges(repository, undefined, "refresh");
  try {
    assert.notEqual(first, refreshed);
    assert.equal(readLocalChanges(repository), refreshed, "hover still shares the new request");
    assert.equal(readLocalChanges(repository, undefined, "poll"), refreshed, "polls do not duplicate a refresh");
    assert.equal((await refreshed)?.branch, "current");
  } finally {
    slow.resolve(page("stale"));
    await first;
  }
  assert.equal((await readLocalChanges(repository))?.branch, "current");
  assert.equal(reads, 2);
});

test("local change reads share only one checkout and cannot repopulate a removed workspace", async t => {
  const repository = "/review";
  const pending = Promise.withResolvers<Response>();
  let reads = 0;
  const page = (branch: string) => response({ repository, branch, totalFiles: 0, staged: emptyFileChangeSummary, unstaged: emptyFileChangeSummary });
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    if (String(input).endsWith("/delete_workspace")) return response([]);
    return ++reads === 1 ? pending.promise : page("fresh");
  });
  const first = readLocalChanges(repository);
  assert.equal(readLocalChanges(repository), first);
  const cancelled = assert.rejects(first, { name: "AbortError" });
  await retentionApi.deleteWorkspace(repository);
  await cancelled;
  assert.equal(cachedLocalChanges(repository), undefined);
  assert.equal((await readLocalChanges(repository))?.branch, "fresh");
  pending.resolve(page("old"));
  assert.equal(cachedLocalChanges(repository)?.page?.branch, "fresh");
  assert.equal(cachedLocalChanges("/different"), undefined);
  assert.equal((await readLocalChanges(repository))?.branch, "fresh");
  assert.equal(reads, 2);
});

test("Run load failures stop at the authoritative endpoint and validate response ownership", async () => {
  const original = globalThis.fetch;
  const calls: string[] = [];
  try {
    for (const error of ["Unsupported Pi^n database format", "Run not found", "Cannot load Run"]) {
      calls.length = 0;
      globalThis.fetch = async url => {
        calls.push(String(url));
        return new Response(JSON.stringify({ error }), { status: 400 });
      };
      await assert.rejects(historyApi.loadRun("requested"));
      assert.deepEqual(calls, ["/api/load_run"], "a failed load cannot be bypassed by snapshot/history");
    }
    globalThis.fetch = async () => response({ ...wireSnapshot("other") });
    await assert.rejects(historyApi.loadRun("requested"), error => error instanceof CompletedWithoutResultError &&
      error.cause instanceof Error && /不匹配|match/i.test(error.cause.message));
  } finally { globalThis.fetch = original; }
});

test("deleting a workspace retires a pending catalog read without blocking the replacement", async t => {
  const first = Promise.withResolvers<Response>();
  let reads = 0;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    if (String(input).endsWith("/delete_workspace")) return response([]);
    return ++reads === 1 ? first.promise : response({ files: ["new.ts"] });
  });
  const repo = "/test/catalog-recreate";
  const old = workspaceCatalog.listFiles(repo);
  await retentionApi.deleteWorkspace(repo);
  assert.deepEqual(await workspaceCatalog.listFiles(repo), ["new.ts"]);
  first.resolve(response({ files: ["old.ts"] }));
  assert.deepEqual(await old, ["old.ts"]);
  assert.deepEqual(await workspaceCatalog.listFiles(repo), ["new.ts"]);
  assert.equal(reads, 2);
});

test("an empty skill refresh removes cached skills rather than resurrecting them", async () => {
  const original = globalThis.fetch;
  let calls = 0;
  const repository = "/test/removed-skills";
  try {
    globalThis.fetch = async () => response({ skills: ++calls === 1 ? [{ name: "removed", description: "", path: "/old", scope: "workspace" }] : [] });
    assert.equal((await workspaceCatalog.listSkills(repository, true)).length, 1);
    assert.deepEqual(await workspaceCatalog.listSkills(repository, true), []);
    assert.deepEqual(await workspaceCatalog.listSkills(repository), []);
    assert.equal(calls, 2, "the authoritative empty result is cached");
  } finally { globalThis.fetch = original; }
});

for (const type of ["files", "skills"] as const) {
  test(`an older ${type} request cannot overwrite a newer refresh in the shared cache`, async () => {
    const original = globalThis.fetch;
    let release!: (value: Response) => void;
    let requests = 0;
    const repository = `/test/ordered-${type}`;
    const old = type === "files" ? ["old.ts"] : [{ name: "old", description: "", path: "/old", scope: "workspace" }];
    const current = type === "files" ? ["new.ts"] : [{ name: "new", description: "", path: "/new", scope: "workspace" }];
    const load = type === "files" ? workspaceCatalog.listFiles : workspaceCatalog.listSkills;
    try {
      globalThis.fetch = async () => ++requests === 1
        ? new Promise<Response>(resolve => { release = resolve; })
        : response({ [type]: current });
      const pending = load(repository, true);
      assert.deepEqual(await load(repository, true), current);
      release(response({ [type]: old }));
      await pending;
      assert.deepEqual(await load(repository), current);
      assert.equal(requests, 2);
    } finally { globalThis.fetch = original; }
  });
}

for (const operation of ["upload", "delete"] as const) {
  test(`external attachment ${operation} leaves repository file-list cache untouched`, async () => {
    const originalFetch = globalThis.fetch;
    const originalReader = globalThis.FileReader;
    const repository = `/test/attachment-${operation}-file-list`;
    const path = "/data/attachment-inputs/00000000-0000-4000-8000-000000000009/input.txt";
    let reads = 0;
    try {
      globalThis.FileReader = class {
        result = "data:text/plain;base64,Zml4dHVyZQ==";
        onload: (() => void) | null = null;
        readAsDataURL() { queueMicrotask(() => this.onload?.()); }
      } as unknown as typeof FileReader;
      globalThis.fetch = async url => String(url).endsWith("list_files")
        ? (++reads, response({ files: ["src/index.ts"] }))
        : response({ name: "input.txt", path, success: true });
      assert.deepEqual(await workspaceCatalog.listFiles(repository, true), ["src/index.ts"]);
      if (operation === "upload") await attachmentApi.writeWorkspaceFile(new File(["fixture"], "input.txt"), repository);
      else await attachmentApi.deleteWorkspaceFile(path, repository);
      assert.deepEqual(await workspaceCatalog.listFiles(repository), ["src/index.ts"]);
      assert.equal(reads, 1, "external attachments do not mutate repository files or invalidate list_files cache");
    } finally {
      globalThis.fetch = originalFetch;
      globalThis.FileReader = originalReader;
    }
  });
}

for (const type of ["files", "skills"] as const) {
  test(`failed ${type} reads remain retryable without caching an empty result or erasing a valid cache`, async () => {
    const original = globalThis.fetch;
    const repository = `/test/retry-${type}`;
    const load = type === "files" ? workspaceCatalog.listFiles : workspaceCatalog.listSkills;
    const current = type === "files" ? ["recovered.ts"] : [{ name: "recovered", description: "Available again", path: "/skill", scope: "workspace" }];
    let fail = true, calls = 0;
    try {
      globalThis.fetch = async () => {
        calls++;
        return fail ? new Response(JSON.stringify({ error: "Temporary outage" }), { status: 503 }) : response({ [type]: current });
      };
      await assert.rejects(load(repository), /Temporary outage/);
      fail = false;
      assert.deepEqual(await load(repository), current);
      fail = true;
      await assert.rejects(load(repository, true), /Temporary outage/);
      assert.deepEqual(await load(repository), current, "a failed refresh does not replace the previous authoritative cache");
      assert.equal(calls, 3);
    } finally { globalThis.fetch = original; }
  });
}

test("attachment requests preserve Run targeting and reject missing, legacy or traversing response paths", async () => {
  const originalFetch = globalThis.fetch;
  const originalReader = globalThis.FileReader;
  const runId = "11111111-1111-4111-8111-111111111111";
  const id = "00000000-0000-4000-8000-000000000004";
  const path = `/data/attachment-inputs/${runId}/${id}/中文说明.txt`;
  const windowsPath = `C:/Users/dev/.pi-n/attachment-inputs/${id}/中文说明.txt`;
  const file = new File(["fixture"], "中文说明.txt", { type: "text/plain" });
  let result: unknown = { name: file.name, path };
  let sent: Record<string, unknown> | undefined;
  const commands: string[] = [];
  try {
    globalThis.FileReader = class {
      result = "data:text/plain;base64,Zml4dHVyZQ==";
      onload: (() => void) | null = null;
      readAsDataURL() { queueMicrotask(() => this.onload?.()); }
    } as unknown as typeof FileReader;
    globalThis.fetch = async (url, init) => {
      commands.push(String(url));
      sent = JSON.parse(String(init?.body));
      return response(result);
    };
    assert.deepEqual(await attachmentApi.writeWorkspaceFile(file, "/repo", {
      runId, node: "merge:worker", attachmentId: id,
    }), result);
    assert.equal(sent?.runId, runId);
    assert.equal(sent?.node, "merge:worker");
    assert.equal(sent?.attachmentId, id);
    assert.equal(commands.at(-1), "/api/write_workspace_attachment");
    const owner = { runId, mergerId: "merger-attempt" };
    assert.deepEqual(await attachmentApi.writeWorkspaceFile(file, "/repo", owner), result);
    assert.equal(sent?.mergerId, owner.mergerId);
    assert.equal(Object.hasOwn(sent!, "node"), false);
    result = { success: true, name: file.name };
    await attachmentApi.deleteWorkspaceFile(path, "/repo", owner);
    assert.equal(sent?.mergerId, owner.mergerId);
    assert.equal(Object.hasOwn(sent!, "node"), false);
    result = { name: file.name, path: windowsPath };
    assert.deepEqual(await attachmentApi.writeWorkspaceFile(file, "/repo", { runId: "", node: "" }), result);
    assert.equal(Object.hasOwn(sent!, "runId"), false, "a failed/empty conversation uploads without a Run ID");
    assert.equal(Object.hasOwn(sent!, "node"), false);
    for (const invalid of [
      undefined,
      file.name,
      `pi-n-attachments/${id}/中文说明.txt`,
      `/data/attachment-inputs/${id}/../../original.txt`,
      `/data/other/${id}/中文说明.txt`,
    ]) {
      result = { name: file.name, path: invalid };
      await assert.rejects(attachmentApi.writeWorkspaceFile(file, "/repo"));
    }
    globalThis.fetch = async () => new Response(JSON.stringify({ error: "Cannot delete attachment" }), { status: 400 });
    await assert.rejects(attachmentApi.deleteWorkspaceFile(path, "/repo"), /Cannot delete attachment/);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.FileReader = originalReader;
  }
});

test("unsupported safe attachment APIs never fall back to legacy mutating commands", async () => {
  const originalFetch = globalThis.fetch;
  const originalReader = globalThis.FileReader;
  const calls: string[] = [];
  let projectFile = "uncommitted original";
  try {
    globalThis.FileReader = class {
      result = "data:text/plain;base64,Zml4dHVyZQ==";
      onload: (() => void) | null = null;
      readAsDataURL() { queueMicrotask(() => this.onload?.()); }
    } as unknown as typeof FileReader;
    globalThis.fetch = async url => {
      calls.push(String(url));
      if (String(url).endsWith("write_workspace_file")) {
        projectFile = "overwritten by legacy API";
        return response({ name: "original.txt", path: "original.txt" });
      }
      if (String(url).endsWith("delete_workspace_file")) {
        projectFile = "";
        return response({ success: true });
      }
      return new Response(JSON.stringify({ error: "Unknown command" }), { status: 400 });
    };
    await assert.rejects(attachmentApi.writeWorkspaceFile(new File(["fixture"], "original.txt"), "/repo"));
    await assert.rejects(attachmentApi.deleteWorkspaceFile("original.txt", "/repo"));
    assert.deepEqual(calls, ["/api/write_workspace_attachment", "/api/delete_workspace_attachment"]);
    assert.equal(projectFile, "uncommitted original");
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.FileReader = originalReader;
  }
});

test("aborted requests retain their cancellation error instead of reporting a backend outage", async () => {
  const original = globalThis.fetch;
  const controller = new AbortController();
  const cancellation = new DOMException("Cancelled", "AbortError");
  controller.abort(cancellation);
  try {
    globalThis.fetch = async () => { throw cancellation; };
    await assert.rejects(runQueries.snapshot(controller.signal), error => error === cancellation);
  } finally { globalThis.fetch = original; }
});

test("targeted snapshot reads reject a different conversation even inside the same workspace", async () => {
  const original = globalThis.fetch;
  const controller = new AbortController();
  let result: unknown = { ...wireSnapshot("requested"), config: defaultConfig };
  try {
    globalThis.fetch = async (_url, init) => {
      assert.equal(JSON.parse(String(init?.body)).runId, "requested");
      assert.ok(init?.signal, "navigation cancellation is passed through");
      return response(result);
    };
    assert.equal((await runQueries.snapshotForRun("requested", controller.signal)).runId, "requested");
    for (const runId of ["other", "", undefined]) {
      result = { ...wireSnapshot(runId ?? "requested"), runId, config: defaultConfig };
      await assert.rejects(runQueries.snapshotForRun("requested", controller.signal));
    }
    result = null;
    await assert.rejects(runQueries.snapshotForRun("requested", controller.signal), error => error instanceof Error && !(error instanceof TypeError));
  } finally { globalThis.fetch = original; }
});

test("transcript queries reject pages from another Run, execution, Planner attempt or role including hydration", async () => {
  const original = globalThis.fetch;
  const range = [[0, 12]] as const;
  const page = { content: "not our data", startOffset: 0, nextOffset: 12, totalBytes: 12, complete: true };
  const execution = { ...page, runId: "r", executionId: "e", status: "completed" };
  const planner = { ...page, planningId: "p", role: "planner", running: false };
  try {
    for (const override of [{ runId: "other" }, { executionId: "another" }, { executionId: undefined }]) {
      globalThis.fetch = async () => response({ ...execution, ...override });
      await assert.rejects(transcriptApi.getExecutionOutput("r", "e", { kind: "forward", offset: 0 }), /不匹配|match/i);
      await assert.rejects(transcriptApi.getExecutionOutput("r", "e", { kind: "hydrate", ranges: range }), /不匹配|match/i);
    }
    for (const override of [{ planningId: "other" }, { role: "worker" }, { planningId: undefined }]) {
      globalThis.fetch = async () => response({ ...planner, ...override });
      await assert.rejects(transcriptApi.getPlanningOutput("p", { kind: "tail" }), /不匹配|match/i);
      await assert.rejects(transcriptApi.getPlanningOutput("p", { kind: "hydrate", ranges: range }), /不匹配|match/i);
    }
    globalThis.fetch = async () => response(planner);
    await assert.rejects(transcriptApi.getPlanningOutput("p", { kind: "hydrate", ranges: range }), /不匹配|match/i);
    globalThis.fetch = async () => response(execution);
    await assert.rejects(transcriptApi.getExecutionOutput("r", "e", { kind: "hydrate", ranges: range }), /不匹配|match/i);
    await assert.rejects(transcriptApi.getExecutionOutput("r", "e", { kind: "full", endOffset: 10 }), /不匹配|match/i);
  } finally { globalThis.fetch = original; }
});

test("large summary hydration respects both request limits for execution and Planner logs", async t => {
  const ranges: [number, number][] = Array.from({ length: 65 }, (_, i) => [i * 10, i * 10 + 5]);
  for (let i = 1; i <= 3; i++) ranges.push([i * 4_000_000, (i + 1) * 4_000_000]);
  const requests: [number, number][][] = [];
  t.mock.method(globalThis, "fetch", async (_url: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    const batch: [number, number][] = body.ranges;
    requests.push(batch);
    assert.ok(batch.length <= 64, "server rejects more than 64 ranges");
    assert.ok(batch.reduce((bytes, [start, end]) => bytes + end - start, 0) <= 8 * 1024 * 1024);
    return response({ ...body, projection: "hydrated", startOffset: batch[0][0],
      nextOffset: batch.at(-1)![1], totalBytes: 16_000_000, complete: true,
      content: batch.map(range => JSON.stringify(range) + "\n").join("") });
  });
  for (const read of [
    () => transcriptApi.getExecutionOutput("run", "exec", { kind: "hydrate", ranges }),
    () => transcriptApi.getPlanningOutput("plan", { kind: "hydrate", ranges }),
  ]) {
    requests.length = 0;
    const page = await read();
    assert.deepEqual(requests.flat(), ranges);
    assert.deepEqual(page.content.trim().split("\n").map(line => JSON.parse(line)), ranges);
    assert.equal(page.startOffset, 0);
    assert.equal(page.nextOffset, 16_000_000);
  }
});

test("hydration validates each batch and stops before another read after cancellation", async t => {
  const ranges: [number, number][] = Array.from({ length: 130 }, (_, i) => [i * 2, i * 2 + 1]);
  let calls = 0;
  let cancel: AbortController | undefined;
  t.mock.method(globalThis, "fetch", async (_url: RequestInfo | URL, init?: RequestInit) => {
    calls++;
    const body = JSON.parse(String(init?.body));
    cancel?.abort();
    return response({ ...body, runId: calls === 2 ? "foreign" : "run", projection: "hydrated",
      content: "{}", startOffset: body.ranges[0][0], nextOffset: body.ranges.at(-1)[1],
      totalBytes: 260, complete: true });
  });
  const read = () => transcriptApi.getExecutionOutput("run", "exec", { kind: "hydrate", ranges }, cancel?.signal);
  await assert.rejects(read(), /不匹配|match/i);
  assert.equal(calls, 2);
  calls = 0;
  cancel = new AbortController();
  await assert.rejects(read(), { name: "AbortError" });
  assert.equal(calls, 1);
});

test("transcript queries keep tail, forward, full and hydration wire ranges distinct", async () => {
  const original = globalThis.fetch;
  const requests: unknown[] = [];
  try {
    globalThis.fetch = async (_url, init) => {
      const { compact, detail, ...body } = JSON.parse(String(init?.body));
      requests.push(body);
      return response({ ...body, projection: body.ranges ? "hydrated" : body.projection,
        content: "", startOffset: 0, nextOffset: 0, totalBytes: 0, complete: true });
    };
    await transcriptApi.getExecutionOutput("r", "e", { kind: "tail", before: 120, endOffset: 250, limit: 100, projection: "cards" });
    await transcriptApi.getExecutionOutput("r", "e", { kind: "full", endOffset: 250 });
    await transcriptApi.getExecutionOutput("r", "e", { kind: "hydrate", ranges: [[0, 10]], endOffset: 250 });
    await transcriptApi.getPlanningOutput("p", { kind: "forward", offset: 12, limit: 200 });
    await transcriptApi.getPlanningOutput("p", { kind: "tail", before: 0, projection: "summary" });
    await transcriptApi.getPlanningOutput("p", { kind: "hydrate", ranges: [[0, 10]] });
    const execution = { runId: "r", executionId: "e", endOffset: 250 };
    const planner = { planningId: "p", role: "planner" };
    assert.deepEqual(requests, [
      { ...execution, tail: true, before: 120, offset: 0, full: false, limit: 100, projection: "cards" },
      { ...execution, full: true, offset: 0 },
      { ...execution, ranges: [[0, 10]] },
      { ...planner, offset: 12, limit: 200 },
      { ...planner, tail: true, before: 0, offset: 0, projection: "summary" },
      { ...planner, ranges: [[0, 10]] },
    ]);
  } finally { globalThis.fetch = original; }
});

test("only explicit missing-Run responses make deletion idempotent and invalidate that Run's transcript", async () => {
  const original = globalThis.fetch;
  const key = "missing-run:execution", otherKey = "retained-run:execution";
  const cached = { text: "retained transcript", offset: 19, complete: true };
  let status = 404, error = "Run not found";
  let code: string | undefined = "RUN_NOT_FOUND";
  try {
    globalThis.fetch = async () => Response.json({ error,
      errorInfo: code ? { code, status, message: error, retryable: false } : undefined }, { status });
    await assert.rejects(runQueries.snapshotForRun("missing-run"), failure =>
      failure instanceof RunNotFoundError && failure.runId === "missing-run");
    executionTranscriptCache.set(key, cached);
    executionTranscriptCache.set(otherKey, cached);
    await retentionApi.deleteRun("missing-run");
    assert.equal(executionTranscriptCache.has(key), false);
    assert.equal(executionTranscriptCache.has(otherKey), true);

    executionTranscriptCache.set(key, cached);
    for (const failure of [
      { status: 404, error: "Run not found" },
      { status: 503, error: "Run not found", code: "RUN_NOT_FOUND" },
      { status: 400, error: "Cannot delete a running execution" },
      { status: 503, error: "Offline" },
      { status: 404, error: "Not found" },
    ]) {
      ({ status, error, code } = failure);
      await assert.rejects(retentionApi.deleteRun("missing-run"), failure => !(failure instanceof RunNotFoundError));
      assert.equal(executionTranscriptCache.has(key), true, "failed deletion must retain the transcript");
    }
    globalThis.fetch = async () => { throw new Error("Run not found"); };
    await assert.rejects(retentionApi.deleteRun("missing-run"), failure => !(failure instanceof RunNotFoundError));
    assert.equal(executionTranscriptCache.has(key), true, "a transport failure is not proof of deletion");
  } finally {
    globalThis.fetch = original;
    executionTranscriptCache.delete(key);
    executionTranscriptCache.delete(otherKey);
  }
});

test("Plan rootNodes pass through snapshot and compile APIs without translation", async () => {
  const original = globalThis.fetch;
  const plan = Object.freeze({
    executionBatches: [["root"]], rootNodes: ["root"], terminals: ["leaf"], warnings: [],
  });
  const expectedPlan = { executionBatches: [["root"]], rootNodes: ["root"], terminals: ["leaf"], warnings: [] };
  const wire = Object.freeze({ ...wireSnapshot("current-plan"), plan });
  try {
    globalThis.fetch = async url => {
      const command = String(url).split("/").at(-1);
      const value = command === "compile_graph" ? plan
        : command === "bootstrap" ? { config: defaultConfig, snapshot: wire, runs: [], conversations: [], dataPath: "/mock" }
        : command === "snapshot_if_changed" ? { version: "old", activity: [], snapshot: wire } : wire;
      const result = response(null);
      result.json = async () => ({ result: value });
      return result;
    };
    assert.deepEqual((await runQueries.snapshot()).plan, expectedPlan);
    assert.deepEqual((await settingsApi.bootstrap()).snapshot.plan, expectedPlan);
    assert.deepEqual((await runQueries.snapshotIfChanged(null)).snapshot?.plan, expectedPlan);
    assert.deepEqual(await graphApi.compileGraph(emptySnapshot.graph), expectedPlan);
    assert.deepEqual(plan.rootNodes, ["root"]);
    assert.equal(Object.hasOwn(plan, "roots"), false);
  } finally { globalThis.fetch = original; }
});

test("current completion statuses and literal user content pass through snapshot APIs unchanged", async () => {
  const original = globalThis.fetch;
  const statuses = ["completed", "waiting", "running", "paused", "blocked", "failed", "dirty"];
  const wire = { ...wireSnapshot("legacy-label"), phase: "publication_failed", planningId: "planning",
    activityFacts: { ...wireSnapshot("legacy-label").activityFacts, nodeRunning: true },
    originalGoal: "Keep done in user content", graph: { nodes: statuses.map(name => ({ id: name, task: name })), edges: [] },
    nodes: Object.fromEntries(statuses.map(status => [status, { status, canResume: false, revision: 1, head: "retained", instruction: "done is literal user text", error: null }])),
    extra: { evidence: "untouched" } };
  const expected = structuredClone(wire);
  try {
    globalThis.fetch = async url => {
      const command = String(url).split("/").at(-1);
      return response(command === "bootstrap" || command === "save_config"
        ? { config: defaultConfig, snapshot: wire, runs: [wire.runId], conversations: [], dataPath: "/mock" }
        : command === "snapshot_if_changed" ? { version: "legacy-v1", activity: [], snapshot: wire } : wire);
    };
    const reads = [
      () => runQueries.snapshot(),
      () => runQueries.snapshotForRun(wire.runId),
      () => historyApi.history(wire.runId),
      () => historyApi.loadRun(wire.runId),
      () => runQueries.getPlanningSnapshot("planning", "/mock"),
      () => conversationApi.control("pause", { runId: wire.runId }),
      () => graphApi.saveGraph(wire.graph, defaultConfig),
      () => plannerApi.planGoal({ goal: "goal", config: defaultConfig }),
      () => conversationApi.editPlanner({ runId: wire.runId, branchSequence: wire.eventCursor, oldText: "old", instruction: "new" }),
      () => conversationApi.editNode({ runId: wire.runId, branchSequence: wire.eventCursor, node: "done", executionId: "exec", oldText: "old", instruction: "new" }),
    ];
    for (const read of reads) assert.deepEqual(await read(), expected);
    assert.deepEqual((await settingsApi.bootstrap()).snapshot, expected);
    assert.deepEqual((await settingsApi.saveConfig(defaultConfig, wire.runId)).snapshot, expected);
    const poll = await runQueries.snapshotIfChanged(null, undefined, wire.runId);
    assert.equal(poll.version, "legacy-v1");
    assert.deepEqual(poll.snapshot, expected);
    globalThis.fetch = async () => response({ version: "legacy-v1", activity: [], snapshot: null });
    assert.equal((await runQueries.snapshotIfChanged("legacy-v1")).snapshot, null);
    assert.equal(wire.nodes.completed.status, "completed", "the wire fixture is not rewritten");
  } finally { globalThis.fetch = original; }
});

test("current snapshots retain identity and unsupported statuses are rejected without mutation", async () => {
  const original = globalThis.fetch;
  const node = Object.freeze({ status: "completed" as const, canResume: false, revision: 1, head: "head", instruction: "", error: null });
  const current = Object.freeze({ ...wireSnapshot("current-label"), nodes: Object.freeze({ task: node }) });
  const legacyNode = Object.freeze({ ...node, status: "done" });
  const legacy = Object.freeze({ ...current, nodes: Object.freeze({ task: legacyNode, unchanged: node }) });
  let wire: unknown = current;
  try {
    globalThis.fetch = async () => {
      const result = response(null);
      result.json = async () => ({ result: wire });
      return result;
    };
    assert.equal(await runQueries.snapshot(), current);
    wire = legacy;
    await assert.rejects(runQueries.snapshot(), /Unsupported node status/);
    assert.equal(legacy.nodes.task.status, "done");
  } finally { globalThis.fetch = original; }
});

test("Planner completion streams retain current rootNodes and node status", async () => {
  const original = globalThis.fetch;
  const wire = { ...wireSnapshot("stream-label"), phase: "needs_attention",
    plan: { executionBatches: [["task"]], rootNodes: ["task"], terminals: ["task"], warnings: [] },
    nodes: { task: { status: "completed", canResume: false, revision: 1, head: "head", instruction: "", error: null } } };
  try {
    for (const wrapped of [false, true]) {
      let notified: Snapshot | undefined;
      globalThis.fetch = async () => new Response(
        `event: complete\ndata: ${JSON.stringify(wrapped ? { snapshot: wire } : wire)}\n\n`,
        { headers: { "Content-Type": "text/event-stream" } },
      );
      const task = plannerApi.planGoalStream({ goal: "goal", config: defaultConfig }, event => {
        if (event.type === "complete") notified = event.snapshot;
      });
      if (!wrapped) {
        await assert.rejects(task);
        assert.equal(notified, undefined);
        continue;
      }
      const result = await task;
      assert.equal(result.nodes.task.status, "completed");
      assert.equal(result.phase, "needs_attention", "renaming a node status cannot mark the Run completed");
      assert.deepEqual(result.plan?.rootNodes, ["task"]);
      assert.equal(Object.hasOwn(result.plan!, "roots"), false);
      assert.equal(notified, result);
    }
  } finally { globalThis.fetch = original; }
});

for (const newline of ["\n", "\r\n", "\r"]) {
  test(`planning SSE accepts ${JSON.stringify(newline)} framing, multiline data and packet-split UTF-8`, async () => {
    const original = globalThis.fetch;
    const snapshot = { ...wireSnapshot("sse-framing"), originalGoal: "中文 🚀", graph: emptySnapshot.graph };
    const events: string[] = [];
    let cancelled = false;
    try {
      // A colon need not be followed by a space. Blank/comment-only frames
      // are not messages, and consecutive data fields join with newlines.
      const wire = [": keepalive", "", "event:run_started", 'data:{"runId":"sse-framing"}', "",
        "event:complete", "data: {", `data: \"snapshot\": ${JSON.stringify(snapshot)}`, "data:}", "", ": unread keepalive", "", ""].join(newline);
      globalThis.fetch = async () => new Response(new ReadableStream({
        start(controller) {
          // Split every CR/LF pair and every multibyte code point across reads.
          for (const byte of new TextEncoder().encode(wire)) controller.enqueue(Uint8Array.of(byte));
          controller.close();
        },
        cancel() { cancelled = true; },
      }));
      const result = await plannerApi.planGoalStream({ goal: "goal", config: defaultConfig }, event => events.push(event.type));
      assert.deepEqual(result, snapshot);
      assert.deepEqual(events, ["run_started", "complete"]);
      assert.equal(cancelled, true, "terminal events release unread stream bytes");
    } finally { globalThis.fetch = original; }
  });
}

test("a durable planning or failed planning Run stays attached to its workspace", () => {
  for (const phase of ["planning", "planning_failed", "paused", "needs_attention", "awaiting_approval", "running"]) {
    const snapshot = { runId: "saved-run", phase, config: { repository: "/project" } } as Snapshot;
    assert.equal(hasCurrentPlanningRun(snapshot, "/project"), true);
    assert.equal(hasCurrentPlanningRun(snapshot, "/other-project"), false);
    assert.equal(hasCurrentPlanningRun({ ...snapshot, runId: "" }, "/project"), false);
  }
  // Windows path aliases, slash differences, and casing resolve to the same workspace
  const windowsSnapshot = { runId: "win-run", phase: "paused", config: { repository: "C:\\Users\\repo" } } as Snapshot;
  assert.equal(hasCurrentPlanningRun(windowsSnapshot, "c:/users/repo"), true);
  assert.equal(hasCurrentPlanningRun(windowsSnapshot, "C:/Users/repo/"), true);
  assert.equal(hasCurrentPlanningRun(windowsSnapshot, "C:\\Users\\other"), false);
});

test("a terminal Planner revision completes without waiting for SSE EOF", { timeout: 2000 }, async () => {
  const original = globalThis.fetch;
  const snapshot = { ...wireSnapshot("revision-run"), phase: "awaiting_approval", approved: false };
  let cancelled = false;
  const events: string[] = [];
  try {
    globalThis.fetch = async () => new Response(new ReadableStream({
      start(controller) {
        const wire = `event: complete\ndata: ${JSON.stringify({ snapshot })}\n\n`;
        // The terminal frame can span transport packets, without closing HTTP.
        const bytes = new TextEncoder().encode(wire);
        controller.enqueue(bytes.slice(0, 20));
        controller.enqueue(bytes.slice(20));
      },
      cancel() { cancelled = true; },
    }), { headers: { "Content-Type": "text/event-stream" } });
    const result = await plannerApi.planGoalStream({ goal: "Append a planning instruction", config: {} as import("../src/types.ts").Config, mode: "graph", revisionRunId: snapshot.runId }, event => events.push(event.type));
    assert.deepEqual(result, snapshot);
    assert.deepEqual(events, ["complete"]);
    assert.equal(cancelled, true, "release a terminal stream rather than leaking an open reader");
  } finally { globalThis.fetch = original; }
});

test("planning stream preserves the persisted Run identity through completion", async () => {
  const original = globalThis.fetch;
  const snapshot = { ...wireSnapshot("saved-run"), phase: "awaiting_approval" };
  const events: string[] = [];
  try {
    globalThis.fetch = async () => new Response(
      `event: run_started\ndata: {"runId":"saved-run"}\n\nevent: complete\ndata: ${JSON.stringify({ snapshot })}\n\n`,
      { headers: { "Content-Type": "text/event-stream" } },
    );
    const result = await plannerApi.planGoalStream({ goal: "Goal", config: {} as import("../src/types.ts").Config }, event => { if (event.type === "run_started") events.push(event.runId!); });
    assert.deepEqual(events, [result.runId]);
  } finally { globalThis.fetch = original; }
});

test("pickRepository surfaces rejection errors instead of falling back to window.prompt banner", async () => {
  const originalFetch = globalThis.fetch;
  const originalPrompt = globalThis.window?.prompt;
  let promptCalled = false;
  (globalThis as any).window = globalThis.window || {};
  globalThis.window.prompt = () => {
    promptCalled = true;
    return "/some/path";
  };
  try {
    const bindingError = "项目绑定不可访问：/project：permission denied。请重新选择目录建立新绑定。";
    globalThis.fetch = async () => new Response(JSON.stringify({ error: bindingError }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
    await assert.rejects(
      repositoryApi.pickRepository(),
      (err: Error) => err.message === bindingError,
      "inaccessible workspace rejection must throw instead of falling back to path prompt"
    );
    assert.equal(promptCalled, false, "window.prompt must not be called when picker rejects a folder");
  } finally {
    globalThis.fetch = originalFetch;
    if (originalPrompt) globalThis.window.prompt = originalPrompt;
    else delete (globalThis as any).window.prompt;
  }
});

test("pickRepository returns null without prompting when native picker is cancelled", async () => {
  const originalFetch = globalThis.fetch;
  let promptCalled = false;
  (globalThis as any).window = globalThis.window || {};
  globalThis.window.prompt = () => {
    promptCalled = true;
    return "/some/path";
  };
  try {
    globalThis.fetch = async () => response({ supported: true, repository: null, cancelled: true });
    const result = await repositoryApi.pickRepository();
    assert.equal(result, null);
    assert.equal(promptCalled, false);
  } finally {
    globalThis.fetch = originalFetch;
    delete (globalThis as any).window.prompt;
  }
});

test("pickRepository falls back to window.prompt only when picker is unsupported or unavailable", async () => {
  const originalFetch = globalThis.fetch;
  let promptCalled = false;
  (globalThis as any).window = globalThis.window || {};
  globalThis.window.prompt = () => {
    promptCalled = true;
    return "/manual/project";
  };
  try {
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("pick_repository")) {
        return response({ supported: false, repository: null, cancelled: false });
      }
      if (url.includes("detect_repository")) {
        return response({
          path: "/manual/project",
          name: "project",
        });
      }
      return response({});
    };
    const result = await repositoryApi.pickRepository();
    assert.equal(promptCalled, true, "window.prompt must be called when picker is unsupported");
    assert.deepEqual(result, { path: "/manual/project", name: "project" });
  } finally {
    globalThis.fetch = originalFetch;
    delete (globalThis as any).window.prompt;
  }
});

test("pickRepository uses native desktop folder picker IPC in Tauri mode", async () => {
  const originalFetch = globalThis.fetch;
  const originalInternals = (globalThis as any).__TAURI_INTERNALS__;
  const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
  let backendPickCalled = false;
  (globalThis as any).__TAURI_INTERNALS__ = {
    invoke: async (cmd: string, args?: Record<string, unknown>) => {
      calls.push({ cmd, args });
      if (cmd === "pick_desktop_folder") return "/Users/alex/demo-repo";
      if (cmd === "backend_url") return "http://127.0.0.1:4321";
      return null;
    },
  };
  try {
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("pick_repository")) {
        backendPickCalled = true;
      }
      if (url.includes("detect_repository")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        assert.equal(body.path, "/Users/alex/demo-repo");
        return response({ path: "/Users/alex/demo-repo", name: "demo-repo" });
      }
      return response({});
    };
    const result = await repositoryApi.pickRepository();
    assert.deepEqual(result, { path: "/Users/alex/demo-repo", name: "demo-repo" });
    assert.equal(backendPickCalled, false);
    assert.equal(calls.some((call) => call.cmd === "pick_desktop_folder"), true);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalInternals === undefined) delete (globalThis as any).__TAURI_INTERNALS__;
    else (globalThis as any).__TAURI_INTERNALS__ = originalInternals;
  }
});

test("pickRepository falls back to the backend picker when desktop folder IPC rejects", async () => {
  const originalFetch = globalThis.fetch;
  const originalInternals = (globalThis as any).__TAURI_INTERNALS__;
  const originalWarn = console.warn;
  let backendPickCalled = false;
  (globalThis as any).__TAURI_INTERNALS__ = {
    invoke: async (cmd: string) => {
      if (cmd === "pick_desktop_folder") throw "Windows folder picker COM init failed: 0x80010106";
      if (cmd === "backend_url") return "http://127.0.0.1:4321";
      return null;
    },
  };
  console.warn = () => {};
  try {
    globalThis.fetch = async (input) => {
      if (String(input).includes("pick_repository")) {
        backendPickCalled = true;
        return response({ supported: true, cancelled: false, repository: { path: "/tmp/repo", name: "repo" } });
      }
      return response({});
    };
    const result = await repositoryApi.pickRepository();
    assert.deepEqual(result, { path: "/tmp/repo", name: "repo" });
    assert.equal(backendPickCalled, true);
  } finally {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
    if (originalInternals === undefined) delete (globalThis as any).__TAURI_INTERNALS__;
    else (globalThis as any).__TAURI_INTERNALS__ = originalInternals;
  }
});

test("deleteWorkspace invalidates cached files and skills for the deleted repository", async () => {
  const originalFetch = globalThis.fetch;
  let fileFetchCount = 0;
  let skillFetchCount = 0;
  try {
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/list_files")) {
        fileFetchCount++;
        return response({ files: [`file-${fileFetchCount}.ts`] });
      }
      if (url.endsWith("/list_skills")) {
        skillFetchCount++;
        return response({ skills: [{ name: `skill-${skillFetchCount}`, description: "" }] });
      }
      if (url.endsWith("/delete_workspace")) {
        return response(["run-deleted"]);
      }
      return response({});
    };
    const repo = "/tmp/deleted-workspace-cache-test";
    assert.deepEqual(await workspaceCatalog.listFiles(repo), ["file-1.ts"]);
    assert.deepEqual(await workspaceCatalog.listSkills(repo), [{ name: "skill-1", description: "" }]);
    // Cached reads do not hit fetch again.
    assert.deepEqual(await workspaceCatalog.listFiles(repo), ["file-1.ts"]);
    assert.equal(fileFetchCount, 1);

    await retentionApi.deleteWorkspace(repo);
    assert.deepEqual(await workspaceCatalog.listFiles(repo), ["file-2.ts"]);
    assert.deepEqual(await workspaceCatalog.listSkills(repo), [{ name: "skill-2", description: "" }]);
    assert.equal(fileFetchCount, 2);
    assert.equal(skillFetchCount, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
