import assert from "node:assert/strict";
import test from "node:test";
import { parseTranscriptChunkLines, type ParseTranscriptChunkState } from "../src/services/transcriptParser.ts";
import { laterToolPhase, toolNameUpdate } from "../src/services/toolCallUpdates.ts";
import { visibleTranscriptRows } from "../src/services/transcriptLayout.ts";
import { summarizeActivityGroup } from "../src/services/activitySummary.ts";
import type { TranscriptItem } from "../src/types.ts";

const update = (type: string, contentIndex: number, extra = {}) => ({
  type: "message_update", assistantMessageEvent: { type, contentIndex, ...extra },
});
const start = () => ({ type: "message_start", message: { role: "assistant", content: [] } });

function parseItems(events: unknown[]) {
  const state: ParseTranscriptChunkState = {
    source: "output", byteOffset: 0, leadingFragment: false, inTagThinking: false,
    inFinalResponse: false, finalResponseSuppressed: false, seenFirstUser: false,
    pendingUserStart: false, assistantStartIndex: 0, userMessageStarts: new Set(), compacting: false,
  };
  return parseTranscriptChunkLines(events.map(event => JSON.stringify(event)), [], new Map(), state,
    { showUserTurns: false, skipFirstUser: false }).currentItems;
}

function parse(events: unknown[]) {
  return parseItems(events).map(({ id: _id, timestamp: _timestamp, ...item }) => item);
}

test("a retained tool row advances phases without losing its real name", () => {
  const state: ParseTranscriptChunkState = {
    source: "output", byteOffset: 0, leadingFragment: false, inTagThinking: false,
    inFinalResponse: false, finalResponseSuppressed: false, seenFirstUser: false,
    pendingUserStart: false, assistantStartIndex: 0, userMessageStarts: new Set(), compacting: false,
  };
  const tail: TranscriptItem[] = [{ id: "retained", type: "tool_call", toolName: "bash",
    toolCallId: "tool", toolPhase: "generating", args: {}, status: "running", timestamp: 0 }];
  const pending = new Map<string, TranscriptItem>([["tool", tail[0]]]);
  parseTranscriptChunkLines([JSON.stringify(update("toolcall_end", 0, {
    toolCall: { id: "tool", arguments: { command: "echo ok" } },
  }))], [], pending, state, { showUserTurns: false, skipFirstUser: false }, tail);
  assert.equal(tail[0].toolPhase, "pending", "generating must advance to pending inside a retained tail");
  assert.equal(tail[0].toolName, "bash", "the generic 'tool' fallback must not replace the real name");
});

test("tool phase and name merge helpers never rewind or erase evidence", () => {
  assert.equal(laterToolPhase("executing", "generating"), "executing");
  assert.equal(laterToolPhase("generating", "pending"), "pending");
  assert.equal(laterToolPhase("pending", undefined), "pending");
  assert.equal(toolNameUpdate("bash", "tool"), "bash");
  assert.equal(toolNameUpdate("bash", "read"), "read");
  assert.equal(toolNameUpdate(undefined, "tool"), "tool");
});

test("coalesced UTF-8 deltas preserve thinking, whitespace, replies and message boundaries", () => {
  const thoughts = ["检查", "中文🚀", "\n", "  next step  "];
  const reply = ["Answer", "\n\n", "```ts\n", "const x = 1;\n", "```", "\n"];
  const events = (coalesced: boolean) => [start(), update("thinking_start", 0),
    ...(coalesced ? [thoughts.join("")] : thoughts).map(delta => update("thinking_delta", 0, { delta })),
    update("thinking_end", 0, { content: "" }),
    ...(coalesced ? [reply.join("")] : reply).map(delta => update("text_delta", 1, { delta })),
    { type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "" },
      { type: "text", text: reply.join("") }] } },
    start(), update("text_delta", 0, { delta: "Separate turn" })];
  const compact = parse(events(true));
  assert.deepEqual(compact, parse(events(false)));
  assert.equal(compact[0].content, thoughts.join(""));
  assert.equal(compact[1].content, reply.join(""));
  assert.equal(compact[2].content, "Separate turn");
});

test("coalesced mixed inline thinking tags keep their original ordering", () => {
  for (const [first, second] of [["thought", "think"], ["think", "thought"]]) {
    const chunks = [`prefix <${first}>first</${first}> middle `, `<${second}>second</${second}> suffix`];
    const fine = parse([start(), ...chunks.map(delta => update("text_delta", 0, { delta }))]);
    const compact = parse([start(), update("text_delta", 0, { delta: chunks.join("") })]);
    assert.deepEqual(compact, fine);
    assert.deepEqual(compact.map(item => [item.type, item.content]), [
      ["text", "prefix "], ["thinking", "first"], ["text", " middle "],
      ["thinking", "second"], ["text", " suffix"],
    ]);
  }
});

test("inline reasoning followed by live text is independent of delta boundaries", () => {
  const combined = parse([start(), update("text_delta", 0, { delta: "<think>reason</think>Answer" })]);
  const split = parse([start(), update("text_delta", 0, { delta: "<think>reason</think>" }),
    update("text_delta", 0, { delta: "Answer" })]);
  assert.deepEqual(combined, split);
  assert.deepEqual(combined.map(item => [item.type, item.content]), [["thinking", "reason"], ["text", "Answer"]]);
});

test("omitting tool argument fragments preserves the complete tool card and result", () => {
  const prefix = [start(), update("toolcall_start", 0, { id: "tool", toolName: "bash" })];
  const suffix = [update("toolcall_end", 0, { toolCall: { id: "tool", name: "bash", arguments: { command: "echo ok" } } }),
    { type: "tool_execution_start", toolCallId: "tool", toolName: "bash", args: { command: "echo ok" } },
    { type: "tool_execution_end", isError: false, toolCallId: "tool", toolName: "bash", durationMs: 12,
      result: { content: [{ type: "text", text: "ok" }], details: { exitCode: 0 } } }];
  assert.deepEqual(parse([...prefix, ...suffix]), parse([...prefix,
    update("toolcall_delta", 0, { delta: '{"command":' }),
    update("toolcall_delta", 0, { delta: '"echo ok"}' }), ...suffix]));
  const [tool] = parse([...prefix, ...suffix]);
  assert.equal(tool.type, "tool_call");
  assert.deepEqual(tool.args, { command: "echo ok" });
  assert.equal(tool.result, "ok");
  assert.equal(tool.status, "success");
});

test("message_end backfills subsumed tail deltas onto the existing assistant text item without splitting Markdown", () => {
  const fullMarkdown = [
    "Intro:",
    "",
    "```markdown",
    "# Report",
    "",
    "    ```json",
    '    {"ok":true}',
    "    ```",
    "",
    "| Col | Val |",
    "| --- | --- |",
    "| **P0** | item |",
    "```",
  ].join("\n");
  const prefix = fullMarkdown.slice(0, fullMarkdown.indexOf("| Col |"));

  // Simulate live collapsed-card polling: chunk 1 streams text_deltas while running,
  // then chunk 2 arrives settled so compact_transcript drops the remaining tail
  // text_deltas and emits only message_end (preserving the same item ID & bubble).
  const state: ParseTranscriptChunkState = {
    source: "output", byteOffset: 0, leadingFragment: false, inTagThinking: false,
    inFinalResponse: false, finalResponseSuppressed: false, seenFirstUser: false,
    pendingUserStart: false, assistantStartIndex: 0, userMessageStarts: new Set(), compacting: false,
  };
  const pending = new Map<string, TranscriptItem>();
  const chunk1 = parseTranscriptChunkLines(
    [start(), update("thinking_start", 0), update("text_delta", 1, { delta: prefix })].map(e => JSON.stringify(e)),
    [],
    pending,
    state,
    { showUserTurns: false, skipFirstUser: false },
  );
  const previousText = chunk1.currentItems.find(item => item.type === "text")!;
  Object.freeze(previousText);
  const chunk2 = parseTranscriptChunkLines(
    [
      update("thinking_end", 0, { content: "" }),
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "plan" },
            { type: "text", text: fullMarkdown },
            { type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "ls" } },
          ],
        },
      },
    ].map(e => JSON.stringify(e)),
    chunk1.currentItems.slice(),
    pending,
    state,
    { showUserTurns: false, skipFirstUser: false },
  );

  const textItems = chunk2.currentItems.filter(item => item.type === "text");
  assert.equal(textItems.length, 1, "message_end suffix must extend the existing text item instead of splitting it");
  assert.equal(textItems[0].id, previousText.id);
  assert.equal(textItems[0].content, fullMarkdown);
  assert.deepEqual(chunk2.currentItems.map(item => item.type), ["thinking", "text", "tool_call"]);
});

test("Code Mode groups live executions with replayed calls without losing evidence, ranges or revisions", () => {
  const script = { toolName: "codemode", toolCallId: "script" };
  const child = { toolName: "write", toolCallId: "script/1", parentToolCallId: "script" };
  const result = { role: "toolResult", isError: false, ...script, nestedCalls: { complete: true, calls: [
    { id: "script/1", name: "write", arguments: { path: "a.ts" }, status: "ok", durationMs: 102 },
    { id: "script/2", name: "read", arguments: { path: "b.ts" }, status: "error", error: "missing" },
  ] } };
  const events = [
    { type: "tool_execution_start", ...script },
    { type: "tool_execution_start", ...child, args: { path: "a.ts" } },
    { type: "tool_execution_update", ...child },
    { type: "tool_execution_end", isError: false, ...child, durationMs: 100, piNBodyOmitted: true, piNRawRange: [130, 210],
      result: { details: { piNCreatedFile: true } }, piNFileChanges: [{ path: "src/a.ts", status: "added" }] },
    { type: "tool_execution_end", isError: false, ...script, result: { content: "done" } },
    { type: "message_end", message: result },
  ];
  const observed = parseItems(events.map((event, i) => i === 3 ? { ...event, result: undefined } : event));
  assert.equal(visibleTranscriptRows(observed).rows[0].codeModeChildren?.[0].createdFile, undefined,
    "an observed addition alone does not identify its creator");
  const live = parseItems(events.slice(0, 2));
  assert.equal(visibleTranscriptRows(live).rows[0].codeModeChildren?.[0].status, "running");
  const raw = parseItems(events);
  const { rows, starts } = visibleTranscriptRows(raw, new Map([["next", raw.length]]));
  assert.equal(rows.length, 1);
  assert.equal(starts.get("next"), 1);
  assert.equal(rows[0].result, "done");
  assert.deepEqual(rows[0].codeModeChildren?.map(item => item.toolName), ["write", "read"]);
  const write = rows[0].codeModeChildren![0];
  assert.equal(write.durationMs, 100);
  assert.equal(write.createdFile, true);
  assert.equal(write.fileChanges?.[0].path, "src/a.ts");
  assert.deepEqual(write.rawResultRange, [130, 210]);
  assert.equal(rows[0].codeModeChildren![1].result, "missing");
  assert.equal(raw.length, 2, "rendering must not mutate raw rows");
  const summary = visibleTranscriptRows(raw, undefined, { collapseCards: true }).rows[0];
  assert.equal(summary.summaryItems?.length, 1);
  assert.match(summarizeActivityGroup(summary.summaryItems!, key => key).text, /新建/);

  const replay = visibleTranscriptRows(parseItems([{ type: "message", message: result }])).rows;
  assert.equal(replay.length, 1);
  assert.deepEqual(replay[0].codeModeChildren?.map(item => item.status), ["success", "error"]);
  assert.equal(replay[0].codeModeChildren?.[0].createdFile, undefined, "replay must not infer a creation");
  assert.equal(visibleTranscriptRows(raw.slice(1)).rows.length, 1, "orphaned calls stay visible");
  assert.equal(visibleTranscriptRows(live, new Map([["next", 1]])).rows.length, 2, "no grouping across revisions");
});

test("background Code Mode replay fills successful calls after launch without duplicating the receipt", () => {
  const script = { toolName: "codemode", toolCallId: "alias" };
  const launch = { type: "message", message: { role: "toolResult", isError: false, ...script,
    details: { backgroundStatus: "launched" }, nestedCalls: { complete: false, calls: [
      { id: "alias/1", name: "read", status: "unfinished" },
      { id: "alias/2", name: "read", status: "ok", arguments: { path: "keep.txt" } },
    ] } } };
  const end = { type: "tool_execution_end", isError: false, ...script, result: { details: {
    backgroundStatus: "completed", piNCalls: { total: 5, failed: 1,
      tools: [
        { index: 0, ordinal: 1, name: "read", status: "ok", durationMs: 900, args: "private" },
        { index: 2, ordinal: 2, name: "read", status: "ok" },
        { index: 4, ordinal: 3, name: "write", status: "ok" },
      ],
      issues: [{ index: 1, name: "docs__lookup", status: "error", error: "unavailable" }],
      models: [{ index: 3, name: "models.classify", status: "ok" }],
    },
  } } };
  for (const events of [[launch, end], [end]]) {
    const [row] = visibleTranscriptRows(parseItems(events)).rows;
    assert.deepEqual(row.codeModeChildren?.map(child => child.toolName),
      ["read", "docs__lookup", "read", "models.classify", "write"]);
    const [first, error, second, , write] = row.codeModeChildren!;
    assert.equal(first.toolCallId, "alias/1");
    assert.equal(first.durationMs, 900);
    assert.equal(error.result, "unavailable");
    assert.equal(second.toolCallId, "alias/2");
    assert.equal(second.args?.path, events.length === 2 ? "keep.txt" : undefined);
    assert.equal(write.status, "success");
    assert.equal(write.result, undefined);
    assert.equal(write.createdFile, undefined);
    assert.doesNotMatch(JSON.stringify(row), /private/);
  }
});

test("Code Mode keeps the recorded duration when nested validation fails before execution", () => {
  const script = { toolCallId: "code", toolName: "codemode" };
  const child = { toolCallId: "code/1", parentToolCallId: "code", toolName: "read", isError: true };
  const result = { content: [{ type: "text", text: "invalid path details" }] };
  const parent = { role: "toolResult", isError: false, ...script, nestedCalls: { complete: true, calls: [
    { id: "code/1", name: "read", status: "error", error: "invalid path", durationMs: 4 },
  ] } };
  for (const event of [
    { type: "tool_execution_end", ...child, result },
    { type: "message", message: { role: "toolResult", ...child, ...result } },
  ]) {
    const { rows } = visibleTranscriptRows(parseItems([event, { type: "message_end", message: parent }]));
    assert.equal(rows.length, 1);
    const call = rows[0].codeModeChildren![0];
    assert.equal(call.durationMs, 4);
    assert.equal(call.status, "error");
    assert.equal(call.result, "invalid path details");
  }
});
