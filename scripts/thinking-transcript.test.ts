import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ActivitySummaryRow } from "../src/components/ActivitySummaryRow.tsx";
import { ThinkingCard } from "../src/components/ThinkingCard.tsx";
import { ToolCallCard } from "../src/components/ToolCallCard.tsx";
import { createPlannerTurn } from "../src/features/planner/domain/plannerTurn.ts";
import { applyHydratedCardPatches, extractHydratedCardPatches } from "../src/services/cardHydration.ts";
import { summarizeActivityGroup } from "../src/services/activitySummary.ts";
import { visibleTranscriptRows } from "../src/services/transcriptLayout.ts";
import { groupCodeModeCalls } from "../src/services/codeModeGroups.ts";
import { parseTranscriptChunkLines } from "../src/services/transcriptParser.ts";
import { TOOL_OUTPUT_PREVIEW_BYTES } from "../src/services/toolOutput.ts";
import { upsertToolCall } from "../src/services/toolCallUpdates.ts";
import { injectStreamingCursor } from "../src/components/MarkdownRenderer.tsx";
import { VirtualizedTranscript } from "../src/components/VirtualizedTranscript.tsx";
import { PlannerTranscript } from "../src/components/PlannerTranscript.tsx";
import { TranscriptErrorCard } from "../src/components/TranscriptErrorCard.tsx";
import { closeThinkingItems, finalizeThinkingItems, splitThinkingTagDelta, updateThinkingItems } from "../src/services/thinkingTranscript.ts";
import { appendPlannerError, applyPlannerTextDelta, applyPlannerThinkingUpdate, applyPlannerToolCallUpdate, applyPlannerToolExecutionStart, applyPlannerToolExecutionEnd, applyPlannerExtensionError, initialPlannerStream } from "../src/services/plannerStream.ts";
import { setAutoExpandCot, readAutoExpandCot, autoExpandCotEnabled, AUTO_EXPAND_COT_KEY } from "../src/services/displayPreferences.ts";
import type { PlannerAgentEvent, TranscriptItem } from "../src/types.ts";
import { t } from "../src/i18n/index.ts";

const line = (event: unknown) => JSON.stringify(event) + "\n";
const update = (type: string, contentIndex: number, extra = {}) => ({
  type: "message_update", assistantMessageEvent: { type, contentIndex, ...extra },
});
const start = () => ({ type: "message_start", message: { role: "assistant", content: [] } });
const end = (content: unknown[]) => ({ type: "message_end", message: { role: "assistant", content } });
const render = (events: unknown[]) => renderToStaticMarkup(createElement(VirtualizedTranscript, {
  output: events.map(line).join(""), inline: true,
}));
const cardCount = (html: string) => (html.match(/class="thinking-card /g) || []).length;
const toolCount = (html: string) => (html.match(/class="tool-call-card /g) || []).length;
/** Helper to run a test with auto-expansion forced on or off. */
const withAutoExpandCot = <T,>(run: () => T): T => {
  setAutoExpandCot(true);
  try { return run(); } finally { setAutoExpandCot(true); }
};
const withFoldedCot = <T,>(run: () => T): T => {
  setAutoExpandCot(false);
  try { return run(); } finally { setAutoExpandCot(true); }
};

test("extension diagnostics remain visible in live Planner and replay without exposing dialog inputs", () => {
  const error = { type: "extension_error", extensionPath: "example-extension", event: "before_agent_start", error: "HOOK_FAILURE_MARKER" };
  const html = render([
    error,
    { type: "extension_ui_request", method: "input", id: "secret", prefill: "PRIVATE_DIALOG_VALUE" },
    { type: "extension_ui_response", id: "secret", value: "PRIVATE_DIALOG_VALUE" },
    start(), end([{ type: "text", text: "TASK_COMPLETED_MARKER" }]),
  ]);
  assert.match(html, /HOOK_FAILURE_MARKER/);
  assert.match(html, /example-extension/);
  assert.match(html, /before_agent_start/);
  assert.match(html, /TASK_COMPLETED_MARKER/);
  assert.doesNotMatch(html, /PRIVATE_DIALOG_VALUE/);
  const live = applyPlannerExtensionError({ ...initialPlannerStream, stage: "planning" }, error);
  assert.equal(live.stage, "planning", "hook diagnostics must not manufacture a failed turn");
  assert.equal(live.items.length, 1);
  assert.equal(live.items[0].isError, true);
  assert.match(live.items[0].content, /HOOK_FAILURE_MARKER/);
  const liveHtml = renderToStaticMarkup(createElement(PlannerTranscript, {
    items: live.items, isPlanning: true, locked: false, draft: "", onDraftChange() {}, onSendMessage: () => {}, onUserResize() {},
  }));
  assert.match(liveHtml, /HOOK_FAILURE_MARKER/);
});

test("tool and reasoning cards never render native browser hover tooltips", () => {
  const tool = renderToStaticMarkup(createElement(ToolCallCard, { item: {
    id: "tool", type: "tool_call", toolName: "bash", status: "success",
    args: { command: "echo hello" }, result: "hello\n", exitCode: 0,
  } }));
  assert.doesNotMatch(tool, /\stitle=/, "a tool card must not show browser title tooltips");
  const reasoning = renderToStaticMarkup(createElement(ThinkingCard, {
    content: "Inspect the command:\n\n```sh\necho hello\n```", isStreaming: false,
  }));
  assert.doesNotMatch(reasoning, /\stitle=/, "a reasoning card must not show browser title tooltips");
});

test("edit_graph cards reuse the edge tool's fork icon", () => {
  const html = renderToStaticMarkup(createElement(ToolCallCard, { item: {
    id: "graph-edit", type: "tool_call", toolName: "edit_graph", status: "success",
    args: { nodes: [{ id: "build", task: "Build" }] }, result: 'Successfully created node "build".',
  } }));
  assert.match(html, /<svg[^>]*class="[^"]*lucide-git-fork[^"]*tool-icon edge/);
  assert.doesNotMatch(html, /lucide-boxes/);
  assert.match(html, /class="tool-badge">edit_graph<\/span>/);
});

test("background Planner replies stay separate across turns with no visible user bubble", () => {
  const events = [
    { type: "pi_n_planning_source", planningId: "first" }, start(),
    update("text_delta", 0, { delta: "PHASE_TWO_PLANNED" }), end([{ type: "text", text: "PHASE_TWO_PLANNED" }]),
    { type: "pi_n_planning_source", planningId: "review" }, start(),
    update("text_delta", 0, { delta: "REVIEW_COMPLETE" }), end([{ type: "text", text: "REVIEW_COMPLETE" }]),
  ];
  const html = render(events);
  assert.equal((html.match(/PHASE_TWO_PLANNED/g) || []).length, 1);
  assert.equal((html.match(/REVIEW_COMPLETE/g) || []).length, 1);
  assert.doesNotMatch(html, /PHASE_TWO_PLANNEDREVIEW_COMPLETE/);
});

test("a streamed Planner tool card starts during generation and retains identity through execution", () => {
  let items: TranscriptItem[] = [];
  items = upsertToolCall(items, { contentIndex: 1, toolName: "bash", phase: "generating" });
  const stableId = items[0].id;
  assert.equal(items[0].toolPhase, "generating");
  assert.ok(renderToStaticMarkup(createElement(ToolCallCard, { item: items[0] })).includes(t("正在生成调用…")),
    "a generating call shows its preparing label in the active locale");
  items = upsertToolCall(items, { contentIndex: 1, toolCallId: "call-1", toolName: "bash", args: { command: "npm test" }, phase: "pending" });
  assert.equal(items.length, 1);
  assert.equal(items[0].id, stableId);
  assert.equal(items[0].toolPhase, "pending");
  items = upsertToolCall(items, { toolCallId: "call-1", toolName: "bash", phase: "executing" }, items.length);
  assert.equal(items.length, 1);
  assert.equal(items[0].toolPhase, "executing");
  assert.deepEqual(items[0].args, { command: "npm test" });
  items = upsertToolCall(items, { contentIndex: 1, toolCallId: "call-2", phase: "generating" }, items.length);
  assert.equal(items.length, 2, "a later assistant turn may reuse a content index");
  // A provider that identifies the call only at its end must adopt the
  // id-less generating row, not draw a second card for the same block.
  let unnamed: TranscriptItem[] = [];
  unnamed = upsertToolCall(unnamed, { contentIndex: 2, toolName: "read", phase: "generating" });
  unnamed = upsertToolCall(unnamed, { contentIndex: 2, toolCallId: "late-id", toolName: "read", phase: "pending" });
  assert.equal(unnamed.length, 1);
  assert.equal(unnamed[0].toolCallId, "late-id");
  assert.equal(unnamed[0].toolPhase, "pending");
  // A finalized row with a different identity is never overwritten by index.
  unnamed = upsertToolCall(unnamed, { contentIndex: 2, toolCallId: "other-id", phase: "pending" }, 0);
  assert.equal(unnamed.length, 2);
});

test("replay renders a tool's generation and execution phases as one card", () => {
  const state = { source: "planner", byteOffset: 0, leadingFragment: false, inTagThinking: false,
    inFinalResponse: false, finalResponseSuppressed: false, seenFirstUser: false, pendingUserStart: false,
    assistantStartIndex: 0, userMessageStarts: new Set<string>(), compacting: false };
  const options = { showUserTurns: true, skipFirstUser: false };
  const pending = new Map<string, TranscriptItem>();
  let items = parseTranscriptChunkLines([JSON.stringify(start()), JSON.stringify(update("toolcall_start", 0, { toolName: "bash" }))], [], pending, state, options).currentItems;
  assert.equal(items[0].toolPhase, "generating");
  items = parseTranscriptChunkLines([JSON.stringify(update("toolcall_end", 0, { toolCall: { id: "one", name: "bash", arguments: { command: "long" } } })),
    JSON.stringify({ type: "tool_execution_start", toolCallId: "one", toolName: "bash", args: { command: "long" } })], items, pending, state, options).currentItems;
  assert.equal(items.length, 1);
  assert.equal(items[0].toolPhase, "executing");
  assert.equal(items[0].args?.command, "long");
});

test("RPC and message_end tool-call records render one completed tool card", () => {
  const events = [
    line(start()),
    line({ type: "message_update", assistantMessageEvent: {
      type: "toolcall_start", contentIndex: 0, id: "tool-1", toolName: "bash",
    } }),
    line({ type: "message_end", message: { role: "assistant", content: [
      { type: "toolCall", id: "tool-1", name: "bash", arguments: { command: "npm test" } },
    ] } }),
    line({ type: "tool_execution_start", toolCallId: "tool-1", toolName: "bash", args: { command: "npm test" } }),
    line({ type: "tool_execution_end", toolCallId: "tool-1", toolName: "bash", isError: false,
      result: { content: [{ type: "text", text: "TEST_OK" }], details: { exitCode: 0 } } }),
  ];
  const html = renderToStaticMarkup(createElement(VirtualizedTranscript, { output: events.join(""), inline: true }));
  assert.equal(toolCount(html), 1);
  assert.match(html, /npm test/);
});

test("session JSONL toolCall and toolResult records replay as tool cards", () => {
  const output = [
    line({ type: "message", id: "assistant-1", message: { role: "assistant", content: [
      { type: "toolCall", id: "tool-2", name: "read", arguments: { path: "src/App.tsx" } },
    ] } }),
    line({ type: "message", id: "result-1", message: { role: "toolResult", toolCallId: "tool-2", toolName: "read",
      content: [{ type: "text", text: "FILE_CONTENT" }], isError: false } }),
  ].join("");
  const html = renderToStaticMarkup(createElement(VirtualizedTranscript, { output, inline: true }));
  assert.equal(toolCount(html), 1);
  assert.match(html, /src\/App\.tsx/);
  assert.doesNotMatch(html, /\{"type":"message"/);
});

test("Code Mode reports handled child failures separately from the successful script verdict", () => {
  const parent = { toolName: "codemode", toolCallId: "script" };
  const child = { toolName: "read", toolCallId: "script/1", parentToolCallId: "script" };
  const calls = [{ status: "ok", args: "PRIVATE_ARGS" }, { status: "error" }, { status: "cancelled" }];
  const finish = { type: "tool_execution_end", ...parent, durationMs: 510, result: { details: { calls } } };
  const replay = (events: unknown[]) => parseTranscriptChunkLines(events.map(line), [], new Map(), {
    source: "planner", byteOffset: 0, leadingFragment: false, inTagThinking: false, inFinalResponse: false,
    finalResponseSuppressed: false, seenFirstUser: false, pendingUserStart: false, assistantStartIndex: 0,
    userMessageStarts: new Set(), compacting: false,
  }, { showUserTurns: false, skipFirstUser: false }).currentItems;
  const items = replay([
    { type: "tool_execution_start", ...parent, args: { code: "const n = 1;\nreturn n" } },
    { type: "tool_execution_start", ...child, args: { path: "file" } },
    { type: "tool_execution_end", toolCallId: child.toolCallId, toolName: "read", durationMs: 9 },
    finish,
  ]);
  assert.equal(items.length, 2);
  assert.equal(items[1].parentToolCallId, parent.toolCallId);
  assert.equal(items[0].status, "success");
  assert.deepEqual(items[0].codeModeCalls, { total: 3, failed: 2 });
  assert.ok(!JSON.stringify(items).includes("PRIVATE_ARGS"));
  const card = (item: TranscriptItem) => renderToStaticMarkup(createElement(ToolCallCard, { item, expanded: true }));
  assert.ok(card(items[1]).includes(t("父调用 ID 为 {0}", "script")));
  assert.match(card(items[1]), /9 ms/);
  const html = card(items[0]);
  assert.ok(html.includes(t("{0} 次子调用", 3)));
  assert.ok(html.includes(t("{0} 次失败或取消", 2)));
  assert.match(html, /tool-call-card codemode success/);
  assert.match(html, /tool-status warning/);
  assert.doesNotMatch(html, /tool-status error/);
  assert.ok(html.includes(t("执行结果 (Result Output)")) || !items[0].result);
  assert.match(html, /0.5s/);
  assert.match(html, /const n = 1;\nreturn n/);

  const compact = replay([{ type: "message", message: { ...parent, role: "toolResult",
    details: { piNCalls: { total: 3, failed: 2 } } } }, { type: "tool_execution_end", ...child }]);
  assert.deepEqual(compact[0].codeModeCalls, items[0].codeModeCalls);
  assert.equal(compact[1].parentToolCallId, parent.toolCallId);
  const live = applyPlannerToolExecutionStart(initialPlannerStream, child);
  assert.equal(live.items[0].parentToolCallId, parent.toolCallId);
  const settled = applyPlannerToolExecutionEnd(live, finish);
  assert.deepEqual(settled.items[1].codeModeCalls, items[0].codeModeCalls);
});

test("Code Mode groups interleaved nested cards without mutating parsed rows or losing late parents", () => {
  const a: TranscriptItem = { id: "card-a", type: "tool_call", toolName: "codemode", toolCallId: "a" };
  const b = { ...a, id: "card-b", toolCallId: "b" };
  const read = { ...a, id: "child", toolName: "read", toolCallId: "r", parentToolCallId: "a" };
  const second = { ...read, id: "second", toolCallId: "r2", parentToolCallId: "b" };
  const third = { ...read, id: "third", toolCallId: "r3", isError: true };
  const direct = { ...a, id: "d", toolName: "bash", toolCallId: "direct" };
  const rows = [a, read, direct, second, third, b];
  const grouped = groupCodeModeCalls(rows).rows;
  assert.deepEqual(grouped.map(row => row.id), ["card-a", "d", "card-b"]);
  assert.deepEqual(grouped[0].codeModeChildren, [read, third]);
  assert.equal(grouped[0].codeModeChildren?.[0], read);
  const html = renderToStaticMarkup(createElement(ToolCallCard, { item: grouped[0], expanded: true }));
  assert.match(html, /tool-call-card codemode success/);
  assert.match(html, /tool-call-card file error nested-call/);
  assert.equal(html.match(/tool-status error/g)?.length, 1);
  assert.match(html, /tool-status warning/);
  assert.equal(grouped[1], direct);
  assert.deepEqual(grouped[2].codeModeChildren, [second]);
  assert.equal(a.codeModeChildren, undefined);
  assert.equal(rows.length, 6);
  assert.equal(groupCodeModeCalls(grouped).rows, grouped);
});

test("Code Mode summarizes activity and keeps handled failures on the script card", () => {
  const script: TranscriptItem = {
    id: "script", type: "tool_call", toolCallId: "s", toolName: "codemode", status: "success",
    args: { code: "// @options: {}\n// Compare releases\nreturn 1" }, codeModeCalls: { total: 15, failed: 1 },
  };
  const children: TranscriptItem[] = Array.from({ length: 12 }, (_, i) => ({
    id: `child-${i}`, type: "tool_call", toolCallId: `s/${i}`, parentToolCallId: "s",
    toolName: i === 0 ? "bash" : i === 1 ? "mcp__github__get_latest_release" : "read",
    args: { path: `file-${i}.md` }, durationMs: i === 0 ? 24 : undefined,
    status: i === 1 ? "running" : i === 11 ? "interrupted" : "success",
  }));
  const { rows } = visibleTranscriptRows([script, ...children], new Map(), { collapseCards: true });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "running");
  const group = rows[0].summaryItems!;
  assert.equal(group.length, 1);
  const summary = summarizeActivityGroup(group);
  assert.equal(summary.isRunning, true);
  assert.equal(summary.hasError, false);
  assert.ok(!summary.text.includes(t("{0} 次子调用", 15)));
  assert.ok(summary.text.includes(t("浏览 {0} 个文件", 10)));
  assert.equal(summary.icon, "codemode");
  assert.ok(!summary.text.includes(t("{0} 次失败或取消", 1)));
  assert.ok(summary.text.includes(t("1 条命令")));
  assert.ok(!summary.text.includes(t("调用 1 个工具")));
  const card = (expanded: boolean) => renderToStaticMarkup(createElement(ToolCallCard, { item: group[0], expanded }));
  const preview = card(false);
  assert.equal(toolCount(preview), 1);
  assert.match(preview, /Compare releases/);
  assert.ok(preview.includes(t("{0} 次子调用", 15)));
  assert.doesNotMatch(preview, /@options/);
  assert.ok(preview.includes(t("{0} 次运行中", 1)));
  assert.ok(preview.includes(t("{0} 次失败或取消", 1)));
  assert.match(preview, /tool-call-card codemode success/);
  assert.match(preview, /tool-status running/);
  assert.doesNotMatch(preview, /tool-status error/, "an unfinished script has no terminal verdict yet");
  const open = card(true);
  assert.equal(toolCount(open), 11);
  assert.match(open, /24 ms/);
  assert.match(open, />github<.*>get_latest_release</);
  assert.ok(open.includes(t("当前记录含 {0}/{1} 次调用", 12, 15)));
  assert.ok(open.includes(t("只看异常 ({0})", 1)));
  assert.ok(open.includes(t("显示更多调用（剩余 {0} 次）", 2)));
  assert.doesNotMatch(open, /file-11.md/);
});

test("Code Mode uses its own summary icon even before any nested calls", () => {
  for (const status of ["running", "success", "error"] as const) {
    const summary = summarizeActivityGroup([{ id: "script", type: "tool_call", toolName: "codemode", status }]);
    assert.equal(summary.icon, "codemode");
    assert.equal(summary.text, "Code Mode");
    assert.equal(summary.hasError, false);
  }
});

test("Code Mode leaves ambiguous and orphan cards visible and remaps revision boundaries including EOF", () => {
  const parent: TranscriptItem = { id: "script", type: "tool_call", toolCallId: "a", toolName: "codemode" };
  const child = { ...parent, id: "nested", toolCallId: "nested", toolName: "read", parentToolCallId: "a" };
  for (const rows of [
    [parent], [child], [parent, child, { ...parent, id: "duplicate" }],
    [{ ...parent, toolName: "other" }, child],
    [parent, { ...child, source: "other" }], [parent, { ...child, executionId: "other" }],
    [parent, { id: "next", type: "text", role: "user" }, child],
    [parent, { id: "divider", type: "divider" }, child],
  ] as TranscriptItem[][]) {
    assert.equal(groupCodeModeCalls(rows).rows, rows);
  }
  const starts = new Map([["first", 0], ["second", 2], ["empty", 3], ["third", 3], ["live", 5]]);
  const orphan = { ...child, id: "orphan" };
  const grouped = groupCodeModeCalls([parent, child, orphan, parent, child], starts);
  assert.deepEqual(grouped.rows.map(row => row.id), ["script", "orphan", "script"]);
  assert.equal(grouped.rows[1], orphan);
  assert.deepEqual([...grouped.starts.values()], [0, 1, 2, 2, 3]);
  assert.deepEqual([...starts.values()], [0, 2, 3, 3, 5]);
});

test("session JSONL empty thinking parts keep an explanatory card", () => {
  const output = line({ type: "message", id: "assistant-empty-thinking", message: { role: "assistant", content: [
    { type: "thinking", thinking: "", thinkingSignature: "PRIVATE_SIGNATURE_MUST_NOT_APPEAR" },
    { type: "text", text: "VISIBLE_ANSWER" },
  ] } });
  const html = renderToStaticMarkup(createElement(VirtualizedTranscript, { output, inline: true }));
  assert.equal(cardCount(html), 1);
  assert.match(html, /thinking-card settled collapsed/);
  assert.match(html, /VISIBLE_ANSWER/);
  assert.doesNotMatch(html, /PRIVATE_SIGNATURE_MUST_NOT_APPEAR/);
  const opened = renderToStaticMarkup(createElement(ThinkingCard, { content: "", isStreaming: false, expanded: true }));
  assert.ok(opened.includes(t("此次思考未输出可见内容")), "the empty session block explains itself when opened");
});

test("bundled web_search calls render a dedicated card with query, Parallel objective and URL details", () => {
  const output = line({ type: "message", id: "assistant-search", message: { role: "assistant", content: [
    { type: "toolCall", id: "web-query", name: "web_search", arguments: { query: "rust async\nruntime" } },
    { type: "toolCall", id: "web-urls", name: "web_search",
      arguments: { urls: ["https://example.com/a", "https://example.com/b"] } },
    { type: "toolCall", id: "web-parallel", name: "web_search",
      arguments: { objective: "Find Parallel\ndocumentation", search_queries: ["Parallel official API documentation"] } },
    { type: "toolCall", id: "web-extract", name: "web_search",
      arguments: { objective: "Extract API details", urls: ["https://example.com/docs"] } },
  ] } });
  const html = renderToStaticMarkup(createElement(VirtualizedTranscript, { output, inline: true }));
  assert.equal(toolCount(html), 4);
  assert.equal((html.match(/tool-call-card web /g) || []).length, 4, "web_search uses the web card type");
  assert.match(html, /tool-icon web/);
  assert.match(html, /rust async runtime/, "queries collapse to a one-line summary");
  assert.ok(html.includes(t("{0} 个链接", 2)), "URL-only searches summarize the URL count");
  assert.match(html, /Find Parallel documentation/, "Parallel search objectives remain visible in collapsed cards");
  assert.match(html, /Extract API details · https:\/\/example.com\/docs/);
});

test("a tail result without its start still has a tool card, never raw JSON", () => {
  const output = line({ type: "tool_execution_end", toolCallId: "tail-result", toolName: "bash",
    result: { content: "end-only output", details: { exitCode: 2 } }, isError: true });
  const html = renderToStaticMarkup(createElement(VirtualizedTranscript, { output, compact: true, startOffset: 400 }));
  assert.equal(toolCount(html), 1);
  assert.match(html, /tool-call-card terminal error/);
  assert.doesNotMatch(html, /&quot;tool_execution_end&quot;/);
});

test("a progress-only tail renders one running tool without replaying cumulative stdout", () => {
  const progress = { type: "tool_execution_update", toolCallId: "progress-tail", toolName: "bash",
    args: { command: "python long_job.py" }, partialResult: { content: [{ type: "text", text: "CUMULATIVE_STDOUT" }] } };
  const output = Array.from({ length: 20 }, () => line(progress)).join("");
  const html = renderToStaticMarkup(createElement(VirtualizedTranscript, { output, compact: true, startOffset: 400 }));
  assert.equal(toolCount(html), 1);
  assert.match(html, /python long_job.py/);
  assert.match(html, /tool-status running/);
  assert.doesNotMatch(html, /CUMULATIVE_STDOUT|&quot;tool_execution_update&quot;/);
  const completed = renderToStaticMarkup(createElement(VirtualizedTranscript, { output: output + line({
    type: "tool_execution_end", toolCallId: "progress-tail", toolName: "bash", isError: false,
    result: { content: [{ type: "text", text: "FINAL_RESULT" }], details: { exitCode: 0 } },
  }), compact: true, startOffset: 400, settled: true }));
  assert.equal(toolCount(completed), 1);
  assert.match(completed, /tool-call-card terminal success/);
  assert.doesNotMatch(completed, /tool-status running|tool-status interrupted/);
});

test("a settled progress-only tail shows the recovered tool as interrupted", () => {
  const html = renderToStaticMarkup(createElement(VirtualizedTranscript, { output: line({
    type: "tool_execution_update", toolCallId: "interrupted-tail", toolName: "read", args: { path: "data.csv" },
  }), compact: true, startOffset: 400, settled: true }));
  assert.equal(toolCount(html), 1);
  assert.match(html, /data.csv/);
  assert.match(html, /tool-status interrupted/);
});

test("giant tool arguments keep their card and shape, but only render a bounded preview", () => {
  const content = "ARGS_HEAD " + "中🚀".repeat(TOOL_OUTPUT_PREVIEW_BYTES) + "HUGE_ARGS_TAIL";
  const result = parseTranscriptChunkLines([line({ type: "tool_execution_start", toolCallId: "giant-args",
    toolName: "write", args: { path: "src/big.ts", content },
  }).trimEnd()], [], new Map(), {
    source: "output", byteOffset: 0, leadingFragment: false, inTagThinking: false, inFinalResponse: false,
    finalResponseSuppressed: false, seenFirstUser: false, pendingUserStart: false, assistantStartIndex: 0,
    userMessageStarts: new Set(), compacting: false,
  }, { showUserTurns: false, skipFirstUser: false });
  const item = result.currentItems[0];
  assert.equal(item.toolCallId, "giant-args");
  assert.equal(item.args?.path, "src/big.ts");
  assert.equal(item.argsTruncated, true);
  assert.ok(new TextEncoder().encode(item.args?.content).byteLength <= TOOL_OUTPUT_PREVIEW_BYTES);
  const html = renderToStaticMarkup(createElement(ToolCallCard, { item, defaultExpanded: true }));
  assert.ok(!html.includes("tool-truncated-pill"), "display-only argument previews do not claim truncation");
  assert.ok(html.includes("ARGS_HEAD"), "the bounded preview keeps its head");
  assert.ok(html.includes("src/big.ts"), "small argument values remain readable");
  assert.ok(!html.includes(t("已截断")), "display-only argument previews show no truncation label");
  assert.ok(!html.includes("HUGE_ARGS_TAIL"), "the bounded preview drops the giant tail");
  // The runtime projection marks already-cut arguments; that marker is still a
  // display preview, not a tool-report truncation.
  const marked = renderToStaticMarkup(createElement(ToolCallCard, {
    item: { ...item, args: { path: "src/big.ts", content: "preview\n..." }, argsTruncated: true },
    defaultExpanded: true,
  }));
  assert.ok(!marked.includes("tool-truncated-pill"), "runtime-marked argument previews keep the pill hidden");
  assert.ok(!marked.includes(t("已截断")), "runtime-marked argument previews show no truncation label");
});

test("a giant tool result keeps its card and failure metadata, but only renders a bounded preview", () => {
  const text = "PREVIEW_HEAD " + "中🚀".repeat(TOOL_OUTPUT_PREVIEW_BYTES) + "HUGE_OUTPUT_TAIL";
  const result = parseTranscriptChunkLines([line({ type: "tool_execution_end", toolCallId: "giant-tool", toolName: "bash",
    durationMs: 1234, isError: true, result: { content: [{ type: "text", text }], details: { exitCode: 2 } },
  }).trimEnd()], [], new Map(), {
    source: "output", byteOffset: 0, leadingFragment: false, inTagThinking: false, inFinalResponse: false,
    finalResponseSuppressed: false, seenFirstUser: false, pendingUserStart: false, assistantStartIndex: 0,
    userMessageStarts: new Set(), compacting: false,
  }, { showUserTurns: false, skipFirstUser: false });
  const item = result.currentItems[0];
  assert.equal(result.currentItems.length, 1);
  assert.equal(item.toolCallId, "giant-tool");
  assert.equal(item.exitCode, 2);
  assert.equal(item.durationMs, 1234);
  assert.equal(item.status, "error");
  assert.equal(item.truncated, false, "a bounded display preview is not tool-result truncation");
  assert.ok(new TextEncoder().encode(item.result).byteLength <= TOOL_OUTPUT_PREVIEW_BYTES);
  const html = renderToStaticMarkup(createElement(ToolCallCard, { item, defaultExpanded: true }));
  assert.equal(toolCount(html), 1);
  assert.ok(!html.includes("tool-truncated-pill"), "display-only result previews do not claim truncation");
  assert.ok(html.includes("PREVIEW_HEAD"), "the result preview is bounded");
  assert.ok(html.includes(`>${t("失败 (Exit {0})", 2)}<`), "failed commands still show their exit code in the header");
  assert.ok(html.includes("tool-result-code error"), "failed results keep their error presentation");
  assert.ok(html.includes("..."), "truncated output shows an ellipsis");
  assert.ok(!html.includes("HUGE_OUTPUT_TAIL"), "the bounded result drops the giant tail");
  // Direct/live card callers have the same cap, even without parsing first.
  const direct = renderToStaticMarkup(createElement(ToolCallCard, { item: { ...item, result: text, truncated: false }, defaultExpanded: true }));
  assert.ok(!direct.includes("tool-truncated-pill"), "direct callers do not label display previews as truncation");
  assert.ok(direct.includes("PREVIEW_HEAD"), "direct callers keep the preview head");
  assert.ok(!direct.includes("HUGE_OUTPUT_TAIL"), "direct callers drop the giant tail");
  assert.ok(direct.length < TOOL_OUTPUT_PREVIEW_BYTES + 20_000);
});

test("Bash cards do not turn a rejected result into an interruption by reading its text", () => {
  const item: TranscriptItem = {
    id: "rejected", type: "tool_call", toolName: "bash", status: "error", isError: true,
    exitCode: 0, bashStatus: "completed", result: "Review rejected: process not interrupted",
  };
  const html = renderToStaticMarkup(createElement(ToolCallCard, { item, defaultExpanded: true }));
  assert.ok(html.includes(`>${t("失败")}<`));
  assert.ok(!html.includes(`>${t("已中断")}<`));
  assert.ok(html.includes('class="meta-val success">0</span>'));
});

test("Bash cards omit unknown exit codes from status and expanded details", () => {
  for (const [status, label] of [["running", "执行中..."], ["error", "失败"], ["interrupted", "已中断"]] as const) {
    const item: TranscriptItem = { id: status, type: "tool_call", toolName: "bash", status, exitCode: null };
    const html = renderToStaticMarkup(createElement(ToolCallCard, { item, defaultExpanded: true }));
    assert.ok(html.includes(`>${t(label)}<`), `the ${status} label stays visible`);
    assert.ok(!html.includes(t("退出码:")), "expanded details skip the exit-code field");
    assert.ok(html.includes(t("输出状态:")), "other output details remain visible");
  }
});

for (const tool of ["Bash", "Code Mode"]) test(`background ${tool} launch receipts become the final result in live Planner and replay`, () => {
  const bash = tool === "Bash";
  const toolName = bash ? "bash" : "codemode";
  const call = { toolCallId: "async", toolName };
  const args = bash ? { command: "sleep 1; exit 7", background: true } : { code: '// @options: {"background":true}\nreturn "done"' };
  const start = { type: "tool_execution_start" as const, ...call, args };
  const details = { jobId: "abc", backgroundStatus: "launched" };
  const text = bash ? "Started background bash job abc.\nFull output: /log" : "Started background codemode job abc.\nLog: /log";
  const receipt = { type: "tool_execution_end" as const, ...call, durationMs: 501,
    result: { details, content: [{ type: "text", text }] } };
  const parse = (events: unknown[], tail?: TranscriptItem[]) => parseTranscriptChunkLines(
    events.map(event => JSON.stringify(event)), [], new Map(), {
      source: "output", byteOffset: 0, leadingFragment: false, inTagThinking: false, inFinalResponse: false,
      finalResponseSuppressed: false, seenFirstUser: false, pendingUserStart: false, assistantStartIndex: 0,
      userMessageStarts: new Set(), compacting: false,
    }, { showUserTurns: false, skipFirstUser: false }, tail).currentItems;
  const card = (item: TranscriptItem, defaultExpanded = true) => renderToStaticMarkup(createElement(ToolCallCard, { item, defaultExpanded }));
  const live = (events: PlannerAgentEvent[]) => {
    const consume = createPlannerTurn();
    return events.reduce((prev, event) => consume({ type: "planner", event }, false).stream!(prev), initialPlannerStream).items;
  };
  // A compact execution end can lack the tool name. Its start is still
  // authoritative for both status and hydration.
  const generic = { ...receipt, toolName: "tool" };
  for (const [item] of [parse([start, generic]), live([start, generic])]) {
    assert.equal(item.toolName, toolName);
    assert.equal(item.status, "background");
  }
  const launched = [start, receipt, { type: "agent_settled" as const }];
  for (const [item] of [parse(launched), live(launched)]) {
    assert.equal(item.status, "background");
    assert.equal(summarizeActivityGroup([item]).isRunning, !bash);
    assert.equal(item.truncated, false);
    assert.equal(item.durationMs, undefined);
    const html = card(item);
    assert.ok(html.includes(t("后台")));
    assert.ok(!html.includes(t("完成")));
    assert.ok(!html.includes(t("输出状态:")));
  }
  for (const [backgroundStatus, exitCode, status, label] of [
    ["failed", 7, "error", bash ? t("失败 (Exit {0})", 7) : t("失败")],
    ["completed", 0, "success", t("完成（已截断）")],
    ["stopped", null, "interrupted", t("已中断")],
  ] as const) {
    const final = { type: "tool_execution_end" as const, ...call, durationMs: 1200,
      isError: bash ? status === "error" : status !== "success",
      result: { details: { backgroundStatus, ...(bash ? { exitCode } : {}), truncation: { truncated: exitCode === 0 } },
        content: [{ type: "text", text: "Final output\nFull output: /log" }] } };
    const shell = parse([{ ...final, piNBodyOmitted: true, piNRawRange: [500, 900], result: { details: final.result.details } }]);
    const expanded = applyHydratedCardPatches(shell, extractHydratedCardPatches(line(final), shell));
    assert.equal(expanded[0].isError, status === "error");
    for (const batch of [[receipt, final], [final, receipt]]) {
      const jsonl = batch.map(line).join("\n");
      const [hydrated] = applyHydratedCardPatches(shell, extractHydratedCardPatches(jsonl, shell));
      assert.equal(hydrated.result, final.result.content[0].text);
      assert.equal(hydrated.durationMs, 1200);
      assert.equal(hydrated.isError, status === "error");
    }
    for (const html of [card(shell[0], false), card(expanded[0])]) {
      assert.match(html, /tool-status background/);
      assert.ok(html.includes(label));
    }
    if (status === "interrupted") assert.doesNotMatch(card(expanded[0]), /tool-status error/);
    // Model declarations, launch receipts and completions may be paged or
    // delivered in any order. Retrying a receipt/end cannot add another row.
    for (const order of [
      [start, receipt, final], [start, final, receipt], [final, start, receipt],
      [receipt, start, final], [receipt, final, start], [final, receipt, start],
    ]) {
      for (const events of [order, [...order, final, receipt]]) {
        const expected = [[call.toolCallId, toolName, status, args, 1200, exitCode === 0, final.result.content[0].text]];
        for (const rows of [parse(events), live(events)]) {
          assert.deepEqual(rows.map(item => [item.toolCallId, item.toolName, item.status, item.args,
            item.durationMs, item.truncated, item.result]), expected);
        }
      }
    }
    for (const items of [parse([...launched, final, receipt]), live([...launched, final, receipt])]) {
      assert.equal(items.length, 1);
      assert.equal(items[0].status, status);
      assert.equal(items[0].toolName, toolName);
      assert.deepEqual(items[0].args, args);
      assert.equal(items[0].durationMs, 1200);
      assert.equal(items[0].truncated, exitCode === 0);
      assert.match(card(items[0]), /tool-status background/);
      assert.ok(card(items[0]).includes(label));
      assert.ok(!card(items[0]).includes("Started background"));
    }
  }
  if (bash) {
    const done = { ...receipt, result: { details: { bashStatus: "completed" as const, exitCode: 0 } } };
    // A request for background execution can finish inside the launch
    // window. Its arguments alone do not mean that it became a job.
    for (const events of [[receipt, done], [done, receipt], [done], [start, done], [start, receipt, done]]) {
      for (const [item] of [parse(events), live(events)]) {
        const html = card(item);
        assert.equal(html.includes("tool-status background"), events.includes(receipt));
        assert.ok(html.includes(t("完成")));
      }
    }
    const rpcReceipt = { ...receipt, result: { ...receipt.result, details: { backgroundStatus: "launched", jobId: "abc" } } };
    assert.equal(parse([start, rpcReceipt])[0].status, "background");
    for (const details of [{ bashStatus: "completed" as const, exitCode: 0 }, { exitCode: 0 }, {}]) {
      const echoed = { ...receipt, result: { ...receipt.result, details } };
      for (const [item] of [parse([start, echoed]), live([start, echoed])]) {
        assert.equal(item.status, "success", "only a structured receipt can launch a job");
      }
    }
  } else {
    const child = { toolName: "read", toolCallId: "async/1", parentToolCallId: "async" };
    const run = [...launched, { type: "tool_execution_start" as const, ...child }, { type: "agent_settled" as const }];
    const user: TranscriptItem = { id: "steer", type: "text", role: "user" };
    for (const [script, nested] of [parse(run), live(run)]) {
      assert.equal(nested.status, "running");
      const rows = groupCodeModeCalls([script, user, nested]).rows;
      assert.equal(rows.length, 2);
      assert.equal(rows[0].codeModeChildren?.[0], nested);
      assert.equal(groupCodeModeCalls([script, user, nested], new Map([["next", 1]])).rows.length, 3);
    }
    const end = [...run, { type: "tool_execution_end" as const, ...child },
      { type: "tool_execution_end" as const, ...call, result: { details: { backgroundStatus: "completed", piNCalls: { total: 1, failed: 0 } } } }];
    for (const [script, nested] of [parse(end), live(end)]) {
      assert.equal(script.status, "success");
      assert.deepEqual(script.codeModeCalls, { total: 1, failed: 0 });
      assert.equal(groupCodeModeCalls([script, user, nested]).rows[0].codeModeChildren?.[0].status, "success");
    }
    assert.deepEqual(parse([...run, { type: "pi_n_process_exited" }]).map(item => item.status), ["interrupted", "interrupted"]);
  }
  const summary = { ...receipt, piNBodyOmitted: true, piNRawRange: [100, 300],
    result: { details: { backgroundStatus: "launched" } } };
  {
    // An interrupted launch has no terminal body. The raw range still
    // belongs to the receipt even though the card no longer has a spinner.
    const interrupted = parse([summary, { type: "pi_n_process_exited" }]);
    assert.equal(interrupted[0].status, "interrupted");
    const patch = extractHydratedCardPatches(line(generic), interrupted);
    const [item] = applyHydratedCardPatches(interrupted, patch);
    assert.equal(item.resultOmitted, undefined);
    assert.equal(item.result, text);
    assert.equal(item.durationMs, undefined);
    assert.equal(item.status, "interrupted");
  }
  const cached = extractHydratedCardPatches(line(receipt), parse([summary]));
  const [hydrated] = applyHydratedCardPatches(parse([summary]), cached);
  assert.equal(hydrated.truncated, false);
  assert.equal(hydrated.durationMs, undefined);
  assert.equal(hydrated.result, receipt.result.content[0].text);
  const failure = { ...summary, isError: true, piNRawRange: [500, 900],
    result: { details: { backgroundStatus: "failed", exitCode: 7 } } };
  const items = parse([start, summary, failure]);
  assert.deepEqual(items[0].rawResultRange, [500, 900]);
  assert.equal(applyHydratedCardPatches(items, cached)[0].resultOmitted, true, "late receipt fetch cannot hide the final result");
  const tail = parse([failure]);
  const combined = [...parse([start, summary], tail), ...tail];
  assert.equal(combined.length, 1);
  assert.equal(combined[0].status, "error", "prepending a launch receipt keeps a newer result");
  assert.deepEqual(combined[0].rawResultRange, [500, 900]);
});

test("tool output edited at message_end beats an older execution page and a late body fetch", () => {
  const parse = (events: unknown[], tail?: TranscriptItem[]) => parseTranscriptChunkLines(events.map(line), [], new Map(), {
    source: "output", byteOffset: 0, leadingFragment: false, inTagThinking: false, inFinalResponse: false,
    finalResponseSuppressed: false, seenFirstUser: false, pendingUserStart: false, assistantStartIndex: 0,
    userMessageStarts: new Set(), compacting: false,
  }, { showUserTurns: false, skipFirstUser: false }, tail).currentItems;
  const call = { toolName: "bash", toolCallId: "b", isError: true, durationMs: 2 };
  const details = { exitCode: 7 };
  const original = { type: "tool_execution_end", ...call, result: { details },
    piNBodyOmitted: true, piNRawRange: [10, 200] };
  const edited = { type: "message_end", message: { role: "toolResult", ...call, details,
    piNResultBody: true, piNBodyOmitted: true, piNRawRange: [200, 500] } };
  const originalBody = { ...original, result: { details, content: "old" } };
  const editedBody = { ...edited, message: { ...edited.message, content: "new" } };
  const stale = extractHydratedCardPatches(line(originalBody), parse([original]));
  const tail = parse([edited]);
  const prepended = parse([original], tail);
  for (const rows of [parse([original, edited]), [...prepended, ...tail]]) {
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].rawResultRange, [200, 500]);
    assert.equal(applyHydratedCardPatches(rows, stale)[0].resultOmitted, true);
    const current = extractHydratedCardPatches(line(editedBody) + line(originalBody), rows);
    const [item] = applyHydratedCardPatches(rows, current);
    assert.deepEqual([item.status, item.exitCode, item.result], ["error", 7, "new"]);
  }
});

test("tool-reported result truncation still marks the card", () => {
  const result = parseTranscriptChunkLines([line({ type: "tool_execution_end", toolCallId: "tool-truncated", toolName: "bash",
    result: { content: [{ type: "text", text: "partial output\n\n[Showing lines 1-10 of 20. Full output: /tmp/out]" }],
      details: { exitCode: 0, truncation: { truncated: true } } },
  }).trimEnd()], [], new Map(), {
    source: "output", byteOffset: 0, leadingFragment: false, inTagThinking: false, inFinalResponse: false,
    finalResponseSuppressed: false, seenFirstUser: false, pendingUserStart: false, assistantStartIndex: 0,
    userMessageStarts: new Set(), compacting: false,
  }, { showUserTurns: false, skipFirstUser: false });
  const item = result.currentItems[0];
  assert.equal(item.truncated, true);
  const html = renderToStaticMarkup(createElement(ToolCallCard, { item, defaultExpanded: true }));
  assert.ok(!html.includes("tool-truncated-pill"), "tool cards do not render a separate truncation pill");
  assert.ok(html.includes(`>${t("完成（已截断）")}<`), "truncated Bash results show the truncated suffix without an exit code");
  assert.ok(html.includes(t("已截断 (Truncated)")), "the bash output status reflects tool truncation");

  const nonBashHtml = renderToStaticMarkup(createElement(ToolCallCard, {
    item: { ...item, toolName: "read", exitCode: undefined },
    defaultExpanded: false,
  }));
  assert.ok(!nonBashHtml.includes("tool-truncated-pill"), "non-bash tool cards do not render a separate truncation pill");
  assert.ok(nonBashHtml.includes(t("完成（已截断）")), "non-bash truncated tools append the truncated suffix after completed");
});

test("display projection markers do not present a truncated tool call", () => {
  const result = parseTranscriptChunkLines([line({ type: "tool_execution_end", toolCallId: "projected-tool", toolName: "bash",
    result: { content: [{ type: "text", text: "bounded display preview\n..." }],
      details: { exitCode: 0, truncated: true, displayTruncated: true } },
  }).trimEnd()], [], new Map(), {
    source: "output", byteOffset: 0, leadingFragment: false, inTagThinking: false, inFinalResponse: false,
    finalResponseSuppressed: false, seenFirstUser: false, pendingUserStart: false, assistantStartIndex: 0,
    userMessageStarts: new Set(), compacting: false,
  }, { showUserTurns: false, skipFirstUser: false });
  const item = result.currentItems[0];
  assert.equal(item.truncated, false);
  const html = renderToStaticMarkup(createElement(ToolCallCard, { item, defaultExpanded: true }));
  assert.ok(!html.includes("tool-truncated-pill"), "projection-only cuts show no truncation pill");
  assert.ok(html.includes(`>${t("完成")}<`), "successful Bash results show only the completed label");
  assert.ok(html.includes('class="meta-val success">0</span>'), "the exit code remains in the expanded details");
  assert.ok(html.includes(t("完整 (Complete)")), "the bash output status stays complete");
});

test("a leading split JSONL record is buffered, not rendered as assistant plaintext", () => {
  const full = line({ type: "tool_execution_end", toolCallId: "huge-result", toolName: "read",
    result: { content: [{ type: "text", text: "FRAGMENT_PAYLOAD中文🚀".repeat(100) }] } });
  const startOffset = full.indexOf("FRAGMENT_PAYLOAD") + 8;
  const final = line({ type: "tool_execution_end", toolCallId: "visible-result", toolName: "bash",
    result: { content: [{ type: "text", text: "small output" }] } });
  const tail = renderToStaticMarkup(createElement(VirtualizedTranscript, { output: full.slice(startOffset) + final, compact: true, startOffset }));
  assert.equal(toolCount(tail), 1);
  assert.doesNotMatch(tail, /FRAGMENT_PAYLOAD|&quot;type&quot;/);
  const restored = renderToStaticMarkup(createElement(VirtualizedTranscript, { output: full + final, compact: true }));
  assert.equal(toolCount(restored), 2);
});

test("incremental prepend parsing preserves tail items and backfills tool calls without re-parsing tail", () => {
  const tailStartOffset = 200;
  const tailOutput = line({
    type: "message", id: "msg-tail", message: {
      role: "assistant", content: [{ type: "text", text: "TAIL_ASSISTANT_TEXT" }],
    },
  });
  const tailMarkup = renderToStaticMarkup(createElement(VirtualizedTranscript, {
    output: tailOutput, compact: true, startOffset: tailStartOffset,
  }));
  assert.match(tailMarkup, /TAIL_ASSISTANT_TEXT/);

  // Prepend older history: an older text turn
  const olderOutput = line({
    type: "message", id: "msg-old", message: {
      role: "assistant", content: [{ type: "text", text: "OLDER_ASSISTANT_TEXT" }],
    },
  });
  const prependedOutput = olderOutput + tailOutput;
  const prependedMarkup = renderToStaticMarkup(createElement(VirtualizedTranscript, {
    output: prependedOutput, compact: true, startOffset: 0,
  }));
  assert.match(prependedMarkup, /OLDER_ASSISTANT_TEXT/);
  assert.match(prependedMarkup, /TAIL_ASSISTANT_TEXT/);
});

test("auto-expand COT defaults to enabled with safe storage fallbacks", () => {
  assert.equal(readAutoExpandCot({ getItem: () => null }), true, "default is auto-expanded");
  assert.equal(readAutoExpandCot({ getItem: () => "1" }), true);
  assert.equal(readAutoExpandCot({ getItem: () => "0" }), false);
  assert.equal(readAutoExpandCot({ getItem: () => { throw new Error("blocked"); } }), true);
  const writes: unknown[] = [];
  const storage = {
    setItem: (key: string, value: string) => { writes.push(["set", key, value]); },
    removeItem: (key: string) => { writes.push(["remove", key]); },
  };
  try {
    setAutoExpandCot(false, storage);
    assert.equal(autoExpandCotEnabled(), false);
    setAutoExpandCot(true, storage);
    assert.equal(autoExpandCotEnabled(), true);
    assert.deepEqual(writes, [["set", AUTO_EXPAND_COT_KEY, "0"], ["set", AUTO_EXPAND_COT_KEY, "1"]]);
  } finally {
    setAutoExpandCot(true);
  }
});

test("active agent conversation auto-opens running COT while settled history stays folded", () => {
  withAutoExpandCot(() => {
    const running = render([start(), update("thinking_delta", 0, { delta: "ACTIVE_STREAMING_TEXT" })]);
    assert.match(running, /thinking-card streaming expanded/);
    assert.match(running, /thinking-card-body/);
    assert.match(running, /ACTIVE_STREAMING_TEXT/);

    const settled = render([start(), update("thinking_delta", 0, { delta: "HISTORICAL_TEXT" }), update("thinking_end", 0, { content: "" })]);
    assert.match(settled, /thinking-card settled collapsed/);
    assert.doesNotMatch(settled, /thinking-card-body|HISTORICAL_TEXT/);

    const live = renderToStaticMarkup(createElement(ThinkingCard, { content: "Live reasoning", isStreaming: true, defaultExpanded: false }));
    assert.match(live, /thinking-card streaming expanded/);
    assert.match(live, /thinking-card-body/);
    assert.match(live, /<span class="thinking-title">Chain of Thought<\/span>/);
    assert.doesNotMatch(live, /思维链推理/);
  });
});

test("consecutive transcript errors render as a compact counted card with full expandable details", () => {
  const items: TranscriptItem[] = [
    { id: "pi-error-1", type: "text", role: "assistant", content: "FIRST_FULL_ERROR_DETAIL", status: "error", isError: true },
    { id: "pi-error-2", type: "system", role: "assistant", content: "LATEST_ERROR_PREVIEW", status: "error", isError: true },
  ];
  const planner = renderToStaticMarkup(createElement(PlannerTranscript, {
    items, isPlanning: false, locked: false, draft: "",
    onDraftChange: () => {}, onSendMessage: () => false, onUserResize: () => {},
  }));
  assert.match(planner, /data-testid="transcript-error-card"/);
  assert.ok(planner.includes(`aria-label="${t("复制错误")}"`));
  assert.match(planner, /LATEST_ERROR_PREVIEW/);
  assert.doesNotMatch(planner, /FIRST_FULL_ERROR_DETAIL/, "collapsed card keeps full details out of the transcript");
  assert.ok(planner.includes(t(" - {0}", 2)));

  const single = renderToStaticMarkup(createElement(TranscriptErrorCard, { item: items[0] }));
  assert.match(single, /aria-expanded="false"/);
  assert.ok(single.includes(`aria-label="${t("复制错误")}"`));
  assert.doesNotMatch(single, /transcript-error-count/, "a single error has no count label");
  assert.doesNotMatch(single, /transcript-error-details/, "collapsed single errors do not mount the full details");

  const expandedSingle = renderToStaticMarkup(createElement(TranscriptErrorCard, { item: items[0], expanded: true }));
  assert.match(expandedSingle, /FIRST_FULL_ERROR_DETAIL/);
  assert.match(expandedSingle, /transcript-error-details/);

  const expanded = renderToStaticMarkup(createElement(TranscriptErrorCard, {
    item: { ...items[0], errorItems: items }, expanded: true,
  }));
  assert.match(expanded, /FIRST_FULL_ERROR_DETAIL/);
  assert.match(expanded, /LATEST_ERROR_PREVIEW/);
});

test("live activity summary bars show activity icons instead of a spinner", () => {
  const activities: Array<[TranscriptItem, string, string]> = [
    [{ id: "thought", type: "thinking", role: "assistant", status: "running" }, "sparkles", "思考"],
    [{ id: "command", type: "tool_call", role: "assistant", toolName: "bash", status: "running" }, "square-terminal", "1 条命令"],
  ];
  for (const [child, icon, label] of activities) {
    const html = renderToStaticMarkup(createElement(ActivitySummaryRow, {
      item: { id: "summary", type: "activity_summary", role: "assistant", status: "running", summaryItems: [child] },
    }));
    assert.ok(html.includes(t(label)));
    assert.match(html, /aria-busy="true"/);
    assert.match(html, new RegExp(`lucide-${icon}\\b`));
    assert.doesNotMatch(html, /\bspin\b|lucide-loader/);
  }
});

test("chain of thought stays folded while watching when the display option is disabled", () => {
  withFoldedCot(() => {
    const running = render([start(), update("thinking_delta", 0, { delta: "HIDDEN_STREAMING_COT" })]);
    assert.match(running, /thinking-card streaming collapsed/);
    assert.doesNotMatch(running, /thinking-card-body|HIDDEN_STREAMING_COT/);

    const plannerItem: TranscriptItem = { id: "think-default-off", type: "thinking", role: "assistant", content: "HIDDEN_PLANNER_COT", status: "running" };
    const planner = renderToStaticMarkup(createElement(PlannerTranscript, {
      items: [plannerItem], isPlanning: true, locked: false, draft: "",
      onDraftChange: () => {}, onSendMessage: () => false, onUserResize: () => {},
    }));
    assert.match(planner, /thinking-card streaming collapsed/);
    assert.doesNotMatch(planner, /HIDDEN_PLANNER_COT/);

    // An explicit click still opens the card, with or without the option.
    const opened = renderToStaticMarkup(createElement(ThinkingCard, { content: "OPT_IN_CONTENT", isStreaming: true, expanded: true }));
    assert.match(opened, /thinking-card streaming expanded/);
    assert.match(opened, /OPT_IN_CONTENT/);
  });
});

test("thinking_end settles the original card without replacing captured thinking or mutating state", () => {
  let items = updateThinkingItems([], { type: "thinking_start", contentIndex: 0 });
  const empty = items;
  items = updateThinkingItems(items, { type: "thinking_delta", contentIndex: 0, delta: "partial  " });
  const partial = items;
  items = updateThinkingItems(items, { type: "thinking_end", contentIndex: 0, content: "Final summary 中文🚀" });
  assert.equal(items.length, 1);
  assert.equal(items[0].id, empty[0].id);
  assert.equal(items[0].content, "partial  ");
  assert.equal(items[0].status, "success");
  assert.equal(empty[0].content, "");
  assert.equal(partial[0].content, "partial  ");
  assert.equal(partial[0].status, "running");
});

test("final thinking backfills missing text and extends captured prefixes without duplicating them", () => {
  let items = updateThinkingItems([], { type: "thinking_delta", contentIndex: 0, delta: "完整思考" });
  const id = items[0].id;
  items = updateThinkingItems(items, { type: "thinking_end", contentIndex: 0, content: "完整思考：先检查数据，再验证结果。" });
  items = finalizeThinkingItems(items, [{ type: "thinking", thinking: "完整思考：先检查数据，再验证结果。补齐末尾。" }]);
  assert.equal(items.length, 1);
  assert.equal(items[0].id, id);
  assert.equal(items[0].content, "完整思考：先检查数据，再验证结果。补齐末尾。");
  assert.equal(items[0].status, "success");
});

test("empty, shorter, or different end summaries cannot discard streamed thinking", () => {
  const captured = "Streamed thinking 中文🚀\nFirst step, then a detailed second step.\n\n";
  for (const content of [undefined, "", " \n\t", "Streamed thinking", "Different end summary"]) {
    for (const thinking of [undefined, "", " \n\t", "Streamed thinking", "Different final summary"]) {
      const streamed = updateThinkingItems([], { type: "thinking_delta", contentIndex: 0, delta: captured });
      let items = updateThinkingItems(streamed, { type: "thinking_end", contentIndex: 0, content });
      items = finalizeThinkingItems(items, [{ type: "thinking", thinking }]);
      assert.equal(items.length, 1);
      assert.equal(items[0].id, streamed[0].id);
      assert.equal(items[0].content, captured);
      assert.equal(items[0].status, "success");
      assert.equal(streamed[0].status, "running");
    }
  }
});

test("compact thinking_start snapshots are retained through deltas and empty finals", () => {
  const content = { type: "thinking", thinking: "Start snapshot 中文🚀", thinkingSignature: "PRIVATE_SIGNATURE_MUST_NOT_APPEAR" };
  const snapshot = updateThinkingItems([], { type: "thinking_start", contentIndex: 0, content });
  assert.equal(snapshot[0].content, content.thinking);
  let items = updateThinkingItems(snapshot, { type: "thinking_delta", contentIndex: 0, delta: " plus remaining delta" });
  items = updateThinkingItems(items, { type: "thinking_end", contentIndex: 0, content: "" });
  items = finalizeThinkingItems(items, [{ type: "thinking", thinking: "" }]);
  assert.equal(items[0].content, "Start snapshot 中文🚀 plus remaining delta");
  assert.equal(snapshot[0].content, content.thinking);
  const html = render([
    start(), update("thinking_start", 0, { content }),
    update("thinking_delta", 0, { delta: " plus remaining delta" }),
    update("thinking_end", 0, { content: "" }), end([{ type: "thinking", thinking: "" }]),
  ]);
  assert.equal(cardCount(html), 1);
  assert.match(html, /thinking-card settled collapsed/);
  assert.doesNotMatch(html, /thinking-status completed/);
  assert.doesNotMatch(html, /thinking-card-body/);
  assert.doesNotMatch(html, /thinking-empty|thinking-shimmer|PRIVATE_SIGNATURE_MUST_NOT_APPEAR/);
});

test("end-only events can recover text, while empty end events never erase streamed text", () => {
  let items = updateThinkingItems([], { type: "thinking_end", contentIndex: 2, content: "Recovered" });
  assert.equal(items[0].content, "Recovered");
  assert.equal(items[0].status, "success");
  items = updateThinkingItems(items, { type: "thinking_end", contentIndex: 2, content: "" });
  assert.equal(items[0].content, "Recovered");
  items = finalizeThinkingItems(items, [{ type: "text" }, { type: "text" }, { type: "thinking", thinking: "" }]);
  assert.equal(items.length, 1);
  assert.equal(items[0].content, "Recovered");
});

test("multiple private reasoning blocks remain separate and final summaries backfill in place", () => {
  let items: TranscriptItem[] = [];
  for (const contentIndex of [0, 1, 2]) {
    items = updateThinkingItems(items, { type: "thinking_start", contentIndex });
    items = updateThinkingItems(items, { type: "thinking_end", contentIndex, content: "" });
  }
  const ids = items.map(item => item.id);
  items = finalizeThinkingItems(items, [
    { type: "thinking", thinking: "First summary" },
    { type: "thinking", thinking: "" },
    { type: "thinking", thinking: "Third summary" },
  ]);
  assert.deepEqual(items.map(item => item.id), ids);
  assert.deepEqual(items.map(item => item.content), ["First summary", "", "Third summary"]);
  assert.ok(items.every(item => item.status === "success"));
});

test("contentIndex matching does not overwrite another block or an intervening text item", () => {
  let items = updateThinkingItems([], { type: "thinking_start", contentIndex: 0 });
  items = updateThinkingItems(items, { type: "thinking_start", contentIndex: 2 });
  items.push({ id: "text", type: "text", content: "Visible reply" });
  items = updateThinkingItems(items, { type: "thinking_end", contentIndex: 0, content: "Earlier summary" });
  assert.equal(items[0].content, "Earlier summary");
  assert.equal(items[1].content, "");
  assert.equal(items[1].status, "running");
  assert.equal(items[2].content, "Visible reply");
});

test("reused indices and identical summaries in later assistant turns never match older cards", () => {
  let items = updateThinkingItems([], { type: "thinking_end", contentIndex: 0, content: "Same summary" });
  const first = items[0];
  const messageStart = items.length;
  items = updateThinkingItems(items, { type: "thinking_start", contentIndex: 0 }, messageStart);
  items = finalizeThinkingItems(items, [{ type: "thinking", thinking: "Same summary" }], messageStart);
  assert.equal(items.length, 2);
  assert.equal(items[0], first);
  assert.notEqual(items[1].id, first.id);
  assert.equal(items[1].content, first.content);
});

test("unindexed thinking updates are ignored and current final blocks remain distinct", () => {
  let items: TranscriptItem[] = [];
  for (const update of [{ type: "thinking_start" }, { type: "thinking_delta", delta: "old" },
    { type: "thinking_end", content: "old" }]) {
    assert.equal(updateThinkingItems(items, update as any), items);
  }
  items = finalizeThinkingItems(items, [{ type: "thinking", thinking: "First final" }, { type: "thinking", thinking: "Second final" }]);
  assert.deepEqual(items.map(item => item.thinkingContentIndex), [0, 1]);
  assert.deepEqual(items.map(item => item.content), ["First final", "Second final"]);
});

test("closing a turn settles all pending cards, including cards before a tool", () => {
  const items: TranscriptItem[] = [
    { id: "first", type: "thinking", content: "", status: "running" },
    { id: "tool", type: "tool_call", status: "running" },
    { id: "second", type: "thinking", content: "Public summary", status: "running" },
  ];
  const closed = closeThinkingItems(items);
  assert.deepEqual(closed.map(item => item.status), ["success", "running", "success"]);
  assert.ok(items.every(item => item.status === "running"));
});

test("settled empty blocks keep their card and explain the missing text while pending blocks still show progress", () => {
  for (const content of ["", " \n\t"]) {
    const html = renderToStaticMarkup(createElement(ThinkingCard, { content, isStreaming: false }));
    assert.match(html, /thinking-card settled expanded/);
    assert.ok(html.includes(t("此次思考未输出可见内容")), "empty settled reasoning explains itself in the active locale");
    assert.doesNotMatch(html, /thinking-shimmer/);
  }
  // By default (auto-expand on), a pending block auto-expands and displays shimmer progress.
  const running = renderToStaticMarkup(createElement(ThinkingCard, { content: "", isStreaming: true }));
  assert.match(running, /thinking-card streaming expanded/);
  assert.ok(running.includes(t("思考中...")), "pending reasoning shows progress in the active locale");
  assert.match(running, /thinking-status streaming.*?\bspin\b.*?thinking-copy-btn" disabled/);
  const streaming = renderToStaticMarkup(createElement(ThinkingCard, { content: "Partial text", isStreaming: true }));
  assert.match(streaming, /thinking-status streaming.*?thinking-copy-btn/);
  assert.doesNotMatch(streaming, /thinking-copy-btn"[^>]*disabled/);
  assert.match(running, /thinking-shimmer/);
  assert.doesNotMatch(running, /shimmer-line|thinking-no-output/);

  // When auto-expand is disabled, cards stay collapsed without mounting their body.
  withFoldedCot(() => {
    const collapsed = renderToStaticMarkup(createElement(ThinkingCard, { content: "", isStreaming: true }));
    assert.match(collapsed, /thinking-card streaming collapsed/);
    assert.ok(collapsed.includes(t("思考中...")));
    assert.match(collapsed, /thinking-copy-btn" disabled/);
    assert.doesNotMatch(collapsed, /thinking-shimmer|thinking-no-output/);

    const settled = renderToStaticMarkup(createElement(ThinkingCard, { content: "", isStreaming: false }));
    assert.match(settled, /thinking-card settled collapsed/);
    assert.doesNotMatch(settled, /thinking-card-body|thinking-shimmer|thinking-no-output/);
  });
});

test("history replay retains streamed thinking, recovers end-only text, and keeps empty blocks", () => {
  const html = render([
    start(),
    update("thinking_start", 0),
    update("thinking_end", 0, { content: "End-only summary 中文🚀" }),
    update("thinking_start", 1),
    update("thinking_end", 1, { content: "" }),
    update("thinking_start", 2),
    update("thinking_delta", 2, { delta: "Non-normalized delta" }),
    update("thinking_end", 2, { content: "Normalized summary" }),
    end([
      { type: "thinking", thinking: "End-only summary 中文🚀" },
      { type: "thinking", thinking: "", thinkingSignature: "PRIVATE_SIGNATURE_MUST_NOT_APPEAR" },
      { type: "thinking", thinking: "Normalized summary" },
    ]),
  ]);
  assert.equal(cardCount(html), 3);
  assert.equal((html.match(/thinking-card settled collapsed/g) || []).length, 3);
  assert.doesNotMatch(html, /thinking-status completed/);
  assert.doesNotMatch(html, /thinking-card-body/);
  assert.doesNotMatch(html, /thinking-empty|thinking-shimmer|Normalized summary|PRIVATE_SIGNATURE_MUST_NOT_APPEAR/);
});

test("message_end backfills the empty card and separate turns retain repeated summaries", () => {
  const html = render([
    start(), update("thinking_start", 0), update("thinking_end", 0, { content: "" }),
    end([{ type: "thinking", thinking: "Repeated summary" }]),
    start(), update("thinking_start", 0),
    end([{ type: "thinking", thinking: "Repeated summary" }]),
  ]);
  assert.equal(cardCount(html), 2);
  assert.equal((html.match(/thinking-card settled collapsed/g) || []).length, 2);
  assert.doesNotMatch(html, /thinking-status completed/);
  assert.doesNotMatch(html, /thinking-card-body|Repeated summary/);
  assert.doesNotMatch(html, /thinking-empty|thinking-shimmer/);
});

test("process exit keeps an unfinished empty block visible and preserves captured thinking", () => {
  const exited = { type: "pi_n_process_exited", success: false };
  const empty = render([start(), update("thinking_start", 0), exited]);
  assert.equal(cardCount(empty), 1);
  assert.match(empty, /thinking-card settled collapsed/);
  assert.doesNotMatch(empty, /thinking-card-body|thinking-shimmer|thinking-empty/);
  const captured = render([start(), update("thinking_delta", 0, { delta: "Captured before exit" }), exited]);
  assert.equal(cardCount(captured), 1);
  assert.doesNotMatch(captured, /thinking-card-body|Captured before exit/);
  assert.match(captured, /thinking-card settled collapsed/);
  assert.doesNotMatch(captured, /thinking-status completed/);
  assert.doesNotMatch(captured, /thinking-empty|thinking-shimmer/);
});

test("PlannerTranscript opens running and completed thinking when auto-expand is enabled", () => {
  withAutoExpandCot(() => {
  const runningItem: TranscriptItem = {
    id: "think-live-1",
    type: "thinking",
    role: "assistant",
    content: "Live planner reasoning",
    status: "running",
  };
  const htmlRunning = renderToStaticMarkup(createElement(PlannerTranscript, {
    items: [runningItem],
    isPlanning: true,
    locked: false,
    draft: "",
    onDraftChange: () => {},
    onSendMessage: () => false,
    onUserResize: () => {},
  }));
  assert.match(htmlRunning, /thinking-card streaming expanded/);
  assert.match(htmlRunning, /Live planner reasoning/);

  const completedItem: TranscriptItem = {
    id: "think-live-2",
    type: "thinking",
    role: "assistant",
    content: "Settled planner reasoning while on page",
    status: "success",
  };
  const htmlCompleted = renderToStaticMarkup(createElement(PlannerTranscript, {
    items: [completedItem],
    isPlanning: false,
    locked: false,
    draft: "",
    onDraftChange: () => {},
    onSendMessage: () => false,
    onUserResize: () => {},
  }));
  assert.match(htmlCompleted, /thinking-card settled expanded/);
  assert.match(htmlCompleted, /Settled planner reasoning while on page/);
  });
});

test("tail-paged message_end backfills thinking before streamed assistant text", () => {
  // Simulates a tail page where earlier thinking deltas were cut off, but text_delta was received,
  // followed by message_end containing both thinking and text content.
  const html = render([
    update("text_delta", 3, { delta: "Assistant response text that was streamed first" }),
    end([
      { type: "thinking", thinking: "Late backfilled thinking" },
      { type: "text", text: "Assistant response text that was streamed first" },
    ]),
  ]);
  const thinkIdx = html.indexOf("thinking-card");
  const textIdx = html.indexOf("Assistant response text");
  assert.ok(thinkIdx !== -1, "Thinking card should be present");
  assert.ok(textIdx !== -1, "Text should be present");
  assert.ok(thinkIdx < textIdx, `Thinking card (at ${thinkIdx}) should appear before assistant text (at ${textIdx})`);
});

test("streaming cursor is injected inline on the latest line and not pushed to an empty trailing line", () => {
  const cursor = '<span class="thinking-streaming-cursor"></span>';
  const injectedParagraph = injectStreamingCursor("<p>First line</p>\n<p>Latest line</p>\n", cursor);
  assert.match(injectedParagraph, /<p>Latest line<span class="thinking-streaming-cursor"><\/span><\/p>/);

  const injectedList = injectStreamingCursor("<ol>\n<li>Item 1</li>\n<li>Item 2</li>\n</ol>\n", cursor);
  assert.match(injectedList, /<li>Item 2<span class="thinking-streaming-cursor"><\/span><\/li>/);

  const injectedCode = injectStreamingCursor("<pre><code>console.log('hi');</code></pre>\n", cursor);
  assert.match(injectedCode, /console\.log\('hi'\);<span class="thinking-streaming-cursor"><\/span><\/code><\/pre>/);

  const renderedCard = withAutoExpandCot(() => renderToStaticMarkup(createElement(ThinkingCard, {
    content: "Step 1: check files\n\nStep 2: latest action line",
    isStreaming: true,
    defaultExpanded: true,
  })));
  // Cursor should be inline within the latest paragraph, not following after </p> or outside the markdown div
  assert.match(renderedCard, /latest action line<span class="thinking-streaming-cursor"><\/span><\/p>/);
  assert.doesNotMatch(renderedCard, /<\/div><span class="thinking-streaming-cursor">/);
});

test("splitThinkingTagDelta and plannerStream reducers handle interleaved <think>/<thought> tags and deduplicated errors", () => {
  const first = splitThinkingTagDelta("Before <think>inside ", false);
  assert.deepEqual(first, { textChunk: "Before ", thinkChunk: "inside ", inTag: true });
  const second = splitThinkingTagDelta("more</think> after <thought>second</thought>!", first.inTag);
  assert.deepEqual(second, { textChunk: " after !", thinkChunk: "moresecond", inTag: false });

  let plannerState = applyPlannerTextDelta(initialPlannerStream, first.thinkChunk, first.textChunk, first.inTag);
  plannerState = applyPlannerTextDelta(plannerState, second.thinkChunk, second.textChunk, second.inTag);
  assert.equal(plannerState.plannerThinking, "inside moresecond");
  assert.equal(plannerState.plannerText, "Before  after !");
  assert.equal(plannerState.plannerThinkingActive, false);

  plannerState = applyPlannerTextDelta(initialPlannerStream, "step 1", "", true);
  assert.equal(plannerState.plannerThinkingActive, true);
  plannerState = applyPlannerTextDelta(plannerState, "", "final answer", false);
  assert.equal(plannerState.plannerThinkingActive, false);
  assert.equal(plannerState.items.find(i => i.type === "thinking")?.status, "success");

  const withErr = appendPlannerError(plannerState, "provider timeout", true);
  assert.equal(withErr.stage, "error");
  assert.equal(appendPlannerError(withErr, "provider timeout").items.length, withErr.items.length);
});

test("toolcall_start and toolcall_end settle running thinking blocks even when thinking_end is omitted", () => {
  const parsed = parseTranscriptChunkLines(
    [
      JSON.stringify(start()),
      JSON.stringify(update("thinking_start", 0)),
      JSON.stringify(update("thinking_delta", 0, { delta: "checking tool arguments" })),
      JSON.stringify(update("toolcall_start", 1, { id: "call-1", toolName: "read", arguments: { path: "a.ts" } })),
    ],
    [],
    new Map(),
    {
      source: "s",
      byteOffset: 0,
      leadingFragment: "",
      inTagThinking: false,
      inFinalResponse: false,
      finalResponseSuppressed: false,
      seenFirstUser: false,
      pendingUserStart: false,
      assistantStartIndex: 0,
      userMessageStarts: [],
      compacting: false,
    },
    {},
  );
  const thinking = parsed.currentItems.find(item => item.type === "thinking");
  assert.equal(thinking?.status, "success");

  let planner = { ...initialPlannerStream, items: [] };
  planner = applyPlannerThinkingUpdate(planner, { type: "thinking_start", contentIndex: 0 });
  planner = applyPlannerThinkingUpdate(planner, { type: "thinking_delta", contentIndex: 0, delta: "planning tool call" });
  assert.equal(planner.plannerThinkingActive, true);
  planner = applyPlannerToolCallUpdate(planner, { type: "toolcall_start", contentIndex: 1, id: "call-p1", toolName: "read", arguments: {} });
  assert.equal(planner.plannerThinkingActive, false);
  assert.equal(planner.items.find(item => item.type === "thinking")?.status, "success");
});


