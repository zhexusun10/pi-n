import assert from "node:assert/strict";
import test from "node:test";
import {
  cacheFileChangeSummary,
  fileChangeRequest,
  sameFileChange,
  getCachedFileChangeSummary,
  invalidateFileChangeSummaryCache,
} from "../src/services/fileChanges.ts";
import { defaultConfig, emptySnapshot, type Actor, type FileChangeItem } from "../src/types.ts";
import { referencedFileChange } from "../src/services/referencedFileChange.ts";
import { highlightDiffLines } from "../src/lib/diffSyntax.ts";
import { summarizeActivityGroup } from "../src/services/activitySummary.ts";
import { parseTranscriptChunkLines, type ParseTranscriptChunkState } from "../src/services/transcriptParser.ts";
import { applyPlannerToolExecutionEnd, initialPlannerStream } from "../src/services/plannerStream.ts";
import { translate } from "../src/i18n/index.ts";

import { executionFixture } from "./fixtures/execution.ts";
import { fixtureFileChanges, fixtureFileChangeSummary } from "./fixtures/current-api.mjs";
import { fileApi } from "../src/services/backend/files.ts";
import { repositoryApi } from "../src/services/backend/repositories.ts";
import { cachedLocalChanges, cacheLocalBranch, fetchBranchUpstream, forgetLocalChanges, readLocalChangeCount, readLocalChanges } from "../src/services/localChanges.ts";

test("Markdown changes prefer exact paths and avoid ambiguous or outside matches", async () => {
  const state = { ...emptySnapshot, runId: "run", config: { ...defaultConfig, repository: "C:\\Repo" } };
  const files = ["src/main.ts", "tests/main.ts", "src/only.ts", "src/removed.ts"].map(path => ({
    path, status: "deleted" as const, additions: 0, deletions: 1,
  }));
  const scope = { isLoaded: true, summary: fixtureFileChangeSummary([
    ...files, { path: "README.md", status: "modified", additions: 1, deletions: 0 },
    { path: "docs/guide.md", oldPath: "docs/start.md", status: "renamed", additions: 0, deletions: 0 },
  ]) };
  const resolve = async (path: string) =>
    (await referencedFileChange(state, scope, path, new AbortController().signal))?.path;
  assert.equal(await resolve("c:/repo/src/Main.ts"), "src/main.ts");
  assert.equal(await resolve("src\\removed.ts"), "src/removed.ts");
  assert.equal(await resolve("docs/start.md"), "docs/guide.md");
  assert.equal(await resolve("only.ts"), "src/only.ts");
  assert.equal(await resolve("README"), "README.md");
  assert.equal(await resolve("main.ts"), undefined);
  assert.equal(await resolve("C:/repo-other/src/only.ts"), undefined);
  assert.equal(await resolve("other/only.ts"), undefined);
});

test("Windows dot-relative references select exact changes without losing POSIX backslashes", async () => {
  const scope = { isLoaded: true, summary: fixtureFileChangeSummary(
    ["src/中文 Guide.ts", ".\\literal.ts"].map(path => ({ path, status: "deleted" as const, additions: 0, deletions: 1 })),
  ) };
  const resolve = async (repository: string, path: string) => {
    const state = { ...emptySnapshot, runId: "run", config: { ...defaultConfig, repository } };
    return (await referencedFileChange(state, scope, path, new AbortController().signal))?.path;
  };
  assert.equal(await resolve("C:\\项目 files", ".\\SRC\\中文 guide.ts"), "src/中文 Guide.ts");
  assert.equal(await resolve("C:\\项目 files", ".\\中文 Guide.ts"), undefined);
  assert.equal(await resolve("/repo", ".\\src\\中文 Guide.ts"), undefined);
  assert.equal(await resolve("/repo", ".\\literal.ts"), ".\\literal.ts");
});

test("absolute Markdown links never borrow a path from another node's worktree", async () => {
  const state = { ...emptySnapshot, runId: "run", config: { ...defaultConfig, repository: "/repo" },
    executions: ["a", "b"].map(id => executionFixture({ id, worktree: "/work/" + id })) };
  const scope = { isLoaded: true, scopedExecutionIds: ["a"], summary: fixtureFileChangeSummary([
    { path: "src/main.ts", status: "modified", additions: 1, deletions: 0 },
  ]) };
  const resolve = async (root: string) =>
    (await referencedFileChange(state, scope, root + "/src/main.ts", new AbortController().signal))?.path;
  assert.equal(await resolve("/work/a"), "src/main.ts");
  assert.equal(await resolve("/repo"), "src/main.ts");
  assert.equal(await resolve("/work/b"), undefined);
});

test("an exact Markdown path seeks across sorted pages without scanning every file", async t => {
  const state = { ...emptySnapshot, runId: "run", config: { ...defaultConfig, repository: "/repo" } };
  const files = Array.from({ length: 1201 }, (_, i) => ({
    path: "src/" + String(i).padStart(4, "0") + ".ts", status: "modified" as const, additions: 1, deletions: 0,
  }));
  const summary = fixtureFileChangeSummary(files);
  const ids = ["node-attempt"];
  const head = fixtureFileChanges({ runId: state.runId, executionIds: ids }, summary);
  const scope = { ...head, isLoaded: true, scopedExecutionIds: ids };
  const reads = t.mock.method(fileApi, "getFileChanges", async (...args: Parameters<typeof fileApi.getFileChanges>) => {
    const [runId, executionIds, , pagination] = args;
    assert.deepEqual(executionIds, ids);
    return fixtureFileChanges({ runId, executionIds, ...pagination }, summary);
  });
  const file = await referencedFileChange(state, scope, "src/1188.ts", new AbortController().signal);
  assert.equal(file?.path, "src/1188.ts");
  assert.ok(reads.mock.callCount() <= 5);
});

test("file owners are strict tagged identities at the API, diff, open and memoization boundaries", async t => {
  const actors: Actor[] = [
    { kind: "planner" },
    { kind: "task", value: "planner" },
    { kind: "task", value: "merger" },
    { kind: "task", value: "merge:task" },
    { kind: "merger", value: { kind: "publication" } },
    { kind: "merger", value: { kind: "node", value: "task" } },
    { kind: "merger", value: { kind: "node", value: "planner" } },
  ];
  const row: FileChangeItem = { path: "same.ts", status: "modified", additions: 1, deletions: 0 };
  let scope: Record<string, unknown> = { owners: actors };
  t.mock.method(globalThis, "fetch", async () => Response.json({
    result: fixtureFileChanges({ runId: "run" }, fixtureFileChangeSummary([{ ...row, ...scope }])),
  }));
  const read = () => fileApi.getFileChanges("run");
  const [item] = (await read()).summary.files;
  assert.deepEqual(fileChangeRequest("run", item), { runId: "run", path: "same.ts", owners: actors });
  assert.deepEqual(fileChangeRequest("run", item, ["exec"]), {
    runId: "run", path: "same.ts", executionIds: ["exec"], owners: actors,
  });
  for (const [i, actor] of actors.entries()) {
    for (const [j, copy] of structuredClone(actors).entries()) {
      assert.equal(sameFileChange({ ...row, owners: [actor] }, { ...row, owners: [copy] }), i === j);
    }
  }
  for (scope of [
    { nodes: ["planner"] }, { owners: ["planner"] }, { owners: [{ kind: "planner", value: "planner" }] },
    { owners: [{ kind: "task", value: "" }] }, { owners: [{ kind: "merger", value: "merge:task" }] },
    { owners: [{ kind: "merger", value: { kind: "publication", value: "x" } }] },
    { owners: [{ kind: "merger", value: { kind: "node", value: "x", extra: "y" } }] },
    { owners: [{ kind: "unknown" }] }, { owners: null },
  ]) {
    await assert.rejects(read(), /Invalid file changes/);
  }
});

test("file-change reads reject missing totals, ordering and page boundaries", async t => {
  let result: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json({ result }));
  const summary = fixtureFileChangeSummary([]);
  result = { repository: "/repo", branch: "main", staged: summary, unstaged: summary };
  await assert.rejects(fileApi.getLocalFileChanges("/repo", 60), /Invalid local file changes/);
  const page = { runId: "run", executionId: null, executionIds: null, summary, offset: 0, limit: 60, orderVersion: "order" };
  const read = () => fileApi.getFileChanges("run", undefined, undefined, { offset: 0, limit: 60 });
  result = page;
  assert.deepEqual(await read(), page);
  for (const invalid of [{ orderVersion: undefined }, { offset: undefined }, { limit: 1 },
    { summary: { ...summary, totalFiles: 1 } }]) {
    result = { ...page, ...invalid };
    await assert.rejects(read(), /Invalid file changes/);
  }
});

test("workspace previews and activation share a pending fetch, but a failed fetch stays retryable", async t => {
  const repository = "/mock/upstream";
  t.after(() => forgetLocalChanges(repository));
  const local = { branch: "main", commit: "12345678", upstream: "origin/main", ahead: 0, behind: 0, defaultBranch: "main" };
  const pending = Promise.withResolvers<typeof local>();
  let fetches = 0;
  t.mock.method(repositoryApi, "syncWorkspaceBranch", () => ++fetches === 1 ? pending.promise : Promise.resolve(local));

  const onPending = t.mock.fn();
  const preview = fetchBranchUpstream(repository, local, "if-stale", onPending);
  const activation = fetchBranchUpstream(repository, local, "if-stale", onPending);
  assert.equal(fetches, 1);
  assert.equal(onPending.mock.callCount(), 2, "both observers see the pending fetch");
  pending.reject(new Error("offline"));
  await Promise.all([assert.rejects(preview, /offline/), assert.rejects(activation, /offline/)]);
  await fetchBranchUpstream(repository, local, "if-stale");
  assert.equal(fetches, 2);
  const updated = { ...local, commit: "87654321", ahead: 1 };
  assert.equal(await fetchBranchUpstream(repository, updated, "if-stale", onPending), updated, "fresh upstream never replaces a new local commit");
  assert.equal(onPending.mock.callCount(), 2, "a cache hit does not flash the skeleton");
  assert.equal(fetches, 2);
});

test("each subscriber validates a shared fetch against its latest local commit", async t => {
  const repository = "/mock/late-upstream";
  t.after(() => forgetLocalChanges(repository));
  const local = { branch: "main", commit: "abc", upstream: "origin/main", ahead: 0, behind: 0, defaultBranch: "main" };
  const updated = { ...local, commit: "def", ahead: 1 };
  const held = Promise.withResolvers<typeof local>();
  const sync = t.mock.method(repositoryApi, "syncWorkspaceBranch", () => held.promise);
  const original = fetchBranchUpstream(repository, local, "if-stale");
  let current = local;
  const active = fetchBranchUpstream(repository, local, "if-stale", undefined, () => current);
  current = updated;
  const reopened = fetchBranchUpstream(repository, updated, "if-stale");
  held.resolve({ ...local, behind: 2 });
  assert.equal((await original)?.behind, 2);
  assert.equal(await active, undefined);
  assert.equal(await reopened, undefined);
  assert.equal(await fetchBranchUpstream(repository, updated, "if-stale"), updated);
  assert.equal(sync.mock.callCount(), 1);
});

test("evicting change pages does not reset a checkout's upstream fetch window", async t => {
  const repositories = Array.from({ length: 10 }, (_, n) => `/mock/preview-${n}`);
  t.after(() => repositories.forEach(forgetLocalChanges));
  const local = { branch: "main", commit: "abc", upstream: "origin/main", ahead: 0, behind: 0, defaultBranch: "main" };
  const [first, ...others] = repositories;
  const held = Promise.withResolvers<typeof local>();
  const sync = t.mock.method(repositoryApi, "syncWorkspaceBranch",
    async (repository: string) => repository === first ? held.promise : local);
  cacheLocalBranch(first, local);
  const original = fetchBranchUpstream(first, local, "if-stale");
  for (const repository of others) {
    cacheLocalBranch(repository, local);
    await fetchBranchUpstream(repository, local, "if-stale");
  }
  assert.equal(cachedLocalChanges(first), undefined);
  const joined = fetchBranchUpstream(first, local, "if-stale");
  held.resolve(local);
  assert.deepEqual(await Promise.all([original, joined]), [local, local]);
  assert.equal(sync.mock.callCount(), repositories.length, "an evicted page can still join the remote check");
  const updated = { ...local, commit: "def" };
  assert.equal(await fetchBranchUpstream(first, updated, "if-stale"), updated);
  assert.equal(sync.mock.callCount(), repositories.length);
  forgetLocalChanges(first);
  await fetchBranchUpstream(first, local, "if-stale");
  assert.equal(sync.mock.callCount(), repositories.length + 1, "explicit removal forgets both caches");
});

test("a hover probe never starts a second checkout scan", async t => {
  const repository = "/mock/count";
  t.after(() => forgetLocalChanges(repository));
  t.mock.method(repositoryApi, "localChangeCount", async () => null);
  const list = t.mock.method(fileApi, "getLocalFileChanges", async () => null);
  assert.equal(await readLocalChangeCount(repository, new AbortController().signal), null);
  assert.equal(list.mock.callCount(), 0);
});

test("a slow hover count cannot invalidate a page read started after it", async t => {
  const repository = "/mock/race";
  t.after(() => forgetLocalChanges(repository));
  const signal = new AbortController().signal;
  const countGate = Promise.withResolvers<number | undefined>();
  const pageGate = Promise.withResolvers<any>();
  const page = { repository, branch: "main", totalFiles: 1, staged: fixtureFileChangeSummary([]),
    unstaged: fixtureFileChangeSummary([{ path: "new.ts", status: "modified", additions: 1, deletions: 0 }]) };
  let lists = 0;
  t.mock.method(repositoryApi, "localChangeCount", () => countGate.promise);
  t.mock.method(fileApi, "getLocalFileChanges", () => { lists++; return pageGate.promise; });
  const hover = readLocalChangeCount(repository, signal);
  const list = readLocalChanges(repository, 60, "poll");
  pageGate.resolve(page);
  await list;
  countGate.resolve(5);
  assert.equal(await hover, 5);
  assert.equal((await readLocalChanges(repository, 60, "handoff"))?.unstaged.files[0].path, "new.ts");
  assert.equal(lists, 1, "the newer cached page remains a valid handoff");
});

test("a hover count keeps ownership of a page read started after it", async t => {
  const repository = "/mock/race-pending";
  t.after(() => forgetLocalChanges(repository));
  const signal = new AbortController().signal;
  const countGate = Promise.withResolvers<number | undefined>();
  const pageGate = Promise.withResolvers<any>();
  const page = (path: string) => ({ repository, branch: "main", totalFiles: 1, staged: fixtureFileChangeSummary([]),
    unstaged: fixtureFileChangeSummary([{ path, status: "modified", additions: 1, deletions: 0 }]) });
  let reads = 0;
  t.mock.method(repositoryApi, "localChangeCount", () => countGate.promise);
  t.mock.method(fileApi, "getLocalFileChanges", () => ++reads === 1 ? Promise.resolve(page("old.ts")) : pageGate.promise);
  assert.equal((await readLocalChanges(repository, 60, "refresh"))?.unstaged.files[0].path, "old.ts");
  const hover = readLocalChangeCount(repository, signal);
  const newer = readLocalChanges(repository, 60, "refresh");
  countGate.resolve(5);
  assert.equal(await hover, 5);
  pageGate.resolve(page("new.ts"));
  await newer;
  assert.equal(cachedLocalChanges(repository)?.page?.unstaged.files[0].path, "new.ts");
});

test("hover counts stay uncached and invalidate stale pane handoff pages", async t => {
  const repository = "/mock/uncached";
  t.after(() => forgetLocalChanges(repository));
  const signal = new AbortController().signal;
  const group = fixtureFileChangeSummary([{ path: "a", status: "modified", additions: 1, deletions: 0 }]);
  const page = { repository, branch: "main", totalFiles: 130, staged: group, unstaged: group };
  let count: number | null = 12;
  let lists = 0;
  t.mock.method(repositoryApi, "localChangeCount", async () => count);
  t.mock.method(fileApi, "getLocalFileChanges", async () => { lists++; return page; });
  assert.equal(await readLocalChangeCount(repository, signal), 12);
  assert.equal(cachedLocalChanges(repository), undefined, "fresh hover count does not create a cache entry");
  assert.equal(lists, 0);
  await readLocalChanges(repository, 1, "refresh");
  assert.equal(cachedLocalChanges(repository)?.page?.totalFiles, 130);
  count = 7;
  assert.equal(await readLocalChangeCount(repository, signal), 7);
  assert.equal(cachedLocalChanges(repository)?.page?.totalFiles, 130);
  assert.equal("count" in cachedLocalChanges(repository)!, false, "cached entries keep no derived count");
  count = null;
  assert.equal(await readLocalChangeCount(repository, signal), null);
  assert.equal(cachedLocalChanges(repository)?.page, null, "a non-git count clears a stale git page");
});

test("file-change summary cache is run-scoped and invalidated per Run or globally", () => {
  const first = fixtureFileChangeSummary([{ path: "src/a.ts", status: "added", additions: 1, deletions: 0 }]);
  const second = fixtureFileChangeSummary([{ path: "src/b.ts", status: "modified", additions: 2, deletions: 1 }]);
  cacheFileChangeSummary("cache-test:scope-a", "cache-test", first);
  cacheFileChangeSummary("other-run:scope-a", "other-run", second);
  assert.equal(getCachedFileChangeSummary("cache-test:scope-a"), first);

  invalidateFileChangeSummaryCache("cache-test");
  assert.equal(getCachedFileChangeSummary("cache-test:scope-a"), undefined);
  assert.equal(getCachedFileChangeSummary("other-run:scope-a"), second);

  cacheFileChangeSummary("cache-test:scope-b", "cache-test", first);
  invalidateFileChangeSummaryCache();
  assert.equal(getCachedFileChangeSummary("cache-test:scope-b"), undefined);
  assert.equal(getCachedFileChangeSummary("other-run:scope-a"), undefined);
});

test("file-change summaries bound retained payloads and keep recently read scopes", () => {
  invalidateFileChangeSummaryCache();
  const small = fixtureFileChangeSummary([{ path: "kept.ts", status: "added", additions: 1, deletions: 0 }]);
  // Real reviews may contain generated trees with long paths and many owners.
  const huge = fixtureFileChangeSummary(Array.from({ length: 20_000 }, (_, i) => ({
    path: `${"directory/".repeat(50)}${i}.ts`, status: "modified", additions: 1, deletions: 1,
    owners: [{ kind: "task", value: "worker" }], executionIds: ["attempt"],
  })));
  try {
    cacheFileChangeSummary("huge", "run", huge);
    assert.ok(getCachedFileChangeSummary("huge") === undefined, "oversized reviews remain view-owned, not globally pinned");
    const large = fixtureFileChangeSummary(huge.files.slice(0, 4_000));
    cacheFileChangeSummary("large-first", "run", large);
    assert.equal(getCachedFileChangeSummary("large-first"), large);
    cacheFileChangeSummary("large-second", "run", large);
    assert.ok(getCachedFileChangeSummary("large-first") === undefined, "aggregate payload pressure evicts older scopes");
    assert.equal(getCachedFileChangeSummary("large-second"), large);
    invalidateFileChangeSummaryCache();
    cacheFileChangeSummary("active", "run", small);
    for (let i = 0; i < 80; i++) {
      assert.equal(getCachedFileChangeSummary("active"), small);
      cacheFileChangeSummary(`other-${i}`, "run", small);
    }
    assert.equal(getCachedFileChangeSummary("active"), small, "reads refresh recency");
  } finally { invalidateFileChangeSummaryCache(); }
});

function replayWrite(result: Record<string, unknown>) {
  const state: ParseTranscriptChunkState = {
    source: "output", byteOffset: 0, leadingFragment: false, inTagThinking: false,
    inFinalResponse: false, finalResponseSuppressed: false, seenFirstUser: false,
    pendingUserStart: false, assistantStartIndex: 0, userMessageStarts: new Set(), compacting: false,
  };
  const { currentItems } = parseTranscriptChunkLines([
    { type: "tool_execution_start", toolName: "write", toolCallId: "call", args: { path: "requested.txt" } },
    { type: "tool_execution_end", isError: false, toolName: "write", toolCallId: "call", ...result },
  ].map(event => JSON.stringify(event)), [], new Map(), state, { showUserTurns: false, skipFirstUser: false });
  return summarizeActivityGroup(currentItems, (key, ...values) => translate("en", key, ...values));
}

test("file activity preserves literal spaces and backslashes in the observed path", () => {
  const path = " folder\\name.txt ";
  const row = { path, status: "modified" };
  for (const evidence of [{ piNFileEvidence: { [path]: { item: row } } }, { piNFileChanges: [row] }]) {
    assert.equal(replayWrite(evidence).text, `Wrote ${path}`);
  }
});

test("file activity creation agrees across raw and compact output", () => {
  const row = { path: "actual.txt", status: "added" };
  for (const evidence of [{ piNFileEvidence: { [row.path]: { item: row } } }, { piNFileChanges: [row] }]) {
    assert.equal(replayWrite(evidence).text, "Wrote actual.txt");
    const result = { details: { piNCreatedFile: true } };
    assert.equal(replayWrite({ ...evidence, result }).text, "Created actual.txt");
    assert.equal(replayWrite({ ...evidence, result: { details: { piNCreatedFile: false } } }).text, "Wrote actual.txt");
    assert.equal(replayWrite({ ...evidence, piNFileCoverageIncomplete: true }).text, "Wrote actual.txt");
    const filtered = replayWrite({ ...evidence, isError: true, piNFileMutationApplied: true });
    assert.equal(filtered.text, "Wrote actual.txt");
    assert.equal(replayWrite({ ...evidence, result, isError: true, piNFileMutationApplied: true }).text, "Created actual.txt");
    const failed = replayWrite({ ...evidence, isError: true });
    assert.equal(failed.text, "Wrote requested.txt");
    assert.equal(failed.hasError, false);
  }
  assert.equal(replayWrite({ piNFileEvidence: { [row.path]: { item: row }, "noop.txt": null } }).text, "Wrote actual.txt");
  assert.equal(replayWrite({ piNFileChanges: [row, null] }).text, "Wrote actual.txt");
});

test("live Planner writes use the same creation status as replay", () => {
  const result = { details: { piNCreatedFile: true } };
  const planner = applyPlannerToolExecutionEnd(initialPlannerStream, {
    isError: false, toolName: "write", toolCallId: "call", result,
  }, { path: "requested.txt" });
  const live = summarizeActivityGroup(planner.items, (key, ...values) => translate("en", key, ...values));
  assert.equal(live.text, "Created requested.txt");
  assert.equal(live.text, replayWrite({ result }).text);
});

test("highlightDiffLines handles Windows backslash paths and trailing backslash escapes", () => {
  const winNoExt = highlightDiffLines(
    "dir.ts\\Makefile",
    [{ kind: "added", text: "const x = 1;" }],
  );
  assert.deepEqual(winNoExt, [[]]);

  const winTs = highlightDiffLines(
    "src\\dir\\file.ts",
    [{ kind: "added", text: 'const s = "abc\\' }],
  );
  assert.equal(winTs.length, 1);
  assert.deepEqual(winTs[0][0], { start: 0, end: 5, kind: "keyword" });
  const strSpan = winTs[0].find(span => span.kind === "string");
  assert.deepEqual(strSpan, { start: 10, end: 15, kind: "string" });
});
