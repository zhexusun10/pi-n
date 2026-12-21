import assert from "node:assert/strict";
import test from "node:test";
import { projectLiveSteerWithdrawals, projectWithdrawnSteers, isPendingSteer, isUncommittedSteer, liveSteerConsumed, steerFallbackPosition, type InlineUserTurnWindow, type LiveSteerMarker } from "../src/lib/pendingSteers.ts";
import { nextSteerPosition, numberSteers } from "../src/lib/steerPositions.ts";
import { matchRequestedUserTurn, stripPiImageDimensionHints } from "../src/services/plannerText.ts";
import { parseTranscriptChunkLines } from "../src/services/transcriptParser.ts";
import { ComposerDrafts } from "../src/services/composerDrafts.ts";
import { ambientHookSummary } from "../src/services/ambientHookMessage.ts";
import { inlineSteerKey, newExecutionSteer, nodeInstructionText, nodeSteerReceipts, steerRollbackKey } from "../src/lib/steerDelivery.ts";
import { emptySnapshot, type ChatMessage } from "../src/types.ts";

const steer = (id: string, text: string, executionId: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id, parentId: null, role: "user", text, node: "task", executionId, delivery: "steered", ...extra,
});
const window = (texts: string[], complete = true): Record<string, InlineUserTurnWindow> => ({ "exec-1": { texts, complete } });

test("node receipts correlate by execution and request, including late confirmations", () => {
  const base = { type: "node_steer_status", timestamp: 1, execution_id: "exec-1", request_id: "one" };
  const receipt = nodeSteerReceipts([
    { ...base, sequence: 1, status: "unknown" },
    { ...base, sequence: 2, status: "consumed" },
    { ...base, sequence: 3, status: "failed", request_id: "two" },
  ]);
  assert.equal(receipt(steer("a", "same", "exec-1", { steerRequestId: "one" }))?.status, "consumed");
  assert.equal(receipt(steer("b", "same", "exec-1", { steerRequestId: "two" }))?.status, "failed");
  assert.equal(receipt(steer("c", "same", "exec-2", { steerRequestId: "one" })), undefined);
  assert.equal(receipt(steer("legacy", "same", "exec-1")), undefined);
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
  ];
  const cards = [steer("a", "same", "first", { steerRequestId: "1" }),
    steer("b", "same", "second", { steerRequestId: "2" }), steer("c", "same", "first", { steerRequestId: "5" })];
  const live = cards.map(row => ({ key: inlineSteerKey(row)!, executionId: row.executionId!, text: row.text,
    afterOffset: 0, requestId: row.steerRequestId, occurrence: 1 }));
  const projected = projectWithdrawnSteers({ ...emptySnapshot, events }, cards);
  assert.deepEqual(projected.state.events.map(event => event.sequence), [2, 3, 4, 5]);
  assert.deepEqual(projected.messages.map(message => message.id), ["b", "c"]);
  assert.deepEqual(projectLiveSteerWithdrawals(live, events, new Set()), live.slice(1));
});

test("new steers count accepted and local copies once and keep attachments out of pause recovery", () => {
  const execution = "exec-1";
  const images = [{ type: "image" as const, mimeType: "image/png", data: "abc" }];
  const sent = (sequence: number) => ({ type: "steered", sequence, timestamp: sequence, execution_id: execution,
    request_id: String(sequence), instruction: "same" });
  const events = [sent(1), { ...sent(2), images }, { ...sent(3), execution_id: "other" }];
  const messages = [
    steer("copy", "[@task] same", execution, { steerRequestId: "1" }),
    steer("pending", "same", execution, { steerRequestId: "4" }),
    steer("pending image", "same", execution, { steerRequestId: "5", images }),
  ];
  assert.deepEqual(nextSteerPosition(events, messages, execution, steer("more", "same", execution)),
    { inlineSteerOrdinal: 4, steerOrdinal: 2 });
  const photo = nextSteerPosition(events, messages, execution, steer("photo", "same", execution, { images }));
  assert.equal(photo.inlineSteerOrdinal, 4);
  assert.equal(photo.steerOrdinal, undefined);
});

test("rewritten duplicates are numbered by their recorded submissions after multiple withdrawals", () => {
  const sent = (sequence: number) => ({ type: "steered", sequence, timestamp: sequence, execution_id: "exec-1",
    request_id: String(sequence), instruction: "original" });
  const recall = (sequence: number, message: number) => ({ type: "steers_withdrawn", sequence, timestamp: sequence,
    execution_id: "exec-1", message_sequences: [message] });
  const events = [sent(1), sent(2), recall(3, 1), sent(4), recall(5, 2), sent(6)];
  const local = steer("later", "rewritten", "exec-1", { steerRequestId: "6" });
  const [row] = projectWithdrawnSteers({ ...emptySnapshot, events }, [local]).messages;
  assert.equal(row.inlineSteerOrdinal, 1);
  assert.equal(row.steerOrdinal, 1);
  const live = (index: number) => ({ key: `exec-1\u0000original\u0000${index}`, executionId: "exec-1", text: "original",
    afterOffset: 100, occurrence: index + 1 });
  const markers = projectLiveSteerWithdrawals([live(0), live(1)], events, new Set([1]));
  assert.deepEqual(markers, [live(0)]);
});

test("confirmed withdrawals remove only their exact optimistic duplicate and renumber resends", () => {
  const events = [1, 2, 3].map(sequence => ({ type: "steered", sequence, timestamp: sequence,
    execution_id: "exec-1", instruction: "again", request_id: `request-${sequence}` }));
  const source = { ...emptySnapshot, events: [...events,
    { type: "steers_withdrawn", sequence: 4, timestamp: 4, execution_id: "exec-1", message_sequences: [2] }] };
  const messages = numberSteers([steer("first", "again", "exec-1", { steerRequestId: "request-1" }),
    steer("withdrawn", "again", "exec-1", { steerRequestId: "request-2" }),
    steer("resent", "again", "exec-1", { steerRequestId: "request-3" }), steer("other", "again", "exec-2")]);
  const projected = projectWithdrawnSteers(source, messages);
  assert.deepEqual(projected.messages.map(message => [message.id, message.inlineSteerOrdinal]), [["first", 0], ["resent", 1], ["other", 0]]);
  assert.deepEqual(projected.state.events.map(event => event.sequence), [1, 3, 4]);
  assert.equal(isUncommittedSteer(projected.messages[1], window(["again"])), true);
  assert.equal(isUncommittedSteer(projected.messages[1], window(["again", "again"])), false);
  assert.equal(source.events.length, 4, "projection never rewrites durable history");
  assert.equal(projectWithdrawnSteers(source, []).state.events.length, 3, "reload hides the withdrawn card without local state");
});

test("Merger edits and version resends have fresh, withdrawable delivery identities", () => {
  const original: ChatMessage = { id: "event-1", role: "user", text: "old", node: "merge:join", executionId: "exec-1",
    delivery: "steered", steerRequestId: "old-request", steerOrdinal: 7, inlineSteerOrdinal: 8,
    versions: [{ id: "version-1", text: "old", timestamp: 1 }], currentVersionIndex: 0 };
  const copy = newExecutionSteer({ ...original, text: "edited" }, "exec-1", "new-request");
  assert.equal(copy.steerRequestId, "new-request");
  assert.equal(copy.delivery, "steered");
  assert.equal(copy.steerOrdinal, undefined);
  assert.equal(copy.inlineSteerOrdinal, undefined);
  assert.equal(copy.versions, original.versions);
  const source = { ...emptySnapshot, events: [
    { type: "steered", sequence: 1, timestamp: 1, execution_id: "exec-1", instruction: "old", request_id: "old-request" },
    { type: "steered", sequence: 2, timestamp: 2, execution_id: "exec-1", instruction: "edited", request_id: "new-request" },
    { type: "steers_withdrawn", sequence: 3, timestamp: 3, message_sequences: [1] },
  ] };
  assert.equal(projectWithdrawnSteers(source, [copy]).messages.length, 1, "the old event-shaped UI ID cannot override the new request ID");
  source.events.push({ type: "steers_withdrawn", sequence: 4, timestamp: 4, message_sequences: [2] });
  assert.deepEqual(projectWithdrawnSteers(source, [copy]).messages, []);
  assert.notEqual(newExecutionSteer(original, "exec-1").steerRequestId, newExecutionSteer(original, "exec-1").steerRequestId);
  assert.equal(original.steerRequestId, "old-request", "history must not be mutated");
});

test("pause rollback keeps the same identity before and after withdrawal renumbers duplicates", () => {
  const events = [1, 2, 3].map(sequence => ({ type: "steered", sequence, timestamp: sequence,
    execution_id: "exec-1", instruction: "again", request_id: `request-${sequence}` }));
  const source = { ...emptySnapshot, events: [...events,
    { type: "steers_withdrawn", sequence: 4, timestamp: 4, message_sequences: [2] }] };
  const raw = steer("latest", "again", "exec-1", { steerRequestId: "request-3", steerOrdinal: 2, inlineSteerOrdinal: 2 });
  const projected = projectWithdrawnSteers(source, [raw]).messages[0];
  assert.equal(projected.steerOrdinal, 1);
  assert.equal(steerRollbackKey(raw), steerRollbackKey(projected), "Pause must remove the raw optimistic copy, not a withdrawn predecessor");
});

test("withdrawal uses IDs even when a local copy has rewritten text or a stale ordinal", () => {
  const events = [1, 2].map(sequence => ({ type: "steered", sequence, timestamp: sequence,
    execution_id: "exec-1", instruction: "same", request_id: `request-${sequence}` }));
  const source = { ...emptySnapshot, events: [...events,
    { type: "steers_withdrawn", sequence: 3, timestamp: 3, message_sequences: [2] }] };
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
    { sequence: 4, timestamp: 4, type: "steers_withdrawn", message_sequences: [2] }], new Set());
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

test("withdrawing an Ambient Hook restores the request without its authoring guide", async () => {
  const drafts = new ComposerDrafts();
  const description = "Watch CI\n\n---\n\nOnly failures.\nTarget conversation: Script only";
  const guide = "hook.json: /data/ambient-hooks/owner/id/hook.json\nPI_N_LOCAL_DATA";
  await drafts.withdraw("task", async () => [{ text: `Ambient Hook · ${description}\n\n---\n\n${guide}` }]);
  assert.equal(drafts.get("task"), `/ambienthook ${description}`);
  const ordinary = "Ambient Hook · documentation\n\n---\n\nNot an authoring prompt";
  await drafts.withdraw("other", async () => [{ text: ordinary }]);
  assert.equal(drafts.get("other"), ordinary);
});

test("recall completion belongs to the shared draft, not the original mounted composer", async () => {
  const drafts = new ComposerDrafts();
  drafts.set("first", "original");
  drafts.set("other", "unrelated");
  const image = { type: "image" as const, data: "image", mimeType: "image/png" };
  let complete!: (messages: Array<{ text: string; images: typeof image[] }>) => void;
  const pending = drafts.withdraw("first", () => new Promise(resolve => { complete = resolve; }));
  assert.equal(drafts.recall("first").pending, true);
  assert.equal(drafts.recall("other").pending, false);
  assert.equal(drafts.withdraw("first", async () => { assert.fail("duplicate request"); }), pending);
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
    const pending = drafts.queueAction("task", async () => {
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
      if (++calls === 1) nested = drafts.queueAction("task", work, selection);
      assert.equal(drafts.recall("task").pendingAction, action);
      return [{ text: "once" }];
    };
    const original = drafts.queueAction("task", work, selection);
    await Promise.all([original, nested]);
    assert.equal(nested, original);
    assert.equal(calls, 1);
    assert.equal(drafts.get("task"), action === "withdraw" ? "once" : undefined);
    assert.equal(drafts.recall("task").pending, false);
  }
});

test("a synchronous recall error leaves the draft retryable", async () => {
  const drafts = new ComposerDrafts();
  await assert.rejects(drafts.withdraw("task", () => { throw new Error("offline"); }), /offline/);
  assert.equal(drafts.recall("task").pending, false);
  await drafts.withdraw("task", async () => [{ text: "retry" }]);
  assert.equal(drafts.get("task"), "retry");
});

test("a failed recall retries its request identity and restores its receipt only once", async () => {
  const drafts = new ComposerDrafts();
  drafts.set("view", "draft");
  const ids: string[] = [];
  await assert.rejects(drafts.withdraw("view", async id => { ids.push(id); throw new Error("response lost"); }), /response lost/);
  assert.equal(drafts.get("view"), "draft");
  assert.equal(drafts.recall("view").pending, false);
  await drafts.withdraw("view", async id => { ids.push(id); return [{ text: "queued" }]; });
  assert.equal(ids[0], ids[1]);
  assert.equal(drafts.get("view"), "draft\n\nqueued");
  await drafts.withdraw("view", async id => { ids.push(id); return []; });
  assert.notEqual(ids[1], ids[2], "only a successful receipt permits a new recall");
  assert.equal(drafts.get("view"), "draft\n\nqueued");
});

test("nodeInstructionText strips the addressing prefix", () => {
  assert.equal(nodeInstructionText("[@task] tighten the guard"), "tighten the guard");
  assert.equal(nodeInstructionText("plain instruction"), "plain instruction");
});

test("a steer absent from the transcript is uncommitted", () => {
  assert.equal(isUncommittedSteer(steer("msg-1", "[@task] run the tests", "exec-1"), {}), true);
});

test("a steer present in the transcript is committed", () => {
  const message = steer("msg-1", "[@task] run the tests", "exec-1");
  assert.equal(isUncommittedSteer(message, window(["run the tests"])), false);
});

test("an unrelated transcript turn does not commit the steer", () => {
  const message = steer("msg-1", "[@task] run the tests", "exec-1");
  assert.equal(isUncommittedSteer(message, window(["some other turn"])), true);
  assert.equal(isUncommittedSteer(message, { "exec-2": { texts: ["run the tests"], complete: true } }), true,
    "a match in another execution's transcript is not this steer");
});

test("a partially loaded transcript cannot prove a steer was consumed", () => {
  // The tail page only carries the second identical turn, so it cannot show
  // whether Pi consumed the first. Rolling the card back would resend work.
  const messages = numberSteers([steer("event-1", "again", "exec-1"), steer("msg-2", "again", "exec-1")]);
  const partial = window(["again"], false);
  assert.equal(isUncommittedSteer(messages[1], partial), false, "an unprovable turn is never rolled back");
  assert.equal(isPendingSteer(messages[1], partial), false, "a text already inline does not grow a duplicate card");
  assert.equal(isPendingSteer(messages[0], partial), false, "the loaded turn keeps both cards suppressed");
  assert.equal(isUncommittedSteer(messages[1], window(["again"])), true, "a complete window proves the later turn is unread");
});

test("attachment steers are not rolled back by the text transcript check", () => {
  assert.equal(isUncommittedSteer(steer("msg-1", "[@task] inspect this", "exec-1", { files: [{ name: "a.ts" }] }), {}), false);
  assert.equal(isUncommittedSteer(steer("msg-1", "[@task] inspect this", "exec-1", { images: [{ type: "image", mimeType: "image/png", data: "" }] }), {}), false);
});

test("non-steer turns are never treated as uncommitted steers", () => {
  assert.equal(isUncommittedSteer({ id: "msg-1", role: "user", text: "task", delivery: "node_messaged" }, {}), false);
  assert.equal(isUncommittedSteer({ id: "msg-2", role: "user", text: "task" }, {}), false);
});

test("a different receipt with the same text never consumes a pending steer", () => {
  const second = steer("next", "same", "exec-1", { steerRequestId: "second" });
  const loaded = { texts: ["same"], complete: true, turns: [{ text: "same", requestId: "first", offset: 0 }, { text: "other", offset: 5 }] };
  assert.equal(isPendingSteer(second, { "exec-1": loaded }), true);
  assert.equal(isUncommittedSteer(second, { "exec-1": loaded }), true);
  const tail = { "exec-1": { ...loaded, complete: false } };
  assert.equal(isPendingSteer(second, tail), true);
  assert.equal(isUncommittedSteer(second, tail), false, "a partial window cannot authorize pause recovery");
  const marker = { key: inlineSteerKey(second)!, executionId: "exec-1", text: "same", requestId: "second", afterOffset: 0, occurrence: 1 };
  const untagged = { ...loaded, turns: [{ text: "same", offset: 1 }] };
  assert.equal(liveSteerConsumed(marker, untagged), true, "legacy rows can still use the live occurrence");
  assert.equal(liveSteerConsumed(marker, { ...untagged, steerOffsetsAuthoritative: true, steerOffsets: {} }), false);
});

test("an earlier identical Steer does not commit or roll back a later unread occurrence", () => {
  const messages = numberSteers([steer("event-1", "again", "exec-1"), steer("msg-2", "again", "exec-1")]);
  assert.deepEqual(messages.map(message => message.steerOrdinal), [0, 1]);
  const parsed = window(["again"]);
  assert.equal(isUncommittedSteer(messages[0], parsed), false);
  assert.equal(isUncommittedSteer(messages[1], parsed), true);
  assert.equal(isPendingSteer(messages[0], parsed), false);
  assert.equal(isPendingSteer(messages[1], parsed), true);
  assert.notEqual(steerRollbackKey(messages[0]), steerRollbackKey(messages[1]));
  const accepted = numberSteers([steer("event-1", "again", "exec-1"), steer("event-2", "again", "exec-1")]);
  assert.equal(steerRollbackKey(messages[1]), steerRollbackKey(accepted[1]));
  assert.equal(isUncommittedSteer(accepted[1], window(["again", "again"])), false);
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

test("live attachments use inline cursors without changing text-only rollback ordinals", () => {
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

test("the rollback key is shared by the optimistic card and the durable event", () => {
  const optimistic = steer("msg-1", "[@task] run the tests", "exec-1");
  const durable = steer("event-9", "run the tests", "exec-1");
  assert.equal(steerRollbackKey(optimistic), steerRollbackKey(durable));
  assert.notEqual(steerRollbackKey(optimistic), steerRollbackKey(steer("event-9", "run the tests", "exec-2")),
    "a different execution must not share the key");
  assert.equal(steerRollbackKey({ id: "msg-2", role: "user", text: "task" }), null);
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
  assert.equal(matchRequestedUserTurn(expandedSkill, ["/skill:review auth.ts"]), "/skill:review auth.ts");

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

  assert.equal(steerFallbackPosition(earlier, partial, true, true), "before");
  assert.equal(steerFallbackPosition(inWindow, partial, true, true), null);
  assert.equal(steerFallbackPosition(beyond, partial, true, true), "after");
  assert.equal(steerFallbackPosition(unread, partial, true, true), "after",
    "unread steer on a >256KB partial tail stays at tail after re-entering");
  assert.equal(steerFallbackPosition(unreadImage, partial, true, true), "after",
    "unread image steer on a >256KB partial tail stays at tail after re-entering");
  assert.equal(steerFallbackPosition(earlier, partial, false, true, undefined, true), "before");
  assert.equal(steerFallbackPosition(inWindow, partial, false, true, undefined, true), null);
  assert.equal(steerFallbackPosition(unread, partial, false, false, undefined, true), null,
    "collapsing a stopped attempt cannot resurrect its undelivered card");
  assert.equal(isUncommittedSteer(earlier, partial), false);
  assert.equal(isUncommittedSteer(inWindow, partial), false);
  assert.equal(isUncommittedSteer(unread, partial), true);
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
