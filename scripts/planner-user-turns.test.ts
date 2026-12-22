import assert from "node:assert/strict";
import test from "node:test";
import { legacyPlannerReceipts, plannerMessageSteerId, plannerContentText, stripPlannerContext } from "../src/services/plannerText.ts";
import { indexExecutionEvents, plannerSteerReceipt } from "../src/services/executionIndex.ts";
import { plannerSteerOwner, withoutSteerIdentity } from "../src/lib/steerDelivery.ts";
import { plannerRowKey, plannerSteerRows } from "../src/services/plannerSteers.ts";
import { plannerSteerContext } from "../engine/planner-steer.ts";
import { plannerConversationMessages, plannerHistoryMessage, plannerHistoryMessageSources, projectPlannerFollowUps, recordedPlannerTurns, skipsFirstPersistedTurn, withoutLiveFirstTurn } from "../src/services/plannerUserTurns.ts";
import type { TranscriptWindow } from "../src/services/transcriptWindow.ts";
import type { ChatMessage, PlanningSummary } from "../src/types.ts";

const plannerUserTurns = (...args: Parameters<typeof recordedPlannerTurns>) => recordedPlannerTurns(...args).map(row => row.text);

test("Planner status context is not shown as conversation text", () => {
  const rework = "Modifying a completed node's task re-runs that node in a fresh session and invalidates all its downstream dependents (they re-run their previous tasks with the updated dependencies' workspace states); unrelated branches keep their work.";
  assert.equal(stripPlannerContext("You are now at source's workspace.\n\n继续优化"), "继续优化");
  assert.equal(stripPlannerContext(`You are now at backend's workspace. You can use the switch_workspace tool to move to another node's latest workspace state.\n\n${rework}\n\n继续优化`), "继续优化");
  assert.equal(stripPlannerContext(`${rework}\n\n继续优化`), "继续优化");
  const current = rework.replace("a completed node's task", "the task of a node marked completed or awaiting_integration");
  assert.equal(stripPlannerContext(`${current}\n\n继续优化`), "继续优化");
  assert.equal(stripPlannerContext("Current graph node status:\n- worker: completed\n继续优化"), "继续优化");
  assert.equal(stripPlannerContext("You are now at backend's workspace. You can move to another node's workspace by outputting exactly one line containing only the target node name.\nCurrent graph node status:\n- worker: completed\n\nModifying a completed node's task re-runs that node in a fresh session and invalidates all its downstream dependents (they re-run their previous tasks with the updated dependencies' workspace states); unrelated branches keep their work.\n\n继续优化"), "继续优化");
  assert.equal(stripPlannerContext("You are now at backend's workspace. This is a retained workspace from a superseded or removed execution, not the pending node's current input. Your writes here are retained separately and are not automatically inherited by current graph nodes.\nCurrent graph node status:\n- worker: waiting\n\n继续优化"), "继续优化");
  assert.equal(stripPlannerContext("User query:\n\nOriginal"), "Original");
  // Current and historical rework notes are transport context, not user text.
  for (const dependencyInput of ["the updated dependencies' project-file results", "the new dependency filesystem state"]) {
    assert.equal(
      stripPlannerContext(`Current graph node status:\nModifying a completed node's task re-runs that node in a fresh session and invalidates all its downstream dependents (they re-run their previous tasks with ${dependencyInput}); unrelated branches keep their results and history.\n- worker: completed\n\n继续优化`),
      "继续优化",
    );
  }
  // Legacy blocks carried the published-nodes paragraph before the status list.
  assert.equal(
    stripPlannerContext("Current graph node status:\nAlready published in this run: a, b. These nodes cannot be deleted; change their task to rework them.\n- a: completed\n- b: completed\n\n继续优化"),
    "继续优化",
  );
});

test("Planner status context preserves a follow-up starting with a task list", () => {
  const status = "You are now at source's workspace.\nCurrent graph node status:\n- worker: running\n\n";
  const workspace = "You are now at source's workspace.\n\n";
  const instruction = "- API: add pagination\n- UI: show the next page";
  const note = "Modifying a completed node's task re-runs that node in a fresh session and invalidates all its downstream dependents (they re-run their previous tasks with the updated dependencies' workspace states); unrelated branches keep their work.";
  for (const prefix of [status, `${status}${note}\n`, workspace, `${workspace}${note}\n\n`, `${note}\n\n`]) {
    const event = { type: "message_start", message: { role: "user", content: prefix + instruction } };
    assert.deepEqual(plannerUserTurns(JSON.stringify(event)), [instruction]);
  }
});

test("Planner user turns follow the transcript parser's start/end rules", () => {
  const line = (type: string, content: string, id?: string) => JSON.stringify({
    type, message: { id, role: "user", content: [{ type: "text", text: content }] },
  });
  // A start/end pair for one message renders once, from its start.
  assert.deepEqual(plannerUserTurns([
    line("message_start", "User query:\n\nOriginal", "m1"),
    line("message_end", "User query:\n\nOriginal", "m1"),
    line("message_start", "Current graph node status:\n- worker: completed\n\n继续优化", "m2"),
    line("message_end", "Current graph node status:\n- worker: completed\n\n继续优化", "m2"),
  ].join("\n")), ["Original", "继续优化"]);
  // A message_end without a start is still a rendered turn.
  assert.deepEqual(plannerUserTurns([line("message_end", "继续优化", "m3")].join("\n")), ["继续优化"]);
  // A turn aborted after its start was flushed persists no message_end. The
  // transcript parser still renders it, so it must count as a replacement for
  // the optimistic bubble instead of rendering the message twice.
  assert.deepEqual(plannerUserTurns([
    line("message_start", "User query:\n\nOriginal", "m4"),
    line("message_end", "User query:\n\nOriginal", "m4"),
    line("message_start", "stopped steer", "m5"),
    "{incomplete",
  ].join("\n")), ["Original", "stopped steer"]);
});

test("saved Planner selections bind the actual source and raw cursor independently of text, time and queue IDs", async () => {
  const { parseTranscriptChunkLines } = await import("../src/services/transcriptParser.ts");
  const { freshSegmentState } = await import("../src/services/planningSegments.ts");
  const request = "12345678-1234-4234-8234-123456789abc";
  const user = (type: string, piNByteOffset?: number, piNPlannerSteerId?: string) => JSON.stringify({
    type, id: "reused-entry", piNByteOffset, message: { id: "reused", role: "user", content: "rewritten", timestamp: 100, piNPlannerSteerId },
  });
  const before = JSON.stringify({ type: "message_end", message: { role: "assistant", content: "保留🚀" } });
  const marker = (planningId: string, startOffset = 0) => JSON.stringify({ type: "pi_n_planning_source", planningId, startOffset });
  const raw = [user("message_start"), user("message_end"), before];
  const lines = [
    marker("one"), ...raw, user("message_start"),
    marker("two", 98), user("message_end", 250, request), user("message", 900),
    marker("three"), user("message", 900), user("message_end"),
    marker("planner"), user("message_start"),
  ];
  const state = freshSegmentState({ source: "output", startOffset: 0, text: "" });
  const rows = parseTranscriptChunkLines(lines, [], state.pendingTools, state,
    { showUserTurns: true, skipFirstUser: false }).currentItems.filter(row => row.role === "user");
  const full = { start: 0, end: 1000, total: 1000, settled: true, text: "" };
  const windows = new Map<string, TranscriptWindow>([
    ["one", full], ["two", { ...full, start: 98, projection: "summary" }],
    ["three", { ...full, projection: "cards" }], ["planner", full],
  ]);
  const selected = rows.map(row => plannerHistoryMessage("run", row, windows));
  assert.deepEqual(selected.map(message => message.plannerSource), [
    { planningId: "one", userTurnOffset: 0 },
    { planningId: "one", userTurnOffset: Buffer.byteLength(raw.join("\n") + "\n") },
    { planningId: "two", userTurnOffset: 250 },
    { planningId: "two", userTurnOffset: 900 },
    { planningId: "three", userTurnOffset: 900 },
    undefined, // no original offset on a compact page
    undefined, // synthetic marker, not an owner
  ]);
  assert.ok(selected.slice(0, -1).every(message => message.piMessageTimestamp === 100 && message.text === "rewritten"));
  assert.equal(selected.at(-1)?.piMessageTimestamp, undefined, "a synthetic fallback has no selection");
  assert.equal(selected[2].plannerSteerId, request);
  assert.equal(selected[1].plannerSteerId, undefined);
  assert.equal(plannerHistoryMessage("run", rows[0], new Map()).plannerSource, undefined);
});

test("image-only Planner turns reconcile with their header and saved revision", () => {
  const image = { type: "image" as const, mimeType: "image/png", data: "AAAA" };
  const line = (type: string) => JSON.stringify({ type, message: { role: "user", content: [image] } });
  const turns = plannerUserTurns([line("message_start"), line("message_end")].join("\n"));
  assert.deepEqual(turns, [""]);
  assert.equal(skipsFirstPersistedTurn(turns, ""), true);
  assert.equal(skipsFirstPersistedTurn(turns, undefined), false);
  const entries: ChatMessage[] = [{ id: "goal", role: "user", text: "start" },
    { id: "follow", role: "user", text: "", images: [image], timestamp: 200 }];
  const revision: PlanningSummary = { planningId: "second", goal: "", createdAt: 210,
    roles: {}, totalPlanningDuration: 0, modelDuration: 0 };
  assert.equal(plannerHistoryMessageSources(entries, [revision], ["second"], new Set()).get("follow"), "second");
});

test("Planner user start/end matching resets at each revision boundary", () => {
  const marker = (id: string) => JSON.stringify({ type: "pi_n_planning_source", planningId: id, startOffset: 0 });
  const user = (type: string, text: string) => JSON.stringify({ type, message: { id: "reused", role: "user", content: [{ type: "text", text }] } });
  assert.deepEqual(plannerUserTurns([marker("first"), user("message_start", "interrupted"),
    marker("second"), user("message_end", "next")].join("\n")), ["interrupted", "next"]);
});

test("cached follow-ups are matched only to their own unambiguous saved turn", () => {
  const messages: ChatMessage[] = [
    { id: "goal", role: "user", text: "Goal", timestamp: 100 },
    { id: "one", role: "user", text: "same", timestamp: 200 },
    { id: "two", role: "user", text: "same", timestamp: 400 },
    { id: "pending", role: "user", text: "same", timestamp: 600 },
    { id: "unknown-time", role: "user", text: "unknown" },
  ];
  const turn = (planningId: string, goal: string, createdAt: number): PlanningSummary => ({
    planningId, goal, createdAt, roles: {}, totalPlanningDuration: 0, modelDuration: 0,
  });
  const turns = [turn("first", "Goal", 110), turn("one", "same", 210), turn("review", "same", 250),
    turn("two", "<file name=\"a\">body</file>same", 410)];
  assert.deepEqual([...plannerHistoryMessageSources(messages, turns, turns.map(item => item.planningId), new Set(["review"]))],
    [["one", "one"], ["two", "two"]]);
  assert.deepEqual([...plannerHistoryMessageSources(messages, [...turns, turn("ambiguous", "same", 220)],
    [...turns.map(item => item.planningId), "ambiguous"], new Set(["review"]))], [["two", "two"]],
    "ambiguous timestamps must not claim an optimistic message");
  assert.deepEqual([...plannerHistoryMessageSources(messages, turns, ["first", "review"], new Set(["review"]))], [],
    "a matching review cannot be mistaken for an ordinary turn");
});

test("live continuation does not repeat the already rendered first turn", () => {
  const items: Array<{ id: string; role: string; content: string }> = [
    { id: "msg-0", role: "user", content: "Edited goal" },
    { id: "tool-1", role: "assistant", content: "" },
    { id: "msg-1", role: "user", content: "Follow-up" },
  ];
  assert.deepEqual(withoutLiveFirstTurn(items, "msg-0").map(item => item.id), ["tool-1", "msg-1"]);
  assert.deepEqual(withoutLiveFirstTurn(items, undefined).map(item => item.id), ["msg-0", "tool-1", "msg-1"]);
  // A different first id never hides a real follow-up user turn.
  assert.deepEqual(withoutLiveFirstTurn(items, "msg-initial-goal").map(item => item.id), ["msg-0", "tool-1", "msg-1"]);
});

test("planner messages filter out node and merger-directed messages", () => {
  const messages = [
    { id: "msg-initial", role: "user" as const, text: "Initial Goal" },
    { id: "msg-planner-1", role: "user" as const, text: "Planner follow-up" },
    { id: "msg-merger-1", role: "user" as const, text: "[@merge:06_feature_qa] continue merge", node: "merge:06_feature_qa" },
    { id: "msg-node-1", role: "user" as const, text: "[@worker_node] fix tests", node: "worker_node" },
    { id: "msg-node-2", role: "user" as const, text: "Planner follow-up", node: "planner" },
  ];
  const plannerMessages = plannerConversationMessages(messages);
  assert.deepEqual(plannerMessages.map(m => m.id), ["msg-initial", "msg-planner-1"]);
});

test("persisted user turns are not duplicated in follow-up message list during live planning continuation", () => {
  const plannerMessages = [
    { id: "msg-0", role: "user" as const, text: "Initial Goal" },
    { id: "msg-1", role: "user" as const, text: "Cut edge 22 to 09" },
    { id: "msg-2", role: "user" as const, text: "Will this affect our task?" },
  ];
  const savedPlannerOutput = [
    JSON.stringify({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "Initial Goal" }] } }),
    JSON.stringify({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "Cut edge 22 to 09" }] } }),
  ].join("\n");
  const { followUps } = projectPlannerFollowUps(plannerMessages, new Map(), recordedPlannerTurns(savedPlannerOutput), {
    replay: true, skipFirst: true,
    live: [{ id: "msg-2", type: "text", role: "user", content: "Will this affect our task?", timestamp: 0 }],
  });
  assert.deepEqual(followUps, []);
});

test("source-owned Planner openings and steers cannot consume another local prompt by text", () => {
  const messages: ChatMessage[] = ["Goal", "old", "same"].map((text, index) => ({ id: String(index), text, role: "user" }));
  const marker = JSON.stringify({ type: "pi_n_planning_source", planningId: "follow", startOffset: 0 });
  const user = (piNPlannerSteerId?: string) => JSON.stringify({
    type: "message_start", message: { role: "user", content: "same", piNPlannerSteerId },
  });
  const recorded = recordedPlannerTurns([marker, user(), user("12345678-1234-4234-8234-123456789abc")].join("\n"));
  const { followUps, fallbacks } = projectPlannerFollowUps(messages, new Map([["1", "follow"]]), recorded,
    { replay: true, skipFirst: false });
  assert.deepEqual(followUps, [messages[2]]);
  assert.equal(fallbacks.size, 0, "the rewritten opening already belongs to this revision");
});

test("a completed Planner prompt reserves its source before equal-text guesses, even with clock skew", () => {
  const messages: ChatMessage[] = [
    { id: "opening", role: "user", text: "goal" },
    { id: "unconfirmed", role: "user", text: "same", timestamp: 10 },
    { id: "confirmed", role: "user", text: "same", timestamp: 30, plannerAttemptId: "original" },
  ];
  const turns = [{ planningId: "original", goal: "same", createdAt: 20 },
    { planningId: "later", goal: "same", createdAt: 40 }] as PlanningSummary[];
  const sources = plannerHistoryMessageSources(messages, turns, ["original", "later"], new Set());
  assert.deepEqual([...sources], [["confirmed", "original"]]);
  const saved = [{ text: "rewritten", timestamp: 21, opening: true, source: "original" }];
  assert.deepEqual(projectPlannerFollowUps(messages, sources, saved, { replay: true, skipFirst: false }).followUps,
    [messages[1]]);
});

test("an untagged extension turn cannot absorb a newer local prompt with the same text", () => {
  const rows = recordedPlannerTurns(JSON.stringify({
    type: "message_start", message: { role: "user", timestamp: 10, content: "same" },
  }));
  const messages: ChatMessage[] = [{ id: "opening", role: "user", text: "goal" },
    { id: "next", role: "user", text: "same", timestamp: 11 }];
  assert.deepEqual(projectPlannerFollowUps(messages, new Map(), rows, { replay: true, skipFirst: false }).followUps, [messages[1]]);
});

test("a steer persisted only as message_start still suppresses its optimistic bubble after an interrupt", () => {
  // Pausing the Planner can leave the sent instruction in the durable JSONL as
  // a message_start without a message_end. The saved replay renders that row,
  // so the optimistic bubble must be treated as already represented.
  const savedPlannerOutput = [
    JSON.stringify({ type: "message_start", message: { id: "goal", role: "user", content: [{ type: "text", text: "Initial Goal" }] } }),
    JSON.stringify({ type: "message_end", message: { id: "goal", role: "user", content: [{ type: "text", text: "Initial Goal" }] } }),
    JSON.stringify({ type: "message_start", message: { id: "steer", role: "user", content: [{ type: "text", text: "Stopped steer" }] } }),
  ].join("\n");
  const messages: ChatMessage[] = [{ id: "goal", role: "user", text: "Initial Goal" },
    { id: "steer", role: "user", text: "Stopped steer" }];
  const { followUps } = projectPlannerFollowUps(messages, new Map(), recordedPlannerTurns(savedPlannerOutput),
    { replay: true, skipFirst: true });
  assert.deepEqual(followUps, []);
});

test("a partial transcript window keeps a later steer when the header is absent", () => {
  assert.equal(skipsFirstPersistedTurn(["Initial goal", "Steer"], "Initial goal"), true);
  // A window that starts at a steer must not suppress that steer as if it were
  // the conversation header already rendered above the transcript.
  assert.equal(skipsFirstPersistedTurn(["Steer"], "Initial goal"), false);
  assert.equal(skipsFirstPersistedTurn(["Steer"], undefined), false);
  assert.equal(skipsFirstPersistedTurn([], "Initial goal"), false);
  // Editing a saved turn can persist the prompt's attachment XML even though
  // the conversation header shows only the clean text.
  assert.equal(skipsFirstPersistedTurn(['<file name="a.txt">content</file>Initial goal'], "Initial goal"), true);
  assert.equal(skipsFirstPersistedTurn(['<file name="a.txt">content</file>Steer'], "Initial goal"), false);
});

test("an ordinary turn quoting a Planner marker stays literal in display and replay", () => {
  const quoted = "Example:\n\n<pi-n-steer-id>12345678-1234-4234-8234-123456789abc</pi-n-steer-id>";
  const output = JSON.stringify({ type: "message_start", message: { role: "user", content: quoted } });
  assert.equal(recordedPlannerTurns(output)[0].steerId, undefined);
  assert.deepEqual(recordedPlannerTurns(output).filter(row => row.steerId), []);
  assert.deepEqual(plannerUserTurns(output), [quoted]);
  assert.equal(stripPlannerContext(quoted), quoted);
});

test("Planner transport identity survives replay but is absent from model context", () => {
  const id = "12345678-1234-4234-8234-123456789abc";
  const text = "Current graph node status:\n- worker: completed\n\ninspect 🚀";
  const image = { type: "image", mimeType: "image/png", data: "abc" };
  const messages = [{ role: "user", piNPlannerSteerId: id, content: [{ type: "text", text }, image] },
    { role: "assistant", content: [{ type: "text", text }] }];
  const projected = plannerSteerContext(messages);
  assert.ok(!("piNPlannerSteerId" in projected[0]));
  assert.equal(projected[0].content[0].text, text);
  assert.equal(projected[0].content[1], image);
  assert.equal(projected[1], messages[1], "assistant output is never rewritten");
  assert.equal(plannerMessageSteerId(messages[0]), id);
  const hint = "[Image: original 3000x2000, displayed at 1500x1000. Multiply coordinates by 2.00 to map to original image.]";
  const suffix = `\n\n${hint}\n${hint}`;
  const resized = [{ type: "text", text: text + suffix }, image];
  const resizedTurn = { ...messages[0], content: resized };
  assert.equal(plannerMessageSteerId(resizedTurn), id);
  assert.equal(stripPlannerContext(plannerContentText(resized)), "inspect 🚀");
  assert.equal(plannerSteerContext([resizedTurn])[0].content, resized, "keep the original text, resize hints and image");
  const literal = { role: "user", content: text + "\nmore text" };
  assert.equal(plannerSteerContext([literal])[0], literal);
  const extended = [{ type: "text", text }, { type: "text", text: "extension note" }];
  assert.equal(plannerMessageSteerId({ ...messages[0], content: extended }), id, "extra text does not hide the identity");
  assert.equal(stripPlannerContext(plannerContentText(extended)), "inspect 🚀\nextension note");
  const quote = "other\n\n<pi-n-steer-id>12345678-1234-4234-8234-123456789abd</pi-n-steer-id>";
  const blocks = [...extended, { type: "text", text: quote }];
  assert.equal(plannerMessageSteerId({ role: "user", content: blocks }), undefined);
  assert.equal(plannerMessageSteerId({ ...messages[0], content: blocks }), id, "quoted IDs cannot replace a real delivery");
  assert.ok(plannerContentText(blocks).endsWith(quote));
  assert.equal(stripPlannerContext(text), "inspect 🚀");
  const output = JSON.stringify({ type: "message_start", message: messages[0] });
  assert.deepEqual(plannerUserTurns(output), ["inspect 🚀"]);
  assert.equal(recordedPlannerTurns(output)[0].steerId, id, "a partial window's marked steer is never the header, even with identical text");
  assert.equal(recordedPlannerTurns(JSON.stringify({ type: "message_start", message: { role: "user", content: [{ type: "text", text: "inspect 🚀" }] } }) + "\n" + output)[0].steerId, undefined);
  assert.deepEqual(recordedPlannerTurns(output).map(row => row.steerId), [id]);
  assert.equal(recordedPlannerTurns(JSON.stringify({ type: "queue_update", steering: [messages[0]] })).length, 0,
    "a queue update is not a consumed transcript row");
  assert.equal(recordedPlannerTurns(JSON.stringify({ type: "agent_end", messages: [messages[0]] })).length, 0,
    "an aggregate event does not itself render the user turn");
  assert.equal(stripPlannerContext("literal <pi-n-steer-id>not-a-uuid</pi-n-steer-id>"),
    "literal <pi-n-steer-id>not-a-uuid</pi-n-steer-id>");
});

test("editing or branching a steer starts a new turn without its delivery identity", () => {
  const steer = { id: "msg-1", role: "user" as const, text: "inspect",
    plannerSteerId: "12345678-1234-4234-8234-123456789abc", plannerAttemptId: "owner", plannerSteerStatus: "consumed" as const,
    plannerSteerError: "stale", piMessageTimestamp: 300, plannerSource: { planningId: "owner", userTurnOffset: 0 } };
  const edited = withoutSteerIdentity({ ...steer, text: "edited" });
  assert.equal(edited.plannerSteerId, undefined);
  assert.equal(edited.plannerAttemptId, undefined);
  assert.equal(edited.plannerSteerStatus, undefined);
  assert.equal(edited.plannerSteerError, undefined);
  assert.equal(edited.piMessageTimestamp, undefined);
  assert.equal(edited.plannerSource, undefined);
  assert.equal(edited.text, "edited");
  assert.equal(steer.plannerSteerId, "12345678-1234-4234-8234-123456789abc", "the pending card is not mutated");
  const plain = { id: "msg-2", role: "user" as const, text: "goal" };
  assert.equal(withoutSteerIdentity(plain), plain, "a message without identity is reused");
  const node = { ...plain, steerRequestId: "node-submission" };
  assert.equal(withoutSteerIdentity(node).steerRequestId, undefined, "a Node edit must get a new submission ID too");
  assert.equal(node.steerRequestId, "node-submission");
});

test("repeated Planner steers hand off by ID, not by equal text", () => {
  const ids = ["12345678-1234-4234-8234-123456789abc", "12345678-1234-4234-8234-123456789abd"];
  const messages = ids.map(id => ({ id: `msg-${id}`, role: "user" as const, text: "again", plannerSteerId: id, plannerAttemptId: "turn" }));
  const events = [
    ...ids.map((request_id, i) => ({ type: "planner_steer_submitted", sequence: i + 1, timestamp: i + 1,
      planning_id: "turn", request_id, instruction: "again" })),
    { type: "planner_steer_status", sequence: 3, timestamp: 3, planning_id: "turn", request_id: ids[0], status: "consumed" },
    { type: "planner_steer_status", sequence: 4, timestamp: 4, planning_id: "turn", request_id: ids[1], status: "queued" },
  ];
  const options = { planning: true, activePlanningId: "turn", visibleIds: new Set([plannerRowKey("turn", ids[0])]) };
  assert.deepEqual(plannerSteerRows(events, messages, options).map(row => [row.id, row.status]), [[ids[1], "queued"]]);
  assert.deepEqual(plannerSteerRows(events, [], { ...options, planning: false, visibleIds: new Set<string>() })
    .map(row => [row.id, row.status]), [[ids[1], "unknown"]], "reload/stop never silently retries an uncertain steer");
  assert.deepEqual(plannerSteerRows(events, messages, { ...options, visibleIds: new Set<string>() })
    .map(row => row.status), ["consumed", "queued"], "a consumed optimistic turn remains until its own row appears");
  assert.deepEqual(plannerSteerRows(events, messages, { ...options, planning: false, visibleIds: new Set<string>() })
    .map(row => row.status), ["unknown"],
    "a settled turn's consumed handoff card does not outlive a tail window that starts later");
});

test("a Planner receipt belongs to the attempt that submitted it, even during recovery", () => {
  const submission = { type: "planner_steer_submitted", sequence: 2, timestamp: 2, planning_id: "active",
    request_id: "same", instruction: "again" };
  const status = { type: "planner_steer_status", sequence: 3, timestamp: 3, planning_id: "active",
    request_id: "same", status: "queued" };
  const events = [
    { ...status, sequence: 1, timestamp: 1, status: "failed" }, submission, status,
    { ...status, sequence: 4, timestamp: 4, planning_id: "other", status: "withdrawn" },
  ];
  const owner = { runId: "run", planningId: "active" };
  const snapshot = { runId: owner.runId, planningId: "next", events };
  assert.deepEqual(plannerSteerReceipt(snapshot, owner, "same"), { recorded: true, status: "queued", error: undefined });
  assert.equal(plannerSteerReceipt({ ...snapshot, events: [events[0]] }, owner, "same").recorded, false);
  assert.equal(plannerSteerReceipt(snapshot, { ...owner, planningId: "next" }, "same").recorded, false);
  assert.equal(plannerSteerReceipt(snapshot, { ...owner, runId: "other" }, "same").recorded, false);
  assert.equal(plannerSteerReceipt(snapshot, owner, "other").recorded, false);
  const options = { planning: true, activePlanningId: "active", visibleIds: new Set<string>() };
  assert.deepEqual(plannerSteerRows(events, [], options).map(row => [row.id, row.status]), [["same", "queued"]]);
  for (const source of ["other", "active"]) {
    const visibleIds = new Set([plannerRowKey(source, "same")]);
    assert.equal(plannerSteerRows(events, [], { ...options, visibleIds }).length, source === "active" ? 0 : 1);
  }
  const local = [{ id: "optimistic", role: "user" as const, text: "again", plannerSteerId: "same", plannerAttemptId: "active" }];
  for (const log of [[], events]) {
    assert.deepEqual(plannerSteerRows(log, local, { ...options, activePlanningId: "next" }), [],
      "neither an optimistic nor recorded pending row can migrate to the next attempt");
  }
  const foreign = events.map(event => ({ ...event, planning_id: "other" }));
  assert.deepEqual(plannerSteerRows(foreign, local, options).map(row => [row.planningId, row.status]), [["active", "submitting"]]);
  assert.deepEqual(plannerSteerRows([submission, { ...status, status: "consumed" }], local,
    { ...options, activePlanningId: "next" }), [], "a new attempt cannot revive an old consumed card");
});

test("confirmed Planner withdrawal hides only its request, including after reload", () => {
  const events = ["consumed", "withdrawn", "queued"].flatMap((status, index) => [
    { type: "planner_steer_submitted", sequence: index * 2 + 1, timestamp: 1, planning_id: "turn", request_id: status, instruction: "same" },
    { type: "planner_steer_status", sequence: index * 2 + 2, timestamp: 2, planning_id: "turn", request_id: status, status },
  ]);
  const local = [{ id: "local", role: "user" as const, text: "same", plannerSteerId: "withdrawn", plannerAttemptId: "turn" }];
  for (const messages of [local, []]) {
    assert.deepEqual(plannerSteerRows(events, messages, { planning: true, activePlanningId: "turn", visibleIds: new Set([plannerRowKey("turn", "consumed")]) }).map(row => row.id), ["queued"]);
  }
});

test("a rejected Planner steer returns to the composer instead of staying as a card", () => {
  const rejected = "12345678-1234-4234-8234-123456789abc";
  const delivered = "12345678-1234-4234-8234-123456789abd";
  const events = [
    { type: "planner_steer_submitted", sequence: 1, timestamp: 1, planning_id: "turn", request_id: rejected, instruction: "refused" },
    { type: "planner_steer_status", sequence: 2, timestamp: 2, planning_id: "turn", request_id: rejected, status: "failed", error: "prompt rejected" },
    { type: "planner_steer_submitted", sequence: 3, timestamp: 3, planning_id: "turn", request_id: delivered, instruction: "accepted" },
    { type: "planner_steer_status", sequence: 4, timestamp: 4, planning_id: "turn", request_id: delivered, status: "queued" },
  ];
  const options = { planning: true, activePlanningId: "turn", visibleIds: new Set<string>() };
  assert.deepEqual(plannerSteerRows(events, [], options).map(row => [row.id, row.status]),
    [[rejected, "failed"], [delivered, "queued"]],
    "a refused steer stays visible only until the client that sent it returns the text");
  const reverted = new Set([plannerRowKey("turn", rejected)]);
  assert.deepEqual(plannerSteerRows(events, [], { ...options, revertedIds: reverted }).map(row => [row.id, row.status]),
    [[delivered, "queued"]], "the draft owns the rejected instruction, so no card repeats it");
  const local = [{ id: `msg-${rejected}`, role: "user" as const, text: "refused", plannerSteerId: rejected, plannerAttemptId: "turn" }];
  assert.deepEqual(plannerSteerRows(events, local, { ...options, revertedIds: reverted }).map(row => row.id), [delivered],
    "a card the composer already owns is not rebuilt from the durable submission");
  assert.deepEqual(plannerSteerRows(events, local, options).map(row => row.id), [rejected, delivered],
    "an async rejection still keeps the card when its draft never returned");
});

test("a Planner steer send has exactly one owner", () => {
  assert.equal(plannerSteerOwner({ recorded: true, status: "queued" }), "pending");
  assert.equal(plannerSteerOwner({ recorded: true, status: "consumed" }), "pending");
  assert.equal(plannerSteerOwner({ recorded: true, status: "submitted" }), "pending");
  assert.equal(plannerSteerOwner({ recorded: true, status: "unknown" }), "pending",
    "a recorded but uncertain turn stays a card rather than an editable draft");
  assert.equal(plannerSteerOwner({ recorded: true, status: "failed" }), "composer",
    "an RPC rejection delivered nothing, so its text goes back to the input");
  assert.equal(plannerSteerOwner({ recorded: false, status: "unknown" }), "pending",
    "a read racing the submission must not return a second sendable copy");
});

test("a recorded Planner cut hides only the removed submissions including optimistic cards", () => {
  const events = [
    { type: "planner_steer_submitted", sequence: 1, timestamp: 1, planning_id: "p1", request_id: "drop", instruction: "before transformation" },
    { type: "planner_steer_submitted", sequence: 2, timestamp: 2, planning_id: "p1", request_id: "keep", instruction: "same" },
    { type: "planner_steer_submitted", sequence: 3, timestamp: 3, planning_id: "p1", request_id: "pending", instruction: "queued" },
    { type: "planner_conversation_edited", sequence: 4, timestamp: 4, old_instruction: "same", instruction: "replacement",
      planner_cut: { removed_planning_ids: [], removed_input_sequences: [1, 3], prefix: { planning_id: "p1", request_id: "drop" } } },
    { type: "planner_steer_submitted", sequence: 5, timestamp: 5, planning_id: "p2", request_id: "new", instruction: "same" },
  ];
  const local = [{ id: "local", role: "user" as const, text: "queued", plannerSteerId: "pending", plannerAttemptId: "p1" }];
  for (const messages of [local, []]) {
    assert.deepEqual(plannerSteerRows(events, messages, { planning: false, visibleIds: new Set() }).map(row => row.id), ["keep", "new"]);
  }
});

test("plannerSteerRows drops steers from branches abandoned by planner_conversation_edited", () => {
  const s1 = "11111111-1111-4111-8111-111111111111";
  const s2 = "22222222-2222-4222-8222-222222222222";
  const s3 = "33333333-3333-4333-8333-333333333333";
  const events = [
    { type: "created", sequence: 1, timestamp: 1, planning_id: "p1", planning: { planningId: "p1", goal: "initial", createdAt: 1 } as never },
    { type: "planner_steer_submitted", sequence: 2, timestamp: 2, planning_id: "p1", request_id: s1, instruction: "keep steer on p1" },
    { type: "planner_steer_status", sequence: 3, timestamp: 3, planning_id: "p1", request_id: s1, status: "failed", error: "err" },
    { type: "planner_steer_submitted", sequence: 4, timestamp: 4, planning_id: "p2", request_id: s2, instruction: "abandoned steer on p2" },
    { type: "planner_steer_status", sequence: 5, timestamp: 5, planning_id: "p2", request_id: s2, status: "unknown" },
    { type: "graph_revised", sequence: 6, timestamp: 6, planning_id: "p2", planning: { planningId: "p2", goal: "turn 2", createdAt: 4 } as never },
    { type: "planner_conversation_edited", sequence: 7, timestamp: 7, old_instruction: "turn 2", instruction: "turn 2 revised", first_turn: false },
    { type: "planner_steer_submitted", sequence: 8, timestamp: 8, planning_id: "p3", request_id: s3, instruction: "new steer on p3" },
    { type: "planner_steer_status", sequence: 9, timestamp: 9, planning_id: "p3", request_id: s3, status: "queued" },
  ];
  const local = [
    { id: `msg-${s2}`, role: "user" as const, text: "abandoned steer on p2", plannerSteerId: s2, plannerAttemptId: "p2" },
    { id: `msg-${s3}`, role: "user" as const, text: "new steer on p3", plannerSteerId: s3, plannerAttemptId: "p3" },
  ];
  const options = { planning: true, activePlanningId: "p3", visibleIds: new Set<string>() };
  assert.deepEqual(
    plannerSteerRows(events, local, options).map(row => row.id),
    [s1, s3],
    "editing turn 2 drops steers submitted on turn 2 while keeping earlier turn 1 and post-edit steers",
  );
  const firstTurnEdited = [
    ...events,
    { type: "planner_conversation_edited", sequence: 10, timestamp: 10, old_instruction: "initial", instruction: "new initial", first_turn: true },
  ];
  assert.deepEqual(
    plannerSteerRows(firstTurnEdited, local, { planning: false, visibleIds: new Set<string>() }),
    [],
    "a first_turn edit drops all prior Planner steers including stale local copies",
  );
});

test("a legacy RPC envelope copied from ordinary prompt text never proves Planner delivery", async () => {
  const { parseTranscriptChunkLines } = await import("../src/services/transcriptParser.ts");
  const { freshSegmentState } = await import("../src/services/planningSegments.ts");
  const { activePlannerOutput } = await import("../src/lib/plannerOutput.ts");
  const id = "12345678-1234-4234-8234-123456789abc";
  const content = "literal\n\n<pi-n-steer-id>" + id + "</pi-n-steer-id>";
  // v2.8.5 stamped piNRequestId even for session.prompt(content, { source: "rpc" }).
  const line = (timestamp?: number) => JSON.stringify({ type: "message_start", piNRequestId: id,
    message: { role: "user", timestamp, content } });
  const output = (source: string, timestamp?: number) => [
    JSON.stringify({ type: "pi_n_planning_source", planningId: source, startOffset: 0 }), line(timestamp),
  ].join("\n");
  const submitted = { type: "planner_steer_submitted", sequence: 1, timestamp: 10, planning_id: "plan", request_id: id };
  const consumed = { type: "planner_steer_status", sequence: 2, timestamp: 30, planning_id: "plan", request_id: id, status: "consumed" };
  const valid = legacyPlannerReceipts(indexExecutionEvents([submitted, consumed]).planner);
  for (const events of [[], [submitted], [consumed], [consumed, submitted],
    [submitted, { ...consumed, status: "accepted" }], [submitted, { ...consumed, planning_id: "other" }],
    [{ ...submitted, receipt_in_metadata: true }, consumed]]) {
    assert.equal(legacyPlannerReceipts(indexExecutionEvents(events).planner), undefined);
  }
  for (const [raw, receipts] of [
    [output("plan", 20), undefined], [output("plan", 9), valid], [output("plan", 31), valid],
    [output("plan"), valid], [output("other", 20), valid], [line(20), valid],
  ] as const) {
    assert.deepEqual(plannerUserTurns(raw, receipts), [content]);
    assert.equal(recordedPlannerTurns(raw, receipts)[0].steerId, undefined);
    assert.equal(recordedPlannerTurns(raw, receipts).filter(row => row.steerId).length, 0);
    assert.equal(activePlannerOutput(raw, [{ old_instruction: "literal" }], { receipts }), raw);
    assert.deepEqual(plannerUserTurns(activePlannerOutput(raw, [{ old_instruction: content }], { receipts })), []);
  }
  const state = freshSegmentState({ source: "plan", startOffset: 0, text: line(20) });
  const parsed = parseTranscriptChunkLines([line(20)], [], state.pendingTools, state, { showUserTurns: true, skipFirstUser: false });
  assert.equal(parsed.currentItems[0].content, content);
  assert.equal(parsed.currentItems[0].steerRequestId, undefined);
  assert.ok(!parsed.currentItems[0].id.includes(id));
  const direct = freshSegmentState({ source: "execution", startOffset: 0, text: line(20) });
  const execution = parseTranscriptChunkLines([line(20)], [], direct.pendingTools, direct,
    { showUserTurns: true, skipFirstUser: false, executionId: "execution" });
  assert.equal(execution.currentItems[0].content, content);
  assert.equal(execution.currentItems[0].steerRequestId, id);
});

test("confirmed legacy Planner steers survive paging, edits and parse caching without shifting raw offsets", async () => {
  const { parseTranscriptChunkLines } = await import("../src/services/transcriptParser.ts");
  const { freshSegmentState, splitPlanningSegments } = await import("../src/services/planningSegments.ts");
  const { activePlannerOutput } = await import("../src/lib/plannerOutput.ts");
  const { windowFromPage, prependTranscriptPage } = await import("../src/services/transcriptWindow.ts");
  const { composePlanningOutput } = await import("../src/services/transcriptCache.ts");
  const { readTranscriptParse, writeTranscriptParse } = await import("../src/services/transcriptParseCache.ts");
  const id = "12345678-1234-4234-8234-123456789abc";
  const receipts = legacyPlannerReceipts(indexExecutionEvents([
    { type: "planner_steer_submitted", sequence: 1, timestamp: 10, planning_id: "plan", request_id: id },
    { type: "planner_steer_status", sequence: 2, timestamp: 30, planning_id: "plan", request_id: id, status: "consumed" },
  ]).planner);
  assert.ok(receipts);
  const marker = "\n\n<pi-n-steer-id>" + id + "</pi-n-steer-id>";
  const hint = "\n\n[Image: original 3000x2000, displayed at 1500x1000.]";
  const text = "检查" + marker;
  const image = { type: "image", mimeType: "image/png", data: "abc" };
  const message = { role: "user", timestamp: 20, content: [{ type: "text", text: text + marker + hint }, image] };
  const start = JSON.stringify({ type: "message_start", piNRequestId: id, message });
  const end = JSON.stringify({ type: "message_end", piNRequestId: id, message });
  const modern = JSON.stringify({ type: "message_start", piNRequestId: id, message: { ...message, piNPlannerSteerId: id } });
  const raw = [start, end, modern, ""].join("\n");
  const at = start.lastIndexOf(id) + 7;
  const totalBytes = Buffer.byteLength(raw);
  const offset = Buffer.byteLength(raw.slice(0, at));
  const tail = windowFromPage({ content: raw.slice(at), startOffset: offset, nextOffset: totalBytes, totalBytes }, true);
  const compose = (window: typeof tail) => composePlanningOutput(["plan"], new Map([["plan", window]]));
  assert.deepEqual(plannerUserTurns(compose(tail), receipts), [text, text + marker], "an end-only tail still restores the row");
  const joined = prependTranscriptPage(tail, { content: raw.slice(0, at), startOffset: 0, nextOffset: offset, totalBytes });
  const output = compose(joined);
  assert.deepEqual(plannerUserTurns(output, receipts), [text, text + marker]);
  assert.equal(recordedPlannerTurns(output, receipts)[0].steerId, id);
  const revision = (content: string) => compose(windowFromPage({
    content, startOffset: 0, nextOffset: Buffer.byteLength(content), totalBytes: Buffer.byteLength(content),
  }, true));
  assert.deepEqual(recordedPlannerTurns(revision(start), receipts).map(row => row.steerId), [id]);
  const extended = JSON.stringify({ type: "message_start",
    message: { ...message, content: [...message.content, { type: "text", text: "extension note" }] } });
  const extensionOutput = revision(extended);
  assert.deepEqual(plannerUserTurns(extensionOutput, receipts), [text + "\nextension note"]);
  assert.deepEqual(plannerUserTurns(activePlannerOutput(extensionOutput,
    [{ old_instruction: text + "\nextension note" }], { receipts })), []);
  const [segment] = splitPlanningSegments(output)!;
  assert.equal(segment.text, raw);
  const state = freshSegmentState(segment);
  const options = { showUserTurns: true, skipFirstUser: false, legacyPlannerSteers: receipts.plan };
  const parsed = parseTranscriptChunkLines(segment.text.trimEnd().split("\n"), [], state.pendingTools, state, options);
  assert.deepEqual(parsed.currentItems.map(item => item.content), [text, text + marker]);
  assert.equal(parsed.currentItems[0].id, "msg-" + id);
  assert.deepEqual(parsed.currentItems[0].images, [image]);
  assert.equal(parsed.currentItems[1].userTurnOffset, Buffer.byteLength(start + "\n" + end + "\n"));
  assert.equal(parsed.endByteOffset, totalBytes);
  writeTranscriptParse("legacy:planning", "plan", { text: raw, startOffset: 0,
    parsedChars: raw.length, items: parsed.currentItems, state }, options);
  assert.ok(readTranscriptParse("legacy:planning", "plan", raw, 0, options));
  assert.equal(readTranscriptParse("legacy:planning", "plan", raw, 0, { ...options, legacyPlannerSteers: undefined }), undefined);
});
