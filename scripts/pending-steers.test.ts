import assert from "node:assert/strict";
import test from "node:test";
import { executionWithdrawals, inlineSteerRows, projectLiveSteerWithdrawals, projectWithdrawnSteers, isPendingSteer, liveSteerConsumed, steerFallbackPosition, type InlineUserTurnWindow, type LiveSteerMarker } from "../src/lib/pendingSteers.ts";
import { nextSteerPosition, numberSteers } from "../src/lib/steerPositions.ts";
import { matchRequestedUserTurn, stripPiImageDimensionHints } from "../src/services/plannerText.ts";
import { parseTranscriptChunkLines } from "../src/services/transcriptParser.ts";
import { ComposerDrafts, RunComposerDrafts, WithdrawalUnconfirmed } from "../src/services/composerDrafts.ts";
import { resetApiBaseForTest } from "../src/services/apiBase.ts";
import { jsonRequest, requestPolicy } from "../src/services/apiClient.ts";
import { conversationApi } from "../src/services/backend/conversation.ts";
import { RequestTimeoutError } from "../src/services/requestTimeout.ts";
import { ambientHookSummary } from "../src/services/ambientHookMessage.ts";
import { inlineSteerKey, newExecutionSteer, nodeInstructionText } from "../src/lib/steerDelivery.ts";
import { indexExecutionEvents, plannerSteerReceipt } from "../src/services/executionIndex.ts";
import { applySnapshotDelta, shareProjection, validateSnapshot } from "../src/services/snapshotDelta.ts";
import { emptySnapshot, type ChatMessage, type GraphEvent, type TranscriptItem } from "../src/types.ts";

const steer = (id: string, text: string, executionId: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id, parentId: null, role: "user", text, node: "task", executionId, delivery: "steered", ...extra,
});
const window = (texts: string[], complete = true): Record<string, InlineUserTurnWindow> => ({ "exec-1": { texts, complete } });

test("an empty server decision beats withdrawal inference and a new decision invalidates only its own index", () => {
  const base = validateSnapshot({ ...emptySnapshot, deliveryFacts: { withdrawnSequences: [], queueOwners: [] }, events: [
    { sequence: 1, timestamp: 0, type: "steered", execution_id: "a", request_id: "same" },
    { sequence: 2, timestamp: 0, type: "steered", execution_id: "b", request_id: "same" },
    { sequence: 3, timestamp: 0, type: "steers_withdrawn", execution_id: "a", message_sequences: [1] },
  ] });
  const current = indexExecutionEvents(base);
  assert.equal(current.withdrawals, undefined);
  assert.equal(current.queueOwners.size, 0);
  const next = applySnapshotDelta(base, "a", "b", { baseVersion: "a", version: "b", afterSequence: 3,
    set: { deliveryFacts: { withdrawnSequences: [2], queueOwners: ["a"] } }, events: [], removed: [] });
  assert.equal(next.events, base.events);
  const index = indexExecutionEvents(next);
  assert.deepEqual([...index.queueOwners], ["a"]);
  assert.deepEqual(index.visibleEvents.map(e => e.sequence), [1, 3]);
  assert.equal(indexExecutionEvents(next), index);
  assert.equal(indexExecutionEvents(base).withdrawals, undefined);
  assert.deepEqual(indexExecutionEvents(base.events).visibleEvents.map(e => e.sequence), [2, 3]);
});

test("verified deliveries, claims and withdrawal projections share one event pass across output updates", () => {
  let visits = 0;
  const send = (sequence: number) => ({ type: "steered", sequence, timestamp: 1, node: "task",
    request_id: String(sequence), execution_id: "worker", instruction: "same" });
  const submitted = Array.from({ length: 256 }, (_, i) => send(i + 3));
  const events = new Proxy<GraphEvent[]>([
    { type: "planner_steer_submitted", sequence: 1, timestamp: 1, planning_id: "p", request_id: "4" },
    { type: "planner_steer_status", sequence: 2, timestamp: 1, planning_id: "p", request_id: "4", status: "queued" },
    ...submitted,
    { ...send(259), type: "node_steer_status", request_id: "4", status: "consumed" },
    { ...send(260), type: "steers_withdrawn", message_sequences: [1, 2, 3, 3, 259, 260, 261] },
  ], { get(target, key, receiver) {
    if (typeof key === "string" && /^\d+$/.test(key)) visits++;
    return Reflect.get(target, key, receiver);
  } });
  const owner = { runId: "run", planningId: "p" };
  const source = validateSnapshot({ ...emptySnapshot, ...owner, events,
    executions: [{ id: "worker", node: "task", status: "running", outputBytes: 0 }] });
  const cards = submitted.map(row => steer("event-3", "rewritten", "worker", { steerRequestId: row.request_id }));
  const read = (snapshot: typeof source) => {
    const index = indexExecutionEvents(snapshot.events);
    const projected = projectWithdrawnSteers(snapshot, cards, executionWithdrawals(snapshot.events));
    assert.equal(projected.state.events, index.visibleEvents);
    assert.deepEqual(projected.messages, cards.slice(1));
    const visible = indexExecutionEvents(projected.state.events);
    assert.equal(visible.bySequence, index.bySequence);
    assert.equal(visible.steers, index.steers);
    assert.equal(visible.planner, index.planner);
    assert.equal(executionWithdrawals(visible.visibleEvents).removed.size, 0);
    assert.deepEqual([...executionWithdrawals(snapshot.events).removed], [3]);
    assert.deepEqual([...index.queueOwners], ["worker"]);
    for (const [i, message] of cards.entries()) {
      const expected = i ? submitted[i] : undefined;
      assert.equal(indexExecutionEvents(snapshot.events).lookup(message), expected);
      assert.equal(indexExecutionEvents(visible.visibleEvents).lookup(message, e => index.executionId(snapshot.nodes, e)), expected);
      assert.equal(indexExecutionEvents(snapshot.events).receiptFor(message), visible.receiptFor(message));
      assert.equal(plannerSteerReceipt(snapshot, owner, "4").status, "queued");
    }
    return index;
  };
  visits = 0;
  const before = read(source);
  assert.equal(visits, events.length);
  const base = { baseVersion: "a", version: "b", set: {}, removed: [], afterSequence: 260 };
  const output = applySnapshotDelta(source, "a", "b", { ...base, events: [],
    executionUpdates: [{ merger: false, index: 0, id: "worker", outputBytes: 50, pid: null }] });
  assert.notEqual(output.executions[0], source.executions[0]);
  visits = 0;
  assert.equal(read(output), before);
  assert.equal(visits, 0, "byte updates and repeated lookups must not rescan history");

  let appendedVisits = 0;
  const next = applySnapshotDelta(source, "a", "b", { ...base, events: [
    { ...send(261), get type() { appendedVisits++; return "node_steer_status"; }, request_id: "5", status: "queued" },
  ] });
  appendedVisits = 0;
  const after = read(next);
  assert.equal(after.receiptFor(cards[2])?.status, "queued");
  assert.equal(before.receiptFor(cards[2]), undefined);
  assert.equal(read(next), after);
  assert.equal(appendedVisits, 1, "an append gets one new fold, not one per helper or request");
});

test("node groups, bound claims and visible lookups agree on raw and already projected events", () => {
  const events: GraphEvent[] = [
    { type: "node_messaged", sequence: 1, timestamp: 1, node: "task", request_id: "passive" },
    { type: "conversation_edited", sequence: 2, timestamp: 1, target: "task", nodes: ["task", "child", "child"] },
    { type: "started", sequence: 3, timestamp: 1, execution: { node: "task", id: "a" }, message_sequences: [1, 2] },
    { type: "merger_started", sequence: 4, timestamp: 1, execution: { node: "task", id: "b" } },
    { type: "steered", sequence: 5, timestamp: 1, node: "task", execution_id: "a", request_id: "same" },
    { type: "steered", sequence: 6, timestamp: 1, node: "task", execution_id: "b", request_id: "same" },
    { type: "node_steer_status", sequence: 7, timestamp: 1, execution_id: "a", request_id: "same", status: "queued" },
    { type: "node_steer_status", sequence: 8, timestamp: 1, execution_id: "b", request_id: "same", status: "accepted" },
    { type: "steers_withdrawn", sequence: 9, timestamp: 1, execution_id: "a", message_sequences: [1, 2, 5, 6, 7, 10] },
    { type: "steered", sequence: 10, timestamp: 1, node: "task", execution_id: "a", request_id: "future" },
    { type: "graph_revised", sequence: 11, timestamp: 1, invalidated: ["child"] },
    { type: "execution_stop_requested", sequence: 12, timestamp: 1, execution_ids: ["a", "b"] },
  ];
  const source = validateSnapshot({ ...emptySnapshot, events });
  const a = steer("event-6", "same", "a", { steerRequestId: "same" });
  const b = { ...a, executionId: "b" };
  const index = indexExecutionEvents(events);
  const withdrawals = executionWithdrawals(index);
  const once = projectWithdrawnSteers(source, [a, b], withdrawals);
  assert.deepEqual(once.messages, [b]);
  assert.equal(projectWithdrawnSteers(once.state, once.messages).state, once.state);
  assert.equal(projectWithdrawnSteers(once.state, once.messages, withdrawals).messages, once.messages);
  const node = { status: "waiting" as const, instruction: "", head: null, error: null, revision: 1 };
  const pending = { task: { ...node, pendingMessages: [1, 2].map(sequence => ({ sequence, instruction: "" })) } };
  for (const current of [index, indexExecutionEvents(index.visibleEvents), indexExecutionEvents(index.visibleEvents.slice())]) {
    assert.deepEqual(current.byNode.get("task")?.map(e => e.sequence), [1, 2, 3, 4, 6, 7, 8, 9, 10, 12]);
    assert.deepEqual(current.byNode.get("child")?.map(e => e.sequence), [2, 11]);
    assert.deepEqual(current.steers.get("a"), [events[9]]);
    assert.equal(current.bySequence.has(5), false);
    assert.equal(current.lookup(a), undefined);
    assert.equal(current.lookup(b), events[5]);
    assert.equal(current.receiptFor(a), undefined);
    assert.equal(current.receiptFor(b), events[7]);
    assert.equal(current.receiptFor(events[5]), events[7]);
    assert.equal(current.receiptFor(events[4]), undefined);
    assert.equal(current.receiptFor(events[7]), undefined, "a receipt is not its own submission");
    for (const event of events.slice(0, 2)) {
      assert.equal(current.executionId(pending, event), undefined);
      assert.equal(current.executionId({}, event), "a");
    }
    const claimed = { ...a, delivery: "node_messaged" as const, steerRequestId: "passive" };
    assert.equal(current.lookup(claimed, event => current.executionId({}, event)), events[0]);
    assert.equal(current.lookup(claimed, event => current.executionId(pending, event)), undefined);
  }
});

test("a structurally shared full response owns its own verified Planner attempt and receipt", () => {
  const response = (planning_id: string) => validateSnapshot({ ...emptySnapshot, runId: "r", events: [
    { type: "created", sequence: 1, timestamp: 1 },
    { type: "planner_steer_submitted", sequence: 2, timestamp: 1, request_id: "same", planning_id },
    { type: "planner_steer_status", sequence: 3, timestamp: 1, request_id: "same", planning_id: "old", status: "queued" },
  ] });
  const old = response("old");
  assert.equal(indexExecutionEvents(old.events).planner.get("same")?.status, "queued");
  const next = shareProjection(old, response("new"));
  assert.equal(next.events[0], old.events[0]);
  assert.equal(next.events[2], old.events[2]);
  const index = indexExecutionEvents(next.events);
  assert.equal(indexExecutionEvents(next.events), index);
  assert.equal(index.planner.get("same")?.status, "submitted");
  assert.equal(plannerSteerReceipt(next, { runId: "r", planningId: "old" }, "same").recorded, false);
  assert.equal(indexExecutionEvents(old.events).planner.get("same")?.status, "queued");
});

test("mutable and shallow-frozen fixtures never inherit a same-length delivery index", () => {
  const events = [
    { type: "steered", sequence: 1, timestamp: 1, execution_id: "a", request_id: "same" },
    { type: "steers_withdrawn", sequence: 2, timestamp: 1, execution_id: "b", message_sequences: [1] },
  ];
  assert.equal(indexExecutionEvents(events).visibleEvents, events);
  events[1] = { ...events[1], execution_id: "a" };
  assert.deepEqual([...executionWithdrawals(events).removed], [1]);
  Object.freeze(events);
  events[1].execution_id = "b";
  assert.equal(indexExecutionEvents(events).visibleEvents, events);
  assert.deepEqual([...indexExecutionEvents(events).queueOwners], ["a"]);

  const message = steer("card", "same", "a", { steerRequestId: "same" });
  const turns = [{ text: "same", requestId: "wrong" }];
  const windows = { a: { texts: [], complete: true, turns } };
  assert.equal(isPendingSteer(message, windows), true);
  turns[0].requestId = "same";
  assert.equal(isPendingSteer(message, windows), false);
});

test("node receipts correlate by execution and request, including late confirmations", () => {
  const base = { type: "node_steer_status", timestamp: 1, execution_id: "exec-1", request_id: "one" };
  const { receiptFor: receipt } = indexExecutionEvents([
    { ...base, sequence: -2, status: "consumed", request_id: "orphan" },
    { ...base, type: "steered", sequence: -1 },
    { ...base, type: "steered", sequence: 0, request_id: "two" },
    { ...base, sequence: 1, status: "unknown" },
    { ...base, sequence: 2, status: "consumed" },
    { ...base, sequence: 3, status: "failed", request_id: "two" },
    { ...base, sequence: 4, status: "queued", execution_id: "exec-2" },
    { ...base, sequence: 5, status: "withdrawn", type: "planner_steer_status" },
  ]);
  assert.equal(receipt(steer("a", "same", "exec-1", { steerRequestId: "one" }))?.status, "consumed");
  assert.equal(receipt(steer("b", "same", "exec-1", { steerRequestId: "two" }))?.status, "failed");
  assert.equal(receipt(steer("c", "same", "exec-2", { steerRequestId: "one" })), undefined);
  assert.equal(receipt(steer("legacy", "same", "exec-1")), undefined);
  assert.equal(receipt(steer("d", "same", "exec-1", { steerRequestId: "orphan" })), undefined);
});

test("a delimiter in a request cannot forge another execution's receipt or withdrawal", () => {
  const a = { execution_id: "x", request_id: "y\u0000id:z" };
  const b = { execution_id: "x\u0000id:y", request_id: "z" };
  const events = [
    { ...a, type: "steered", sequence: 1, timestamp: 1 },
    { ...b, type: "steered", sequence: 2, timestamp: 1 },
    { ...b, type: "node_steer_status", sequence: 3, timestamp: 1, status: "queued" },
    { type: "steers_withdrawn", execution_id: a.execution_id, sequence: 4, timestamp: 1, message_sequences: [1, 2] },
  ];
  const message = steer("visible", "same", b.execution_id, { steerRequestId: b.request_id });
  assert.equal(indexExecutionEvents(events).receiptFor(message)?.status, "queued");
  assert.deepEqual([...indexExecutionEvents(events).queueOwners], [b.execution_id]);
  assert.equal(executionWithdrawals(events).requests.has(inlineSteerKey(message)!), false);
});

test("stop confirmation scopes only executions with potential queue input, not ordinary or historical text", () => {
  const submission = (execution_id: string, sequence: number) => ({
    type: "steered", sequence, timestamp: sequence, execution_id, request_id: "same", instruction: "same",
  });
  const statuses = ["queued", "unknown", "accepted", "consumed", "failed", "handled", "withdrawn"];
  const events = statuses.flatMap((status, i) => [submission(status, 2 * i + 1),
    { ...submission(status, 2 * i + 2), type: "node_steer_status", status }]);
  assert.deepEqual([...indexExecutionEvents([...events, submission("in-flight", 15),
    { ...submission("legacy", 16), request_id: undefined },
    { ...submission("passive", 17), type: "node_messaged" },
    { ...submission("planner", 18), type: "planner_steer_submitted" },
    submission("recalled", 19),
    { type: "steers_withdrawn", sequence: 20, timestamp: 20, execution_id: "recalled", message_sequences: [19] },
  ]).queueOwners], ["queued", "unknown", "in-flight"]);
});

test("withdrawal can only claim an earlier steer from its own execution", () => {
  const sent = (sequence: number, execution_id: string) => ({
    type: "steered", sequence, execution_id, timestamp: sequence, request_id: String(sequence), instruction: "same",
  });
  const events = [
    sent(1, "first"), sent(2, "second"),
    { type: "node_messaged", sequence: 3, timestamp: 3, node: "task", instruction: "ordinary" },
    { type: "steers_withdrawn", sequence: 4, timestamp: 4, execution_id: "first", message_sequences: [1, 2, 3, 5] },
    sent(5, "first"),
    { type: "steers_withdrawn", sequence: 6, timestamp: 6, message_sequences: [2, 5] },
  ];
  const cards = [steer("a", "same", "first", { steerRequestId: "1" }),
    steer("b", "same", "second", { steerRequestId: "2" }), steer("c", "same", "first", { steerRequestId: "5" })];
  const live = cards.map(row => ({ key: inlineSteerKey(row)!, executionId: row.executionId!, text: row.text,
    afterOffset: 0, requestId: row.steerRequestId, occurrence: 1 }));
  const projected = projectWithdrawnSteers({ ...emptySnapshot, events }, cards);
  assert.deepEqual(projected.state.events.map(event => event.sequence), [2, 3, 4, 5, 6]);
  assert.deepEqual(projected.messages.map(message => message.id), ["b", "c"]);
  assert.deepEqual(projectLiveSteerWithdrawals(live, events, new Set()), live.slice(1));
});

test("only anonymous history has ordinals; tagged requests never consume a legacy slot", () => {
  const image = { type: "image" as const, mimeType: "image/png", data: "abc" };
  const legacy = steer("event-1", "same", "exec-1");
  const tagged = { ...legacy, id: "msg-id", steerRequestId: "id" };
  const messages = numberSteers([legacy, tagged, { ...legacy, images: [image] }, legacy]);
  assert.deepEqual(messages.map(row => [row.inlineSteerOrdinal, row.steerOrdinal]),
    [[0, 0], [undefined, undefined], [1, undefined], [2, 1]]);
  assert.equal(messages[1], tagged);
  assert.deepEqual(nextSteerPosition([], messages, "exec-1", tagged), {});
  assert.deepEqual(nextSteerPosition([], messages, "exec-1", legacy), { inlineSteerOrdinal: 3, steerOrdinal: 2 });
});

test("rewrites and multiple withdrawals never renumber a tagged request or displace a legacy marker", () => {
  const sent = (sequence: number) => ({ type: "steered", sequence, timestamp: sequence, execution_id: "exec-1",
    request_id: String(sequence), instruction: "original" });
  const recall = (sequence: number, message: number) => ({ type: "steers_withdrawn", sequence, timestamp: sequence,
    execution_id: "exec-1", message_sequences: [message] });
  const events = [sent(1), sent(2), recall(3, 1), sent(4), recall(5, 2), sent(6)];
  const local = steer("later", "rewritten", "exec-1", { steerRequestId: "6" });
  const source = { ...emptySnapshot, events };
  const projected = projectWithdrawnSteers(source, [local]);
  assert.equal(projected.messages[0], local);
  assert.deepEqual(projected.state.events.map(event => event.sequence), [3, 4, 5, 6]);
  assert.equal(source.events.length, 6, "projection never rewrites durable history");
  const live = { key: "exec-1\u0000original\u00000", executionId: "exec-1", text: "original", afterOffset: 100, occurrence: 1 };
  assert.deepEqual(projectLiveSteerWithdrawals([live], events, new Set([1])), [live]);
});

test("Merger edits and version resends have fresh, withdrawable delivery identities", () => {
  const original: ChatMessage = { id: "event-1", role: "user", text: "old", node: "merge:join", executionId: "exec-1",
    delivery: "steered", steerRequestId: "old-request", steerOrdinal: 7, inlineSteerOrdinal: 8,
    plannerSteerId: "stale", plannerSteerStatus: "queued", userTurnOffset: 7, piMessageTimestamp: 123,
    versions: [{ id: "version-1", text: "old", timestamp: 1 }], currentVersionIndex: 0 };
  const copy = newExecutionSteer({ ...original, text: "edited" }, "exec-1", "new-request");
  assert.equal(copy.steerRequestId, "new-request");
  assert.equal(copy.id, "msg-new-request");
  assert.equal(copy.plannerSteerId, undefined);
  assert.equal(copy.plannerSteerStatus, undefined);
  assert.equal(copy.userTurnOffset, undefined);
  assert.equal(copy.piMessageTimestamp, undefined);
  assert.equal(copy.delivery, "steered");
  assert.equal(copy.steerOrdinal, undefined);
  assert.equal(copy.inlineSteerOrdinal, undefined);
  assert.equal(copy.versions, original.versions);
  const source = { ...emptySnapshot, events: [
    { type: "steered", sequence: 1, timestamp: 1, execution_id: "exec-1", instruction: "old", request_id: "old-request" },
    { type: "steered", sequence: 2, timestamp: 2, execution_id: "exec-1", instruction: "edited", request_id: "new-request" },
    { type: "steers_withdrawn", sequence: 3, timestamp: 3, execution_id: "exec-1", message_sequences: [1] },
  ] };
  assert.equal(projectWithdrawnSteers(source, [copy]).messages.length, 1, "the old event-shaped UI ID cannot override the new request ID");
  source.events.push({ type: "steers_withdrawn", sequence: 4, timestamp: 4, execution_id: "exec-1", message_sequences: [2] });
  assert.deepEqual(projectWithdrawnSteers(source, [copy]).messages, []);
  assert.notEqual(newExecutionSteer(original, "exec-1").steerRequestId, newExecutionSteer(original, "exec-1").steerRequestId);
  assert.equal(original.steerRequestId, "old-request", "history must not be mutated");
});

test("a withdrawal does not renumber tagged requests with stale saved positions", () => {
  const events = [1, 2, 3].map(sequence => ({ type: "steered", sequence, timestamp: sequence,
    execution_id: "exec-1", instruction: "again", request_id: `request-${sequence}` }));
  const source = { ...emptySnapshot, events: [...events,
    { type: "steers_withdrawn", sequence: 4, timestamp: 4, execution_id: "exec-1", message_sequences: [2] }] };
  const raw = steer("latest", "again", "exec-1", { steerRequestId: "request-3", steerOrdinal: 2, inlineSteerOrdinal: 2 });
  const projected = projectWithdrawnSteers(source, [raw]).messages[0];
  assert.equal(projected, raw, "a saved legacy ordinal is irrelevant to a modern request");
});

test("withdrawal uses IDs even when a local copy has rewritten text or a stale ordinal", () => {
  const events = [1, 2].map(sequence => ({ type: "steered", sequence, timestamp: sequence,
    execution_id: "exec-1", instruction: "same", request_id: `request-${sequence}` }));
  const source = { ...emptySnapshot, events: [...events,
    { type: "steers_withdrawn", sequence: 3, timestamp: 3, execution_id: "exec-1", message_sequences: [2] }] };
  const messages = [steer("read", "same", "exec-1", { steerRequestId: "request-1", inlineSteerOrdinal: 1 }),
    steer("queued", "rewritten local text", "exec-1", { steerRequestId: "request-2", inlineSteerOrdinal: 0 }),
    steer("unconfirmed", "same", "exec-1", { inlineSteerOrdinal: 1 })];
  assert.deepEqual(projectWithdrawnSteers(source, messages).messages.map(message => message.id), ["read", "unconfirmed"]);
  const markers = messages.slice(0, 2).map(message => ({ key: inlineSteerKey(message)!, requestId: message.steerRequestId,
    executionId: "exec-1", text: message.text, afterOffset: 100, occurrence: 1 }));
  assert.deepEqual(projectLiveSteerWithdrawals(markers, source.events, new Set()), [markers[0]]);
});

test("withdrawal preserves consumed attachment cursors and unrelated node handoffs", () => {
  const make = (executionId: string, ordinal: number): LiveSteerMarker => ({ executionId, text: "same", key: `${executionId}\u0000same\u0000${ordinal}`, afterOffset: 100, occurrence: ordinal + 1 });
  const consumed = { ...make("node-a", 0), images: [{ type: "image" as const, data: "image", mimeType: "image/png" }] };
  const unrelated = make("node-b", 0);
  const events = [1, 2, 3].map(sequence => ({ sequence, timestamp: sequence, type: "steered", execution_id: "node-a", instruction: "same" }));
  const projected = projectLiveSteerWithdrawals([consumed, make("node-a", 1), make("node-a", 2), unrelated], [...events,
    { sequence: 4, timestamp: 4, type: "steers_withdrawn", execution_id: "node-a", message_sequences: [2] }], new Set());
  assert.equal(projected[0], consumed, "its image handoff must not disappear or rebuild a duplicate outer card");
  assert.equal(projected[2], unrelated);
  assert.equal(projected[1].key, "node-a\u0000same\u00001");
  assert.equal(projected[1].occurrence, 2);
});

test("Ambient Hook titles distinguish literal text from a truncated authoring request", () => {
  const prefix = "Ambient Hook · ";
  for (const title of [prefix + "documentation", prefix + "docs\n\n---\n\nPlain text"]) {
    assert.equal(ambientHookSummary(title, true), title);
    const exact = title.padEnd(512, "x");
    assert.equal(ambientHookSummary(exact, true), exact);
  }
  // The cutoff counts Unicode characters, not UTF-16 code units.
  const ordinary = prefix + "docs\n\n---\n\n" + "𠮷".repeat(260) + "…";
  assert.equal(ambientHookSummary(ordinary, true), ordinary);
  const long = prefix + "x".repeat(512);
  assert.equal(ambientHookSummary(long.slice(0, 512) + "…", true), long.slice(prefix.length, 512) + "…");
  const guide = prefix + "Watch CI\n\n---\n\n" + "x".repeat(512);
  assert.equal(ambientHookSummary(guide.slice(0, 512) + "…", true), "Watch CI");
  // Trimming a cutoff between paragraphs can shorten the preview below 512.
  const trimmed = (prefix + "Watch CI\n\n---\n\n").padEnd(510, "x") + "\n\n";
  assert.equal(ambientHookSummary(trimmed.trimEnd() + "…", true), "Watch CI");
  assert.equal(ambientHookSummary(long.slice(0, 507) + "\n\n---…", true), long.slice(prefix.length, 507) + "…");
});

const executionOwner = { runId: "run", node: "task", executionId: "exec" };

test("queue retries belong to one Run, attempt, action and selection, not the mounted composer", async () => {
  const drafts = new ComposerDrafts();
  const ids: string[] = [];
  const lose = async (id: string) => { ids.push(id); throw new Error("lost"); };
  for (const owner of [executionOwner, { ...executionOwner, executionId: "other" },
    { ...executionOwner, runId: "elsewhere" }, { ...executionOwner, node: "merger" },
    { runId: "run", planningId: "exec" }, { runId: "run", planningId: "next" }]) {
    await assert.rejects(drafts.queueAction("view", owner, lose), /lost/);
  }
  for (const id of ["first", "second"]) {
    await assert.rejects(drafts.queueAction("view", executionOwner, lose, { id, action: "withdraw" }), /lost/);
  }
  await assert.rejects(drafts.recoverStopped("view", executionOwner, (_, id) => lose(id)), /lost/);
  assert.equal(new Set(ids).size, ids.length);
  await drafts.recoverStopped("view", executionOwner, async (_, id) => { assert.equal(id, ids.at(-1)); return []; });
  await drafts.queueAction("view", executionOwner, async id => { assert.equal(id, ids[0]); return []; });
});

test("withdrawing an Ambient Hook restores the request without its authoring guide", async () => {
  const drafts = new ComposerDrafts();
  const description = "Watch CI\n\n---\n\nOnly failures.\nTarget conversation: Script only";
  const guide = "hook.json: /data/ambient-hooks/owner/id/hook.json\nPI_N_LOCAL_DATA";
  await drafts.queueAction("task", executionOwner, async () => [{ text: `Ambient Hook · ${description}\n\n---\n\n${guide}` }]);
  assert.equal(drafts.get("task"), `/ambienthook ${description}`);
  const ordinary = "Ambient Hook · documentation\n\n---\n\nNot an authoring prompt";
  await drafts.queueAction("other", executionOwner, async () => [{ text: ordinary }]);
  assert.equal(drafts.get("other"), ordinary);
});

test("recall completion belongs to the shared draft, not the original mounted composer", async () => {
  const drafts = new ComposerDrafts();
  drafts.set("first", "original");
  drafts.set("other", "unrelated");
  const image = { type: "image" as const, data: "image", mimeType: "image/png" };
  let complete!: (messages: Array<{ text: string; images: typeof image[] }>) => void;
  const pending = drafts.queueAction("first", executionOwner, () => new Promise(resolve => { complete = resolve; }));
  assert.equal(drafts.recall("first").pending, true);
  assert.equal(drafts.recall("other").pending, false);
  assert.equal(drafts.queueAction("first", executionOwner, async () => { assert.fail("duplicate request"); }), pending);
  await Promise.resolve();
  drafts.set("first", "newer draft after switching views");
  complete([{ text: "recalled", images: [image] }]);
  await pending;
  assert.equal(drafts.get("first"), "newer draft after switching views\n\nrecalled");
  assert.equal(drafts.get("other"), "unrelated");
  assert.deepEqual(drafts.recall("first").images, [image]);
  drafts.delete("first");
  assert.deepEqual(drafts.recall("first").images, [image], "editing text to empty retains image-only input");
  assert.equal(drafts.recall("first").pending, false);
});

test("queue actions capture the originating Run and generation before a same-turn switch", async () => {
  for (const action of ["withdraw", "send"] as const) {
    const drafts = new ComposerDrafts();
    let view = { runId: "A", generation: 1 };
    const sent: typeof view[] = [];
    const pending = drafts.queueAction("task", executionOwner, async () => {
      // Like a stable React callback, this reads the current view at invocation.
      const owner = view;
      sent.push(owner);
      await Promise.resolve();
      return [{ text: `from ${owner.runId}` }];
    }, { id: "queued", action });
    view = { runId: "B", generation: 2 };
    await pending;
    assert.deepEqual(sent, [{ runId: "A", generation: 1 }]);
    assert.equal(drafts.get("task"), action === "withdraw" ? "from A" : undefined);
  }
});

test("a synchronous reentry shares one queue operation and applies its receipt once", async () => {
  for (const action of ["withdraw", "send"] as const) {
    const drafts = new ComposerDrafts();
    const selection = { id: "queued", action };
    let nested: Promise<void> | undefined, calls = 0;
    const work = async () => {
      if (++calls === 1) nested = drafts.queueAction("task", executionOwner, work, selection);
      assert.equal(drafts.recall("task").pendingAction, action);
      return [{ text: "once" }];
    };
    const original = drafts.queueAction("task", executionOwner, work, selection);
    await Promise.all([original, nested]);
    assert.equal(nested, original);
    assert.equal(calls, 1);
    assert.equal(drafts.get("task"), action === "withdraw" ? "once" : undefined);
    assert.equal(drafts.recall("task").pending, false);
  }
});

test("a synchronous recall error leaves the draft retryable", async () => {
  const drafts = new ComposerDrafts();
  await assert.rejects(drafts.queueAction("task", executionOwner, () => { throw new Error("offline"); }), /offline/);
  assert.equal(drafts.recall("task").pending, false);
  await drafts.queueAction("task", executionOwner, async () => [{ text: "retry" }]);
  assert.equal(drafts.get("task"), "retry");
});

test("a failed recall retries its request identity and restores its receipt only once", async () => {
  const drafts = new ComposerDrafts();
  drafts.set("view", "draft");
  const ids: string[] = [];
  await assert.rejects(drafts.queueAction("view", executionOwner, async id => { ids.push(id); throw new Error("response lost"); }), /response lost/);
  assert.equal(drafts.get("view"), "draft");
  assert.equal(drafts.recall("view").pending, false);
  await drafts.queueAction("view", executionOwner, async id => { ids.push(id); return [{ text: "queued" }]; });
  assert.equal(ids[0], ids[1]);
  assert.equal(drafts.get("view"), "draft\n\nqueued");
  await drafts.queueAction("view", executionOwner, async id => { ids.push(id); return []; });
  assert.notEqual(ids[1], ids[2], "only a successful receipt permits a new recall");
  assert.equal(drafts.get("view"), "draft\n\nqueued");
});

test("a lost live withdrawal restores the exact message once without another Pi action", async context => {
  resetApiBaseForTest();
  context.after(resetApiBaseForTest);
  assert.deepEqual(requestPolicy("composer_command", { operation: "recover_withdrawal" }),
    { read: false, bounded: false, mutatesSnapshot: true });
  const snapshot = { ...emptySnapshot, runId: "run" };
  const image = { type: "image", mimeType: "image/png", data: "AA==" };
  const requests: Record<string, unknown>[] = [];
  let attempts = 0;
  context.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/snapshot")) return Response.json({ result: snapshot },
      { headers: { "x-pi-n-instance": crypto.randomUUID() } });
    if (url.endsWith("/operation_status")) return Response.json({ result: { state: "unknown" } });
    const body = JSON.parse(String(init.body));
    requests.push(body);
    if (body.operation === "withdraw" || ++attempts === 1) throw new TypeError("lost response");
    return Response.json({ result: { snapshot, messages: [{ text: "A", images: [image] }], executionId: "exec" } });
  });
  await jsonRequest("snapshot");
  const drafts = new ComposerDrafts();
  const selection = { id: crypto.randomUUID(), action: "withdraw" as const };
  const work = async (requestId: string) =>
    (await conversationApi.withdrawMessages(executionOwner, requestId, selection)).messages;
  const first = drafts.queueAction("view", executionOwner, work, selection);
  const duplicate = drafts.queueAction("view", executionOwner, work, selection);
  assert.equal(first, duplicate);
  await first;
  assert.deepEqual(requests.map(r => r.operation), ["withdraw", "recover_withdrawal", "recover_withdrawal"]);
  for (const retry of requests.slice(1)) assert.deepEqual(retry, { ...requests[0], operation: "recover_withdrawal" });
  assert.equal(drafts.get("view"), "A");
  assert.deepEqual(drafts.recall("view").images, [image]);
});

test("a withdrawal timeout probes its receipt and ignores late delivery of the original reply", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const first = Promise.withResolvers<Response>();
  const calls: Record<string, unknown>[] = [];
  const reply = () => Response.json({ result: { snapshot: { ...emptySnapshot, runId: "run" },
    executionId: "exec", messages: [{ text: "once" }] } });
  context.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    calls.push(JSON.parse(String(init.body)));
    return calls.length === 1 ? first.promise : reply();
  });
  const drafts = new ComposerDrafts();
  const work = drafts.queueAction("view", executionOwner, async id =>
    (await conversationApi.withdrawMessages(executionOwner, id)).messages);
  context.mock.timers.tick(15_000);
  await work;
  assert.equal(calls[0].operation, "withdraw");
  assert.deepEqual(calls[1], { ...calls[0], operation: "recover_withdrawal" });
  first.resolve(reply());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 2);
  assert.equal(drafts.get("view"), "once");
});

test("an unknown withdrawal releases the scope only for a new explicit click", async context => {
  const owner = { runId: "run", planningId: "planner" };
  const snapshot = { ...emptySnapshot, runId: "run" };
  const requests: Record<string, unknown>[] = [];
  context.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    requests.push(body);
    if (requests.length === 1) return Response.json({ errorInfo: { code: "INTERNAL_ERROR" } }, { status: 500 });
    if (requests.length === 2) return Response.json({ errorInfo: { code: "OPERATION_OUTCOME_UNKNOWN" } }, { status: 409 });
    return Response.json({ result: { snapshot, messages: [{ text: "B" }], planningId: "planner" } });
  });
  const drafts = new ComposerDrafts();
  const click = () => drafts.queueAction("view", owner, async id =>
    (await conversationApi.withdrawMessages(owner, id)).messages);
  await assert.rejects(click(), WithdrawalUnconfirmed);
  assert.equal(drafts.recall("view").pending, false);
  assert.equal(drafts.get("view"), undefined);
  assert.deepEqual(requests.map(r => r.operation), ["withdraw", "recover_withdrawal"]);
  assert.deepEqual(requests[1], { ...requests[0], operation: "recover_withdrawal" });
  await click();
  assert.equal(requests.length, 3);
  assert.equal(requests[2].operation, "withdraw");
  assert.notEqual(requests[2].requestId, requests[0].requestId);
  assert.equal(drafts.get("view"), "B");
});

test("send, definite refusals and mismatched replies never restore a draft", async context => {
  const requests: string[] = [];
  context.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const { operation } = JSON.parse(String(init.body));
    requests.push(operation);
    if (requests.length === 2) return Response.json({ errorInfo: { code: "CONFLICT" } }, { status: 409 });
    if (operation !== "recover_withdrawal") return Response.json({ errorInfo: { code: "INTERNAL_ERROR" } }, { status: 500 });
    return Response.json({ result: { snapshot: { ...emptySnapshot, runId: "run" },
      messages: [{ text: "wrong" }], executionId: "other" } });
  });
  const drafts = new ComposerDrafts();
  for (const selection of [{ id: crypto.randomUUID(), action: "send" as const }, undefined, undefined]) {
    await assert.rejects(drafts.queueAction("view", executionOwner, async id =>
      (await conversationApi.withdrawMessages(executionOwner, id, selection)).messages, selection));
    assert.equal(drafts.get("view"), undefined);
  }
  assert.deepEqual(requests, ["send_queued", "withdraw", "withdraw", "recover_withdrawal"]);
});

test("stopped recovery rejects foreign and invalid receipts without retrying", async context => {
  const snapshot = { ...emptySnapshot, runId: "run", executions: [{ id: "exec", node: "task" }] };
  const receipt = { pending: false, executionId: "exec", snapshot, messages: [{ text: "not ours" }] };
  const replies = [
    Response.json({ error: "not a user stop" }, { status: 409 }),
    Response.json({ result: { ...receipt, executionId: "other" } }),
    Response.json({ result: { ...receipt, snapshot: { ...snapshot, runId: "other" } } }),
    Response.json({ result: { ...receipt, snapshot: { ...snapshot, executions: [{ id: "exec", node: "other" }] } } }),
    Response.json({ result: { ...receipt, snapshot: { ...snapshot, mergers: snapshot.executions } } }),
    Response.json({ result: { ...receipt, snapshot: { ...snapshot, supersededExecutionIds: ["exec"] } } }),
    Response.json({ result: { ...receipt, snapshot: { ...snapshot, executionHistory: {
      retiredIds: ["exec"], editSequences: [], removedInputSequences: [], prefixes: [],
    } } } }),
    Response.json({ result: { ...receipt, snapshot: { ...snapshot, executionHistory: {
      retiredIds: [], editSequences: [2], removedInputSequences: [],
      prefixes: [{ executionId: "exec", editSequence: 2, endOffset: 15, editable: false }],
    } } } }),
    Response.json({ result: { ...receipt, snapshot: { ...snapshot, executions: [...snapshot.executions, { id: "new", node: "task" }] } } }),
    Response.json({ result: { ...receipt, pending: undefined } }),
  ];
  let calls = 0;
  context.mock.method(globalThis, "fetch", async () => replies[calls++]);
  for (let i = 0; i < replies.length; i++) {
    await assert.rejects(conversationApi.recoverStopped("run", "task", "exec", new AbortController().signal));
    assert.equal(calls, i + 1);
  }
});

test("stopped recovery backs off on pending or transient failures, is cancellable and exhausts a finite budget", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const ids: string[] = [];
  context.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    ids.push(JSON.parse(String(init.body)).requestId);
    return ids.length === 1 ? Response.json({ error: "busy" }, { status: 503 }) : Response.json({ result: { pending: true } });
  });
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  const controller = new AbortController();
  const cancelled = assert.rejects(conversationApi.recoverStopped("run", "task", "exec", controller.signal), { name: "AbortError" });
  await flush();
  assert.equal(ids.length, 1);
  context.mock.timers.tick(100);
  await flush();
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
  controller.abort();
  await cancelled;
  const timeout = assert.rejects(conversationApi.recoverStopped("run", "task", "exec", new AbortController().signal), RequestTimeoutError);
  for (let i = 0; i < 15; i++) {
    await flush();
    context.mock.timers.tick(2_000);
  }
  await timeout;
  assert.ok(ids.length > 3 && ids.length < 15);
  assert.notEqual(ids[0], ids[2]);
  assert.equal(new Set(ids.slice(2)).size, 1);
});

test("stopped recovery shares manual recall projection and appends each duplicate and attachment once", async () => {
  const drafts = new ComposerDrafts();
  const key = "task";
  const image = { type: "image" as const, data: "abc", mimeType: "image/png" };
  const messages = [{ text: "same", images: [image] }, { text: "same", images: [image] },
    { text: "Ambient Hook · Watch CI\n\n---\n\nhook.json: /data/ambient-hooks/owner/id/hook.json" }];
  const receipt = Promise.withResolvers<typeof messages>();
  const pending = drafts.recoverStopped(key, executionOwner, () => receipt.promise);
  assert.equal(drafts.recall(key).pending, false, "background confirmation must not lock a new draft");
  drafts.set(key, "new draft  ");
  drafts.setImages(key, [{ ...image, data: "new" }]);
  const file = { file: new File(["file"], "draft.txt"), attachmentId: "local", imagePreview: null };
  drafts.addAttachments(key, [file]);
  const replay = () => drafts.recoverStopped(key, { ...executionOwner }, async () => { throw new Error("duplicate recovery"); });
  await replay();
  // A stop in another attempt, node or Run must not be swallowed by this pending read.
  for (const owner of [{ ...executionOwner, executionId: "other" }, { ...executionOwner, node: "other" },
    { ...executionOwner, runId: "other" }]) {
    const other = JSON.stringify(owner);
    await drafts.recoverStopped(other, owner, async () => [{ text: "other queue" }]);
    assert.equal(drafts.get(other), "other queue");
  }
  receipt.resolve(messages);
  await pending;
  await replay();
  assert.equal(drafts.get(key), "new draft  \n\nsame\n\nsame\n\n/ambienthook Watch CI");
  assert.deepEqual(drafts.recall(key).images.map(item => item.data), ["new", "abc", "abc"]);
  assert.deepEqual(drafts.attachments(key), [file]);
  assert.equal(drafts.recall(key).revision, 1);
});

test("deleting a Run cancels stopped recovery even if the transport delivers late", async () => {
  const runs = new RunComposerDrafts("demo");
  const drafts = runs.forRun("a", "ws");
  const receipt = Promise.withResolvers<{ text: string }[]>();
  let signal: AbortSignal | undefined;
  const pending = drafts.recoverStopped("main", executionOwner, async owner => {
    signal = owner;
    return receipt.promise;
  });
  runs.remove("a");
  assert.equal(signal?.aborted, true);
  receipt.resolve([{ text: "stale" }]);
  await pending;
  assert.equal(drafts.get("main"), undefined);
  assert.equal(runs.forRun("a", "ws").get("main"), undefined);
});

test("nodeInstructionText strips the addressing prefix", () => {
  assert.equal(nodeInstructionText("[@task] tighten the guard"), "tighten the guard");
  assert.equal(nodeInstructionText("plain instruction"), "plain instruction");
});

test("anonymous fallback cards hand off only within their execution's transcript", () => {
  const message = steer("msg-1", "[@task] run the tests", "exec-1");
  assert.equal(isPendingSteer(message, {}), true);
  assert.equal(isPendingSteer(message, window(["run the tests"])), false);
  assert.equal(isPendingSteer(message, { "exec-2": { texts: ["run the tests"], complete: true } }), true);
  assert.equal(isPendingSteer({ ...message, delivery: "node_messaged" }, {}), false);
  // Anonymous tail pages have no absolute ordinal. Don't duplicate the loaded row.
  const messages = numberSteers([steer("event-1", "again", "exec-1"), steer("msg-2", "again", "exec-1")]);
  assert.equal(isPendingSteer(messages[1], window(["again"], false)), false);
  assert.equal(isPendingSteer(messages[1], window(["again"])), true);
});

test("a different receipt with the same text never consumes a pending steer", () => {
  const second = steer("next", "same", "exec-1", { steerRequestId: "second" });
  const loaded = { texts: ["same"], complete: true, turns: [{ text: "same", requestId: "first", offset: 0 }, { text: "other", offset: 5 }] };
  assert.equal(isPendingSteer(second, { "exec-1": loaded }), true);
  const tail = { "exec-1": { ...loaded, complete: false } };
  assert.equal(isPendingSteer(second, tail), true);
  const marker = { key: inlineSteerKey(second)!, executionId: "exec-1", text: "same", requestId: "second", afterOffset: 0, occurrence: 1 };
  const untagged = { ...loaded, turns: [{ text: "same", offset: 1 }] };
  assert.equal(liveSteerConsumed(marker, untagged), false, "an anonymous row does not acknowledge a request");
  assert.equal(liveSteerConsumed(marker, { ...untagged, steerOffsetsAuthoritative: true, steerOffsets: {} }), false);
});

test("only a visible scoped user receipt releases a tagged card or inherits its attachments", () => {
  const id = "wanted";
  const images = [{ type: "image" as const, mimeType: "image/png", data: "secret" }];
  const files = [{ name: "private.txt" }];
  const message = steer("msg-wanted", "same", "exec-1", { steerRequestId: id, images, files });
  const marker: LiveSteerMarker = { key: inlineSteerKey(message)!, executionId: "exec-1", requestId: id,
    text: "same", images, files, afterOffset: 50, occurrence: 1 };
  const metadata = [{ requestId: id, text: "same", images, files }];
  const row: TranscriptItem = { id: "user", type: "text", role: "user", content: "same", userTurnOffset: 80 };
  const impostors: TranscriptItem[] = [
    row, { ...row, id: "other", steerRequestId: "other" },
    { ...row, role: "assistant", steerRequestId: id }, { ...row, role: "system", steerRequestId: id },
    { ...row, id: "planner", plannerSteerId: id },
  ];
  for (const complete of [false, true]) {
    const project = (items: TranscriptItem[]) => inlineSteerRows(items, metadata, [marker], complete ? 0 : 40, "exec-1");
    const { attachments, texts, turns } = project(impostors);
    assert.equal(attachments.size, 0);
    assert.deepEqual(texts, ["same"]);
    assert.deepEqual(turns.map(turn => turn.requestId), [undefined, "other"]);
    const page = { complete, texts, turns, start: complete ? 0 : 40, end: 100 };
    const windows = { "exec-1": page };
    assert.equal(liveSteerConsumed(marker, page), false);
    assert.equal(isPendingSteer(message, windows), true);
    assert.equal(steerFallbackPosition(message, windows, true, true, marker), "after");
    assert.notEqual(steerFallbackPosition(message, { "exec-1": { ...page, steerOffsets: { wanted: 90 } } }, true), null);
    const exact = { ...row, id: "receipt", content: "rewritten", steerRequestId: id, userTurnOffset: 90 };
    const visible = project([...impostors, exact]);
    assert.deepEqual([...visible.attachments.keys()], [exact]);
    assert.deepEqual(visible.attachments.get(exact)?.files, files);
    assert.deepEqual(visible.attachments.get(exact)?.images, images);
    const next = { ...page, turns: visible.turns };
    assert.equal(liveSteerConsumed(marker, next), true);
    assert.equal(steerFallbackPosition(message, { "exec-1": next }, true, true, marker), null);
    assert.equal(inlineSteerRows([exact], [], [marker], complete ? 0 : 40, "other").attachments.size, 0);
  }
});

test("anonymous attachment ordinals skip tagged rows and cannot guess a partial tail", () => {
  const files = [{ name: "legacy.txt" }];
  const legacy = { text: "same", files, inlineSteerOrdinal: 1 };
  const user: TranscriptItem = { id: "a", type: "text", role: "user", content: "same", userTurnOffset: 10 };
  const b = { ...user, id: "b", userTurnOffset: 30 };
  const items = [user, { ...user, id: "tag", steerRequestId: "other" }, b];
  const { attachments, texts } = inlineSteerRows(items, [legacy], [], 0, "exec-1");
  assert.deepEqual([...attachments.keys()], [b]);
  assert.deepEqual(texts, ["same"]);
  assert.equal(inlineSteerRows([b], [legacy], [], 20, "exec-1").attachments.size, 0);
  const cursor = { key: "exec-1\u0000same\u00001", executionId: "exec-1", text: "same", afterOffset: 20, occurrence: 1, files };
  assert.deepEqual([...inlineSteerRows([b], [], [cursor], 20, "exec-1").attachments.keys()], [b]);
  assert.equal(inlineSteerRows([b], [], [cursor], 25, "exec-1").attachments.size, 0);
  const taggedOnly = inlineSteerRows([items[1]], [legacy], [], 0, "exec-1");
  assert.equal(isPendingSteer(steer("old", "same", "exec-1"), { "exec-1": { ...taggedOnly, complete: true } }), true);
});

test("live unread steers follow the transcript until their inline turn appears", () => {
  const messages = numberSteers([steer("event-1", "again", "exec-1"), steer("msg-2", "again", "exec-1")]);
  assert.equal(steerFallbackPosition(messages[1], {}, true), "after");
  assert.equal(steerFallbackPosition(messages[0], window(["again"]), true), null);
  assert.equal(steerFallbackPosition(messages[1], window(["again"]), true), "after");
  assert.equal(steerFallbackPosition(messages[1], window(["again", "again"]), true), null);
  assert.equal(steerFallbackPosition(messages[1], window(["again"]), false), "after",
    "settling before the transcript catches up must not move the queued card above the output");
  assert.equal(steerFallbackPosition(messages[1], {}, false), "before",
    "an unloaded settled transcript remains a historical fallback");
  assert.equal(steerFallbackPosition(messages[1], window(["again"]), true, false), "before");
});

test("unloaded history and attachment cards retain their fallback position", () => {
  const message = steer("event-1", "older", "exec-1");
  assert.equal(steerFallbackPosition(message, window(["other"], false), true), "before");
  assert.equal(steerFallbackPosition(message, window(["older"], false), true), null);
  const attached = steer("msg-2", "inspect", "exec-1", { files: [{ name: "a.ts" }] });
  assert.equal(steerFallbackPosition(attached, {}, true), "before");
  assert.equal(steerFallbackPosition(attached, {}, false), "before");
});

test("live cursors distinguish new repeated turns from partial history and survive settlement", () => {
  const [first, second] = numberSteers([steer("msg-1", "again", "exec-1"), steer("msg-2", "again", "exec-1")]);
  const marker: LiveSteerMarker = { key: inlineSteerKey(second)!, executionId: "exec-1", text: "again", afterOffset: 100, occurrence: 2 };
  const partial = { "exec-1": { complete: false, texts: ["again"], end: 100, turns: [{ text: "again", offset: 40 }] } };
  assert.equal(steerFallbackPosition(second, partial, true, true, marker), "after");
  assert.equal(steerFallbackPosition(second, partial, false, true, marker), "after");
  const oneNew = { "exec-1": { ...partial["exec-1"], turns: [...partial["exec-1"].turns, { text: "again", offset: 100 }] } };
  assert.equal(liveSteerConsumed(marker, oneNew["exec-1"]), false);
  const twoNew = { "exec-1": { ...oneNew["exec-1"], turns: [...oneNew["exec-1"].turns, { text: "again", offset: 130 }] } };
  assert.equal(steerFallbackPosition(second, twoNew, false, true, marker), null);
  assert.notEqual(inlineSteerKey(first), inlineSteerKey(second));
});

test("live attachments use inline cursors without changing anonymous text ordinals", () => {
  const [image, text] = numberSteers([
    steer("image", "inspect", "exec-1", { images: [{ type: "image", mimeType: "image/png", data: "abc" }] }),
    steer("text", "inspect", "exec-1"),
  ]);
  assert.equal(text.steerOrdinal, 0);
  assert.equal(text.inlineSteerOrdinal, 1);
  const marker: LiveSteerMarker = { key: inlineSteerKey(image)!, executionId: "exec-1", text: "inspect", afterOffset: 20, occurrence: 1 };
  assert.equal(steerFallbackPosition(image, {}, true, true, marker), "after");
  assert.equal(steerFallbackPosition(image, { "exec-1": { complete: false, texts: ["inspect"], turns: [{ text: "inspect", offset: 21 }] } }, false, true, marker), null);
});

test("reloaded attachment steers render inline when present and stay at tail when unread", () => {
  const [image, text] = numberSteers([
    steer("event-1", "inspect", "exec-1", { images: [{ type: "image", mimeType: "image/png", data: "abc" }] }),
    steer("event-2", "inspect", "exec-1"),
  ]);
  const consumed: Record<string, InlineUserTurnWindow> = {
    "exec-1": { texts: [], complete: true, turns: [{ text: "inspect", offset: 40 }] },
  };
  assert.equal(isPendingSteer(image, consumed), false);
  assert.equal(steerFallbackPosition(image, consumed, false, true), null,
    "a consumed image steer must render inline after reload instead of jumping above the transcript");
  assert.equal(steerFallbackPosition(text, consumed, true, true), "after",
    "a later text steer with the same text remains unread until its own turn arrives");

  const unreadComplete: Record<string, InlineUserTurnWindow> = {
    "exec-1": { texts: [], complete: true, turns: [] },
  };
  assert.equal(steerFallbackPosition(image, unreadComplete, true, true), "after",
    "an unread image steer in a complete window stays after output, not above it");
});

test("Pi image resize dimension hints are stripped so resized image steers match inline turns", () => {
  const resized = "check this\n\n" +
    "[Image: original 3024x1964, displayed at 2000x1299. Multiply coordinates by 1.51 to map to original image.]";
  assert.equal(stripPiImageDimensionHints(resized), "check this");
  const lines = [
    JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "before" }] } }),
    JSON.stringify({
      type: "message_start",
      message: {
        role: "user",
        content: [
          { type: "text", text: resized },
          { type: "image", mimeType: "image/png", data: "abc" },
        ],
      },
    }),
    JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "after" }] } }),
  ];
  const parsed = parseTranscriptChunkLines(
    lines,
    [],
    new Map(),
    {
      source: "output", byteOffset: 0, leadingFragment: false, inTagThinking: false,
      inFinalResponse: false, finalResponseSuppressed: false, seenFirstUser: false,
      pendingUserStart: false, assistantStartIndex: 0, userMessageStarts: new Set(), compacting: false,
    },
    {
      showUserTurns: true,
      skipFirstUser: false,
      userTurnTexts: ["check this"],
    },
  );
  assert.deepEqual(
    parsed.currentItems.map(item => [item.role, item.content, item.images?.length ?? 0]),
    [
      ["assistant", "before", 0],
      ["user", "check this", 1],
      ["assistant", "after", 0],
    ],
  );
});

test("skipLeadingUserTurn skips an opening prompt matching a later steer and collapses expanded /skill steers", () => {
  const expandedSkill = `<skill name="review" location="/repo/skills/review/SKILL.md">\nReferences are relative to /repo/skills/review.\n\nCheck everything.\n</skill>\n\nauth.ts`;
  assert.equal(matchRequestedUserTurn(expandedSkill, new Set(["/skill:review auth.ts"])), "/skill:review auth.ts");

  const lines = [
    JSON.stringify({ type: "message_start", message: { role: "user", content: [{ type: "text", text: "继续" }] } }),
    JSON.stringify({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "继续" }] } }),
    JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "step 1" }] } }),
    JSON.stringify({ type: "message_start", message: { role: "user", content: [{ type: "text", text: "继续" }] } }),
    JSON.stringify({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "继续" }] } }),
    JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "step 2" }] } }),
    JSON.stringify({ type: "message_start", message: { role: "user", content: [{ type: "text", text: expandedSkill }] } }),
    JSON.stringify({ type: "message_end", message: { role: "user", content: [{ type: "text", text: expandedSkill }] } }),
    JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "step 3" }] } }),
  ];
  const parsed = parseTranscriptChunkLines(
    lines,
    [],
    new Map(),
    {
      source: "output", byteOffset: 0, leadingFragment: false, inTagThinking: false,
      inFinalResponse: false, finalResponseSuppressed: false, seenFirstUser: false,
      pendingUserStart: false, assistantStartIndex: 0, userMessageStarts: new Set(), compacting: false,
    },
    {
      showUserTurns: true,
      skipFirstUser: false,
      skipLeadingUserTurn: true,
      userTurnTexts: ["继续", "/skill:review auth.ts"],
    },
  );
  assert.deepEqual(
    parsed.currentItems.map(item => [item.role, item.content]),
    [
      ["assistant", "step 1"],
      ["user", "继续"],
      ["assistant", "step 2"],
      ["user", "/skill:review auth.ts"],
      ["assistant", "step 3"],
    ],
  );
});

test("piNRequestId and authoritative steerOffsets place steers deterministically across rewrites and partial tails", () => {
  const reqEarlier = "11111111-1111-4111-8111-111111111111";
  const reqInWindow = "22222222-2222-4222-8222-222222222222";
  const reqUnread = "33333333-3333-4333-8333-333333333333";
  const reqBeyond = "44444444-4444-4444-8444-444444444444";

  // 1. Parser matches an extension-rewritten user turn solely by piNRequestId.
  const lines = [
    JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "before" }] } }),
    JSON.stringify({ type: "message_start", piNRequestId: reqUnread,
      message: { role: "user", content: "original user text", piNPlannerSteerId: reqUnread } }),
    JSON.stringify({
      piNRequestId: reqInWindow,
      type: "message_start",
      message: { role: "user", content: [{ type: "text", text: "COMPLETELY_REWRITTEN_BY_EXTENSION" }] },
    }),
    JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "after" }] } }),
  ];
  const parsed = parseTranscriptChunkLines(
    lines,
    [],
    new Map(),
    {
      source: "output", byteOffset: 200_000, leadingFragment: false, inTagThinking: false,
      inFinalResponse: false, finalResponseSuppressed: false, seenFirstUser: false,
      pendingUserStart: false, assistantStartIndex: 0, userMessageStarts: new Set(), compacting: false,
    },
    {
      showUserTurns: true,
      skipFirstUser: false,
      skipLeadingUserTurn: true,
      userTurnTexts: ["original user text"],
      userTurnRequestIds: [reqEarlier, reqInWindow, reqUnread, reqBeyond],
    },
  );
  assert.deepEqual(
    parsed.currentItems.map(item => [item.role, item.steerRequestId ?? null]),
    [["assistant", null], ["user", reqInWindow], ["assistant", null]],
  );

  // 2. Partial tail window [200_000, 300_000) without any live cursor (re-entered view):
  const partial: Record<string, InlineUserTurnWindow> = {
    "exec-1": {
      complete: false,
      start: 200_000,
      end: 300_000,
      texts: [],
      turns: [{ text: "COMPLETELY_REWRITTEN_BY_EXTENSION", offset: 250_000, requestId: reqInWindow }],
      steerOffsets: {
        [reqEarlier]: 10_000,
        [reqInWindow]: 250_000,
        [reqBeyond]: 305_000,
      },
      steerOffsetsAuthoritative: true,
    },
  };
  const earlier = steer("e1", "original 1", "exec-1", { steerRequestId: reqEarlier });
  const inWindow = steer("e2", "original 2", "exec-1", { steerRequestId: reqInWindow });
  const unread = steer("e3", "original 3", "exec-1", { steerRequestId: reqUnread });
  const unreadImage = steer("e4", "original 4", "exec-1", {
    steerRequestId: reqUnread,
    images: [{ type: "image", mimeType: "image/png", data: "abc" }],
  });
  const beyond = steer("e5", "original 5", "exec-1", { steerRequestId: reqBeyond });

  assert.equal(isPendingSteer(earlier, partial), false, "an indexed turn outside the window has no queue actions");
  assert.equal(steerFallbackPosition(earlier, partial, true, true), "before");
  assert.equal(steerFallbackPosition(inWindow, partial, true, true), null);
  assert.equal(steerFallbackPosition(beyond, partial, true, true), "after");
  assert.equal(steerFallbackPosition(unread, partial, true, true), "after",
    "unread steer on a >256KB partial tail stays at tail after re-entering");
  assert.equal(steerFallbackPosition(unreadImage, partial, true, true), "after",
    "unread image steer on a >256KB partial tail stays at tail after re-entering");
  assert.equal(steerFallbackPosition(earlier, partial, false), "before");
  assert.equal(steerFallbackPosition(inWindow, partial, false), null);
  assert.equal(steerFallbackPosition(unread, partial, false, false), "before",
    "a collapsed stopped attempt still owns its fallback card until withdrawal");
});

test("skipLeadingUserTurn preserves a mid-log user turn when leadingFragment is true", () => {
  const rpcLines = [
    JSON.stringify({ type: "message_start", message: { role: "user", content: [{ type: "text", text: "mid-log steer" }] } }),
    JSON.stringify({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "mid-log steer" }] } }),
    JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "reply" }] } }),
  ];
  const parsedRpc = parseTranscriptChunkLines(
    rpcLines,
    [],
    new Map(),
    {
      source: "output", byteOffset: 4096, leadingFragment: true, inTagThinking: false,
      inFinalResponse: false, finalResponseSuppressed: false, seenFirstUser: false,
      pendingUserStart: false, assistantStartIndex: 0, userMessageStarts: new Set(), compacting: false,
    },
    { showUserTurns: true, skipFirstUser: false, skipLeadingUserTurn: true, userTurnTexts: ["mid-log steer"] },
  );
  assert.deepEqual(
    parsedRpc.currentItems.map(item => [item.role, item.content]),
    [["user", "mid-log steer"], ["assistant", "reply"]],
  );

  const sessionLines = [
    JSON.stringify({ type: "message", id: "u1", message: { role: "user", content: [{ type: "text", text: "session steer" }] } }),
    JSON.stringify({ type: "message", id: "a1", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } }),
  ];
  const parsedSession = parseTranscriptChunkLines(
    sessionLines,
    [],
    new Map(),
    {
      source: "output", byteOffset: 4096, leadingFragment: true, inTagThinking: false,
      inFinalResponse: false, finalResponseSuppressed: false, seenFirstUser: false,
      pendingUserStart: false, assistantStartIndex: 0, userMessageStarts: new Set(), compacting: false,
    },
    { showUserTurns: true, skipFirstUser: false, skipLeadingUserTurn: true, userTurnTexts: ["session steer"] },
  );
  assert.deepEqual(
    parsedSession.currentItems.map(item => [item.role, item.content]),
    [["user", "session steer"], ["assistant", "ok"]],
  );
});
