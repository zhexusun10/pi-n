import assert from "node:assert/strict";
import test from "node:test";
import { appendTranscriptPage, coversTranscriptWindow, prependTranscriptPage, renderTranscriptWindow, retainTranscriptCoverage, targetTranscriptProjection, windowFromPage } from "../src/services/transcriptWindow.ts";
import { cancelTranscriptReaders, executionTranscriptCache, invalidateTranscriptCaches, registerTranscriptReader } from "../src/services/transcriptCache.ts";
import { transcriptAutoFillBudget, TranscriptAutoFillBudget } from "../src/services/transcriptPaging.ts";
import { activitySummaryAnchor, matchActivitySummary, retainedRowAnchor, rowOffsets, stabilizeActivitySummaryIds, visibleTranscriptRows } from "../src/services/transcriptLayout.ts";
import { applyPlannerToolExecutionEnd, initialPlannerStream } from "../src/services/plannerStream.ts";
import { summarizeActivityGroup } from "../src/services/activitySummary.ts";
import { applyHydratedCardPatches, collectHydrationRanges, extractHydratedCardPatches, hydrationKeyForItem, isItemHydrated } from "../src/services/cardHydration.ts";
import { parseTranscriptChunkLines } from "../src/services/transcriptParser.ts";
import { freshState } from "./fixtures/transcript.ts";
import { translate } from "../src/i18n/index.ts";
import type { TranscriptItem } from "../src/types.ts";

const page = (content: string, start: number, total: number) => ({ content, startOffset: start,
  nextOffset: start + Buffer.byteLength(content), totalBytes: total });

test("older and live requests retain independent byte cursors in either completion order", () => {
  for (const order of ["older-first", "live-first"]) {
    const total = Buffer.byteLength("old中文🚀new");
    let window = windowFromPage(page("中文🚀", 3, total), false);
    if (order === "older-first") {
      window = prependTranscriptPage(window, page("old", 0, total));
      window = appendTranscriptPage(window, page("new", 13, total), true);
    } else {
      window = appendTranscriptPage(window, page("new", 13, total), true);
      window = prependTranscriptPage(window, page("old", 0, total));
    }
    assert.equal(window.start, 0);
    assert.equal(window.end, total);
    assert.equal(window.text, "old中文🚀new");
    assert.equal(renderTranscriptWindow(window), "old中文🚀new\n");
    assert.equal(window.text.endsWith("\n"), false, "the cache never contains a synthetic byte");
  }
});

test("card upgrades must cover both ends of the latest mounted window", () => {
  const summary = windowFromPage({ content: "small", projection: "summary", startOffset: 10, nextOffset: 90, totalBytes: 90 }, false);
  const details = { summary: false, cards: true };
  assert.equal(targetTranscriptProjection(summary, details), "cards");
  const stale = windowFromPage(page("x".repeat(80), 0, 80), false);
  assert.equal(coversTranscriptWindow(stale, summary), false, "loading older bytes cannot undo a live append");
  const short = windowFromPage(page("x".repeat(80), 20, 100), false);
  const retained = retainTranscriptCoverage(short, summary);
  assert.deepEqual(retained, { ...summary, keepProjection: true, total: 100 });
  const appended = appendTranscriptPage(retained, {
    content: "new", projection: "summary", startOffset: 90, nextOffset: 100, totalBytes: 100,
  }, true);
  assert.equal(appended.text, "smallnew");
  assert.equal(targetTranscriptProjection(appended, details), "summary");
  const wider = windowFromPage(page("x".repeat(100), 0, 100), true);
  assert.equal(retainTranscriptCoverage(wider, summary), wider);
});

test("empty live pages, gaps, stale cursors and malformed byte ranges are distinguished", () => {
  const window = windowFromPage(page("中文", 4, 10), false);
  assert.equal(appendTranscriptPage(window, page("", 10, 10), false).start, 4);
  assert.throws(() => appendTranscriptPage(window, page("x", 8, 12), false));
  assert.throws(() => prependTranscriptPage(window, page("bad", 0, 10)));
  assert.throws(() => windowFromPage({ ...page("中文", 0, 6), nextOffset: 5 }, false));
});

test("transcript cursors reject invalid metadata before caching or scheduling another read", () => {
  for (const field of ["startOffset", "nextOffset", "totalBytes"] as const) {
    for (const value of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "1", null]) {
      const invalid = { ...page("", 0, 0), [field]: value };
      assert.throws(() => windowFromPage(invalid as unknown as Parameters<typeof windowFromPage>[0], false),
        /Invalid transcript byte range/, `${field}=${String(value)}`);
    }
  }
  // A huge but exact cursor is valid; the limit is precision, not log size.
  assert.equal(windowFromPage(page("", Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER), true).end, Number.MAX_SAFE_INTEGER);
  assert.throws(() => windowFromPage({ content: "中文", nextOffset: 10, totalBytes: 10 } as any, true),
    /Invalid transcript byte range/, "pages must carry their explicit start cursor");
});

test("a small tail of a huge log is cached by retained bytes, not its absolute cursor", () => {
  executionTranscriptCache.clear();
  const offset = 100 * 1024 * 1024;
  executionTranscriptCache.set("huge:tail", { text: "中文🚀", offset, startOffset: offset - 10, totalBytes: offset, complete: false });
  assert.equal(executionTranscriptCache.has("huge:tail"), true);
  assert.equal(executionTranscriptCache.byteSize, 10);
  executionTranscriptCache.clear();
});

test("automatic history reservations share a viewport budget across concurrent attempts", () => {
  const budget = new TranscriptAutoFillBudget(100);
  budget.charge(20); // The visible initial tail is part of this viewport's work.
  const first = budget.reserve(60)!;
  const second = budget.reserve(60)!;
  assert.equal(first.bytes, 60);
  assert.equal(second.bytes, 20);
  assert.equal(budget.reserve(4), null, "concurrent requests cannot each spend the full budget");
  first.finish(68); // Bounded chunk look-behind is charged too.
  second.finish(); // An aborted/failed request releases its reservation.
  assert.equal(budget.remaining, 12);
  second.finish(500);
  assert.equal(budget.remaining, 12, "cleanup is idempotent");
  const gesture = new Event("wheel");
  budget.renew(gesture);
  budget.charge(25);
  budget.renew(gesture);
  assert.equal(budget.remaining, 75, "one bubbling gesture renews all readers only once");
  const pending = budget.reserve(50)!;
  budget.renew(new Event("wheel"));
  assert.equal(budget.remaining, 50, "a new gesture cannot forget outstanding requests");
  pending.finish(50);
  assert.equal(budget.remaining, 50);
});

test("an exhausted automatic budget never blocks explicit history pages or retries", () => {
  const budget = new TranscriptAutoFillBudget(100);
  budget.charge(100);
  assert.equal(budget.reserve(40), null);
  const requested = budget.reserve(40, true)!;
  assert.equal(requested.bytes, 40, "a scrollbar/read request is not an automatic fill");
  assert.equal(budget.reserve(4), null, "explicit work cannot reopen automatic quota");
  requested.finish(); // A failed page can be retried without another gesture.
  const retry = budget.reserve(40, true)!;
  retry.finish(40);
  assert.equal(budget.remaining, 0);
  assert.equal(budget.reserve(4), null);
  budget.renew(new Event("wheel"));
  assert.equal(budget.remaining, 100);
});

test("reusing a scroller for another conversation does not inherit an exhausted budget", () => {
  let view = "node-a";
  const scroller = { closest: () => ({ dataset: { transcriptBudgetKey: view } }) } as unknown as HTMLElement;
  const first = transcriptAutoFillBudget(scroller);
  first.charge(first.maximum);
  assert.equal(transcriptAutoFillBudget(scroller).remaining, 0);
  view = "node-b";
  const second = transcriptAutoFillBudget(scroller);
  assert.notEqual(second, first);
  assert.equal(second.remaining, second.maximum);
  first.charge(100);
  assert.equal(second.remaining, second.maximum, "a late old reservation cannot charge the new view");
});

test("navigation cancels readers while bounded windows survive, but deletion invalidates both", () => {
  executionTranscriptCache.clear();
  executionTranscriptCache.set("recent:exec", { text: "cached", offset: 6, complete: true });
  const controller = new AbortController();
  const unregister = registerTranscriptReader("execution", "recent:exec", controller);
  try {
    cancelTranscriptReaders("other");
    assert.equal(controller.signal.aborted, false);
    cancelTranscriptReaders("recent");
    assert.equal(controller.signal.aborted, true);
    assert.equal(executionTranscriptCache.get("recent:exec")?.text, "cached");
    invalidateTranscriptCaches("recent");
    assert.equal(executionTranscriptCache.has("recent:exec"), false);
  } finally { unregister(); executionTranscriptCache.clear(); }
});

test("blank assistant rows do not consume layout or move revision boundaries", () => {
  const rows: TranscriptItem[] = [
    { id: "blank-start", type: "text", role: "assistant", content: "\n" },
    { id: "private-thinking", type: "thinking", role: "assistant", content: "" },
    { id: "blank-middle", type: "text", role: "assistant", content: "  \t" },
    { id: "answer", type: "text", role: "assistant", content: "  answer" },
    { id: "user", type: "text", role: "user", content: "" },
    { id: "error", type: "system", role: "assistant", isError: true, content: "" },
    { id: "blank-end", type: "text", role: "assistant", content: "" },
  ];
  const starts = new Map([["first", 0], ["second", 2], ["third", 5], ["empty", 7]]);
  const projected = visibleTranscriptRows(rows, starts);
  assert.deepEqual(projected.rows.map(row => row.id), ["private-thinking", "answer", "user", "error"]);
  assert.deepEqual([...projected.starts], [["first", 0], ["second", 1], ["third", 3], ["empty", 4]]);
  assert.equal(rows.length, 7, "the parser's rows must not be mutated");
  assert.equal(rows[2].content, "  \t");
  const completed = rows.map(row => row.id === "blank-middle" ? { ...row, content: `${row.content}continued` } : row);
  assert.deepEqual(visibleTranscriptRows(completed, starts).rows.map(row => row.id),
    ["private-thinking", "blank-middle", "answer", "user", "error"], "a later delta reveals the same row");
  const alreadyVisible = projected.rows;
  assert.equal(visibleTranscriptRows(alreadyVisible).rows, alreadyVisible, "unchanged rows retain their identity");
});

test("consecutive transcript errors fold into one display row without mutating source rows", () => {
  const errors: TranscriptItem[] = [
    { id: "before", type: "text", role: "assistant", content: "before" },
    { id: "err-1", type: "system", role: "assistant", isError: true, content: "503 first" },
    { id: "err-2", type: "text", role: "assistant", status: "error", content: "503 second" },
    { id: "err-3", type: "system", isError: true, content: "502 latest" },
    { id: "after", type: "text", role: "assistant", content: "after" },
  ];
  const projected = visibleTranscriptRows(errors, new Map([["later-source", 4]]));
  assert.deepEqual(projected.rows.map(row => row.id), ["before", "err-1", "after"]);
  assert.deepEqual(projected.rows[1].errorItems?.map(row => row.content), ["503 first", "503 second", "502 latest"]);
  assert.deepEqual([...projected.starts], [["later-source", 2]]);
  assert.equal(errors[1].errorItems, undefined, "projection does not annotate parser-owned rows");

  const split = visibleTranscriptRows(errors.slice(1, 3), new Map([["next-revision", 1]]));
  assert.equal(split.rows.length, 2, "errors from separate transcript revisions stay separate");
  assert.equal(split.rows.some(row => row.errorItems), false);
});

test("prepend anchors use retained row identity and ignore simultaneous live growth", () => {
  const before = ["a", "b", "c"];
  const after = ["old-1", "old-2", ...before, "live-1", "live-2"];
  const heights = new Map(after.map(id => [id, 100]));
  assert.deepEqual(retainedRowAnchor(before, after, rowOffsets(before, heights), rowOffsets(after, heights), 110),
    { id: "b", delta: 200 });
  const withoutSplitRow = ["old", "b", "c"];
  assert.deepEqual(retainedRowAnchor(before, withoutSplitRow, rowOffsets(before, heights), rowOffsets(withoutSplitRow, heights), 0),
    { id: "b", delta: 72 - 100 });
});

test("an inserted page anchors the first visible row it moved, not an unchanged row above it", () => {
  // A composed Planner conversation inserts a loaded page of the later revision
  // below the turn that precedes it. The preceding turn's rows keep their
  // offset, so anchoring them would leave the rows the reader is actually
  // looking at to be dragged down by the inserted block.
  const before = ["previous", "review-1", "review-2", "review-3"];
  const after = ["previous", "older-1", "older-2", "review-1", "review-2", "review-3"];
  const heights = new Map(before.map(id => [id, 100]));
  const beforeOffsets = rowOffsets(before, heights), afterOffsets = rowOffsets(after, heights);
  assert.deepEqual(retainedRowAnchor(before, after, beforeOffsets, afterOffsets, 0, 400),
    { id: "review-1", delta: 144 });
  // A change entirely below the viewport did not move anything the reader can
  // see, so it must not scroll them at all.
  assert.equal(retainedRowAnchor(before, after, beforeOffsets, afterOffsets, 0, 100), null);
});

test("summary-only transcript windows validate raw byte offsets without requiring raw byte length equality", () => {
  const summaryPage = {
    content: '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Hi"}]}}\n',
    startOffset: 1000,
    nextOffset: 50000,
    totalBytes: 50000,
    projection: "summary",
  };
  assert.throws(() => windowFromPage({ ...summaryPage, projection: "unsupported" }, false), /Unsupported transcript projection/);
  const win = windowFromPage(summaryPage, false);
  assert.equal(win.projection, "summary");
  assert.equal(win.start, 1000);
  assert.equal(win.end, 50000);

  const appended = appendTranscriptPage(win, {
    content: '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Next"}]}}\n',
    startOffset: 50000,
    nextOffset: 80000,
    totalBytes: 80000,
    projection: "summary",
  }, true);
  assert.equal(appended.end, 80000);
  assert.equal(appended.projection, "summary");

  const prepended = prependTranscriptPage(appended, {
    content: '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Old"}]}}\n',
    startOffset: 0,
    nextOffset: 1000,
    totalBytes: 80000,
    projection: "summary",
  });
  assert.equal(prepended.start, 0);
  assert.throws(
    () => appendTranscriptPage(win, { content: "abc", startOffset: 50000, nextOffset: 50003, totalBytes: 50003 }, true),
    /Mismatched transcript projection/,
  );
});

test("collapseCards folds cards into Codex-style summaries between model text and revision boundaries", () => {
  const rows: TranscriptItem[] = [
    { id: "user-1", type: "text", role: "user", content: "Inspect the repo" },
    { id: "think-1", type: "thinking", role: "assistant", content: "Check files", status: "success" },
    { id: "tool-1", type: "tool_call", toolName: "bash", args: { command: "cat docs/index.md" }, status: "success" },
    { id: "text-1", type: "text", role: "assistant", content: "First summary paragraph." },
    { id: "tool-2", type: "tool_call", toolName: "read", args: { path: "package.json" }, status: "success" },
    { id: "tool-3", type: "tool_call", toolName: "bash", args: { command: "npm test" }, status: "success" },
    { id: "tool-4", type: "tool_call", toolName: "bash", args: { command: "npm run check" }, status: "success" },
    { id: "text-2", type: "text", role: "assistant", content: "Second summary paragraph." },
    { id: "err-1", type: "system", role: "assistant", isError: true, content: "503 first" },
    { id: "err-2", type: "system", role: "assistant", isError: true, content: "502 second" },
    { id: "div-1", type: "divider" },
    { id: "think-2", type: "thinking", role: "assistant", content: "Reviewing", status: "running" },
  ];
  const starts = new Map([["rev-1", 0], ["rev-2", 10]]);
  const projected = visibleTranscriptRows(rows, starts, { collapseCards: true });

  assert.deepEqual(
    projected.rows.map(row => [row.id, row.type]),
    [
      ["user-1", "text"],
      ["summary_think-1", "activity_summary"],
      ["text-1", "text"],
      ["summary_tool-2", "activity_summary"],
      ["text-2", "text"],
      ["summary_err-1", "activity_summary"],
      ["div-1", "divider"],
      ["summary_think-2", "activity_summary"],
    ],
  );
  assert.equal(projected.rows[1].summaryItems?.length, 2);
  assert.equal(projected.rows[3].summaryItems?.length, 3);
  assert.equal(projected.rows[5].summaryItems?.length, 1);
  assert.equal(projected.rows[5].summaryItems?.[0].errorItems?.length, 2);
  assert.equal(projected.rows[7].status, "running");
  assert.deepEqual([...projected.starts], [["rev-1", 0], ["rev-2", 6]]);
  assert.equal(rows[1].summaryItems, undefined, "source rows must remain unmutated");

  // Settling a running group after a non-collapsible row keeps the exact same
  // summary ID so clicking to expand a live group never collapses it on settle.
  const whileRunning = visibleTranscriptRows([
    { id: "text-0", type: "text", role: "assistant", content: "Start" },
    { id: "think-run", type: "thinking", role: "assistant", content: "Working", status: "success" },
    { id: "call-run", type: "tool_call", toolCallId: "call-run", toolName: "bash", args: { command: "ls" }, status: "running" },
  ], undefined, { collapseCards: true });
  const afterSettled = visibleTranscriptRows([
    { id: "text-0", type: "text", role: "assistant", content: "Start" },
    { id: "think-run-new-offset", type: "thinking", role: "assistant", content: "Working", status: "success" },
    { id: "call-run", type: "tool_call", toolCallId: "call-run", toolName: "bash", args: { command: "ls" }, status: "success" },
    { id: "text-after", type: "text", role: "assistant", content: "Done" },
  ], undefined, { collapseCards: true });
  assert.equal(whileRunning.rows[1].id, "summary_call-run");
  assert.equal(afterSettled.rows[1].id, "summary_call-run");

  // Prepending older cards into a leading collapsed group keeps its summary ID
  // stable (keyed by last item) so scroll anchoring never unmounts or flickers it.
  const tailOnly = visibleTranscriptRows(rows.slice(1, 4), undefined, { collapseCards: true });
  const withPrepended = visibleTranscriptRows([
    { id: "tool-0", type: "tool_call", toolName: "read", args: { path: "README.md" }, status: "success" },
    ...rows.slice(1, 4),
  ], undefined, { collapseCards: true });
  assert.equal(tailOnly.rows[0].id, "summary_tool-1");
  assert.equal(withPrepended.rows[0].id, "summary_tool-1");
  assert.equal(withPrepended.rows[0].summaryItems?.length, 3);
});

test("expanded summaries remap by child overlap before using a stale ordinal", () => {
  const item = (id: string): TranscriptItem => ({
    id,
    type: "thinking",
    role: "assistant",
    content: id,
    status: "success",
  });
  const target = {
    id: "summary-new-offset",
    type: "activity_summary" as const,
    role: "assistant" as const,
    summaryItems: [item("target-a"), item("target-b"), item("target-c")],
  };
  const summaries: TranscriptItem[] = [
    { id: "summary-new-group", type: "activity_summary", role: "assistant", summaryItems: [item("new-group")] },
    target,
    { id: "summary-old-neighbor", type: "activity_summary", role: "assistant", summaryItems: [item("neighbor")] },
  ];
  const matched = matchActivitySummary(summaries, {
    toolCallIds: [],
    itemIds: ["target-a", "target-b"],
    ordinalFromEnd: 0,
  });
  assert.equal(matched, target, "new groups must not redirect an expanded strip to the old ordinal's row");
});

test("summarizeActivityGroup retains search queries, batches and Parallel objectives", () => {
  for (const args of [
    { query: "Find official documentation" },
    { query: ["Find official documentation", "API examples"] },
    { objective: "Find official\ndocumentation", search_queries: ["official API documentation"] },
    { objective: "Find official documentation", urls: ["https://example.com"] },
  ]) {
    const summary = summarizeActivityGroup([
      { id: "search", type: "tool_call", toolName: "web_search", status: "success", args },
    ]);
    assert.equal(summary.icon, "web");
    assert.ok(summary.text.includes("Find official documentation"));
  }
});

test("collapsed activity summaries distinguish writes from edits", () => {
  const zh = (key: string, ...values: unknown[]) => translate("zh-CN", key, ...values);
  const en = (key: string, ...values: unknown[]) => translate("en", key, ...values);
  const write: TranscriptItem = {
    id: "w1", type: "tool_call", toolName: "Write", args: { path: "src/new.ts" }, status: "success",
  };
  const edit: TranscriptItem = { ...write, id: "e1", toolName: "edit" };

  const single = summarizeActivityGroup([write], zh);
  assert.equal(single.icon, "write");
  assert.equal(single.text, "写入 src/new.ts");
  assert.equal(summarizeActivityGroup([edit], zh).text, "编辑 src/new.ts");
  assert.equal(summarizeActivityGroup([write], en, { isOpen: true }).text, "Wrote 1 file");
  assert.equal(summarizeActivityGroup([{ ...write, args: {} }], zh).text, "写入 1 个文件");

  const running: TranscriptItem = { ...write, status: "running", toolPhase: "executing" };
  assert.equal(summarizeActivityGroup([running], en).text, "Writing…");
  const generating: TranscriptItem = { ...running, toolPhase: "generating", args: {} };
  assert.equal(summarizeActivityGroup([generating], en).text, "Writing…");
  assert.equal(summarizeActivityGroup([write, { ...generating, id: "w2" }], zh).text, "写入 1 个文件");
  assert.equal(summarizeActivityGroup([
    write,
    { ...write, id: "w2", args: { path: "./src/new.ts" } },
    { ...write, id: "w3", args: { path: "src/other.ts" } },
    edit,
  ], en).text, "Wrote 2 files · Edited 1 file");
});

test("read images stay separate in live and compact history, including adjacent and extensionless reads", () => {
  const zh = (key: string, ...values: unknown[]) => translate("zh-CN", key, ...values);
  const image = { type: "image", mimeType: "image/png", omitted: true };
  const snapshot = { ...image, piNReadImageId: "a".repeat(40) };
  const calls = [
    { toolCallId: "text", result: { content: [{ type: "text", text: "Read image file [image/png]" }] } },
    { toolCallId: "failed", isError: true, result: { content: [snapshot] } },
    { toolCallId: "snapshot", result: { content: [snapshot] }, piNBodyOmitted: true, piNRawRange: [100, 300] },
    { toolCallId: "missing", result: { content: [image] } },
  ];
  const lines = calls.flatMap(call => [
    JSON.stringify({ type: "tool_execution_start", toolName: "read", toolCallId: call.toolCallId,
      args: { path: call.toolCallId === "text" ? "note.png" : "shot" } }),
    JSON.stringify({ type: "tool_execution_end", isError: false, toolName: "read", ...call }),
  ]);
  const state = freshState("exec");
  const { currentItems } = parseTranscriptChunkLines(lines, [], new Map(), state, { showUserTurns: false, skipFirstUser: false });
  assert.deepEqual(currentItems.map(item => item.readImage), [
    undefined, undefined, { kind: "snapshot", id: snapshot.piNReadImageId }, { kind: "unavailable" },
  ]);
  assert.equal(currentItems[2].resultOmitted, true);
  const { rows } = visibleTranscriptRows(currentItems, new Map(), { collapseCards: true, live: true });
  assert.deepEqual(rows.map(row => row.summaryItems?.map(child => child.toolCallId)),
    [["text", "failed"], ["snapshot"], ["missing"]]);
  assert.equal(summarizeActivityGroup(rows[2].summaryItems!, zh, { isOpen: true }).text, "查看图片 shot");
  const live = applyPlannerToolExecutionEnd(initialPlannerStream, { isError: false, toolName: "read", ...calls[2] },
    { path: "shot" });
  assert.deepEqual(live.items[0].readImage, currentItems[2].readImage);
});

test("collapsed activity summaries show confirmed creations from tool results", () => {
  const zh = (key: string, ...values: unknown[]) => translate("zh-CN", key, ...values);
  const en = (key: string, ...values: unknown[]) => translate("en", key, ...values);
  const calls = [
    { toolCallId: "a", toolName: "write", path: "a.txt", result: { details: { piNCreatedFile: true } } },
    { toolCallId: "b", toolName: "write", path: "b.txt", piNFileEvidence: { "b.txt": { item: { status: "added" } } } },
    { toolCallId: "c", toolName: "write", path: "c.txt", piNFileEvidence: { "c.txt": { item: { status: "modified" }, net: { item: { status: "added" } } } } },
    { toolCallId: "d", toolName: "edit", path: "d.txt" },
    { toolCallId: "e", toolName: "write", path: "e.txt", result: { details: { piNCreatedFile: true } }, isError: true },
    { toolCallId: "f", toolName: "write", path: "f.txt", piNFileEvidence: { "f.txt": { item: { status: "added" } }, "other.txt": null } },
  ];
  const lines = calls.flatMap(({ path, ...call }) => [
    JSON.stringify({ type: "tool_execution_start", toolName: call.toolName, toolCallId: call.toolCallId, args: { path } }),
    JSON.stringify({ type: "tool_execution_end", isError: false, ...call }),
  ]);
  const state = freshState("exec");
  const { currentItems } = parseTranscriptChunkLines(lines, [], new Map(), state, { showUserTurns: false, skipFirstUser: false });
  assert.equal(summarizeActivityGroup(currentItems.slice(0, 1), zh).text, "新建 a.txt");
  assert.equal(summarizeActivityGroup(currentItems.slice(0, 4), en).text, "Created 1 file · Wrote 2 files · Edited 1 file");
  assert.equal(currentItems[4].createdFile, undefined);
  assert.equal(currentItems.find(item => item.toolCallId === "f")?.createdFile, undefined);
  assert.equal(currentItems[1].fileChanges?.[0]?.path, "b.txt");
  assert.equal(currentItems[1].fileChanges?.[0]?.status, "added");
  assert.equal(summarizeActivityGroup([{
    ...currentItems[1],
    args: { path: "raw.txt" },
  }], en).text, "Wrote b.txt");
});

test("read images splitting a live group do not take its expansion state", () => {
  const thinking: TranscriptItem = { type: "thinking", id: "think", status: "success" };
  const read: TranscriptItem = { type: "tool_call", id: "r", toolCallId: "r", toolName: "read", status: "running" };
  const image: TranscriptItem = { ...read, status: "success", readImage: { kind: "unavailable" } };
  const project = (rows: TranscriptItem[]) => visibleTranscriptRows(rows, undefined, { collapseCards: true, live: true }).rows;
  for (const imageFirst of [false, true]) {
    const group = (item: TranscriptItem) => imageFirst ? [item, thinking] : [thinking, item];
    const previous = project(group(read));
    const next = stabilizeActivitySummaryIds(project(group(image)), previous);
    const [preview, other] = imageFirst ? next : [...next].reverse();
    assert.notEqual(preview.id, previous[0].id);
    assert.equal(other.id, previous[0].id);
    assert.equal(matchActivitySummary(next, { toolCallIds: ["r"], itemIds: ["think", "r"], ordinalFromEnd: 0 }), other);
    assert.equal(matchActivitySummary([preview], { toolCallIds: [], itemIds: ["unrelated"], ordinalFromEnd: 0 }), undefined);
    const anchor = activitySummaryAnchor([preview], 0);
    assert.equal(matchActivitySummary([preview], anchor), preview);
    assert.equal(matchActivitySummary([other], anchor), undefined);
  }
});

test("activity summaries preview a leading transcript error without waiting for the group to close", () => {
  const en = (key: string, ...values: unknown[]) => translate("en", key, ...values);
  const error: TranscriptItem = { id: "err-1", type: "system", isError: true, content: "HTTP 429\n  Try again later." };
  const thinking: TranscriptItem = { id: "think-1", type: "thinking", status: "success" };
  const command: TranscriptItem = { id: "cmd-1", type: "tool_call", toolName: "bash", status: "success" };
  const summarize = (...items: TranscriptItem[]) => summarizeActivityGroup(items, en, { isOpen: true });

  const message = /HTTP 429 Try again later\./;
  const leading = summarize(thinking, error);
  assert.equal(leading.icon, "error");
  assert.match(leading.text, message);
  const afterRetry = summarize(thinking, error, command);
  assert.equal(afterRetry.icon, "error");
  assert.equal(afterRetry.text, `1 command · ${leading.text}`, "later activity takes precedence over error detail when clipped");
  assert.doesNotMatch(summarize(thinking, command, error).text, message);
  assert.match(summarize({ ...error, content: " \n " }).text, /1 error/);
  assert.match(summarize({ ...error, content: `HTTP 429 ${"detail ".repeat(100)}` }).text, /HTTP 429.{0,160}…$/);
});

test("Code Mode keeps the first write slot when parallel children finish in reverse order", () => {
  const zh = (key: string, ...values: unknown[]) => translate("zh-CN", key, ...values);
  const first: TranscriptItem = { id: "s/1", type: "tool_call", toolName: "write", status: "running" };
  const read: TranscriptItem = { id: "s/2", type: "tool_call", toolName: "read", status: "success" };
  const second: TranscriptItem = { ...first, id: "s/3" };
  const created = (item: TranscriptItem): TranscriptItem => ({ ...item, status: "success", createdFile: true });
  const summarize = (...codeModeChildren: TranscriptItem[]) => summarizeActivityGroup([
    { id: "s", type: "tool_call", toolName: "codemode", codeModeChildren },
  ], zh).text;
  assert.equal(summarize(first, read, second), "Code Mode · 写入中 · 浏览 1 个文件");
  assert.equal(summarize(first, read, created(second)), "Code Mode · 新建 1 个文件 · 浏览 1 个文件");
  assert.equal(summarize(created(first), read, created(second)), "Code Mode · 新建 2 个文件 · 浏览 1 个文件");
  assert.equal(summarize({ ...first, status: "success" }, read, created(second)),
    "Code Mode · 写入 1 个文件 · 浏览 1 个文件 · 新建 1 个文件");
});

test("summarizeActivityGroup picks the largest activity count without reordering labels", () => {
  const zh = (key: string, ...values: unknown[]) => translate("zh-CN", key, ...values);
  const read: TranscriptItem = { id: "r1", type: "tool_call", toolName: "read", args: { path: "a.ts" } };
  const edits: TranscriptItem[] = ["a.ts", "b.ts", "c.ts", "d.ts"].map(path => ({
    id: `edit-${path}`, type: "tool_call", toolName: "edit", args: { path },
  }));
  const summary = summarizeActivityGroup([read, ...edits, { id: "b1", type: "tool_call", toolName: "bash" }], zh);
  assert.equal(summary.icon, "edit");
  assert.equal(summary.text, "浏览 1 个文件 · 修改 4 个文件 · 运行 1 条命令");

  const tied = summarizeActivityGroup([read, edits[0], { ...edits[0], id: "repeat" }], zh);
  assert.equal(tied.icon, "read", "repeated edits to one file tie with one viewed file");
});

test("summarizeActivityGroup formats Codex-style summaries in Chinese and English", () => {
  const zh = (key: string, ...values: unknown[]) => translate("zh-CN", key, ...values);
  const en = (key: string, ...values: unknown[]) => translate("en", key, ...values);

  const singleBash = summarizeActivityGroup([
    { id: "t1", type: "thinking", content: "plan", status: "success" },
    { id: "b1", type: "tool_call", toolName: "bash", args: { command: "cat docs/index.md && cat package.json" }, status: "success" },
  ], zh);
  assert.equal(singleBash.icon, "terminal");
  assert.equal(singleBash.text, "运行 cat docs/index.md && cat package.json");
  assert.equal(
    summarizeActivityGroup([
      { id: "b1", type: "tool_call", toolName: "bash", args: { command: "cat docs/index.md" }, status: "success" },
    ], en).text,
    "Ran cat docs/index.md",
  );

  const multiActions = summarizeActivityGroup([
    { id: "r1", type: "tool_call", toolName: "read", args: { path: "src/App.tsx" }, status: "success" },
    { id: "r2", type: "tool_call", toolName: "read", args: { path: "src/App.tsx" }, status: "success" },
    { id: "b1", type: "tool_call", toolName: "bash", args: { command: "ls" }, status: "success" },
    { id: "b2", type: "tool_call", toolName: "bash", args: { command: "pwd" }, status: "success" },
    { id: "c1", type: "tool_call", toolName: "mcp_query", args: {}, status: "success" },
  ], zh);
  assert.equal(multiActions.icon, "terminal");
  assert.equal(multiActions.text, "浏览 1 个文件 · 运行 2 条命令 · 调用 1 个工具");
  assert.equal(
    summarizeActivityGroup([
      { id: "r1", type: "tool_call", toolName: "read", args: { path: "src/App.tsx" }, status: "success" },
      { id: "b1", type: "tool_call", toolName: "bash", args: { command: "ls" }, status: "success" },
      { id: "b2", type: "tool_call", toolName: "bash", args: { command: "pwd" }, status: "success" },
      { id: "c1", type: "tool_call", toolName: "mcp_query", args: {}, status: "success" },
    ], en).text,
    "Viewed 1 file · Ran 2 commands · Called 1 tool",
  );

  const listAndBash = summarizeActivityGroup([
    { id: "l1", type: "tool_call", toolName: "ls", args: {}, status: "success" },
    { id: "b1", type: "tool_call", toolName: "bash", args: { command: "git status" }, status: "success" },
    { id: "b2", type: "tool_call", toolName: "bash", args: { command: "git diff" }, status: "success" },
    { id: "c1", type: "tool_call", toolName: "custom_a", args: {}, status: "success" },
    { id: "c2", type: "tool_call", toolName: "custom_b", args: {}, status: "success" },
    { id: "c3", type: "tool_call", toolName: "custom_c", args: {}, status: "success" },
  ], zh);
  assert.equal(listAndBash.icon, "tool");
  assert.equal(listAndBash.text, "列出文件 · 运行 2 条命令 · 调用 3 个工具");

  const thinkingOnly = summarizeActivityGroup([
    { id: "t1", type: "thinking", content: "reasoning", status: "success" },
  ], zh);
  assert.equal(thinkingOnly.icon, "thinking");
  assert.equal(thinkingOnly.text, "思考");

  const runningThinking = summarizeActivityGroup([
    { id: "t1", type: "thinking", content: "reasoning", status: "running" },
  ], zh);
  assert.equal(runningThinking.isRunning, true);
  assert.equal(runningThinking.text, thinkingOnly.text);

  const errors = summarizeActivityGroup([
    { id: "e1", type: "system", isError: true, errorItems: [
      { id: "e1", type: "system", isError: true, content: "err 1" },
      { id: "e2", type: "system", isError: true, content: "err 2" },
    ] },
  ], zh);
  assert.equal(errors.icon, "error");
  assert.equal(errors.hasError, true);
  assert.equal(errors.text, "发生 2 个错误：err 1");

  // Case-insensitive tool classification and mixed path / pathless read counts.
  // Non-zero bash exit codes (such as rg/grep/test returning 1) stay visually neutral.
  const mixedCase = summarizeActivityGroup([
    { id: "r1", type: "tool_call", toolName: "Read", args: { path: "src/a.ts" }, status: "success" },
    { id: "r2", type: "tool_call", toolName: "read", args: {}, status: "success" },
    { id: "e1", type: "tool_call", toolName: "Edit", args: { path: "src/a.ts" }, status: "success" },
    { id: "b1", type: "tool_call", toolName: "Bash", args: { command: "rg missing src/" }, status: "error", exitCode: 1 },
  ], en);
  assert.equal(mixedCase.icon, "read");
  assert.equal(mixedCase.hasError, false);
  assert.equal(mixedCase.text, "Viewed 2 files · Edited 1 file · Ran 1 command");

  // Streaming a new read call while arguments are still generating must not
  // temporarily inflate the viewed-file count from 2 -> 3 -> 2.
  const twoFiles: TranscriptItem[] = [
    { id: "r1", type: "tool_call", toolName: "read", args: { path: "src/a.ts" }, status: "success" },
    { id: "r2", type: "tool_call", toolName: "read", args: { path: "./src/b.ts" }, status: "success" },
  ];
  assert.equal(summarizeActivityGroup(twoFiles, zh).text, "浏览 2 个文件");
  assert.equal(summarizeActivityGroup([
    ...twoFiles,
    { id: "s1", type: "tool_call", toolName: "rg" },
    { id: "b1", type: "tool_call", toolName: "bash" },
  ], zh).text, "搜索代码 · 浏览 2 个文件 · 运行 1 条命令");
  const generatingEmpty = summarizeActivityGroup([
    ...twoFiles,
    { id: "r3", type: "tool_call", toolName: "read", toolPhase: "generating", args: {}, status: "running" },
  ], zh);
  assert.equal(generatingEmpty.text, "浏览 2 个文件");
  assert.equal(generatingEmpty.isRunning, true);
  const generatingPartial = summarizeActivityGroup([
    ...twoFiles,
    { id: "r3", type: "tool_call", toolName: "read", toolPhase: "generating", args: { path: "src/a" }, status: "running" },
  ], zh);
  assert.equal(generatingPartial.text, "浏览 2 个文件");
  const finalizedRepeat = summarizeActivityGroup([
    ...twoFiles,
    { id: "r3", type: "tool_call", toolName: "read", toolPhase: "executing", args: { path: "./src/a.ts" }, status: "running" },
  ], zh);
  assert.equal(finalizedRepeat.text, "浏览 2 个文件");
  const finalizedNew = summarizeActivityGroup([
    ...twoFiles,
    { id: "r3", type: "tool_call", toolName: "read", toolPhase: "executing", args: { path: "src/c.ts" }, status: "running" },
  ], zh);
  assert.equal(finalizedNew.text, "浏览 3 个文件");

  // Streaming a toolcall_start before the real tool name arrives uses the
  // placeholder name "tool" (or a partial name) while toolPhase === "generating".
  // It must not flash "调用 1 个工具" before finalizing into the real category.
  const generatingPlaceholderOnly = summarizeActivityGroup([
    { id: "t1", type: "thinking", content: "plan", status: "success" },
    { id: "c1", type: "tool_call", toolName: "tool", toolPhase: "generating", args: {}, status: "running" },
  ], zh, { isOpen: true });
  assert.equal(generatingPlaceholderOnly.text, thinkingOnly.text);
  assert.equal(generatingPlaceholderOnly.isRunning, true);

  const generatingPlaceholderAfterReads = summarizeActivityGroup([
    ...twoFiles,
    { id: "c1", type: "tool_call", toolName: "tool", toolPhase: "generating", args: {}, status: "running" },
  ], zh, { isOpen: true });
  assert.equal(generatingPlaceholderAfterReads.text, "浏览 2 个文件");
  assert.equal(generatingPlaceholderAfterReads.isRunning, true);

  const generatingPartialName = summarizeActivityGroup([
    ...twoFiles,
    { id: "c1", type: "tool_call", toolName: "ba", toolPhase: "generating", args: {}, status: "running" },
  ], zh, { isOpen: true });
  assert.equal(generatingPartialName.text, "浏览 2 个文件");

  const finalizedUnknownTool = summarizeActivityGroup([
    ...twoFiles,
    { id: "c1", type: "tool_call", toolName: "mcp_query", toolPhase: "executing", args: {}, status: "running" },
  ], zh, { isOpen: true });
  assert.equal(finalizedUnknownTool.text, "浏览 2 个文件 · 调用 1 个工具");

  // While a live group is still open or running, keep single-tool summaries in
  // the compact aggregate form so the bar never stretches horizontally with a
  // full command/path and then abruptly snaps back when a second tool arrives.
  const longBashCmd = "rg -n 'handleExpandableContentChange' src/components/views/GraphWorkbench.tsx src/components/ActivitySummaryRow.tsx";
  const liveSingleBashRunning = summarizeActivityGroup([
    { id: "b1", type: "tool_call", toolName: "bash", toolPhase: "executing", args: { command: longBashCmd }, status: "running" },
  ], zh, { isOpen: true });
  assert.equal(liveSingleBashRunning.text, "1 条命令");
  assert.equal(liveSingleBashRunning.isRunning, true);

  const liveSingleBashGap = summarizeActivityGroup([
    { id: "b1", type: "tool_call", toolName: "bash", toolPhase: "executing", args: { command: longBashCmd }, status: "success" },
  ], zh, { isOpen: true });
  assert.equal(liveSingleBashGap.text, liveSingleBashRunning.text);

  const liveSingleRead = summarizeActivityGroup([
    { id: "r1", type: "tool_call", toolName: "read", toolPhase: "executing", args: { path: "src/components/views/GraphWorkbench.tsx" }, status: "running" },
  ], zh, { isOpen: true });
  assert.equal(liveSingleRead.text, "浏览 1 个文件");

  // Live transcript projection marks only the trailing open group as summaryOpen.
  const liveProjected = visibleTranscriptRows([
    { id: "t0", type: "tool_call", toolCallId: "c0", toolName: "bash", args: { command: "pwd" }, status: "success" },
    { id: "txt0", type: "text", role: "assistant", content: "Checked cwd." },
    { id: "t1", type: "tool_call", toolCallId: "c1", toolName: "bash", args: { command: longBashCmd }, status: "success" },
  ], undefined, { collapseCards: true, live: true });
  assert.equal(liveProjected.rows.length, 3);
  assert.equal(liveProjected.rows[0].summaryOpen, undefined);
  assert.equal(liveProjected.rows[2].summaryOpen, true);
  assert.equal(
    summarizeActivityGroup(liveProjected.rows[0].summaryItems!, zh, { isOpen: liveProjected.rows[0].summaryOpen }).text,
    "运行 pwd",
  );
  assert.equal(
    summarizeActivityGroup(liveProjected.rows[2].summaryItems!, zh, { isOpen: liveProjected.rows[2].summaryOpen }).text,
    "1 条命令",
  );
});

test("card-shell projections validate byte cursors, enforce LRU string sizing, and hydrate omitted cards cleanly", () => {
  const cardWin = windowFromPage({
    content: "{\"type\":\"message_end\"}\n",
    startOffset: 0,
    nextOffset: 500_000,
    totalBytes: 500_000,
    projection: "cards",
  }, true);
  assert.equal(cardWin.projection, "cards");
  assert.throws(() => appendTranscriptPage(cardWin, {
    content: "x",
    startOffset: 500_000,
    nextOffset: 500_001,
    totalBytes: 500_001,
    projection: "summary",
  }, true), /Mismatched transcript projection/);

  executionTranscriptCache.clear();
  executionTranscriptCache.set("run:exec:cards", {
    text: cardWin.text,
    offset: 500_000,
    startOffset: 0,
    totalBytes: 500_000,
    complete: true,
    projection: "cards",
  });
  assert.equal(executionTranscriptCache.byteSize, Buffer.byteLength(cardWin.text));
  executionTranscriptCache.clear();

  // Parse projected lines with omitted args/result/thinking and verify targeted hydration.
  const projectedLines = [
    JSON.stringify({
      type: "tool_execution_start",
      toolCallId: "call-big",
      toolName: "write",
      args: { path: "src/app.ts" },
      piNBodyOmitted: true,
      piNRawRange: [100, 5000],
    }),
    JSON.stringify({
      type: "tool_execution_end",
      toolCallId: "call-big",
      toolName: "write",
      isError: false,
      result: { details: { exitCode: 0 } },
      piNBodyOmitted: true,
      piNRawRange: [5000, 9000],
      piNSubcommandWarning: true,
    }),
    JSON.stringify({
      type: "message_end",
      piNRawRange: [9000, 12000],
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "", piNBodyOmitted: true, piNThinkingChars: 3500 },
          { type: "text", text: "Finished updating src/app.ts." },
        ],
      },
    }),
  ];
  const state = freshState("plan-1");
  const { currentItems } = parseTranscriptChunkLines(projectedLines, [], new Map(), state, { showUserTurns: false, skipFirstUser: false });
  const tool = currentItems.find(item => item.type === "tool_call")!;
  const thinking = currentItems.find(item => item.type === "thinking")!;
  const reply = currentItems.find(item => item.type === "text")!;
  assert.equal(tool.bodyOmitted, true);
  assert.equal(tool.subcommandWarning, true);
  assert.deepEqual(tool.rawArgsRange, [100, 5000]);
  assert.deepEqual(tool.rawResultRange, [5000, 9000]);
  assert.equal(thinking.bodyOmitted, true);
  assert.equal(thinking.thinkingCharCount, 3500);
  assert.deepEqual(thinking.rawRange, [9000, 12000]);
  assert.deepEqual(collectHydrationRanges([tool, thinking]), [[100, 5000], [5000, 9000], [9000, 12000]]);

  const hydratedJsonl = [
    JSON.stringify({
      type: "tool_execution_start",
      toolCallId: "call-big",
      toolName: "write",
      args: { path: "src/app.ts", content: "export const ok = true;\n" },
      piNRawRange: [100, 5000],
    }),
    JSON.stringify({
      type: "tool_execution_end",
      toolCallId: "call-big",
      toolName: "write",
      isError: false,
      result: { content: [{ type: "text", text: "Wrote 24 bytes." }], details: { exitCode: 0 } },
      piNRawRange: [5000, 9000],
    }),
    JSON.stringify({
      type: "message_end",
      piNRawRange: [9000, 12000],
      message: {
        role: "assistant",
        content: [{ type: "thinking", thinking: "FULL_HYDRATED_REASONING" }, { type: "text", text: "" }],
      },
    }),
  ].join("\n") + "\n";
  const patches = extractHydratedCardPatches(hydratedJsonl, [tool, thinking], "plan-1");
  assert.ok(patches.has(hydrationKeyForItem(tool)!));
  assert.ok(patches.has(hydrationKeyForItem(thinking)!));

  const applied = applyHydratedCardPatches(currentItems, patches);
  const hydratedTool = applied.find(item => item.type === "tool_call")!;
  const hydratedThinking = applied.find(item => item.type === "thinking")!;
  const untouchedReply = applied.find(item => item.type === "text")!;
  assert.equal(untouchedReply, reply, "unchanged items keep object identity");
  assert.equal(hydratedTool.bodyOmitted, undefined);
  assert.equal(hydratedTool.args?.content, "export const ok = true;\n");
  assert.equal(hydratedTool.result, "Wrote 24 bytes.");
  assert.equal(hydratedThinking.bodyOmitted, undefined);
  assert.equal(hydratedThinking.content, "FULL_HYDRATED_REASONING");
});

test("card hydration preserves tool_execution_end output when followed by a content-stripped message_end(toolResult)", () => {
  const tool: TranscriptItem = {
    id: "call-stripped",
    type: "tool_call",
    toolCallId: "call-stripped",
    toolName: "bash",
    args: { command: "echo hi" },
    status: "success",
    source: "exec-1",
    rawResultRange: [200, 600],
    resultOmitted: true,
    bodyOmitted: true,
  };
  const combinedJsonl = [
    JSON.stringify({
      type: "tool_execution_end",
      toolCallId: "call-stripped",
      toolName: "bash",
      isError: false,
      result: { content: [{ type: "text", text: "hi\n" }], details: { exitCode: 0 } },
      piNRawRange: [200, 600],
    }),
    JSON.stringify({
      type: "message_end",
      piNRawRange: [600, 750],
      message: {
        role: "toolResult",
        toolCallId: "call-stripped",
        toolName: "bash",
        isError: false,
        details: { exitCode: 0 },
      },
    }),
  ].join("\n") + "\n";

  const patches = extractHydratedCardPatches(combinedJsonl, [tool], "exec-1");
  const key = hydrationKeyForItem(tool)!;
  assert.equal(isItemHydrated(tool, patches.get(key)), true);
  const [hydrated] = applyHydratedCardPatches([tool], patches);
  assert.equal(hydrated.result, "hi\n");
  assert.equal(hydrated.resultOmitted, undefined);
  assert.equal(hydrated.bodyOmitted, undefined);

  // A standalone stripped `message_end(toolResult)` must not mark an omitted result as hydrated.
  const strippedOnly = JSON.stringify({
    type: "message_end",
    piNRawRange: [600, 750],
    message: {
      role: "toolResult",
      toolCallId: "call-stripped",
      toolName: "bash",
      isError: false,
      details: { exitCode: 0 },
    },
  }) + "\n";
  const strippedPatches = extractHydratedCardPatches(strippedOnly, [tool], "exec-1");
  assert.equal(isItemHydrated(tool, strippedPatches.get(key)), false);
  const [stillOmitted] = applyHydratedCardPatches([tool], strippedPatches);
  assert.equal(stillOmitted.result, undefined);
  assert.equal(stillOmitted.resultOmitted, true);
  assert.equal(stillOmitted.bodyOmitted, true);
});

test("leading live summaries keep stable IDs across tool completion, follow-up tools, thinking-to-tool growth, and prepends", () => {
  const think: TranscriptItem = { id: "think_output_0_0", type: "thinking", role: "assistant", content: "Inspecting", status: "success" };
  const call1Running: TranscriptItem = { id: "call-1", type: "tool_call", toolCallId: "call-1", toolName: "bash", args: { command: "ls" }, status: "running" };
  const call1Done: TranscriptItem = { ...call1Running, status: "success", result: "ok" };
  const call2Running: TranscriptItem = { id: "call-2", type: "tool_call", toolCallId: "call-2", toolName: "bash", args: { command: "pwd" }, status: "running" };
  const call2Done: TranscriptItem = { ...call2Running, status: "success", result: "/repo" };
  const call3Running: TranscriptItem = { id: "call-3", type: "tool_call", toolCallId: "call-3", toolName: "read", args: { path: "README.md" }, status: "running" };
  const textAfter: TranscriptItem = { id: "text_output_900_0", type: "text", role: "assistant", content: "Done." };

  // With canPrepend=false (startOffset === 0), the leading group never flips between first and last tool.
  const step1 = visibleTranscriptRows([call1Done, call2Running], undefined, { collapseCards: true, live: true, canPrepend: false }).rows;
  const step2 = visibleTranscriptRows([call1Done, call2Done], undefined, { collapseCards: true, live: true, canPrepend: false }).rows;
  const step3 = visibleTranscriptRows([call1Done, call2Done, call3Running], undefined, { collapseCards: true, live: true, canPrepend: false }).rows;
  const step4 = visibleTranscriptRows([call1Done, call2Done, textAfter], undefined, { collapseCards: true, live: false, canPrepend: false }).rows;
  assert.equal(step1[0].id, "summary_call-1");
  assert.equal(step2[0].id, "summary_call-1");
  assert.equal(step3[0].id, "summary_call-1");
  assert.equal(step4[0].id, "summary_call-1");

  // Thinking followed by first tool call keeps the mounted summary row ID via stabilizeActivitySummaryIds.
  const onlyThinking = visibleTranscriptRows([think], undefined, { collapseCards: true, live: true, canPrepend: false }).rows;
  assert.equal(onlyThinking[0].id, "summary_think_output_0_0");
  const withFirstToolRaw = visibleTranscriptRows([think, call1Running], undefined, { collapseCards: true, live: true, canPrepend: false }).rows;
  assert.equal(withFirstToolRaw[0].id, "summary_call-1");
  const withFirstTool = stabilizeActivitySummaryIds(withFirstToolRaw, onlyThinking);
  assert.equal(withFirstTool[0].id, "summary_think_output_0_0");

  // Upgrading summary -> full shifts a pure-thinking item's offset ID; keep the mounted running summary ID.
  const shiftedLiveThink: TranscriptItem = { id: "think_output_2203_0", type: "thinking", role: "assistant", content: "Full live reasoning", status: "running" };
  const shiftedSummaryRaw = visibleTranscriptRows([shiftedLiveThink], undefined, { collapseCards: true, live: true, canPrepend: false }).rows;
  assert.equal(shiftedSummaryRaw[0].id, "summary_think_output_2203_0");
  const shiftedSummary = stabilizeActivitySummaryIds(shiftedSummaryRaw, onlyThinking);
  assert.equal(shiftedSummary[0].id, "summary_think_output_0_0");

  // Reaching byte zero after a prepend (canPrepend true -> false) keeps the leading settled summary ID.
  const tailSettled = visibleTranscriptRows([call1Done, call2Done, textAfter], undefined, { collapseCards: true, live: false, canPrepend: true }).rows;
  assert.equal(tailSettled[0].id, "summary_call-2");
  const reachedZeroRaw = visibleTranscriptRows([think, call1Done, call2Done, textAfter], undefined, { collapseCards: true, live: false, canPrepend: false }).rows;
  const reachedZero = stabilizeActivitySummaryIds(reachedZeroRaw, tailSettled);
  assert.equal(reachedZero[0].id, "summary_call-2");

  // Splitting a group never produces duplicate IDs.
  const splitRaw = visibleTranscriptRows([call1Done, textAfter, call2Done], undefined, { collapseCards: true, live: false, canPrepend: false }).rows;
  const split = stabilizeActivitySummaryIds(splitRaw, tailSettled);
  const splitSummaryIds = split.filter(row => row.type === "activity_summary").map(row => row.id);
  assert.equal(new Set(splitSummaryIds).size, splitSummaryIds.length);
});

test("summary regrouping preserves long histories and resolves overlap ties without stealing row IDs", () => {
  const child = (id: string, toolCallId?: string): TranscriptItem => ({ id, toolCallId, type: "tool_call" });
  const summary = (id: string, summaryItems: TranscriptItem[]): TranscriptItem => ({ id, type: "activity_summary", summaryItems });
  const previous = Array.from({ length: 2000 }, (_, index) =>
    summary(`old-${index}`, [child(`child-${index}`)]));
  const incoming = previous.map((row, index) => summary(`new-${index}`, row.summaryItems!));
  const stable = stabilizeActivitySummaryIds(incoming, previous);
  assert.deepEqual(stable.map(row => row.id), previous.map(row => row.id));
  assert.equal(incoming[0].id, "new-0", "the caller's rows remain untouched");
  assert.equal(stable[0].summaryItems, incoming[0].summaryItems);
  assert.equal(stabilizeActivitySummaryIds(stable, stable), stable);

  const a = child("a", "tool-a"), b = child("b", "tool-b"), extra = child("extra");
  const old = [summary("group-a", [a, extra]), summary("group-b", [b])];
  assert.equal(stabilizeActivitySummaryIds([summary("merged", [a, b])], old)[0].id, "merged",
    "equal tool and item overlaps are ambiguous");
  assert.equal(stabilizeActivitySummaryIds([summary("merged", [a, b, extra])], old)[0].id, "group-a",
    "an item overlap breaks a tool overlap tie");
  const reserved = [summary("merged", [a, extra]), { id: "group-a", type: "text" as const }];
  assert.equal(stabilizeActivitySummaryIds(reserved, old), reserved,
    "a matching summary cannot take an ordinary row's identity");
});

test("isItemHydrated requires both args and result hydration when a live tool settles with an omitted result", () => {
  const argsHydratedPatch = { args: { path: "src/app.ts", content: "full" }, argsOmitted: false, bodyOmitted: false };
  const runningTool: TranscriptItem = {
    id: "call-live", type: "tool_call", toolCallId: "call-live", toolName: "write",
    args: {}, status: "running", argsOmitted: true, bodyOmitted: true, rawArgsRange: [0, 100],
  };
  assert.equal(isItemHydrated(runningTool, undefined), false);
  assert.equal(isItemHydrated(runningTool, argsHydratedPatch), true);

  const settledWithOmittedResult: TranscriptItem = {
    ...runningTool, status: "success", argsOmitted: undefined, resultOmitted: true, bodyOmitted: true, rawResultRange: [100, 300],
  };
  assert.equal(isItemHydrated(settledWithOmittedResult, argsHydratedPatch), false);
  assert.equal(isItemHydrated(settledWithOmittedResult, { ...argsHydratedPatch, result: "ok", resultOmitted: false }), true);
});

test("parseTranscriptChunkLines drops oversized truncated JSONL event fragments instead of rendering raw base64", () => {
  const truncatedAgentEnd = `{"piNReceivedAt":1795587678477,"messages":[{"role":"toolResult","data":"${"QAUAFAB".repeat(500)}`;
  const validAssistant = JSON.stringify({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "Clean reply" }] },
  });
  const state = freshState("main");
  const { currentItems } = parseTranscriptChunkLines(
    [truncatedAgentEnd, validAssistant],
    [],
    new Map(),
    state,
    { showUserTurns: false, skipFirstUser: false },
  );
  assert.equal(currentItems.length, 1);
  assert.equal(currentItems[0].content, "Clean reply");
});

test("parseTranscriptChunkLines preserves argsOmitted when toolcall_start precedes an empty compacted tool_execution_start", () => {
  const lines = [
    JSON.stringify({
      type: "message_update",
      assistantMessageEvent: {
        type: "toolcall_start",
        contentIndex: 0,
        id: "ws-1",
        toolName: "web_search",
      },
    }),
    JSON.stringify({
      type: "tool_execution_start",
      toolCallId: "ws-1",
      toolName: "web_search",
      args: {},
      piNBodyOmitted: true,
      piNRawRange: [100, 320],
    }),
    JSON.stringify({
      type: "tool_execution_end",
      toolCallId: "ws-1",
      toolName: "web_search",
      isError: false,
      piNBodyOmitted: true,
      piNRawRange: [320, 900],
    }),
  ];
  const state = freshState("main");
  const { currentItems } = parseTranscriptChunkLines(lines, [], new Map(), state, { showUserTurns: false, skipFirstUser: false });
  assert.equal(currentItems.length, 1);
  assert.equal(currentItems[0].argsOmitted, true);
  assert.equal(currentItems[0].resultOmitted, true);
  assert.equal(currentItems[0].bodyOmitted, true);
  assert.deepEqual(collectHydrationRanges(currentItems), [[100, 320], [320, 900]]);
});

