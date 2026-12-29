import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { VirtualizedTranscript } from "../src/components/VirtualizedTranscript.tsx";
import { CompactedCard } from "../src/components/CompactedCard.tsx";
import { ActivitySummaryRow } from "../src/components/ActivitySummaryRow.tsx";
import { TranscriptNoticeCard } from "../src/components/TranscriptNoticeCard.tsx";
import { parsePrependedTranscriptChunk, parseTranscriptChunkLines } from "../src/services/transcriptParser.ts";
import type { PlannerAgentEvent } from "../src/types.ts";
import { freshState } from "./fixtures/transcript.ts";
import { visibleTranscriptRows } from "../src/services/transcriptLayout.ts";
import { codeModeActivity } from "../src/services/codeModeGroups.ts";
import { translate } from "../src/i18n/index.ts";
import { dispatchTiming, markTextPaint, timingPercentiles } from "../src/services/turnTiming.ts";
import { createPlannerTurn } from "../src/features/planner/domain/plannerTurn.ts";
import { summarizeActivityGroup } from "../src/services/activitySummary.ts";
import { applyHydratedCardPatches, extractHydratedCardPatches } from "../src/services/cardHydration.ts";
import {
  applyPlannerAssistantMessageEnd,
  applyPlannerCompaction,
  applyPlannerEntryAppended,
  initialPlannerStream,
} from "../src/services/plannerStream.ts";

const line = (event: unknown) => JSON.stringify(event) + "\n";

const parse = (events: unknown[], state = freshState()) =>
  parseTranscriptChunkLines(
    events.map(line),
    [],
    new Map(),
    state,
    { showUserTurns: false, skipFirstUser: false },
  );

test("final assistant calls retire removed stream placeholders in Planner, replay and prepended pages", () => {
  const a = { type: "toolCall", name: "read", id: "dup", arguments: { path: "a" } } as const;
  const b = { ...a, id: "repaired", arguments: { path: "b" } };
  const start = { type: "message_start", message: { role: "assistant" } } as const;
  const updates = [a, b].map((toolCall, contentIndex) => ({
    type: "message_update", assistantMessageEvent: { type: "toolcall_end", contentIndex, toolCall },
  } as const));
  const end = { type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [b] } } as const;
  const events = [start, ...updates, end,
    { type: "tool_execution_start", toolName: "read", toolCallId: b.id, args: b.arguments },
    { type: "tool_execution_end", isError: false, toolName: "read", toolCallId: b.id, result: { content: [] } },
    { type: "agent_end" },
  ] satisfies PlannerAgentEvent[];
  const consume = createPlannerTurn();
  let live = initialPlannerStream;
  for (const event of events) live = consume({ type: "planner", event }, true).stream!(live);
  assert.deepEqual(live.tools.map(item => [item.toolCallId, item.status]), [[b.id, "success"]]);
  const options = { showUserTurns: false, skipFirstUser: false };
  const lines = events.map(line);
  for (let split = 0; split <= lines.length; split++) {
    const state = freshState(), pending = new Map();
    const front = parseTranscriptChunkLines(lines.slice(0, split), [], pending, state, options);
    const full = parseTranscriptChunkLines(lines.slice(split), front.currentItems, pending, state, options);
    assert.deepEqual(full.currentItems.map(item => [item.toolCallId, item.status]), [[b.id, "success"]]);
    assert.equal(pending.size, 0);
    const tailState = freshState();
    const tail = parseTranscriptChunkLines(lines.slice(split), [], pending, tailState, options);
    const merged = parsePrependedTranscriptChunk(lines.slice(0, split), 0, tail.currentItems, pending, tailState, options);
    assert.deepEqual(merged.map(item => [item.toolCallId, item.status]), [[b.id, "success"]]);
    assert.equal(pending.size, 0);
  }
  // Page back while B is still streaming, then receive the authoritative reply.
  const state = freshState(), pending = new Map();
  const partial = parseTranscriptChunkLines(lines.slice(2, 3), [], pending, state, options);
  const joined = parsePrependedTranscriptChunk(lines.slice(0, 2), 0, partial.currentItems, pending, state, options);
  const result = parseTranscriptChunkLines(lines.slice(3), joined, pending, state, options);
  assert.deepEqual(result.currentItems.map(item => item.toolCallId), [b.id]);
  assert.equal(pending.size, 0);
  const removedAll = parse([start, { type: "message_update", assistantMessageEvent: {
    type: "toolcall_start", contentIndex: 0, toolName: "read",
  } }, { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [] } }]);
  assert.deepEqual(removedAll.currentItems, []);
  const aborted = parse([start, updates[0], { type: "message_end", message: { role: "assistant", stopReason: "aborted", content: [] } }]);
  assert.equal(aborted.currentItems[0].status, "interrupted");
});

test("a removed anonymous call does not survive a final reply with other calls", () => {
  const kept = { type: "toolCall", id: "kept", name: "read", arguments: { path: "ok" } } as const;
  const events = [
    { type: "message_start", message: { role: "assistant" } },
    { type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, toolName: "write" } },
    { type: "message_update", assistantMessageEvent: { type: "toolcall_end", contentIndex: 1, toolCall: kept } },
    { type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [kept] } },
    { type: "tool_execution_start", toolName: "read", toolCallId: kept.id, args: kept.arguments },
    { type: "tool_execution_end", isError: false, toolName: "read", toolCallId: kept.id, result: { content: [] } },
    { type: "agent_end" },
  ] satisfies PlannerAgentEvent[];
  const consume = createPlannerTurn();
  let live = initialPlannerStream;
  for (const event of events) live = consume({ type: "planner", event }, true).stream!(live);
  const state = freshState(), pending = new Map();
  const options = { showUserTurns: false, skipFirstUser: false };
  const tail = parseTranscriptChunkLines(events.slice(3).map(line), [], pending, state, options);
  const merged = parsePrependedTranscriptChunk(events.slice(0, 3).map(line), 0, tail.currentItems, pending, state, options);
  for (const rows of [live.tools, parse([...events]).currentItems, merged]) {
    assert.deepEqual(rows.map(row => [row.toolCallId, row.status]), [["kept", "success"]]);
  }

  // A call that only acquires its ID in message_end should keep its card.
  const partial = freshState();
  const generating = parse([events[0], { type: "message_update", assistantMessageEvent: {
    type: "toolcall_start", contentIndex: 0, toolName: "read",
  } }], partial).currentItems;
  const id = generating[0].id;
  const final = parseTranscriptChunkLines([line(events[3])], generating, pending, partial, options);
  assert.deepEqual(final.currentItems.map(row => [row.id, row.toolCallId]), [[id, "kept"]]);
});

test("Code Mode keeps caught MCP failures without executions in Planner and session replay", () => {
  const script = { toolName: "codemode", toolCallId: "script" };
  const missing = { id: "script/?", name: "docs__search", status: "error", args: "private", error: "connection refused" };
  const issues = [
    { index: 0, name: missing.name, status: "error", error: missing.error },
    { index: 2, name: missing.name, status: "cancelled", error: missing.error },
  ];
  const details = { piNCalls: { total: 3, failed: 2, issues } };
  const child = { toolName: "read", toolCallId: "script/1", parentToolCallId: script.toolCallId };
  const events = [
    { type: "tool_execution_start", ...script },
    { type: "tool_execution_end", isError: false, ...child, result: { content: [{ type: "text", text: "file" }] } },
    { type: "tool_execution_end", isError: false, ...script, result: { details, content: [{ type: "text", text: "done" }] } },
  ] satisfies PlannerAgentEvent[];
  const consume = createPlannerTurn();
  let live = initialPlannerStream;
  for (const event of events) live = consume({ type: "planner", event }, true).stream!(live);
  const result = { role: "toolResult", isError: false, ...script, details };
  const coldTail = parse([{ type: "message_end", message: result }]).currentItems;
  assert.equal(visibleTranscriptRows(coldTail).rows[0].codeModeChildren?.[0].result, missing.error);
  const session = parse([{ type: "message", message: { ...result,
    nestedCalls: { calls: [{ id: "script/1", name: "read", status: "ok" }] } } }]).currentItems;
  for (const items of [live.items, parse([...events]).currentItems, session]) {
    const [item] = visibleTranscriptRows(items).rows;
    assert.equal(item.status, "success");
    const children = item.codeModeChildren!;
    assert.deepEqual(children.map(child => child.status), ["error", "success", "interrupted"]);
    assert.equal(children[0].result, "connection refused");
    assert.notEqual(children[0].id, children[2].id);
    assert.ok(!JSON.stringify(item).includes("private"));
  }
});

test("Code Mode successful models and a cancelled tool share one count in Planner and replay", () => {
  const script = { toolName: "codemode", toolCallId: "s" };
  const model = { index: 0, name: "models.classify", status: "ok", durationMs: 2 };
  const cancelled = { index: 1, name: "slow", status: "cancelled" };
  const child = { toolName: "slow", toolCallId: "s/1", parentToolCallId: "s" };
  const summary = { total: 2, failed: 1, issues: [cancelled] };
  const details = { piNCalls: { ...summary, models: [model] } };
  const events = [
    { type: "tool_execution_start", ...script },
    { type: "tool_execution_start", ...child },
    { type: "tool_execution_end", ...child, isError: true, result: { content: [{ type: "text", text: "cancelled" }] } },
    { type: "tool_execution_end", ...script, isError: true, result: { details } },
  ] satisfies PlannerAgentEvent[];
  let live = initialPlannerStream;
  const consume = createPlannerTurn();
  for (const event of events) live = consume({ type: "planner", event }, true).stream!(live);
  const session = parse([{ type: "message", message: { role: "toolResult", isError: true, ...script, details,
    nestedCalls: { calls: [{ id: "s/1", name: "slow", status: "error", error: "cancelled" }] } } }]).currentItems;
  for (const items of [live.items, parse([...events]).currentItems, session]) {
    const [row] = visibleTranscriptRows(items).rows;
    assert.deepEqual(codeModeActivity(row), { total: 2, failed: 1, running: 0 });
    assert.deepEqual(row.codeModeChildren?.map(c => c.toolName), ["models.classify", "slow"]);
    assert.equal(row.codeModeChildren?.at(-1)?.result, "cancelled");
    assert.doesNotMatch(JSON.stringify(row), /private/);
  }
});

test("Code Mode keeps model results when the cancelled child finishes after the script", () => {
  const child = { toolName: "slow", toolCallId: "s/1", parentToolCallId: "s" };
  const events = [
    { type: "tool_execution_start", toolName: "codemode", toolCallId: "s" },
    { type: "tool_execution_start", ...child },
    { type: "tool_execution_end", isError: false, toolName: "codemode", toolCallId: "s", result: { details: { piNCalls: {
      total: 3, failed: 2, models: [{ index: 0, name: "models.classify", status: "ok" }],
      issues: [{ index: 1, name: "slow", status: "cancelled" },
        { index: 2, name: "models.generateImages", status: "error", error: "provider error" }],
    } } } },
  ];
  for (const tail of [[], [{ type: "tool_execution_end", ...child, isError: true, result: { content: [] } }]]) {
    const [row] = visibleTranscriptRows(parse([...events, ...tail]).currentItems).rows;
    assert.deepEqual(row.codeModeChildren?.map(c => c.toolName), ["models.classify", "slow", "models.generateImages"]);
    assert.equal(row.codeModeChildren?.[1].toolCallId, "s/1");
    assert.equal(row.codeModeChildren?.[2].result, "provider error");
  }
});

test("Code Mode keeps a model failure after an already settled cancellation", () => {
  const rows = parse([
    { type: "tool_execution_start", toolName: "codemode", toolCallId: "s" },
    { type: "tool_execution_end", toolName: "slow", toolCallId: "s/1", parentToolCallId: "s", isError: true,
      result: { content: [{ type: "text", text: "stopped" }] } },
    { type: "tool_execution_end", isError: false, toolName: "codemode", toolCallId: "s", result: { details: { piNCalls: {
      total: 2, failed: 2, issues: [{ index: 0, name: "slow", status: "cancelled" },
        { index: 1, name: "models.generateImages", status: "error", error: "provider error" }],
    } } } },
  ]).currentItems;
  const [row] = visibleTranscriptRows(rows).rows;
  assert.deepEqual(row.codeModeChildren?.map(c => [c.toolName, c.result]),
    [["slow", "stopped"], ["models.generateImages", "provider error"]]);
});

test("Code Mode model positions count direct calls, not grandchildren", () => {
  const rows = parse([
    { type: "tool_execution_start", toolName: "codemode", toolCallId: "s" },
    { type: "tool_execution_end", isError: false, toolName: "relay", toolCallId: "s/1", parentToolCallId: "s", result: {} },
    { type: "tool_execution_end", isError: false, toolName: "read", toolCallId: "s/1/1", parentToolCallId: "s/1", result: {} },
    { type: "tool_execution_end", isError: false, toolName: "bash", toolCallId: "s/2", parentToolCallId: "s", result: {} },
    { type: "tool_execution_end", isError: false, toolName: "codemode", toolCallId: "s", result: { details: { piNCalls: {
      total: 4, failed: 1, models: [{ index: 2, name: "models.classify", status: "ok" }],
      issues: [{ index: 3, name: "models.generateImages", status: "error" }],
    } } } },
  ]).currentItems;
  const [row] = visibleTranscriptRows(rows).rows;
  assert.deepEqual(row.codeModeChildren?.map(c => c.toolName),
    ["relay", "read", "bash", "models.classify", "models.generateImages"]);
});

test("Code Mode restores indirect children and parallel launch order after prepending starts", () => {
  const script = { toolName: "codemode", toolCallId: "script" };
  const first = { toolName: "custom", toolCallId: "script/1", parentToolCallId: "script" };
  const second = { toolName: "read", toolCallId: "script/2", parentToolCallId: "script" };
  const grandchild = { toolName: "read", toolCallId: "script/1/1", parentToolCallId: "script/1" };
  const starts = [script, first, second, grandchild].map(call => ({ type: "tool_execution_start", ...call }));
  const ends = [second, grandchild, first, script].map(call => ({
    type: "tool_execution_end", isError: false, ...call, result: { content: [{ type: "text", text: call.toolCallId }] },
  }));
  const tail = parse(ends).currentItems;
  const partial = visibleTranscriptRows(tail).rows;
  assert.equal(partial.length, 1);
  assert.equal(partial[0].codeModeChildren?.length, 3);
  const front = parseTranscriptChunkLines(starts.map(line), [], new Map(), freshState(),
    { showUserTurns: false, skipFirstUser: false }, tail).currentItems;
  for (const items of [[...front, ...tail], parse([...starts, ...ends]).currentItems]) {
    const rows = visibleTranscriptRows(items).rows;
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].codeModeChildren?.map(child => child.result), ["script/1", "script/2", "script/1/1"]);
  }
});

test("background Code Mode children do not split streaming Markdown or hide the last reply actions", () => {
  const script = { toolName: "codemode", toolCallId: "script" };
  const child = { toolName: "read", toolCallId: "script/1", parentToolCallId: "script" };
  const nested = [
    { type: "tool_execution_start", ...child },
    { type: "tool_execution_end", isError: false, ...child, result: { content: [{ type: "text", text: "file" }] } },
  ] satisfies PlannerAgentEvent[];
  const prefix = "```xml\n";
  const suffix = "<think>literal</think>\n```";
  const delta = (text: string) => ({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } } as const);
  for (const when of ["stream", "backfill", "after"]) {
    const events = [
      { type: "tool_execution_start", ...script },
      { type: "tool_execution_end", isError: false, ...script, result: { details: { backgroundStatus: "launched" } } },
      { type: "message_start", message: { role: "assistant" } },
      delta(prefix),
      ...(when === "after" ? [] : nested),
      ...(when === "backfill" ? [] : [delta(suffix)]),
      { type: "message_end", message: { role: "assistant", timestamp: 42, stopReason: "stop",
        content: [{ type: "text", text: prefix + suffix }] } },
      { type: "agent_settled" },
      ...(when === "after" ? nested : []),
      { type: "tool_execution_end", isError: true, ...script, result: { details: { backgroundStatus: "stopped" } } },
    ] satisfies PlannerAgentEvent[];
    const consume = createPlannerTurn();
    let live = initialPlannerStream;
    for (const event of events) live = consume({ type: "planner", event }, false).stream!(live);
    for (const items of [parse([...events]).currentItems, live.items]) {
      const { rows } = visibleTranscriptRows(items);
      assert.deepEqual(rows.map(item => item.type), ["tool_call", "text"], when);
      assert.equal(rows[0].codeModeChildren?.[0].result, "file");
      assert.equal(rows[1].content, prefix + suffix);
      assert.equal(rows[1].reply?.checkpoint?.timestamp, 42, when);
      assert.equal(visibleTranscriptRows(items, undefined, { pendingReply: true }).rows[1].reply, undefined);
      assert.equal(rows[1].reply?.text, prefix + suffix, "the live projection must not mutate the checkpoint");
    }
  }
});

test("background Code Mode joins out-of-order descendants across steers and older pages", () => {
  const script = { toolName: "codemode", toolCallId: "script" };
  const child = { toolName: "custom", toolCallId: "script/1", parentToolCallId: "script" };
  const nested = { toolName: "read", toolCallId: "script/1/1", parentToolCallId: "script/1" };
  const launch = { type: "tool_execution_end", isError: false, ...script, result: { details: { backgroundStatus: "launched" } } };
  const steer = { type: "message_start", message: { role: "user", content: "continue" } };
  const finish = { type: "tool_execution_end", isError: false, ...script, piNBodyOmitted: true, piNRawRange: [500, 900],
    result: { details: { backgroundStatus: "completed", piNCalls: { total: 2, failed: 1,
      issues: [{ index: 1, name: "docs__search", status: "error", error: "unavailable" }] } } } };
  const page = (events: unknown[], tail?: ReturnType<typeof parse>["currentItems"]) =>
    parseTranscriptChunkLines(events.map(line), [], new Map(), freshState(),
      { showUserTurns: true, skipFirstUser: false }, tail).currentItems;
  const partial = page([{ type: "tool_execution_start", ...nested },
    { type: "message_end", message: { role: "toolResult", isError: false, ...script, ...launch.result } },
    { type: "tool_execution_end", isError: false, ...child }, steer, { type: "agent_settled" }]);
  assert.equal(partial[0].status, "running", "a late parent protects an active descendant");
  assert.equal(partial[1].status, "background");

  const ends = [{ type: "tool_execution_end", isError: false, ...nested }, steer,
    { type: "tool_execution_end", isError: false, ...child }, steer, finish];
  const tail = page(ends);
  const cold = visibleTranscriptRows(tail).rows;
  assert.deepEqual(cold.map(item => item.role ?? item.toolName), ["user", "user", "codemode"]);
  assert.equal(cold[2].codeModeChildren?.length, 3);
  const launches = [...page([launch], tail), ...tail];
  assert.deepEqual(launches[0].rawResultRange, [500, 900]);
  const starts = [script, child, nested].map(call => ({ type: "tool_execution_start", ...call }));
  const complete = [...page(starts, launches), ...launches];
  for (const items of [complete, page([...starts, launch, ...ends])]) {
    const rows = visibleTranscriptRows(items).rows;
    assert.deepEqual(rows.map(item => item.role ?? item.toolName), ["codemode", "user", "user"]);
    assert.equal(rows[0].status, "success");
    assert.deepEqual(rows[0].rawResultRange, [500, 900]);
    assert.deepEqual(rows[0].codeModeChildren?.map(item => item.toolName), ["custom", "docs__search", "read"]);
  }
});

test("background Bash returns to its original turn when older pages supply the launch", () => {
  const call = { toolName: "bash", toolCallId: "job" };
  const args = { command: "echo late", background: false };
  const start = { type: "tool_execution_start", ...call, args };
  const promoted = { type: "pi_n_bash_backgrounded", toolCallId: "job" };
  const receipt = { type: "message", message: { role: "toolResult", isError: false, ...call,
    details: { backgroundStatus: "launched", jobId: "abc" }, content: "started" } };
  const steer = { type: "message_start", message: { role: "user", content: "continue" } };
  const end = { type: "tool_execution_end", isError: false, ...call, piNBodyOmitted: true, piNRawRange: [500, 900],
    result: { details: { bashStatus: "completed", exitCode: 0 } } };
  const options = { showUserTurns: true, skipFirstUser: false };
  for (const launch of [[start, promoted], [{ ...start, args: { ...args, background: true } }], [receipt]]) {
    const events = [...launch, steer, { type: "agent_settled" }, end];
    const lines = events.map(event => JSON.stringify(event));
    const state = freshState();
    const pending = new Map();
    const offset = (index: number) => Buffer.byteLength(events.slice(0, index).map(line).join(""));
    state.byteOffset = offset(launch.length);
    state.leadingFragment = true;
    let rows = parseTranscriptChunkLines(lines.slice(launch.length), [], pending, state, options).currentItems;
    for (let index = launch.length - 1; index >= 0; index--) {
      rows = parsePrependedTranscriptChunk([lines[index]], offset(index), rows, pending, state, options);
      assert.deepEqual(rows.map(row => row.role ?? row.toolName), ["bash", "user"]);
    }
    assert.equal(rows[0].status, "success");
    assert.equal(rows[0].exitCode, 0);
    assert.deepEqual(rows[0].rawResultRange, [500, 900]);
    if (launch[0] !== receipt) assert.equal(rows[0].args?.command, args.command);
    assert.equal(pending.size, 0);
  }
});

test("background Code Mode paged replay preserves turn and process boundaries without settling newer calls", () => {
  const script = { toolName: "codemode", toolCallId: "script" };
  const child = { toolName: "read", toolCallId: "script/1", parentToolCallId: "script" };
  const launch = [
    { type: "tool_execution_start", ...script },
    { type: "tool_execution_end", isError: false, ...script, result: { details: { backgroundStatus: "launched" } } },
  ];
  const starts = [
    { type: "tool_execution_start", ...child },
    { type: "tool_execution_start", toolName: "read", toolCallId: "foreground" },
  ];
  const turn = [{ type: "agent_settled" }, { type: "message_start", message: { role: "user", content: "继续" } }];
  const fresh = { type: "tool_execution_start", toolName: "read", toolCallId: "new" };
  const options = { showUserTurns: true, skipFirstUser: false };
  const lines = (events: unknown[]) => events.map(event => JSON.stringify(event));
  for (const restart of [false, true]) {
    const boundary = restart ? [{ type: "pi_n_process_exited" }, { type: "pi_n_process_started" }, ...turn] : turn;
    const events = [...launch, ...starts, ...boundary, fresh];
    const allLines = lines(events);
    const full = freshState();
    const expected = parseTranscriptChunkLines(allLines, [], new Map(), full, options).currentItems;
    for (const cuts of [[2], [4], [2, 4], [1, 3, 5]]) {
      const state = freshState();
      const offset = (index: number) => Buffer.byteLength(events.slice(0, index).map(line).join(""));
      state.byteOffset = offset(cuts.at(-1)!);
      state.leadingFragment = true;
      const pending = new Map();
      let rows = parseTranscriptChunkLines(allLines.slice(cuts.at(-1)), [], pending, state, options).currentItems;
      const retained = rows.at(-1);
      for (let index = cuts.length - 1; index >= 0; index--) {
        const from = cuts[index - 1] ?? 0;
        rows = parsePrependedTranscriptChunk(allLines.slice(from, cuts[index]), offset(from), rows, pending, state, options);
      }
      const statuses = (items: typeof rows) => items.map(item => [item.id, item.status]);
      assert.deepEqual(statuses(rows), statuses(expected));
      assert.equal(rows.at(-1), retained, "the later execution remains untouched");
      assert.equal(state.byteOffset, full.byteOffset);
      assert.equal(state.assistantStartIndex, full.assistantStartIndex);
      assert.deepEqual([...pending.keys()].sort(), restart ? ["new"] : ["new", "script/1"]);
      const [group] = visibleTranscriptRows(rows).rows;
      assert.equal(group.status, restart ? "interrupted" : "background");
      assert.equal(group.codeModeChildren?.[0].status, restart ? "interrupted" : "running");
      const append = lines([{ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "ok" } }]);
      assert.equal(parseTranscriptChunkLines(append, rows, pending, state, options).currentItems.at(-1)?.id,
        `text_output_${offset(events.length)}_0`);
    }
  }
});

test("background Code Mode forks discard unfinished snapshots and count a caught failure once", () => {
  const script = { toolName: "codemode", toolCallId: "script" };
  const launch = { type: "message", message: { role: "toolResult", isError: false, ...script,
    details: { backgroundStatus: "launched" }, nestedCalls: { calls: [
      { name: "read", id: "script/1", status: "ok", arguments: { path: "README.md" } },
      { name: "docs__search", id: "script/2", status: "error", error: "offline" },
      { name: "custom", id: "script/3", status: "unfinished" },
      { name: "ls", id: "script/3/1", status: "ok" },
    ] } } };
  const end = { type: "tool_execution_end", isError: false, ...script, result: { details: { backgroundStatus: "completed",
    piNCalls: { total: 3, failed: 1, issues: [{ index: 1, ordinal: 2, name: "docs__search", status: "error", error: "offline" }] } } } };
  const [cut] = visibleTranscriptRows(parse([launch, { type: "pi_n_process_exited" }]).currentItems).rows;
  assert.equal(cut.status, "interrupted");
  assert.deepEqual(cut.codeModeChildren?.map(c => c.status), ["success", "error", "success"]);
  assert.equal(cut.codeModeChildren?.[1].result, "offline");
  const tail = parse([end]).currentItems;
  const older = parseTranscriptChunkLines([line(launch)], [], new Map(), freshState(),
    { showUserTurns: false, skipFirstUser: false }, tail).currentItems;
  for (const items of [[...older, ...tail], parse([launch, end]).currentItems]) {
    const [row] = visibleTranscriptRows(items).rows;
    assert.equal(row.status, "success");
    assert.deepEqual(row.codeModeChildren?.map(c => c.status), ["success", "error", "success"]);
    assert.equal(row.codeModeChildren?.[0].args?.path, "README.md");
    assert.equal(row.codeModeChildren?.[1].toolCallId, "script/2");
    assert.equal(row.codeModeChildren?.[1].result, "offline");
    assert.equal(row.codeModeChildren?.[2].parentToolCallId, "script/3");
  }
});

test("only the tool-reported flag marks truncation in Planner, replay and hydration", () => {
  const warning = "Warning: truncated output (original token count: 80000)\nTotal output lines: 1\n\n...";
  for (const toolName of ["codemode", "mcp__docs__search", "bash", "read"]) {
    const prefix = toolName === "codemode" ? "Script completed\nWall time 0.1 seconds\nOutput:\n" : "";
    for (const details of [{}, { truncation: { truncated: false } }, { truncation: { truncated: true } }]) {
      const expected = details.truncation?.truncated === true;
      const event = { type: "tool_execution_end" as const, isError: false, toolName, toolCallId: "call", result: { details,
        content: [{ type: "text", text: expected ? "plain" : prefix + warning + "\n[Output truncated]\n[Full output: full.txt (read with offset/limit)]" }] } };
      const live = createPlannerTurn()({ type: "planner", event }, true).stream!(initialPlannerStream);
      assert.equal(live.items[0].truncated, expected);
      assert.equal(parse([event]).currentItems[0].truncated, expected);
      assert.equal(extractHydratedCardPatches(line(event), []).get("tool:call")?.truncated, expected);
    }
  }
});

test("receipt, body replacement and hydration do not decide terminal truncation", () => {
  const call = { toolName: "bash", toolCallId: "output", isError: false };
  const receipt = { type: "tool_execution_end", ...call,
    result: { details: { backgroundStatus: "launched", truncation: { truncated: true } } } };
  assert.equal(parse([receipt]).currentItems[0].truncated, false);
  for (const truncated of [false, true]) {
    const result = { details: { truncation: { truncated } } };
    const end = { type: "tool_execution_end", ...call, result, piNBodyOmitted: true, piNRawRange: [10, 50] };
    const replacement = { type: "message_end", message: { ...call, role: "toolResult", piNResultBody: true,
      content: [{ type: "text", text: "[Showing lines 1-2 of 3]" }] } };
    const shell = parse([receipt, end]).currentItems;
    assert.equal(shell[0].truncated, truncated);
    const patch = new Map([["tool:output", { result: "body", truncated: !truncated }]]);
    assert.equal(applyHydratedCardPatches(shell, patch)[0].truncated, truncated);
    assert.equal(parse([receipt, end, replacement]).currentItems[0].truncated, truncated);
  }
});

test("standalone read image results agree in the live Planner, replay and a paged tail", () => {
  const start = { type: "tool_execution_start" as const, toolName: "read", toolCallId: "shot", args: { path: "shot.png" } };
  const image = { type: "image", mimeType: "image/png", omitted: true, piNReadImageId: "a".repeat(40) };
  const result = { type: "message_end" as const, message: {
    role: "toolResult", isError: false, toolName: "read", toolCallId: "shot", content: [{ type: "text", text: "note" }, image],
  } };
  const expected = { kind: "snapshot", id: image.piNReadImageId };
  for (const withStart of [true, false]) {
    const events = withStart ? [start, { ...result, message: { ...result.message, toolName: undefined } }] : [result];
    const consume = createPlannerTurn();
    let live = initialPlannerStream;
    for (const event of events) live = consume({ type: "planner", event }, true).stream!(live);
    live = consume({ type: "planner", event: { type: "agent_end" } }, true).stream!(live);
    const replay = parse(events).currentItems;
    for (const rows of [live.items, replay]) {
      assert.equal(rows.length, 1);
      assert.equal(rows[0].status, "success");
      assert.equal(rows[0].result, "note");
      assert.deepEqual(rows[0].readImage, expected);
    }
    if (!withStart) {
      const earlier = parseTranscriptChunkLines([line(start)], [], new Map(), freshState(),
        { showUserTurns: false, skipFirstUser: false }, replay);
      assert.equal(earlier.currentItems.length, 0);
      assert.deepEqual(replay[0].args, start.args);
      assert.deepEqual(replay[0].readImage, expected);
    }
  }
});

test("a standalone read image remains under its Code Mode script in Planner and replay", () => {
  const parent = { type: "tool_execution_start" as const, toolName: "codemode", toolCallId: "script" };
  const image = { type: "image", omitted: true, piNReadImageId: "b".repeat(40) };
  const result = { type: "message_end" as const, message: {
    role: "toolResult", isError: false, toolName: "read", toolCallId: "shot", parentToolCallId: "script", content: [image],
  } };
  const consume = createPlannerTurn();
  let live = initialPlannerStream;
  for (const event of [parent, result]) live = consume({ type: "planner", event }, true).stream!(live);
  for (const items of [live.items, parse([parent, result]).currentItems]) {
    const { rows } = visibleTranscriptRows(items);
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].codeModeChildren?.[0].readImage, { kind: "snapshot", id: image.piNReadImageId });
  }
});

test("a duplicate read image message cannot replace a tool execution result", () => {
  const end = { type: "tool_execution_end" as const, toolName: "read", toolCallId: "shot", isError: true,
    result: { content: [{ type: "text", text: "access denied" }] } };
  const duplicate = { type: "message_end" as const, message: {
    role: "toolResult", isError: false, toolName: "read", toolCallId: "shot",
    content: [{ type: "image", mimeType: "image/png", omitted: true, piNReadImageId: "b".repeat(40) }],
  } };
  const consume = createPlannerTurn();
  const first = consume({ type: "planner", event: end }, true).stream!(initialPlannerStream);
  const live = consume({ type: "planner", event: duplicate }, true).stream!(first);
  for (const rows of [live.items, parse([end, duplicate]).currentItems]) {
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "error");
    assert.equal(rows[0].result, "access denied");
    assert.equal(rows[0].readImage, undefined);
  }
});

test('turn timing survives Direct settlement and live Planner, ignores replay and does not log content', t => {
  assert.deepEqual(timingPercentiles([100, 4, 3, 2, 1]), { samples: 5, p50: 3, p95: 100 });
  const marker = { turn: '12345678-1234-1234-1234-123456789abc', run: 'private-run', stage: 'process' as const,
    mode: 'direct' as const, launchAt: Date.now(), launchMs: 0, textMs: 0 };
  const event = { type: 'message_update' as const, piNTiming: marker,
    assistantMessageEvent: { type: 'text_delta' as const, delta: 'private text' } };
  const end = { type: 'message_end' as const, piNTiming: marker, message: { role: 'assistant', content: [{ type: 'text', text: 'private text' }] } };
  assert.deepEqual(parse([end]).currentItems[0].piNTiming, marker);
  assert.deepEqual(parse([event, end]).currentItems[0].piNTiming, marker);
  const terminal = createPlannerTurn()({ type: 'planner', event: end }, true);
  assert.deepEqual(terminal.stream!(initialPlannerStream).items[0].piNTiming, marker);
  const planner = createPlannerTurn()({ type: 'planner', event }, true);
  assert.deepEqual(planner.stream!(initialPlannerStream).items[0].piNTiming, marker);
  const thinking = { ...event, piNTiming: undefined, assistantMessageEvent: { ...event.assistantMessageEvent, delta: '<think>hidden' } };
  const visible = { ...event, assistantMessageEvent: { ...event.assistantMessageEvent, delta: '</think>visible' } };
  const direct = parse([thinking, visible]).currentItems;
  assert.equal(direct[0].piNTiming, undefined);
  assert.deepEqual(direct[1].piNTiming, marker);
  const consume = createPlannerTurn();
  const reasoning = consume({ type: 'planner', event: thinking }, true).stream!(initialPlannerStream);
  const answer = consume({ type: 'planner', event: visible }, true).stream!(reasoning);
  assert.equal(answer.items[0].piNTiming, undefined);
  assert.deepEqual(answer.items[1].piNTiming, marker);
  const frames: FrameRequestCallback[] = [];
  const info = t.mock.method(console, 'info', () => {});
  Object.assign(globalThis, { document: { hidden: false }, requestAnimationFrame: (frame: FrameRequestCallback) => frames.push(frame) });
  try {
    const node = { isConnected: true, textContent: 'private text' } as HTMLElement;
    dispatchTiming('direct')(marker.run);
    marker.launchAt = Date.now();
    markTextPaint({ ...marker, launchAt: 1 }, node);
    markTextPaint({ ...marker, run: 'other' }, node);
    assert.equal(frames.length, 0);
    markTextPaint(marker, node);
    markTextPaint(marker, node);
    while (frames.length) frames.shift()!(performance.now());
    markTextPaint(marker, node);
    assert.equal(info.mock.callCount(), 1);
    const report = JSON.stringify(info.mock.calls[0].arguments);
    assert.match(report, /paintEstimateMs/);
    const metrics = info.mock.calls[0].arguments[1];
    assert.ok(metrics.textToDomMs >= 0 && metrics.textToPaintMs >= 0);
    assert.equal(metrics.textToPaint.p95, metrics.textToPaintMs);
    assert.doesNotMatch(report, /private/);
  } finally {
    Reflect.deleteProperty(globalThis, 'document');
    Reflect.deleteProperty(globalThis, 'requestAnimationFrame');
  }
});

test("compaction_start marks the parse state and renders no chat rows", () => {
  const state = freshState();
  const result = parse([
    { type: "session", sessionId: "s1" },
    { type: "compaction_start", reason: "threshold" },
  ], state);
  assert.equal(state.compacting, true);
  assert.equal(result.currentItems.length, 0);
});

test("compaction_end clears the marker even when the result carries errors", () => {
  const state = freshState();
  parse([{ type: "compaction_start", reason: "overflow" }], state);
  assert.equal(state.compacting, true);
  parse([{ type: "compaction_end", reason: "overflow", aborted: false, willRetry: false }], state);
  assert.equal(state.compacting, false);
});

test("a compaction cycle between turns leaves the state cleared", () => {
  const state = freshState();
  parse([
    { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "before" }] } },
    { type: "compaction_start", reason: "threshold" },
    { type: "compaction_end", reason: "threshold", aborted: false, willRetry: false },
    { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "after" }] } },
  ], state);
  assert.equal(state.compacting, false);
  assert.equal(state.seenFirstUser, false);
});

test("process exit clears a compaction that never completed", () => {
  const state = freshState();
  parse([{ type: "compaction_start", reason: "threshold" }], state);
  assert.equal(state.compacting, true);
  parse([{ type: "pi_n_process_exited", success: false }], state);
  assert.equal(state.compacting, false);
});

test("compaction events alone render exactly like an empty transcript", () => {
  const render = (output: string) => renderToStaticMarkup(createElement(VirtualizedTranscript, {
    output, inline: true, emptyText: "",
  }));
  const empty = render("");
  const compaction = render([
    line({ type: "session", sessionId: "s1" }),
    line({ type: "compaction_start", reason: "threshold" }),
    line({ type: "compaction_end", reason: "threshold", aborted: false, willRetry: false }),
  ].join(""));
  assert.equal(compaction, empty);
});

test("successful compaction_end emits a Compacted card with Pi summary, tokens, reason, and tracked files", () => {
  const state = freshState();
  const result = parse([
    { type: "compaction_start", reason: "threshold" },
    {
      type: "compaction_end",
      reason: "threshold",
      aborted: false,
      willRetry: false,
      result: {
        summary: "## Goal\nFinish refactor\n\n## Progress\n- Updated parser",
        firstKeptEntryId: "entry-42",
        tokensBefore: 128400,
        estimatedTokensAfter: 18200,
        details: {
          readFiles: ["src/types.ts"],
          modifiedFiles: ["src/services/transcriptParser.ts"],
        },
      },
    },
  ], state);
  assert.equal(state.compacting, false);
  assert.equal(result.currentItems.length, 1);
  const item = result.currentItems[0];
  assert.equal(item.type, "compaction");
  assert.deepEqual(item.compaction, {
    reason: "threshold",
    tokensBefore: 128400,
    tokensAfter: 18200,
    summary: "## Goal\nFinish refactor\n\n## Progress\n- Updated parser",
    firstKeptEntryId: "entry-42",
    readFiles: ["src/types.ts"],
    modifiedFiles: ["src/services/transcriptParser.ts"],
  });

  const collapsedHtml = renderToStaticMarkup(createElement(CompactedCard, { item }));
  assert.match(collapsedHtml, /compacted-card collapsed/);
  assert.match(collapsedHtml, /<span class="compacted-title">Compacted<\/span>/);
  assert.match(collapsedHtml, /128\.4k → 18\.2k tokens/);
  assert.doesNotMatch(collapsedHtml, /compacted-card-body/);
  assert.doesNotMatch(collapsedHtml, /data-transcript-id=/);
  assert.doesNotMatch(collapsedHtml, /\stitle=/);

  const expandedHtml = renderToStaticMarkup(createElement(CompactedCard, { item, defaultExpanded: true }));
  assert.match(expandedHtml, /compacted-card expanded/);
  assert.match(expandedHtml, /compacted-card-body/);
  assert.match(expandedHtml, /Finish refactor/);
  assert.match(expandedHtml, /src\/services\/transcriptParser\.ts/);
  assert.match(expandedHtml, /src\/types\.ts/);
});

test("aborted compaction_end clears compacting without emitting a Compacted card", () => {
  const state = freshState();
  const result = parse([
    { type: "compaction_start", reason: "manual" },
    {
      type: "compaction_end",
      reason: "manual",
      aborted: true,
      willRetry: false,
      result: { summary: "should not appear", firstKeptEntryId: "e1", tokensBefore: 50000 },
    },
  ], state);
  assert.equal(state.compacting, false);
  assert.equal(result.currentItems.length, 0);
});

test("persisted session JSONL compaction entry renders a Compacted card in transcript replay", () => {
  const output = [
    line({ type: "session", version: 3, id: "sess-1" }),
    line({
      type: "compaction",
      id: "cmp-1",
      parentId: "m-10",
      timestamp: "2026-04-01T00:00:00.000Z",
      summary: "Compacted earlier history.",
      firstKeptEntryId: "m-11",
      tokensBefore: 95000,
      details: { modifiedFiles: ["src/App.tsx"] },
    }),
  ].join("");
  const html = renderToStaticMarkup(createElement(VirtualizedTranscript, {
    output, inline: true, settled: true, emptyText: "",
  }));
  assert.match(html, /compacted-card collapsed/);
  assert.match(html, /Compacted/);
  assert.match(html, /95k tokens/);
  assert.equal((html.match(/data-transcript-id="/g) ?? []).length, 1);
});

test("compaction file lists deduplicate repeated paths while preserving order", () => {
  const state = freshState();
  const result = parse([
    {
      type: "compaction",
      summary: "Deduped files",
      tokensBefore: 12000,
      details: {
        readFiles: ["src/a.ts", " src/b.ts ", "src/a.ts", ""],
        modifiedFiles: ["src/m.ts", "src/m.ts", "src/n.ts"],
      },
    },
  ], state);
  assert.deepEqual(result.currentItems[0].compaction?.readFiles, ["src/a.ts", "src/b.ts"]);
  assert.deepEqual(result.currentItems[0].compaction?.modifiedFiles, ["src/m.ts", "src/n.ts"]);
});

test("applyPlannerCompaction toggles compacting and appends a live Compacted card", () => {
  const started = applyPlannerCompaction(initialPlannerStream, { type: "compaction_start", reason: "overflow" });
  assert.equal(started.compacting, true);
  assert.equal(started.items.length, 0);

  const ended = applyPlannerCompaction(started, {
    type: "compaction_end",
    reason: "overflow",
    aborted: false,
    willRetry: true,
    result: {
      summary: "Recovered from overflow.",
      firstKeptEntryId: "p-3",
      tokensBefore: 190000,
    },
  });
  assert.equal(ended.compacting, false);
  assert.equal(ended.items.length, 1);
  assert.equal(ended.items[0].type, "compaction");
  assert.equal(ended.items[0].animateAppear, true);
  assert.equal(ended.items[0].compaction?.reason, "overflow");
  assert.equal(ended.items[0].compaction?.tokensBefore, 190000);
});

test("compaction billing folds into CompactedCard and honors showCost", () => {
  const state = freshState();
  const result = parse([
    {
      type: "compaction_end",
      reason: "threshold",
      aborted: false,
      willRetry: false,
      result: {
        summary: "Compacted history with usage.",
        firstKeptEntryId: "entry-9",
        tokensBefore: 128400,
        estimatedTokensAfter: 18200,
        usage: {
          input: 28000,
          output: 2200,
          cacheRead: 4000,
          cacheWrite: 0,
          cost: { input: 0.11, output: 0.03, cacheRead: 0.002, cacheWrite: 0, total: 0.142 },
        },
      },
    },
  ], state);
  assert.equal(result.currentItems.length, 1);
  assert.equal(result.currentItems[0].compaction?.billedTokens, 34200);
  assert.equal(result.currentItems[0].compaction?.billedCost, 0.142);

  const shownHtml = renderToStaticMarkup(createElement(CompactedCard, { item: result.currentItems[0], showCost: true }));
  assert.match(shownHtml, /compacted-billing/);
  assert.match(shownHtml, /34\.2k/);
  assert.match(shownHtml, /~\$0\.14/);

  const hiddenHtml = renderToStaticMarkup(createElement(CompactedCard, { item: result.currentItems[0], showCost: false }));
  assert.doesNotMatch(hiddenHtml, /compacted-billing/);
});

test("cache miss, reasoning drop (deduped), and collapsed cache warming notices render separately from errors", () => {
  const t0 = Date.parse("2026-11-26T06:00:00.000Z");
  const t1 = Date.parse("2026-11-26T06:08:00.000Z");
  const output = [
    line({
      type: "message_end",
      message: {
        role: "assistant",
        provider: "openai",
        model: "gpt-6.2-sol",
        timestamp: t0,
        content: [{ type: "text", text: "Turn 1 answer." }],
        usage: {
          input: 10000,
          output: 400,
          cacheRead: 50000,
          cacheWrite: 0,
          cost: { input: 0.02, output: 0.004, cacheRead: 0.005, cacheWrite: 0, total: 0.029 },
        },
      },
    }),
    line({
      type: "message_end",
      message: {
        role: "assistant",
        provider: "openai",
        model: "gpt-6.2-sol",
        timestamp: t1,
        content: [{ type: "text", text: "Turn 2 answer after idle." }],
        piNReasoningDrop: true,
        diagnostics: [
          {
            type: "openai_input_transformations",
            details: {
              transformations: [
                { type: "reasoning", reason: "prefix_mismatch" },
                { type: "reasoning", reason: "prefix_mismatch" },
              ],
            },
          },
        ],
        usage: {
          input: 64000,
          output: 500,
          cacheRead: 0,
          cacheWrite: 0,
          cost: { input: 0.16, output: 0.005, cacheRead: 0, cacheWrite: 0, total: 0.165 },
        },
      },
    }),
    line({
      type: "message_end",
      message: {
        role: "assistant",
        provider: "openai",
        model: "gpt-6.2-sol",
        timestamp: t1 + 30_000,
        content: [{ type: "text", text: "Turn 3 answer." }],
        diagnostics: [
          {
            type: "openai_input_transformations",
            details: {
              transformations: [
                { type: "reasoning", reason: "prefix_mismatch" },
                { type: "reasoning", reason: "prefix_mismatch" },
              ],
            },
          },
        ],
        usage: {
          input: 1000,
          output: 200,
          cacheRead: 64000,
          cacheWrite: 0,
          cost: { input: 0.002, output: 0.002, cacheRead: 0.006, cacheWrite: 0, total: 0.01 },
        },
      },
    }),
    line({
      type: "entry_appended",
      entry: {
        type: "usage",
        kind: "cache_warm",
        provider: "anthropic",
        model: "claude-sonnet-5-5",
        timestamp: "2026-11-26T06:12:00.000Z",
        note: "idle keep-alive",
        usage: { input: 200, output: 1, cacheRead: 40000, cacheWrite: 0, cost: { total: 0.012 } },
      },
    }),
    line({
      type: "entry_appended",
      entry: {
        type: "usage",
        kind: "cache_warm",
        provider: "anthropic",
        model: "claude-sonnet-5-5",
        timestamp: "2026-11-26T06:16:00.000Z",
        note: "idle keep-alive",
        usage: { input: 200, output: 1, cacheRead: 40000, cacheWrite: 0, cost: { total: 0.013 } },
      },
    }),
  ].join("");

  // Shown directly by default when cards are expanded.
  const shownHtml = renderToStaticMarkup(createElement(VirtualizedTranscript, {
    output, inline: true, settled: true, emptyText: "", cardsCollapsed: false,
  }));
  assert.doesNotMatch(shownHtml, /transcript-error-card/);
  assert.equal((shownHtml.match(/data-notice-kind="reasoning_drop"/g) ?? []).length, 1, "deduped repeated drop");
  assert.equal((shownHtml.match(/data-notice-kind="cache_miss"/g) ?? []).length, 1);
  assert.equal((shownHtml.match(/data-notice-kind="cache_warming"/g) ?? []).length, 1, "merged adjacent warmings");
  assert.match(shownHtml, /prefix_mismatch/);
  assert.match(shownHtml, /60k/);
  assert.match(shownHtml, /~\$0\.15/);
  assert.match(shownHtml, /~\$0\.03/);

  // Hidden automatically when cards are collapsed ("收起卡片").
  const collapsedHtml = renderToStaticMarkup(createElement(VirtualizedTranscript, {
    output, inline: true, settled: true, emptyText: "", cardsCollapsed: true,
  }));
  assert.doesNotMatch(collapsedHtml, /transcript-notice-card/);
  assert.doesNotMatch(collapsedHtml, /transcript-error-card/);

  const expandedNoticeHtml = renderToStaticMarkup(createElement(TranscriptNoticeCard, {
    expanded: true,
    item: {
      id: "n1",
      type: "notice",
      role: "system",
      notice: { kind: "reasoning_drop", provider: "OpenAI", droppedCount: 2, droppedNoun: "reasoning", reasons: ["prefix_mismatch"] },
    },
  }));
  assert.match(expandedNoticeHtml, /transcript-notice-body/);
  assert.match(expandedNoticeHtml, /prefix_mismatch/);
});

test("prompt misses compare served models and use the prefix writer's declared retention only", () => {
  const miss = (ttl?: number, responseModel = 'served') => {
    const base = { role: 'assistant', provider: 'custom', model: 'alias', responseModel: 'served', content: [] };
    const one = applyPlannerAssistantMessageEnd(initialPlannerStream, { ...base, timestamp: 1000,
      piNCacheTtlMs: ttl, usage: { input: 1000, cacheRead: 30000 } });
    const two = applyPlannerAssistantMessageEnd(one, { ...base, timestamp: 601000, responseModel,
      piNCacheTtlMs: 300000, usage: { input: 33000, cacheRead: 0 } });
    return two.items.find(row => row.notice?.kind === 'cache_miss')!.notice!;
  };
  assert.equal(miss().idleMinutes, undefined);
  assert.equal(miss(3600000).idleMinutes, undefined);
  assert.equal(miss(300000).idleMinutes, 10);
  assert.equal(miss(300000).modelChanged, undefined);
  assert.equal(miss(undefined, 'other').modelChanged, true);
});

test("reasoning notices replay Pi's decisions, not diagnostics or counts in the visible window", () => {
  const message = {
    role: "assistant", content: [],
    diagnostics: [{ type: "anthropic_input_transformations", details: {
      transformations: [{ type: "thinking_dropped", reason: "prefix_mismatch" }],
    } }],
  };
  const marked = { type: "message_end", message: { ...message, piNReasoningDrop: true } };
  const { currentItems } = parse([{ type: "message", message }, { type: "message_end", message }, marked, marked]);
  assert.deepEqual(currentItems.filter(item => item.notice).map(item => item.notice?.provider), ["Anthropic", "Anthropic"]);
  assert.ok(!applyPlannerAssistantMessageEnd(initialPlannerStream, message).items.some(item => item.notice));
});

test("live Planner stream collects reasoning drop, cache miss, and cache warm notices without creating errors", () => {
  const s1 = applyPlannerAssistantMessageEnd(initialPlannerStream, {
    role: "assistant",
    provider: "anthropic",
    model: "claude-sonnet-5-5",
    timestamp: 1_000_000,
    content: [{ type: "text", text: "Step 1" }],
    usage: { input: 5000, output: 100, cacheRead: 45000, cacheWrite: 0, cost: { input: 0.015, output: 0.001, cacheRead: 0.0135, cacheWrite: 0, total: 0.03 } },
  });
  const s2 = applyPlannerAssistantMessageEnd(s1, {
    role: "assistant",
    provider: "openai",
    model: "gpt-6.2-sol",
    timestamp: 1_060_000,
    content: [{ type: "text", text: "Step 2" }],
    piNReasoningDrop: true,
    diagnostics: [{ type: "openai_input_transformations", details: { transformations: [{ type: "reasoning", reason: "prefix_mismatch" }] } }],
    usage: { input: 50000, output: 100, cacheRead: 0, cacheWrite: 0, cost: { input: 0.15, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.151 } },
  });
  const s3 = applyPlannerEntryAppended(s2, {
    type: "entry_appended",
    entry: { type: "usage", kind: "cache_warm", provider: "openai", model: "gpt-6.2-sol", timestamp: "2026-11-26T06:20:00.000Z", usage: { input: 100, output: 0, cacheRead: 50000, cacheWrite: 0, cost: { total: 0.02 } } },
  });
  const notices = s3.items.filter(item => item.type === "notice");
  assert.deepEqual(notices.map(n => n.notice?.kind), ["reasoning_drop", "cache_miss", "cache_warming"]);
  assert.equal(notices[1].notice?.modelChanged, true);
  assert.equal(s3.items.some(item => item.isError || item.status === "error"), false);
});

test("compaction strips Pi-appended read-files/modified-files XML blocks without duplicating them in CompactedCard", () => {
  const state = freshState();
  const result = parse([
    {
      type: "compaction_end",
      reason: "threshold",
      aborted: false,
      willRetry: false,
      result: {
        summary: [
          "No prior history.",
          "",
          "---",
          "",
          "**Turn Context (split turn):**",
          "",
          "## Original Request",
          "Inspect repository structure.",
          "",
          "<read-files>",
          "CHANGELOG.md",
          "src/App.tsx",
          "</read-files>",
          "",
          "<modified-files>",
          "src/services/compactionEvent.ts",
          "</modified-files>",
        ].join("\n"),
        firstKeptEntryId: "entry-99",
        tokensBefore: 160000,
        details: {
          readFiles: ["CHANGELOG.md", "src/App.tsx"],
          modifiedFiles: ["src/services/compactionEvent.ts"],
        },
      },
    },
  ], state);

  assert.equal(result.currentItems.length, 1);
  const item = result.currentItems[0];
  assert.doesNotMatch(item.compaction?.summary ?? "", /<read-files>|<modified-files>|CHANGELOG\.md/);
  assert.match(item.compaction?.summary ?? "", /Inspect repository structure\./);

  const expandedHtml = renderToStaticMarkup(createElement(CompactedCard, { item, defaultExpanded: true }));
  assert.equal((expandedHtml.match(/CHANGELOG\.md/g) ?? []).length, 1);
  assert.equal((expandedHtml.match(/src\/App\.tsx/g) ?? []).length, 1);
  assert.equal((expandedHtml.match(/src\/services\/compactionEvent\.ts/g) ?? []).length, 1);
});

test("compaction file-section stripping handles split-turn mid-summary blocks, missing details fallback, and fenced code examples", () => {
  const state = freshState();
  const result = parse([
    {
      type: "compaction",
      summary: [
        "Earlier summary.",
        "",
        "<read-files>",
        "old-only.ts",
        "</read-files>",
        "",
        "---",
        "",
        "Example inside code fence:",
        "```xml",
        "<read-files>",
        "docs/example.md",
        "</read-files>",
        "```",
        "",
        "<read-files>",
        "a.ts",
        "b.ts",
        "</read-files>",
        "",
        "<modified-files>",
        "b.ts",
        "</modified-files>",
      ].join("\n"),
      tokensBefore: 42000,
    },
  ], state);

  const compaction = result.currentItems[0].compaction;
  assert.ok(compaction);
  assert.match(compaction.summary, /docs\/example\.md/);
  assert.doesNotMatch(compaction.summary, /old-only\.ts/);
  assert.doesNotMatch(compaction.summary, /\ba\.ts\b/);
  assert.deepEqual(compaction.modifiedFiles, ["b.ts"]);
  assert.deepEqual(compaction.readFiles, ["old-only.ts", "a.ts"]);

  // Explicit empty details.readFiles stays authoritative even when summary had a stale tag.
  const authoritative = parse([
    {
      type: "compaction",
      summary: "Summary text\n\n<read-files>\nstale.ts\n</read-files>",
      tokensBefore: 10000,
      details: { readFiles: [], modifiedFiles: ["stale.ts"] },
    },
  ], freshState());
  assert.equal(authoritative.currentItems[0].compaction?.summary, "Summary text");
  assert.equal(authoritative.currentItems[0].compaction?.readFiles, undefined);
  assert.deepEqual(authoritative.currentItems[0].compaction?.modifiedFiles, ["stale.ts"]);
});

test("collapsed-cards mode folds compaction cards into ActivitySummaryRow and renders CompactedCard inside", () => {
  const compactionItem = parse([
    {
      type: "compaction_end",
      reason: "threshold",
      aborted: false,
      willRetry: false,
      result: {
        summary: "Earlier history compacted.",
        firstKeptEntryId: "entry-12",
        tokensBefore: 120000,
        estimatedTokensAfter: 20000,
        usage: {
          input: 10000,
          output: 1000,
          cacheRead: 0,
          cacheWrite: 0,
          cost: { input: 0.03, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.04 },
        },
      },
    },
  ], freshState()).currentItems[0];

  const rows = [
    { id: "tool_1", type: "tool_call" as const, role: "assistant" as const, toolCallId: "tc-1", toolName: "read", args: { path: "src/a.ts" }, status: "success" as const },
    compactionItem,
    { id: "tool_2", type: "tool_call" as const, role: "assistant" as const, toolCallId: "tc-2", toolName: "read", args: { path: "src/b.ts" }, status: "success" as const },
    { id: "text_1", type: "text" as const, role: "assistant" as const, content: "Done.", status: "success" as const },
  ];

  const collapsed = visibleTranscriptRows(rows, undefined, { collapseCards: true, live: false, canPrepend: false });
  assert.equal(collapsed.rows.length, 2);
  assert.equal(collapsed.rows[0].type, "activity_summary");
  assert.equal(collapsed.rows[1].id, "text_1");
  assert.deepEqual(collapsed.rows[0].summaryItems?.map(item => item.type), ["tool_call", "compaction", "tool_call"]);

  const zh = (key: string, ...values: unknown[]) => key.replace(/\{(\d+)\}/g, (_, i) => String(values[Number(i)] ?? ""));
  const en = (key: string, ...values: unknown[]) => translate("en", key, ...values);
  const mixedSummary = summarizeActivityGroup(collapsed.rows[0].summaryItems ?? [], zh);
  assert.equal(mixedSummary.text, "浏览 2 个文件 · 压缩上下文");
  assert.equal(summarizeActivityGroup(collapsed.rows[0].summaryItems ?? [], en).text, "Viewed 2 files · Compacted context");

  const soloSummary = summarizeActivityGroup([compactionItem], zh);
  assert.equal(soloSummary.icon, "compaction");
  assert.equal(soloSummary.text, "压缩上下文");
  assert.equal(summarizeActivityGroup([compactionItem], en).text, "Compacted context");

  const expandedHiddenCost = renderToStaticMarkup(createElement(ActivitySummaryRow, {
    item: collapsed.rows[0],
    expanded: true,
    showNotices: false,
  }));
  assert.match(expandedHiddenCost, /compacted-card/);
  assert.match(expandedHiddenCost, /120k → 20k tokens/);
  assert.doesNotMatch(expandedHiddenCost, /compacted-billing/);

  const expandedShownCost = renderToStaticMarkup(createElement(ActivitySummaryRow, {
    item: collapsed.rows[0],
    expanded: true,
    showNotices: true,
  }));
  assert.match(expandedShownCost, /compacted-billing/);
});
