import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { retentionApi } from "../src/services/backend/retention.ts";
import { transcriptApi } from "../src/services/backend/transcripts.ts";
import { ExecutionTranscript, executionTranscriptCache } from "../src/components/ExecutionTranscript.tsx";
import { VirtualizedTranscript } from "../src/components/VirtualizedTranscript.tsx";
import { PlannerTranscript } from "../src/components/PlannerTranscript.tsx";
import { ConversationBranches } from "../src/components/ConversationBranches.ts";
import { parsePrependedTranscriptChunk, parseTranscriptChunkLines, type ParseTranscriptChunkState } from "../src/services/transcriptParser.ts";
import { FOLDED_CARD_HEIGHT } from "../src/services/transcriptLayout.ts";
import { planningTranscript } from "../src/services/planningTranscript.ts";
import { plannerBranch } from "../src/lib/plannerHistory.ts";
import { indexExecutionEvents } from "../src/services/executionIndex.ts";
import { recordedPlannerTurns } from "../src/services/plannerUserTurns.ts";
import { BoundedLruCache, utf8Bytes } from "../src/lib/BoundedLruCache.ts";
import { cacheTranscriptWindow, planningTranscriptCache, invalidateTranscriptCaches, planningTranscriptKey, registerTranscriptReader, transcriptFromCache } from "../src/services/transcriptCache.ts";
import type { Execution, TranscriptItem } from "../src/types.ts";
import { splitPlanningSegments, freshSegmentState } from "../src/services/planningSegments.ts";
import { finishTranscriptParseCacheLease, invalidateTranscriptParseCache, leaseTranscriptParseCache, readTranscriptParse, transcriptParseCache, writeTranscriptParse } from "../src/services/transcriptParseCache.ts";

function parseCacheFixture(path = "中文.txt") {
  const text = JSON.stringify({ type: "tool_execution_start", toolCallId: "cache-tool", toolName: "read", args: { path } }) + "\n";
  const state: ParseTranscriptChunkState = { source: "output", byteOffset: 0, leadingFragment: false, inTagThinking: false,
    inFinalResponse: false, finalResponseSuppressed: false, seenFirstUser: false, pendingUserStart: false,
    assistantStartIndex: 0, userMessageStarts: new Set(), compacting: false };
  const options = { showUserTurns: false, skipFirstUser: false };
  const { currentItems: items } = parseTranscriptChunkLines(text.trimEnd().split("\n"), [], new Map(), state, options);
  return { value: { text, startOffset: 0, parsedChars: text.length, items, state }, options };
}

test("planning segments retain empty revisions, byte offsets and embedded marker text", () => {
  const marker = (id: string) => JSON.stringify({ type: "pi_n_planning_source", planningId: id, startOffset: 12 });
  const body = `中文 ${marker("inline")}\n`;
  assert.equal(splitPlanningSegments(body), null);
  const segments = splitPlanningSegments(`${marker("a")}\n${marker("b")}\n${body}${marker("c")}`)!;
  assert.deepEqual(segments.map(s => [s.source, s.text]), [["a", ""], ["b", body], ["c", ""]]);
  assert.equal(freshSegmentState(segments[1]).byteOffset, 12);
});

test("parsed windows validate owner, source, exact bytes, cursor and parser options", () => {
  invalidateTranscriptParseCache();
  const { value, options } = parseCacheFixture();
  writeTranscriptParse("a:execution:e", "output", value, options);
  assert.ok(readTranscriptParse("a:execution:e", "output", value.text, 0, options));
  assert.equal(readTranscriptParse("b:execution:e", "output", value.text, 0, options), undefined);
  assert.equal(readTranscriptParse("a:execution:e", "other", value.text, 0, options), undefined);
  assert.equal(readTranscriptParse("a:execution:e", "output", value.text.replace("read", "edit"), 0, options), undefined);
  assert.equal(readTranscriptParse("a:execution:e", "output", value.text.slice(1), 1, options), undefined);
  assert.equal(readTranscriptParse("a:execution:e", "output", value.text, 1, options), undefined);
  assert.equal(readTranscriptParse("a:execution:e", "output", value.text, 0, { ...options, skipFirstUser: true }), undefined);
  assert.equal(readTranscriptParse("a:execution:e", "output", value.text, 0, { ...options, showUserTurns: true }), undefined);
  assert.equal(readTranscriptParse("a:execution:e", "output", value.text, 0, { ...options, userTurnRequestIds: ["one", "two"] }), undefined);
  invalidateTranscriptParseCache();
});

test("cached parse state is isolated, resets appearance, and can finish an unfinished tool", () => {
  const { value, options } = parseCacheFixture();
  value.items[0].animateAppear = true;
  value.items[0].defaultExpanded = true;
  writeTranscriptParse("a:execution:e", "output", value, options);
  const restored = readTranscriptParse("a:execution:e", "output", value.text, 0, options)!;
  assert.equal(restored.items[0].animateAppear, undefined);
  assert.equal(restored.items[0].defaultExpanded, undefined);
  restored.items[0].args!.path = "changed";
  restored.state.userMessageStarts.add("changed");
  const clean = readTranscriptParse("a:execution:e", "output", value.text, 0, options)!;
  assert.equal(clean.items[0].args!.path, "中文.txt");
  assert.equal(clean.state.userMessageStarts.size, 0);
  const result = parseTranscriptChunkLines([JSON.stringify({ type: "tool_execution_end", isError: false, toolCallId: "cache-tool", toolName: "read",
    result: { content: [{ type: "text", text: "Finished after restore" }] } })], clean.items,
    new Map([["cache-tool", clean.items[0]]]), clean.state, options);
  assert.equal(result.currentItems.length, 1);
  assert.equal(result.currentItems[0].status, "success");
  assert.equal(result.currentItems[0].result, "Finished after restore");
  assert.equal(readTranscriptParse("a:execution:e", "output", value.text, 0, options)!.items[0].status, "running");
  invalidateTranscriptParseCache();
});

test("parsed-window LRU is bounded and refuses oversized windows", () => {
  const { value, options } = parseCacheFixture();
  for (let index = 0; index < 21; index++) writeTranscriptParse(`run-${index}:execution:e`, "output", value, options);
  assert.equal(transcriptParseCache.size, 20);
  assert.equal(readTranscriptParse("run-0:execution:e", "output", value.text, 0, options), undefined);
  writeTranscriptParse("oversized:execution:e", "output", { ...value, text: "x".repeat(transcriptParseCache.maxBytes / 4 + 1) }, options);
  assert.equal(transcriptParseCache.size, 20);
  assert.ok(transcriptParseCache.byteSize <= transcriptParseCache.maxBytes);
  invalidateTranscriptParseCache();
});

test("Run deletion invalidates parser leases so unmount cannot resurrect cached output", () => {
  const { value, options } = parseCacheFixture();
  const a = leaseTranscriptParseCache("a:execution:e"), b = leaseTranscriptParseCache("b:planning");
  writeTranscriptParse("a:execution:e", "output", value, options);
  writeTranscriptParse("b:planning", "turn", value, options);
  invalidateTranscriptCaches("a");
  assert.equal(a.current(), false);
  assert.equal(b.current(), true);
  assert.equal(readTranscriptParse("a:execution:e", "output", value.text, 0, options), undefined);
  assert.ok(readTranscriptParse("b:planning", "turn", value.text, 0, options));
  invalidateTranscriptCaches();
  assert.equal(b.current(), false);
  assert.equal(transcriptParseCache.size, 0);
  a.release(); b.release();
});

test("deletion also fences parser writes already queued for idle time", async () => {
  const { value, options } = parseCacheFixture();
  const lease = leaseTranscriptParseCache("deferred:execution:e");
  finishTranscriptParseCacheLease(lease, () => writeTranscriptParse("deferred:execution:e", "output", value, options));
  invalidateTranscriptParseCache("deferred");
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(readTranscriptParse("deferred:execution:e", "output", value.text, 0, options), undefined);
  assert.equal(transcriptParseCache.size, 0);
});

test("a failed optional cache clone falls back to parsing without evicting other owners", () => {
  const { value, options } = parseCacheFixture();
  writeTranscriptParse("clone-a:execution:e", "output", value, options);
  writeTranscriptParse("clone-b:execution:e", "output", value, options);
  const clone = globalThis.structuredClone;
  try {
    globalThis.structuredClone = () => { throw new Error("Clone unavailable"); };
    assert.doesNotThrow(() => assert.equal(readTranscriptParse("clone-a:execution:e", "output", value.text, 0, options), undefined));
  } finally { globalThis.structuredClone = clone; }
  assert.ok(readTranscriptParse("clone-b:execution:e", "output", value.text, 0, options));
  assert.equal(readTranscriptParse("clone-a:execution:e", "output", value.text, 0, options), undefined);
  invalidateTranscriptParseCache();
});

test("an older deferred parser save cannot overwrite a newer reader's cache", () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "requestIdleCallback");
  const queued: IdleRequestCallback[] = [];
  Object.defineProperty(globalThis, "requestIdleCallback", { configurable: true, value: (callback: IdleRequestCallback) => queued.push(callback) });
  try {
    const old = parseCacheFixture("old.txt"), next = parseCacheFixture("new.txt");
    const first = leaseTranscriptParseCache("ordered:execution:e");
    finishTranscriptParseCacheLease(first, () => writeTranscriptParse("ordered:execution:e", "output", old.value, old.options));
    const latest = leaseTranscriptParseCache("ordered:execution:e");
    finishTranscriptParseCacheLease(latest, () => writeTranscriptParse("ordered:execution:e", "output", next.value, next.options));
    for (const callback of queued.reverse()) callback({ didTimeout: false, timeRemaining: () => 10 });
    assert.ok(readTranscriptParse("ordered:execution:e", "output", next.value.text, 0, next.options));
    assert.equal(readTranscriptParse("ordered:execution:e", "output", old.value.text, 0, old.options), undefined);
    assert.equal(first.current(), false);
    assert.equal(latest.current(), false);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "requestIdleCallback", descriptor);
    else Reflect.deleteProperty(globalThis, "requestIdleCallback");
    invalidateTranscriptParseCache();
  }
});

test("idle scheduling and parser write failures never escape optional cache cleanup", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "requestIdleCallback");
  try {
    Object.defineProperty(globalThis, "requestIdleCallback", { configurable: true, value: () => { throw new Error("Idle scheduler unavailable"); } });
    const fallback = leaseTranscriptParseCache("scheduler:execution:e");
    let written = false;
    assert.doesNotThrow(() => finishTranscriptParseCacheLease(fallback, () => { written = true; }));
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(written, true);
    assert.equal(fallback.current(), false);
    Object.defineProperty(globalThis, "requestIdleCallback", { configurable: true, value: (callback: IdleRequestCallback) => {
      callback({ didTimeout: false, timeRemaining: () => 10 }); return 0;
    } });
    const failing = leaseTranscriptParseCache("writer:execution:e");
    assert.doesNotThrow(() => finishTranscriptParseCacheLease(failing, () => { throw new Error("Optional write failed"); }));
    assert.equal(failing.current(), false);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "requestIdleCallback", descriptor);
    else Reflect.deleteProperty(globalThis, "requestIdleCallback");
  }
});

test("LRU uses UTF-8 bytes, touches reads, replaces sizes and refuses oversized entries", () => {
  const cache = new BoundedLruCache<string, string>(utf8Bytes, 2, 12);
  assert.equal(utf8Bytes("中文🚀"), 10);
  assert.equal(utf8Bytes("\ud800"), new TextEncoder().encode("\ud800").length);
  cache.set("a", "中文").set("b", "abc");
  assert.equal(cache.byteSize, 9);
  cache.get("a"); cache.set("c", "🚀");
  assert.equal(cache.has("b"), false);
  assert.deepEqual([...cache.keys()], ["a", "c"]);
  cache.set("a", "x"); assert.equal(cache.byteSize, 5);
  cache.set("oversized", "a".repeat(13)); assert.equal(cache.has("oversized"), false);
  cache.delete("c"); assert.equal(cache.byteSize, 1);
  cache.clear(); assert.equal(cache.size, 0); assert.equal(cache.byteSize, 0);
});

test("uncached settled nodes render a loading spinner on the first frame", () => {
  executionTranscriptCache.clear();
  const execution = { id: "selected", status: "completed", outputBytes: 100 } as Execution;
  const html = renderToStaticMarkup(createElement(ExecutionTranscript, { runId: "run", execution }));
  assert.match(html, /transcript-loading\"/);
  assert.match(html, /role="status"/);
  executionTranscriptCache.set("run:selected", { text: "known\n", offset: 6, complete: true });
  const cached = renderToStaticMarkup(createElement(ExecutionTranscript, { runId: "run", execution }));
  assert.doesNotMatch(cached, /transcript-loading\"/);
  executionTranscriptCache.clear();
});

test("blank assistant text does not create live Planner rows", () => {
  const items: TranscriptItem[] = [
    { id: "first-tool", type: "tool_call", toolName: "bash", status: "success" },
    { id: "blank", type: "text", role: "assistant", content: "\n  " },
    { id: "second-tool", type: "tool_call", toolName: "read", status: "success" },
    { id: "private-thinking", type: "thinking", role: "assistant", content: "" },
  ];
  const html = renderToStaticMarkup(createElement(PlannerTranscript, { items, isPlanning: true, locked: false,
    draft: "", onDraftChange: () => {}, onUserResize: () => {} }));
  assert.doesNotMatch(html, /data-transcript-id="blank"/);
  for (const id of ["first-tool", "second-tool", "private-thinking"]) assert.match(html, new RegExp(`data-transcript-id="${id}"`));
});

test("Planner revision boundaries use visible row indices after blank text is removed", () => {
  const line = (event: unknown) => JSON.stringify(event) + "\n";
  const marker = (planningId: string) => line({ type: "pi_n_planning_source", planningId, startOffset: 0 });
  const tool = (id: string) => line({ type: "tool_execution_start", toolCallId: id, toolName: "bash", args: {} });
  const blank = line({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "\n" } });
  const output = marker("first") + blank + tool("opaque-id") + marker("second") + tool("tool-second");
  const html = renderToStaticMarkup(createElement(VirtualizedTranscript, { output, inline: true, settled: true,
    sourceOrder: ["first", "second"] }));
  // One visible folded card and one 10px row gap, regardless of the provider's ID.
  assert.match(html, new RegExp(`data-transcript-source-start="second" style="position:absolute;top:${FOLDED_CARD_HEIGHT + 10}px`));
  assert.doesNotMatch(html, /data-transcript-id="text_first_/);
});

const instanceHeaders = { "x-pi-n-instance": "11111111-1111-4111-8111-111111111111" };

test("successful delete and clear invalidate transcript caches", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ result: null }, { headers: instanceHeaders });
  try {
    executionTranscriptCache.set("deleted:one", { text: "a", offset: 1, complete: true });
    executionTranscriptCache.set("retained:two", { text: "b", offset: 1, complete: true });
    planningTranscriptCache.set("deleted:planner", { text: "c", offset: 1, complete: true });
    planningTranscriptCache.set("retained:planner", { text: "d", offset: 1, complete: true });
    await retentionApi.deleteRun("deleted");
    assert.equal(executionTranscriptCache.has("deleted:one"), false);
    assert.equal(executionTranscriptCache.has("retained:two"), true);
    assert.equal(planningTranscriptCache.has("deleted:planner"), false);
    assert.equal(planningTranscriptCache.has("retained:planner"), true);
    await retentionApi.clearHistory();
    assert.equal(executionTranscriptCache.size, 0);
    assert.equal(planningTranscriptCache.size, 0);
  } finally { globalThis.fetch = original; executionTranscriptCache.clear(); planningTranscriptCache.clear(); }
});

test("workspace deletion invalidates every backend-owned conversation only after commit", async () => {
  const original = globalThis.fetch;
  const controllers = [new AbortController(), new AbortController(), new AbortController()];
  const release = [
    registerTranscriptReader("execution", "workspace-one:node", controllers[0]),
    registerTranscriptReader("planning", "workspace-two:planner", controllers[1]),
    registerTranscriptReader("execution", "unrelated:node", controllers[2]),
  ];
  let reject = true;
  globalThis.fetch = async (url, init) => {
    if (url === "/api/operation_epoch") return Response.json({ result: null }, { headers: instanceHeaders });
    assert.equal(url, "/api/delete_workspace");
    assert.equal(JSON.parse(String(init?.body)).repository, "/workspace");
    return reject
      ? Response.json({ error: "workspace is active" }, { status: 400, headers: instanceHeaders })
      : Response.json({ result: ["workspace-one", "workspace-two"] }, { headers: instanceHeaders });
  };
  try {
    for (const run of ["workspace-one", "workspace-two", "unrelated"]) {
      executionTranscriptCache.set(`${run}:node`, { text: "node", offset: 4, complete: true });
      planningTranscriptCache.set(`${run}:planner`, { text: "planner", offset: 7, complete: true });
    }
    await assert.rejects(retentionApi.deleteWorkspace("/workspace"), /active/);
    assert.equal(executionTranscriptCache.size, 3);
    assert.equal(planningTranscriptCache.size, 3);
    assert.ok(controllers.every(controller => !controller.signal.aborted));
    reject = false;
    assert.deepEqual(await retentionApi.deleteWorkspace("/workspace"), ["workspace-one", "workspace-two"]);
    assert.deepEqual([...executionTranscriptCache.keys()], ["unrelated:node"]);
    assert.deepEqual([...planningTranscriptCache.keys()], ["unrelated:planner"]);
    assert.deepEqual(controllers.map(controller => controller.signal.aborted), [true, true, false]);
  } finally {
    globalThis.fetch = original;
    release.forEach(dispose => dispose());
    executionTranscriptCache.clear(); planningTranscriptCache.clear();
  }
});

test("Conversation invalidation cancels both kinds of readers without disturbing another Run", () => {
  const node = new AbortController(), planner = new AbortController(), other = new AbortController();
  const dispose = [registerTranscriptReader("execution", "left:node", node),
    registerTranscriptReader("planning", "left:view:revision", planner),
    registerTranscriptReader("planning", "other:view:revision", other)];
  try {
    invalidateTranscriptCaches("left");
    assert.equal(node.signal.aborted, true);
    assert.equal(planner.signal.aborted, true);
    assert.equal(other.signal.aborted, false);
  } finally { dispose.forEach(release => release()); }
});

test("Planner revisions are independently reused and scoped to their Conversation", () => {
  planningTranscriptCache.clear();
  try {
    planningTranscriptCache.set(planningTranscriptKey("run", "p1"), { text: "first\n", offset: 6, complete: true });
    assert.match(planningTranscript("run", ["p1", "p2"]).cachedOutput(), /first/);
    assert.equal(planningTranscript("other", ["p1"]).cachedOutput(), "");
    assert.equal(planningTranscriptCache.size, 1);
  } finally { planningTranscriptCache.clear(); }
});

test("an unavailable Planner prefix cannot read, compose or re-cache the abandoned assistant tail", async t => {
  const read = t.mock.method(transcriptApi, "getPlanningOutput", async () => { throw new Error("unexpected log read"); });
  const { signal } = new AbortController();
  const source = (...ends: (number | undefined)[]) => planningTranscript("cut-run", ["plan", "removed"], {
    livePlanningId: "plan", branch: plannerBranch(ends.map(end_offset => ({
      type: "planner_conversation_edited", old_instruction: "Repeat", planner_cut: {
        replacement: { planning_id: "new", request_id: "edit-313" },
        removed_planning_ids: ["removed"], removed_input_sequences: [2],
        prefix: { planning_id: "plan", request_id: "queued", end_offset },
      },
    }))),
  });
  const text = assistantEnd("discarded answer");
  const start = 10_000, end = start + utf8Bytes(text);
  const original = source(), missing = source(500, undefined), shorter = source(500, 120);
  assert.equal(new Set([original.key, missing.key, shorter.key, source(0).key]).size, 4);
  assert.deepEqual(missing.planningIds, ["plan"]);
  assert.equal(missing.activeLiveId, undefined);
  assert.equal(missing.fixed("plan"), true);
  try {
    for (const projection of [undefined, "summary", "cards"] as const) {
      const window = { text, start, end, total: end, settled: true, projection };
      original.store("plan", window);
      const segments = new Map([["plan", window], ["removed", window]]);
      for (const transcript of [missing, shorter]) {
        assert.equal(transcript.cachedOutput(), "");
        assert.equal(transcript.compose(segments), "");
        transcript.store("plan", window);
        transcript.store("removed", window);
        assert.equal(transcript.cached("plan", projection), null);
        assert.equal(transcript.cached("removed", projection), null);
        assert.equal(transcript.initial("plan", true)?.text ?? "", "");
      }
      const page = await missing.read("plan", { signal, projection, offset: start });
      assert.deepEqual([page.content, page.nextOffset, page.totalBytes, page.complete, page.running], ["", 0, 0, true, false]);
      assert.equal(original.cached("plan", projection)?.text, text, "the original trace is unchanged");
    }
    await assert.rejects(missing.hydrate("plan", [[0, 1]], signal));
    await assert.rejects(missing.read("removed", { signal }));
    assert.equal(read.mock.callCount(), 0);
  } finally { invalidateTranscriptCaches("cut-run"); }
});

test("Planner replay, handoff and summary agree on removed receipts without moving the next user cursor", () => {
  const ids = ["1", "2", "3", "4"].map(n => "11111111-1111-4111-8111-" + n.repeat(12));
  const frame = (request: string) => ["message_start", "message_end"].map(type => JSON.stringify({
    type, message: { role: "user", content: "重复", timestamp: 20, piNPlannerSteerId: request },
  }) + "\n").join("");
  const hidden = ids.slice(0, 3).map(frame).join("");
  const text = hidden + frame(ids[3]);
  const end = utf8Bytes(text);
  const events = [...ids.flatMap((request_id, i) => [
    { type: "planner_steer_submitted", planning_id: "p", sequence: 2 * i + 1, timestamp: 10, request_id },
    { type: "planner_steer_status", planning_id: "p", sequence: 2 * i + 2, timestamp: 30, request_id,
      status: ["failed", "withdrawn", "consumed", "consumed"][i] },
  ]), { type: "planner_conversation_edited", sequence: 9, timestamp: 40, planner_cut: {
    replacement: { planning_id: "new", request_id: "edit-362" },
    removed_planning_ids: [], removed_input_sequences: [5], prefix: { planning_id: "p", end_offset: end },
  } }];
  const branch = plannerBranch(events);
  const deliveries = indexExecutionEvents(events).planner;
  const source = planningTranscript("removed-input", ["p"], { branch, deliveries });
  try {
    for (const projection of [undefined, "summary", "cards"] as const) {
      const window = { text, start: 0, end, total: end, settled: true, projection };
      source.store("p", window);
      const output = source.compose(new Map([["p", window]]));
      for (const id of ids.slice(0, 3)) assert.ok(!output.includes(id), "retired frames stay out of the projection");
      assert.deepEqual(recordedPlannerTurns(output).map(row => row.steerId), [ids[3]]);
      const [segment] = splitPlanningSegments(output)!;
      const state = freshSegmentState(segment);
      const rows = parseTranscriptChunkLines(segment.text.split("\n"), state.items, state.pendingTools, state,
        { showUserTurns: true, skipFirstUser: false }).currentItems;
      assert.deepEqual(rows.map(row => [row.plannerSteerId, row.userTurnOffset]), [[ids[3], utf8Bytes(hidden)]]);
      assert.equal(source.cached("p", projection)?.text, text, "the raw cached window is not the visibility projection");
      assert.deepEqual([...branch.removedInputSequences], [5]);
    }
  } finally { invalidateTranscriptCaches("removed-input"); }
});

test("Planner prefix windows keep raw offsets across projections, paging, card hydration and cache reuse", async () => {
  const source = (end_offset: number) => planningTranscript("run", ["p1"], { livePlanningId: "p1", branch: plannerBranch([
    { type: "planner_conversation_edited", planner_cut: {
      replacement: { planning_id: "new", request_id: "edit-388" },
      removed_planning_ids: [], removed_input_sequences: [],
      prefix: { planning_id: "p1", request_id: "edited", end_offset } } },
  ]) });
  const original = transcriptApi.getPlanningOutput;
  const { signal } = new AbortController();
  const cursors: (number | undefined)[] = [];
  try {
    transcriptApi.getPlanningOutput = async (planningId, query) => {
      assert.equal(query.kind, "tail");
      cursors.push(query.before);
      return { planningId, role: "planner", startOffset: 0, nextOffset: query.before!, totalBytes: 800,
        content: query.before ? "小" : "", running: true, complete: false, projection: query.projection };
    };
    const transcript = source(500);
    assert.equal(transcript.activeLiveId, undefined);
    assert.equal(planningTranscript("run", ["p1"], { livePlanningId: "next" }).activeLiveId, undefined);
    assert.equal(planningTranscript("run", ["p1", "next"], { livePlanningId: "next" }).activeLiveId, "next");
    for (const projection of ["summary", "cards"] as const) {
      const page = await transcript.read("p1", { signal, projection });
      assert.deepEqual([page.totalBytes, page.nextOffset, page.complete, page.running], [500, 500, true, false]);
      const older = await transcript.read("p1", { signal, projection, before: 120 });
      assert.deepEqual([older.totalBytes, older.nextOffset, older.complete], [500, 120, false]);
      transcript.store("p1", { text: page.content, start: 0, end: 500, total: 500, settled: true, projection });
      const mounted = source(500).cached("p1", projection)!;
      assert.equal(mounted.text, "小");
      const shorter = source(120);
      assert.equal(shorter.compose(new Map([["p1", mounted]])), "", "projected bytes cannot prove a raw boundary");
      shorter.store("p1", mounted);
      assert.equal(shorter.cached("p1", projection), null);
      assert.equal(planningTranscript("run", ["p1"]).cached("p1", projection), null);
    }
    assert.equal((await source(0).read("p1", { signal, projection: "cards" })).totalBytes, 0);
    assert.equal((await transcript.read("p1", { signal, before: 700 })).nextOffset, 500);
    assert.deepEqual(cursors, [500, 120, 500, 120, 0, 500]);
    await assert.rejects(transcript.hydrate("p1", [[455, 505]], signal));
    transcriptApi.getPlanningOutput = async planningId => ({ planningId, role: "planner", startOffset: 500,
      nextOffset: 800, totalBytes: 800, content: "abandoned", running: false, complete: true, projection: "cards" });
    await assert.rejects(transcript.read("p1", { signal, projection: "cards" }));
    invalidateTranscriptCaches("run");
    assert.equal(transcript.initial("p1", true), null);
  } finally {
    transcriptApi.getPlanningOutput = original;
    planningTranscriptCache.clear();
  }
});

test("raw Worker stdout cannot hide a saved final assistant message", () => {
  const end = (text: string) => JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } }) + "\n";
  const delta = (text: string) => JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } }) + "\n";
  for (const output of [
    "stdout 中文🚀\n" + end("FAILED_END_COMPLETE"),
    "stdout 中文🚀\n" + delta("FAILED_") + end("FAILED_END_COMPLETE"),
    delta("FAILED_") + "interleaved stdout 中文🚀\n" + end("FAILED_END_COMPLETE"),
  ]) {
    const html = renderToStaticMarkup(createElement(VirtualizedTranscript, { output, inline: true }));
    assert.match(html, /END_COMPLETE/);
    assert.match(html, /中文🚀/);
  }
});

test("both transcript caches enforce entry and byte limits", () => {
  for (const cache of [executionTranscriptCache, planningTranscriptCache]) {
    cache.clear();
    for (let i = 0; i < 25; i++) cache.set(String(i), { text: "日志🚀", offset: 10, complete: true });
    assert.equal(cache.size, 20);
    assert.equal(cache.has("0"), false);
    assert.ok(cache.byteSize <= 30 * 1024 * 1024);
    cache.clear();
  }
});

test("final response tag and duplicate tail are suppressed when assistant message already exists", () => {
  const end = (text: string) => JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } }) + "\n";
  const output = end("我是 AI 编程助手") + "\n── Final response ──\n我是 AI 编程助手\n";
  const html = renderToStaticMarkup(createElement(VirtualizedTranscript, { output, inline: true }));
  assert.match(html, /我是 AI 编程助手/);
  assert.doesNotMatch(html, /Final response/);
  const occurrences = (html.match(/我是 AI 编程助手/g) || []).length;
  assert.equal(occurrences, 1);
});

test("final response tail is shown without delimiter tag when no assistant message was emitted", () => {
  const output = "some raw output\n── Final response ──\nDirect Final Answer\n";
  const html = renderToStaticMarkup(createElement(VirtualizedTranscript, { output, inline: true }));
  assert.match(html, /Direct Final Answer/);
  assert.doesNotMatch(html, /Final response/);
});

const parseHistory = (output: string, startOffset = 0, tailItems?: TranscriptItem[], source = "output") => {
  const state: ParseTranscriptChunkState = {
    source, byteOffset: startOffset, leadingFragment: startOffset > 0,
    inTagThinking: false, inFinalResponse: false, finalResponseSuppressed: false,
    seenFirstUser: false, pendingUserStart: false, assistantStartIndex: 0,
    userMessageStarts: new Set(), compacting: false,
  };
  return parseTranscriptChunkLines(output.slice(0, -1).split("\n"), [], new Map(), state,
    { showUserTurns: false, skipFirstUser: false }, tailItems).currentItems;
};
const assistantEnd = (text: string) => JSON.stringify({
  type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] },
}) + "\n";

const finalResponse = (answer: string) => "\n── Final response ──\n" + answer + "\n";
const releaseAnswer = (marker: string) => [
  "Published receipt and 中文交接.", "", "Offline repair verified. Stopped.", "",
  "```json", '{"next_state":{"offline_wire_contract_fixed":true,"paper_candidates":[]}}', "```", "", marker,
].join("\n");

test("reply end times survive replay without changing checkpoint identities", () => {
  const message = { role: "assistant", timestamp: 10, content: [{ type: "text", text: "Answer" }] };
  const items = parseHistory([
    { type: "message_end", message: { ...message, durationMs: 42 }, piNReceivedAt: 60 },
    { type: "message_end", message, piNReceivedAt: 70 },
    { type: "message", id: "record", message, timestamp: new Date(80).toISOString() },
    { type: "message_end", message },
  ].map(entry => JSON.stringify(entry)).join("\n") + "\n");
  assert.deepEqual(items.map(item => item.reply?.completedAt), [52, 70, 80, undefined]);
  assert.ok(items.every(item => item.reply?.checkpoint?.timestamp === 10));
});

test("compact tool summaries wait for the final output page before showing inline details", () => {
  const command = "rg -n some_long_argument src/services/transcriptLayout.ts";
  const call = (id: string) => [
    { type: "tool_execution_start", toolCallId: id, toolName: "bash", args: { command } },
    { type: "tool_execution_end", isError: false, toolCallId: id, toolName: "bash", result: { content: [] } },
  ].map(event => JSON.stringify(event) + "\n").join("");
  const render = (output: string, awaitingOutput: boolean) => renderToStaticMarkup(createElement(VirtualizedTranscript, {
    output, inline: true, cardsCollapsed: true, settled: true, awaitingOutput,
  }));
  const pending = render(call("a"), true);
  assert.match(pending, /activity-summary-text/);
  assert.ok(!pending.includes(command));
  assert.ok(!render(call("a") + call("b"), false).includes(command));
  assert.ok(render(call("a"), false).includes(command));

  const writing = JSON.stringify({ type: "tool_execution_start", toolCallId: "w", toolName: "write", args: { path: "new.ts" } }) + "\n";
  assert.match(render(writing, true), /aria-busy="true"/);
  assert.doesNotMatch(render(writing, false), /aria-busy="true"/);
});

test("/goal reviews and background Bash wakes show reply actions only after the visible turn finishes", () => {
  const line = (event: unknown) => JSON.stringify(event) + "\n";
  const answer = (timestamp: number, text: string) => line({ type: "message_end", message: {
    role: "assistant", timestamp, durationMs: 10, stopReason: "stop", content: [{ type: "text", text }],
  } });
  const render = (output: string, settled: boolean, awaitingOutput = false) => renderToStaticMarkup(
    createElement(ConversationBranches.Provider, { value: { runId: "run", branch: () => {} } },
      createElement(VirtualizedTranscript, { output, inline: true, showUserTurns: true, settled, awaitingOutput })));
  const first = answer(1000, "Initial answer");
  const goal = line({ type: "agent_end" }) + line({ type: "entry_appended", entry: {
    type: "custom_message", customType: "pi-goal-rail-follow-up", display: false, content: "Hidden review",
  } }) + line({ type: "agent_start" });
  const bash = line({ type: "agent_settled" }) + line({ type: "agent_start" }) + line({ type: "message_end",
    message: { role: "custom", customType: "bash-background-result", display: false, content: "Hidden result" } });
  assert.doesNotMatch(render(first, false), /reply-actions/);
  assert.doesNotMatch(render(first, true, true), /reply-actions/);
  const review = line({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [
    { type: "thinking", thinking: "Checking" }, { type: "text", text: "Rechecking the work" },
  ] } });
  // Stopping during a review must not bring back the earlier footer above it.
  assert.doesNotMatch(render(first + goal + review, true), /reply-actions/);
  for (const gap of [goal + review, bash, ""]) { // Compact history omits the hidden events entirely.
    const output = first + gap + answer(2000, "Verified answer");
    const html = render(output, true);
    assert.match(html, /Initial answer.*Verified answer.*reply-actions/s);
    assert.doesNotMatch(html, /Hidden review|Hidden result/);
    for (const name of ["reply-actions", "chat-message-copy-btn", "conversation-branch-icon"]) {
      assert.equal(html.split(name).length - 1, 1, name);
    }
    assert.ok(html.includes(new Date(2010).toISOString()));
  }
});

test("real user turns and Planner revisions retain independent reply actions during a continuation", () => {
  const first = assistantEnd("Earlier answer");
  const next = assistantEnd("Still working");
  const user = JSON.stringify({ type: "message", id: "next", message: { role: "user", content: "Follow up" } }) + "\n";
  const source = (planningId: string) => JSON.stringify({ type: "pi_n_planning_source", planningId, startOffset: 0 }) + "\n";
  for (const output of [first + user + next, source("a") + first + source("b") + next]) {
    const render = (settled: boolean) => renderToStaticMarkup(createElement(VirtualizedTranscript, {
      output, inline: true, settled, showUserTurns: true, liveSource: settled ? undefined : "b", cardsCollapsed: true,
    }));
    const live = render(false);
    assert.match(live, /Earlier answer.*reply-actions.*Still working/s);
    assert.equal(live.split("reply-actions").length - 1, 1);
    assert.equal(render(true).split("reply-actions").length - 1, 2);
  }
  const emptyRevision = source("a") + first + source("b");
  assert.match(renderToStaticMarkup(createElement(VirtualizedTranscript, {
    output: emptyRevision, inline: true, settled: false, liveSource: "b",
  })), /reply-actions/);
});

test("literal thinking tags stay inside the Markdown table during streaming, replay and copy", () => {
  const parts = ["| 问题 | 修复结果 |\n| --- | --- |\n| `", "<think>", "` 思考内容 | 记录首次可见回答 |", "\n\n### 验证结果"];
  const answer = parts.join("");
  for (const chunks of [[answer], parts]) {
    const live = chunks.map(delta => JSON.stringify({
      type: "message_update", assistantMessageEvent: { type: "text_delta", delta },
    }) + "\n").join("");
    assert.deepEqual(parseHistory(live).map(row => [row.type, row.content]), [["text", answer]]);
    const output = live + assistantEnd(answer);
    assert.deepEqual(parseHistory(output).map(row => [row.type, row.reply?.text]), [["text", answer]]);
    const html = renderToStaticMarkup(createElement(VirtualizedTranscript, { output, inline: true }));
    assert.match(html, /<td><code>&lt;think&gt;<\/code> 思考内容<\/td>\s*<td>记录首次可见回答<\/td>/);
  }
});

test("inline reasoning stays out of visible rows and copies across split tags, compact tails and session records", () => {
  const before = "示例 `<think>`: ";
  const hidden = "private `</thought>` details";
  const answer = `${before}<thought>${hidden}</thought>done <`;
  const delta = (delta: string) => JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta } }) + "\n";
  const expected = [["text", before], ["thinking", hidden], ["text", "done <"]];
  const stream = Array.from(answer, delta).join("");
  assert.deepEqual(parseHistory(stream).map(row => [row.type, row.content]), [...expected.slice(0, 2), ["text", "done "]]);
  for (const output of [stream + assistantEnd(answer), delta(before + "<thought>pri") + assistantEnd(answer),
    assistantEnd(answer), assistantEnd(answer).replace('"message_end"', '"message"')]) {
    const rows = parseHistory(output);
    assert.deepEqual(rows.map(row => [row.type, row.content]), expected);
    assert.equal(rows.at(-1)?.reply?.text, before + "done <");
  }
  const only = "<think>private</think>";
  assert.deepEqual(parseHistory(delta(only) + assistantEnd(only)).map(row => [row.type, row.content]), [["thinking", "private"]]);
  assert.equal(parseHistory(delta("literal <th") + '{"type":"agent_end"}\n')[0].content, "literal <th");
});

test("compact messages keep native and inline reasoning cards distinct", () => {
  const output = JSON.stringify({ type: "message_end", message: { role: "assistant", content: [
    { type: "thinking", thinking: "native" }, { type: "text", text: "<think>inline</think>answer" },
  ] } }) + "\n";
  const rows = parseHistory(output);
  assert.deepEqual(rows.map(row => row.content), ["native", "inline", "answer"]);
  assert.equal(new Set(rows.map(row => row.id)).size, rows.length);
  assert.equal(rows.at(-1)?.reply?.text, "answer");
});

test("a cold final-response copy filters reasoning, preserves code and retires when history loads", () => {
  const answer = "<think>```xml\n</think>\n```</think>Visible\n```xml\n<thought>\n```\nend <th";
  const copy = parseHistory(finalResponse(answer), 4096);
  assert.deepEqual(copy.map(row => row.content), ["Visible\n```xml\n<thought>\n```\nend <th"]);
  const older = parseHistory(assistantEnd(answer), 0, copy);
  assert.equal(copy.length, 0);
  assert.equal(older.at(-1)?.reply?.text, "Visible\n```xml\n<thought>\n```\nend <th");
  const only = "<think>private</think>";
  assert.deepEqual(parseHistory(assistantEnd(only) + finalResponse(only)).map(row => row.type), ["thinking"]);
});

test("a cached Markdown fence ignores indented closers and resumes real reasoning after the outer fence", () => {
  const { value, options } = parseCacheFixture();
  const delta = (delta: string) => JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta } });
  const code = "```markdown\n    ```\n<thought>\n```\n```<think>``` ";
  const first = delta(code + "<th");
  value.items = parseTranscriptChunkLines([first], [], new Map(), value.state, options).currentItems;
  value.text = first + "\n";
  value.parsedChars = value.text.length;
  writeTranscriptParse("tags", "output", value, options);
  const restored = readTranscriptParse("tags", "output", value.text, 0, options)!;
  const rows = parseTranscriptChunkLines([delta("ink>hidden</think>done")], restored.items, new Map(), restored.state, options).currentItems;
  assert.deepEqual(rows.map(row => [row.type, row.content]), [["text", code], ["thinking", "hidden"], ["text", "done"]]);
  invalidateTranscriptParseCache();
});

test("copying a completed reply never includes its inline reasoning", () => {
  const answer = "<think>not the answer, even after `</think>`</think>**Only this** `<thought>`";
  const delta = JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: answer } });
  const items = parseHistory(delta + "\n" + assistantEnd(answer));
  assert.deepEqual(items.filter(item => item.reply).map(item => item.reply!.text), ["**Only this** `<thought>`"]);
  const example = "Example: `<think>literal</think>`";
  assert.equal(parseHistory(assistantEnd(example))[0].reply?.text, example);
});

test("reply checkpoints distinguish repeated RPC answers and exclude tool preambles and reasoning", () => {
  const end = (timestamp: number, stopReason = "stop") => JSON.stringify({ type: "message_end", message: {
    role: "assistant", timestamp, stopReason, content: [{ type: "thinking", thinking: "not part of the answer" },
      { type: "text", text: "**same**" }, { type: "text", text: " answer" }],
  } }) + "\n";
  const items = parseHistory(end(10, "toolUse") + end(20) + end(30) + end(40, "aborted"));
  assert.deepEqual(items.filter(item => item.reply).map(item => [item.reply!.text, item.reply!.checkpoint?.timestamp]),
    [["**same** answer", 20], ["**same** answer", 30]]);
});

test("JSON in a final-response copy cannot escape duplicate suppression or expose feedback markers", () => {
  for (const marker of ["<ACCEPT>", "<FEEDBACK>"]) {
    const answer = releaseAnswer(marker);
    const output = assistantEnd(answer) + finalResponse(answer);
    const items = parseHistory(output);
    assert.equal(items.length, 1, "the entire runtime copy stays suppressed, including JSON and closing fences");
    assert.equal(items[0].content, answer);
    const html = renderToStaticMarkup(createElement(VirtualizedTranscript, { output, inline: true }));
    assert.equal((html.match(/Published receipt/g) || []).length, 1);
    assert.equal((html.match(/<pre>/g) || []).length, 1, "only the real JSON block renders, never an empty black bar");
    assert.match(html, /next_state/);
    assert.doesNotMatch(html, /ACCEPT|FEEDBACK|Final response/);
  }
});

test("cold final-response tails preserve JSON, blank lines and Markdown indentation across incremental reads", () => {
  const answer = [
    "First paragraph.  ", "Next line.", "", "- nested list", "  - child", "",
    "```json", '{"next_state":{"ready":true}}', '[1, 2]', '"value"', '42', 'null', 'true',
    '{"type":"message_end","message":{"role":"assistant","content":[]}}',
    "", "  {\"indented\": true}", "```", "", "    indented code", "", "<ACCEPT>",
  ].join("\n");
  const output = finalResponse(answer);
  const expected = parseHistory(assistantEnd(answer));
  const state: ParseTranscriptChunkState = {
    source: "output", byteOffset: 0, leadingFragment: false,
    inTagThinking: false, inFinalResponse: false, finalResponseSuppressed: false,
    seenFirstUser: false, pendingUserStart: false, assistantStartIndex: 0,
    userMessageStarts: new Set(), compacting: false,
  };
  let incremental: TranscriptItem[] = [];
  for (const rawLine of output.slice(0, -1).split("\n")) {
    incremental = parseTranscriptChunkLines([rawLine], incremental, new Map(), state,
      { showUserTurns: false, skipFirstUser: false }).currentItems;
  }
  for (const items of [parseHistory(output), incremental]) {
    assert.equal(items.length, 1);
    assert.equal(items[0].content, expected[0].content);
    assert.ok(items[0].finalResponseCopy);
    assert.equal(items[0].rawOutput, undefined);
  }
  const renderOutput = (output: string) => renderToStaticMarkup(createElement(VirtualizedTranscript, { output, inline: true }))
    .replace(/data-transcript-id="[^"]*"/g, 'data-transcript-id="row"');
  assert.equal(renderOutput(output), renderOutput(assistantEnd(answer)), "fallback and structured messages render identical Markdown");
});

test("an unidentified result cannot settle either of two tools with the same name", () => {
  const start = (toolCallId: string) => ({ type: "tool_execution_start", toolName: "write", toolCallId });
  const end = { type: "tool_execution_end", toolName: "write", isError: false, result: { content: "unidentified" } };
  const items = parseHistory([start("one"), start("two"), end, { ...end, toolCallId: "one" }]
    .map(event => JSON.stringify(event) + "\n").join(""));
  assert.deepEqual(items.map(item => [item.toolCallId, item.status]), [["one", "success"], ["two", "running"]]);
});

test("execution prose cannot restart event parsing or supply a tool verdict", () => {
  const state: ParseTranscriptChunkState = {
    source: "output", byteOffset: 0, leadingFragment: false,
    inTagThinking: false, inFinalResponse: false, finalResponseSuppressed: false,
    seenFirstUser: false, pendingUserStart: false, assistantStartIndex: 0,
    userMessageStarts: new Set(), compacting: false,
  };
  const event = { type: "tool_execution_end", toolCallId: "t", toolName: "write", result: { isError: false } };
  const answer = JSON.stringify({ type: "pi_n_planning_source", planningId: "example" }) + "\n"
    + JSON.stringify({ ...event, isError: false });
  const output = JSON.stringify(event) + finalResponse(answer);
  const { currentItems } = parseTranscriptChunkLines(output.trimEnd().split("\n"), [], new Map(), state,
    { executionId: "exec", showUserTurns: false, skipFirstUser: false });
  assert.equal(currentItems[0].status, "interrupted");
  assert.equal(currentItems[1].content, answer);
  assert.equal(state.source, "output");
});

test("planning source boundaries end final-response mode without consuming the next revision", () => {
  const answer = releaseAnswer("<ACCEPT>");
  const source = JSON.stringify({ type: "pi_n_planning_source", planningId: "next", startOffset: 0 }) + "\n";
  for (const prefix of ["", assistantEnd(answer)]) {
    const items = parseHistory(prefix + finalResponse(answer) + source + assistantEnd("Next revision"));
    assert.equal(items.length, 2);
    assert.equal(items[0].content, answer);
    assert.equal(items[1].content, "Next revision");
    assert.equal(items[1].finalResponseCopy, undefined);
  }
});

test("feedback tags intentionally quoted in code remain literal in final-response tails", () => {
  const answer = "Protocol example:\n\n```text\n<ACCEPT>\n<FEEDBACK>\n```\n\n<ACCEPT>";
  const html = renderToStaticMarkup(createElement(VirtualizedTranscript, { output: finalResponse(answer), inline: true }));
  assert.equal((html.match(/&lt;ACCEPT&gt;/g) || []).length, 1);
  assert.equal((html.match(/&lt;FEEDBACK&gt;/g) || []).length, 1);
  assert.equal((html.match(/<pre>/g) || []).length, 1);
});

test("repeated user rows retain distinct absolute UTF-8 cursors in full and paged transcripts", () => {
  const image = { type: "image", mimeType: "image/png", data: "aA==" };
  const start = (text: string) => JSON.stringify({ type: "message_start", message: { role: "user", content: [{ type: "text", text }, image] } }) + "\n";
  const end = (text: string) => JSON.stringify({ type: "message_end", message: { role: "user", content: [{ type: "text", text }] } }) + "\n";
  const prefix = assistantEnd("中文🚀 before the user turn");
  const first = start("继续") + end("继续") + assistantEnd("middle");
  const output = prefix + first + start("继续") + end("继续");
  for (const offset of [0, utf8Bytes(prefix + first)]) {
    const state: ParseTranscriptChunkState = {
      source: "output", byteOffset: offset, leadingFragment: false,
      inTagThinking: false, inFinalResponse: false, finalResponseSuppressed: false,
      seenFirstUser: false, pendingUserStart: false, assistantStartIndex: 0,
      userMessageStarts: new Set(), compacting: false,
    };
    const text = Buffer.from(output).subarray(offset).toString();
    const rows = parseTranscriptChunkLines(text.trimEnd().split("\n"), [], new Map(), state,
      { showUserTurns: true, skipFirstUser: false }).currentItems.filter(item => item.role === "user");
    assert.deepEqual(rows.map(item => item.userTurnOffset), offset === 0
      ? [utf8Bytes(prefix), utf8Bytes(prefix + first)] : [offset]);
    assert.ok(rows.every(row => row.images?.length === 1 && row.images[0].data === image.data), 'retained prefix rows keep their image payloads');
  }
});

test("prepending a Planner user start replaces the isolated end cursor without swallowing the next turn", () => {
  const user = (type: string, piNByteOffset: number) => JSON.stringify({ type, piNByteOffset,
    message: { role: "user", content: "same", timestamp: 5 } });
  const options = { showUserTurns: true, skipFirstUser: false };
  const tail = freshSegmentState({ source: "revision", startOffset: 900, text: "" });
  const rows = parseTranscriptChunkLines([user("message_end", 900), user("message", 1200)], [],
    tail.pendingTools, tail, options).currentItems;
  assert.deepEqual(rows.map(row => row.userTurnOffset), [900, 1200]);
  const joined = parsePrependedTranscriptChunk([user("message_start", 600)], 300, rows, tail.pendingTools, tail, options);
  assert.deepEqual(joined.map(row => [row.source, row.userTurnOffset]), [["revision", 600], ["revision", 1200]]);
});

test("replayed user bubbles use the recorded send time, never the replay time", () => {
  const sent = new Date(2026, 0, 1, 9, 5);
  const output = [
    { type: "message_start", message: { role: "user", content: "Live", timestamp: sent.getTime() } },
    { type: "message", id: "saved", timestamp: sent.toISOString(), message: { role: "user", content: "Saved" } },
    { type: "message", id: "repeat", message: { role: "user", content: "Saved", timestamp: sent.getTime() + 60000 } },
    { type: "message", id: "unknown", message: { role: "user", content: "Unknown" } },
  ].map(event => JSON.stringify(event)).join("\n") + "\n";
  const html = renderToStaticMarkup(createElement(VirtualizedTranscript, { output, inline: true, showUserTurns: true, skipFirstUser: false }));
  assert.match(html, /Unknown/);
  assert.deepEqual([...html.matchAll(/<time [^>]*>([^<]*)<\/time>/g)].map(match => match[1]), ["09:05", "09:05", "09:06"]);
  const state = freshSegmentState({ source: "planner", startOffset: 0, text: output });
  const rows = parseTranscriptChunkLines(output.trimEnd().split("\n"), [], new Map(), state,
    { showUserTurns: true, skipFirstUser: false }).currentItems;
  assert.deepEqual(rows.map(row => row.piMessageTimestamp), [sent.getTime(), undefined, sent.getTime() + 60000, undefined]);
});

test("only requested user turns render inline without replaying the task turn", () => {
  const output = [
    { type: "message", id: "task", message: { role: "user", content: [{ type: "text", text: "2" }] } },
    { type: "message", id: "a1", message: { role: "assistant", content: [{ type: "text", text: "exploring" }] } },
    { type: "message_start", piNRequestId: "steer", message: { role: "user", content: [{ type: "text", text: "你在尝试干嘛" }] } },
    { type: "message", id: "a2", message: { role: "assistant", content: [{ type: "text", text: "answer" }] } },
  ].map(event => JSON.stringify(event)).join("\n") + "\n";
  const state: ParseTranscriptChunkState = {
    source: "output", byteOffset: 0, leadingFragment: false,
    inTagThinking: false, inFinalResponse: false, finalResponseSuppressed: false,
    seenFirstUser: false, pendingUserStart: false, assistantStartIndex: 0,
    userMessageStarts: new Set(), compacting: false,
  };
  const items = parseTranscriptChunkLines(output.slice(0, -1).split("\n"), [], new Map(), state,
    { showUserTurns: true, skipFirstUser: false, onlyTaggedUserTurns: true, userTurnRequestIds: ["steer"] }).currentItems;
  assert.deepEqual(items.map(item => [item.role, item.content]), [
    ["assistant", "exploring"],
    ["user", "你在尝试干嘛"],
    ["assistant", "answer"],
  ]);
});

test("prepending across a large agent_end removes only the final-response copy, not real repeated replies", () => {
  const answer = "集成节点已完成 PASS 🚀\n\n## 验证\n\n| 文件 | 结果 |\n|---|---|\n| a.py | 通过 |\n\n" + releaseAnswer("<ACCEPT>");
  // agent_end repeats the session and can exceed both the initial tail and an older page.
  const output = assistantEnd(answer) + assistantEnd(answer)
    + JSON.stringify({ type: "agent_end", messages: [{ padding: "x".repeat(2 * 1024 * 1024) }] }) + "\n"
    + JSON.stringify({ type: "pi_n_process_exited", success: true }) + "\n"
    + "\n── Final response ──\n" + answer + "\n";
  const bytes = Buffer.from(output);
  let start = bytes.length - 512 * 1024;
  let items = parseHistory(bytes.subarray(start).toString(), start);
  const count = () => items.filter(item => item.type === "text" && item.content?.includes("集成节点已完成")).length;
  assert.equal(count(), 1); // Fallback stays visible until its structured message is available.
  let prepends = 0;
  while (start > 0) {
    const next = Math.max(0, start - 1024 * 1024);
    // Match the component's prepend path: finish the split junction line,
    // parse only older bytes and merge with the retained tail rows.
    const firstNewline = bytes.indexOf(10, start);
    const prefix = bytes.subarray(next, firstNewline + 1).toString();
    const older = parseHistory(prefix, next, items);
    items = [...older, ...items];
    start = next;
    prepends++;
    if (start > 0) assert.equal(count(), 1);
  }
  assert.equal(prepends, 2);
  assert.equal(count(), 2); // Two actual messages, not three copies including the runtime tail.
  assert.deepEqual(items.map(item => item.content), parseHistory(output).map(item => item.content));
});

test("prepend reconciliation preserves unrelated final responses, sources and ordinary stdout", () => {
  for (const source of ["output", "planner-revision"]) {
    const answer = "PASS\n\nDetails 中文🚀";
    const fallback = "split-json-fragment\n── Final response ──\n" + answer + "\n";
    const start = utf8Bytes(assistantEnd(answer));
    const items = parseHistory(fallback, start, undefined, source);
    const saved = items[0];
    parseHistory(assistantEnd("Different answer"), 0, items, source);
    assert.equal(items[0], saved);
    parseHistory(assistantEnd(answer), 0, items, "another-source");
    assert.equal(items[0], saved);
    parseHistory(assistantEnd(answer), start + utf8Bytes(fallback), items, source);
    assert.equal(items[0], saved); // A later identical message is not the origin of this tail.
    const raw = parseHistory(answer + "\n");
    items.push(...raw);
    parseHistory(assistantEnd(answer), 0, items, source);
    assert.deepEqual(items, raw); // Only the provenance-marked runtime copy is removed.
  }
});

test("execution transcript cache round-trip preserves steerOffsets and steerOffsetsAuthoritative", () => {
  const window = {
    text: "tail-bytes\n",
    start: 100_000,
    end: 100_011,
    total: 100_011,
    settled: true,
    steerOffsets: { "req-before": 5_000, "req-inside": 100_000 },
    steerOffsetsAuthoritative: true,
  };
  const restored = transcriptFromCache(cacheTranscriptWindow(window));
  assert.deepEqual(restored, window);
});

