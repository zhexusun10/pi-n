import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { VirtualizedTranscript } from "../src/components/VirtualizedTranscript.tsx";
import { t } from "../src/i18n/index.ts";
import { extractHydratedCardPatches } from "../src/services/cardHydration.ts";
import { settleInterruptedItems } from "../src/services/transcriptSettle.ts";
import { applyPlannerAssistantMessageEnd, applyPlannerToolExecutionStart, applyPlannerUserMessageStart, initialPlannerStream } from "../src/services/plannerStream.ts";
import { createPlannerTurn } from "../src/features/planner/domain/plannerTurn.ts";
import type { PlannerAgentEvent, TranscriptItem } from "../src/types.ts";

const line = (event: unknown) => JSON.stringify(event) + "\n";
const update = (type: string, contentIndex: number, extra = {}) => ({
  type: "message_update", assistantMessageEvent: { type, contentIndex, ...extra },
});
const start = () => ({ type: "message_start", message: { role: "assistant", content: [] } });
const render = (events: unknown[], settled?: boolean) => renderToStaticMarkup(createElement(VirtualizedTranscript, {
  output: events.map(line).join(""), inline: true, settled,
}));

const interruptedTool = [
  start(),
  update("thinking_delta", 0, { delta: "explore the scores" }),
  { type: "tool_execution_start", toolCallId: "bash-1", toolName: "bash",
    args: { command: "python scripts/_explore3.py" } },
  { type: "tool_execution_update", toolCallId: "bash-1", toolName: "bash",
    args: { command: "python scripts/_explore3.py" },
    partialResult: { content: [{ type: "text", text: "partial stdout" }] } },
];

test("a clean process exit never invents a tool result for a generated call", () => {
  const output = [
    JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, id: "call", toolName: "bash" } }),
    JSON.stringify({ type: "pi_n_process_exited", success: true }),
  ].join("\n") + "\n";
  const html = renderToStaticMarkup(createElement(VirtualizedTranscript, { output, inline: true }));
  assert.match(html, /interrupted/);
  assert.doesNotMatch(html, /tool-status success/);
});

test("a settled transcript shows unterminated tool calls as interrupted, not executing", () => {
  const html = render(interruptedTool, true);
  assert.match(html, /tool-call-card terminal interrupted/);
  assert.match(html, /tool-status interrupted/);
  assert.doesNotMatch(html, /tool-status running/);
  assert.doesNotMatch(html, /tool-call-card terminal running/);
});

test("a live transcript keeps the executing spinner for unterminated tool calls", () => {
  const html = render(interruptedTool, false);
  assert.match(html, /tool-status running/);
  assert.doesNotMatch(html, /tool-status interrupted/);
});

test("background Bash runs across model turns and settles once with its actual outcome", () => {
  const call = { toolName: "bash", toolCallId: "job" };
  const waiting = [
    { type: "tool_execution_start", ...call, args: { command: "test", background: true } },
    { type: "pi_n_bash_backgrounded", toolCallId: call.toolCallId },
    { type: "agent_end" }, { type: "agent_settled" },
    { type: "message_start", message: { role: "user", content: "continue" } }, start(),
  ];
  assert.ok(render(waiting, false).includes(t("后台执行中…")));
  assert.match(render(waiting, true), /tool-status interrupted/);
  assert.match(render([...waiting, { type: "pi_n_process_exited" }], false), /tool-status interrupted/);
  const restarted = render([...waiting, { type: "pi_n_process_started", pid: 42 },
    { type: "tool_execution_start", toolName: "bash", toolCallId: "new", args: { command: "pwd" } }], false);
  assert.equal(restarted.match(/tool-status interrupted/g)?.length, 1);
  assert.equal(restarted.match(/tool-status running/g)?.length, 1);

  for (const [bashStatus, exitCode, label] of [
    ["completed", 0, t("完成")],
    ["failed", 7, t("失败 (Exit {0})", 7)],
    ["cancelled", null, t("已取消")],
    ["timed_out", null, t("已超时")],
  ] as const) {
    const end = { type: "tool_execution_end", ...call, isError: bashStatus !== "completed",
      result: { content: [{ type: "text", text: "Full output: job.log" }],
        details: { bashStatus, exitCode, backgroundStatus: bashStatus === "cancelled" ? "stopped"
          : bashStatus === "completed" ? "completed" : "failed", truncation: { truncated: false } } } };
    const html = render([...waiting, end], true);
    assert.equal(html.match(/data-testid="tool-call-card"/g)?.length, 1);
    assert.ok(html.includes(`>${label}<`));
    assert.equal(extractHydratedCardPatches(line(end), []).get("tool:job")?.truncated, false);
  }
});

test("steered Bash stays live through follow-ups and replay without rewriting the command", () => {
  const args = { command: "echo late > file", background: false };
  const call = { toolName: "bash", toolCallId: "later" };
  const promoted = { type: "pi_n_bash_backgrounded", toolCallId: "later" } as const;
  const waiting: PlannerAgentEvent[] = [
    { type: "tool_execution_start", ...call, args },
    { type: "tool_execution_start", toolName: "bash", toolCallId: "other", args },
    promoted, promoted,
    { type: "message_start", message: { role: "user", content: "continue" } },
    { type: "agent_end" }, { type: "agent_settled" },
  ];
  const end: PlannerAgentEvent = { type: "tool_execution_end", isError: false, ...call, durationMs: 700,
    result: { content: [{ type: "text", text: "done" }], details: { bashStatus: "completed", exitCode: 0 } } };
  const live = render(waiting, false);
  assert.ok(live.includes(t("后台执行中…")));
  assert.equal(live.match(/tool-status interrupted/g)?.length, 1);
  assert.ok(render(waiting.slice(2), false).includes(t("后台执行中…")), "tail starts after launch");
  assert.equal(render([...waiting, { type: "pi_n_process_exited" }], false).match(/tool-status interrupted/g)?.length, 2);
  const complete = render([...waiting, end, promoted], false);
  assert.equal(complete.match(/tool-status background/g)?.length, 1);
  assert.equal(complete.match(/tool-status success/g)?.length, 1);
  assert.doesNotMatch(complete, /tool-status running/);

  const consume = createPlannerTurn();
  let planner = initialPlannerStream;
  for (const event of waiting) planner = consume({ type: "planner", event }, false).stream!(planner);
  assert.deepEqual(planner.tools.map(t => t.status), ["running", "interrupted"]);
  assert.deepEqual(planner.tools[0].args, args);
  assert.equal(planner.tools[0].toolPhase, "executing");
  assert.equal(planner.tools[0].toolDelivery, "background");
  planner = consume({ type: "planner", event: end }, false).stream!(planner);
  assert.equal(planner.tools[0].status, "success");
  assert.equal(planner.tools[0].result, "done");
  assert.deepEqual(planner.tools[0].args, args);
});

test("a follow-up in the same live execution settles only the preceding unfinished calls", () => {
  const followUp = { role: "user", content: "change direction" };
  const next = { type: "tool_execution_start", toolCallId: "new", toolName: "read" };
  for (const boundary of [{ type: "message_start", message: followUp }, { type: "message", message: followUp },
    { type: "message_end", message: { role: "assistant", stopReason: "aborted", content: [] } }, { type: "agent_settled" }]) {
    const html = render([
      ...interruptedTool,
      { type: "tool_execution_start", toolCallId: "done", toolName: "read" },
      { type: "message_end", message: { role: "toolResult", isError: false, toolCallId: "done", toolName: "read", content: [] } },
      boundary, start(), next,
    ], false);
    assert.equal((html.match(/tool-status interrupted/g) || []).length, 1);
    assert.equal((html.match(/tool-status success/g) || []).length, 1);
    assert.equal((html.match(/tool-status running/g) || []).length, 1);
    assert.match(html, /tool-call-card terminal interrupted/);
  }
});

test("interrupt-and-send renders a cancelled foreground Bash as interrupted before the next reply", () => {
  const end = { type: "tool_execution_end", toolCallId: "bash-1", toolName: "bash", isError: true,
    result: { content: [{ type: "text", text: "Command aborted" }], details: { bashStatus: "cancelled", exitCode: null } } };
  const html = render([...interruptedTool, end], false);
  assert.match(html, /tool-status interrupted/);
  assert.doesNotMatch(html, /tool-status error/);
  end.result.details.bashStatus = "failed";
  assert.match(render([...interruptedTool, end], false), /tool-status error/);
});

test("interrupt-and-send settles cancelled replies without hiding genuine errors", () => {
  for (const stopReason of ["aborted", "error"]) {
    const message = { role: "assistant", stopReason, errorMessage: "This operation was aborted", content: [] };
    const html = render([...interruptedTool, { type: "message_end", message }], false);
    assert.match(html, /tool-status interrupted/);
    assert.equal(html.includes(message.errorMessage), stopReason === "error");

    const running = applyPlannerToolExecutionStart(initialPlannerStream, { toolCallId: "old", toolName: "bash" });
    const planner = applyPlannerAssistantMessageEnd(running, message);
    assert.equal(planner.tools[0].status, "interrupted");
    assert.equal(planner.items.some(item => item.isError && item.content === message.errorMessage), stopReason === "error");
  }
});

test("a follow-up in the live Planner cannot leave the previous tool spinning", () => {
  const running = applyPlannerToolExecutionStart(initialPlannerStream, { toolCallId: "old", toolName: "bash" });
  const followUp = applyPlannerUserMessageStart(running, "change direction", "steer-1");
  const next = applyPlannerToolExecutionStart(followUp, { toolCallId: "new", toolName: "read" });
  assert.deepEqual(next.tools.map(tool => [tool.toolCallId, tool.status]), [["old", "interrupted"], ["new", "running"]]);
  assert.equal(running.items[0].status, "running");
});

test("completed tool calls keep their result state in a settled transcript", () => {
  const html = render([
    ...interruptedTool,
    { type: "tool_execution_end", toolCallId: "bash-1", toolName: "bash", isError: false,
      result: { content: [{ type: "text", text: "completed" }], details: { exitCode: 0 } } },
  ], true);
  assert.match(html, /tool-call-card terminal success/);
  assert.doesNotMatch(html, /tool-status interrupted/);
  assert.doesNotMatch(html, /tool-status running/);
});

test("a settled transcript stops streaming a trailing interrupted thinking block", () => {
  // The model was killed mid-thinking: no thinking_end and nothing after it.
  const interruptedThinking = [
    start(),
    update("thinking_delta", 0, { delta: "explore the scores before deciding" }),
  ];
  const html = render(interruptedThinking, true);
  assert.match(html, /thinking-card settled/);
  assert.doesNotMatch(html, /thinking-card streaming/);
  const live = render(interruptedThinking, false);
  assert.match(live, /thinking-card streaming/);
});

test("settleInterruptedItems rewrites only running items and keeps array identity otherwise", () => {
  const same: TranscriptItem[] = [
    { id: "a", type: "text", role: "assistant", content: "completed" },
    { id: "b", type: "tool_call", toolName: "bash", status: "success", result: "ok" },
    { id: "c", type: "thinking", content: "final", status: "success" },
  ];
  assert.equal(settleInterruptedItems(same), same, "no running items keeps the same array");

  const running: TranscriptItem[] = [
    { id: "a", type: "tool_call", toolName: "bash", toolCallId: "bash-1", status: "running" },
    { id: "b", type: "thinking", content: "partial", status: "running" },
    { id: "c", type: "tool_call", toolName: "read", status: "success", result: "ok" },
  ];
  const settledItems = settleInterruptedItems(running);
  assert.notEqual(settledItems, running);
  assert.equal(settledItems[0].status, "interrupted");
  assert.equal(settledItems[1].status, "interrupted");
  assert.equal(settledItems[2].status, "success");
  assert.equal(running[0].status, "running", "the caller's items are not mutated");
});

test("a composed Planner replay settles older turns while the newest one is live", () => {
  const composed = [
    { type: "pi_n_planning_source", planningId: "review" },
    start(),
    // The killed review persisted only the start of its last tool call.
    { type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, id: "review-edge", toolName: "edit_graph" } },
    { type: "pi_n_planning_source", planningId: "next" },
    start(),
    { type: "tool_execution_start", toolCallId: "next-node", toolName: "edit_graph", args: { nodes: [] } },
  ].map(line).join("");
  const html = renderToStaticMarkup(createElement(VirtualizedTranscript, {
    output: composed, inline: true, liveSource: "next",
  }));
  assert.equal((html.match(/tool-status interrupted/g) || []).length, 1, "the dead review keeps its interruption");
  assert.equal((html.match(/tool-status running/g) || []).length, 1, "only the live revision still executes");
  assert.ok(html.indexOf("tool-status interrupted") < html.indexOf("tool-status running"),
    "the terminated review is rendered before the live turn");
  // Before the backend names the new revision, the saved composition contains
  // only ended turns; its live transcript is rendered separately.
  const unnamed = renderToStaticMarkup(createElement(VirtualizedTranscript, {
    output: composed, inline: true, settled: false,
  }));
  assert.equal((unnamed.match(/tool-status running/g) || []).length, 0);
  assert.equal((unnamed.match(/tool-status interrupted/g) || []).length, 2);
});

test("a settled transcript with no visible items marks data-transcript-empty even when raw output is empty", () => {
  const emptySettled = renderToStaticMarkup(createElement(VirtualizedTranscript, {
    output: "", inline: true, settled: true, emptyText: "This node produced no log output",
  }));
  assert.match(emptySettled, /data-transcript-empty="true"/);
  const emptyLive = renderToStaticMarkup(createElement(VirtualizedTranscript, {
    output: "", inline: true, settled: false,
  }));
  assert.doesNotMatch(emptyLive, /data-transcript-empty="true"/);
  const metadataOnlySettled = renderToStaticMarkup(createElement(VirtualizedTranscript, {
    output: line({ type: "pi_n_process_started", pid: 123 }), inline: true, settled: true,
  }));
  assert.match(metadataOnlySettled, /data-transcript-empty="true"/);
});
