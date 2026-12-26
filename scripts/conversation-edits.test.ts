import assert from "node:assert/strict";
import test from "node:test";
import { createElement, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { useSelectedNodeState } from "../src/components/views/workbench/useSelectedNodeState.ts";
import { projectSerialTurns } from "../src/features/workbench/selectors/conversationProjection.ts";
import { indexExecutionEvents } from "../src/services/executionIndex.ts";
import { applySnapshotDelta, validateSnapshot } from "../src/services/snapshotDelta.ts";
import { CompletedWithoutResultError } from "../src/services/apiErrors.ts";
import { conversationApi } from "../src/services/backend/conversation.ts";
import { useConversationEdits } from "../src/hooks/useConversationEdits.ts";
import { plannerHistoryMessage } from "../src/services/plannerUserTurns.ts";
import { freshSegmentState } from "../src/services/planningSegments.ts";
import { parseTranscriptChunkLines } from "../src/services/transcriptParser.ts";
import { applyHydratedCardPatches, extractHydratedCardPatches } from "../src/services/cardHydration.ts";
import { executionFixture } from "./fixtures/execution.ts";
import { defaultConfig, emptySnapshot, type ImageAttachment } from "../src/types.ts";

type Options = Parameters<typeof useConversationEdits>[0];
const message = { id: "msg-initial-goal", parentId: null, role: "user" as const, text: "Original" };
const state = { ...emptySnapshot, runId: "run", approved: true, phase: "completed",
  originalGoal: message.text, graph: { nodes: [{ id: "task", task: message.text }], edges: [] } };

test("a history-only delta removes stale messages from the mounted node conversation", () => {
  const history = { retiredIds: [], prefixes: [], editSequences: [], removedInputSequences: [] };
  const before = validateSnapshot({ ...state, planType: "graph", executionHistory: history, events: [
    { type: "node_messaged", node: "task", sequence: 1, timestamp: 1, instruction: "retired" },
  ] });
  const after = applySnapshotDelta(before, "a", "b", {
    baseVersion: "a", version: "b", afterSequence: 1, events: [], removed: [],
    set: { executionHistory: { ...history, removedInputSequences: [1] } },
  });
  const options = { selected: "task", selectedMergerId: "", attemptId: "", pendingRequest: false,
    config: defaultConfig, envOverrides: {}, compactingAttempts: {}, effectiveMessages: [] };
  const turns: string[][] = [];
  function Harness() {
    const [snapshot, setSnapshot] = useState(before);
    const { nodeTurns } = useSelectedNodeState({ ...options, state: snapshot, index: indexExecutionEvents(snapshot) });
    turns.push(nodeTurns.flatMap(turn => turn.userMessage?.text ?? []));
    if (snapshot === before) setSnapshot(after);
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  assert.deepEqual(turns, [["retired"], []]);
});

function fixture(overrides: Partial<Options>) {
  let actions!: ReturnType<typeof useConversationEdits>;
  const errors: string[] = [], effects: string[] = [];
  function Harness() {
    actions = useConversationEdits({
      conversation: conversationApi, state, routeType: "serial", selected: "", selectedMergerId: "", sessionEntries: [message], effectiveMessages: [message],
      isBootstrapReady: true, repository: "/project", repositoryBlocked: false, plannerRunning: false, active: false,
      foregroundGeneration: { current: 0 },
      setSelectedMergerId: () => { effects.push("merger"); },
      setSessionEntries: () => { effects.push("messages"); }, setGoal: () => { effects.push("goal"); },
      cancelEdit: () => { effects.push("cancel"); }, setError: error => { errors.push(error); },
      startPlanGoal: () => { effects.push("plan"); return { accepted: true, completion: Promise.resolve(true) }; },
      requireRepository: async () => { effects.push("repository"); },
      acceptConversationSnapshot: () => { effects.push("snapshot"); return true; },
      resumeAcceptedConversation: async receipt => { effects.push("resume"); return receipt; },
      run: async work => { effects.push("run"); return (await work()) !== false; },
      ...overrides,
    });
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  return { actions, errors, effects };
}

for (const reason of ["invalid repository", "running initial turn", "unavailable initial turn"]) {
  test(`a rejected edit reports failure and retains its draft for ${reason}`, async () => {
    const overrides: Partial<Options> = reason === "invalid repository" ? { repositoryBlocked: true, repositoryError: "Offline" }
      : { state: { ...state, executions: reason === "running initial turn" ?
        [executionFixture({ id: "active", status: "running", completedAt: null })] : [] } };
    const { actions, errors, effects } = fixture(overrides);
    const accepted = await actions.handleEditMessageSubmit(message, "Replacement");
    assert.equal(accepted, false, "transcript editors close unless submission explicitly returns false");
    assert.equal(errors.length, 1);
    assert.deepEqual(effects, [], "a rejected edit does not close or mutate the conversation");
  });
}

test("a rejected fresh-Run preflight does not replace the initial turn or clear the editor", async () => {
  const { actions, effects } = fixture({ state: { ...state, approved: false },
    startPlanGoal: () => ({ accepted: false, completion: Promise.resolve(false) }) });
  assert.equal(await actions.handleEditMessageSubmit(message, "Replacement"), false);
  assert.deepEqual(effects, []);
});

for (const version of [undefined, 0]) {
  test(`Merger ${version === undefined ? "edit" : "version switch"} verifies the original request after a lost reply`, async t => {
    const prior = executionFixture({ id: "prior", node: "merge:task", status: "failed" });
    const next = { ...prior, id: "fresh", status: "running" };
    const input = { ...message, id: "event-3", node: prior.node, executionId: prior.id, conversationKind: "merger" as const,
      steerRequestId: "old", versions: [{ id: "v1", text: "Retry", timestamp: 1 }] };
    const graph = { ...state, planType: "graph" as const, phase: "needs_attention", mergers: [prior] };
    const requests: string[] = [];
    let scenario = "";
    t.mock.method(conversationApi, "control", async (action: string, fields: Record<string, string>) => {
      assert.equal(action, "continue_merger");
      assert.equal(fields.executionId, prior.id);
      assert.equal(fields.instruction, "Retry");
      assert.ok(fields.requestId && fields.requestId !== input.steerRequestId);
      requests.push(fields.requestId);
      throw new CompletedWithoutResultError();
    });
    t.mock.method(conversationApi, "snapshotForRun", async () => ({ ...graph,
      mergers: scenario === "later" ? [prior, next, { ...next, id: "later" }] : [prior, next], events: [
      { type: "merger_continued", sequence: 4, timestamp: 4, node: prior.node, execution_id: next.id, instruction: "Retry",
        previous_execution_id: scenario === "owner" ? "other" : prior.id,
        request_id: scenario === "request" ? input.steerRequestId : requests.at(-1) },
    ] }));
    for (scenario of ["current", "later", "owner", "request"]) {
      const mismatch = scenario === "owner" || scenario === "request";
      const { actions, errors, effects } = fixture({ state: graph, routeType: "graph", selected: "task",
        selectedMergerId: prior.id, sessionEntries: [message, input] });
      const before = requests.length;
      assert.equal(await actions.handleEditMessageSubmit(input, "Retry", version), !mismatch);
      assert.equal(requests.length, before + 1, "read-back never replays the write");
      assert.equal(errors.length, mismatch ? 1 : 0);
      assert.deepEqual(effects.filter(effect => effect !== "run" && effect !== "repository"),
        mismatch ? [] : scenario === "later" ? ["snapshot", "cancel"] : ["snapshot", "cancel", "resume", "merger"]);
    }
    assert.equal(new Set(requests).size, requests.length);
  });
}

test("a lost live Merger edit response reports its scoped rejection and keeps the editor open", async t => {
  const writer = executionFixture({ id: "running", node: "merger", status: "running", completedAt: null });
  const input = { ...message, id: "event-3", node: writer.node, executionId: writer.id, conversationKind: "merger" as const };
  const graph = { ...state, planType: "graph" as const, phase: "merging", mergers: [writer] };
  const { actions, errors, effects } = fixture({ state: graph, routeType: "graph", selected: "merger",
    selectedMergerId: writer.id, sessionEntries: [message, input] });
  let requestId: string;
  t.mock.method(conversationApi, "control", async (action: string, fields: Record<string, string>) => {
    assert.equal(action, "steer");
    requestId = fields.requestId;
    throw new CompletedWithoutResultError();
  });
  t.mock.method(conversationApi, "snapshotForRun", async () => ({ ...graph, events: [
    { type: "steered", sequence: 4, timestamp: 4, node: writer.node, execution_id: writer.id, request_id: requestId, instruction: "Retry" },
    { type: "node_steer_status", sequence: 5, timestamp: 5, execution_id: writer.id, request_id: requestId, status: "failed", error: "rejected by writer" },
  ] }));
  assert.equal(await actions.handleEditMessageSubmit(input, "Retry"), false);
  assert.match(errors[0], /rejected by writer/);
  assert.deepEqual(effects, ["run", "repository"]);
});

test("Planner edits and version switches keep the selected turn's slash intent on replacement", async t => {
  const text = '/goal discuss this';
  const original = { ...message, text, versions: [{ id: 'v1', text, timestamp: 1 }] };
  const graph = { ...state, planType: 'graph' as const, planningId: 'plan', originalGoal: text, graph: state.graph };
  let literal: boolean | undefined;
  t.mock.method(conversationApi, 'editPlanner', async ({ instruction }: { instruction: string }) => ({ ...graph,
    events: [{ type: 'planner_conversation_edited', instruction, literal_slash: literal, sequence: 3, timestamp: 10, first_turn: true }] }));
  for (const version of [undefined, 0]) {
    for (literal of [true, false, undefined]) {
      const launches: Array<boolean | undefined> = [];
      const { actions } = fixture({ state: graph, routeType: 'graph', sessionEntries: [original], effectiveMessages: [original],
        startPlanGoal: (_, options) => { launches.push(options.literalSlash); return { accepted: true, completion: Promise.resolve(true) }; } });
      assert.equal(await actions.handleEditMessageSubmit(original, `${text} again`, version), true);
      assert.deepEqual(launches, [literal ?? true]);
    }
  }
});

test("editing an untagged Planner extension row sends its original byte cursor after summary or card hydration", async t => {
  const graph = { ...state, planType: "graph" as const, planningId: "later" };
  const user = { role: "user", content: "Original", timestamp: 42 };
  const line = (row: object) => JSON.stringify(row);
  const opening = line({ type: "message_start", message: user });
  const detail = { type: "message_end", message: { role: "assistant",
    content: [{ type: "thinking", thinking: "中文🚀".repeat(100) }] } };
  const range = [Buffer.byteLength(opening + "\n"), Buffer.byteLength(opening + "\n" + line(detail) + "\n")];
  const projected = [opening, line({ ...detail, piNRawRange: range, message: { role: "assistant",
    content: [{ type: "thinking", thinking: "", piNBodyOmitted: true }] } }),
    line({ type: "message_start", piNByteOffset: range[1], message: user })];
  const calls: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.ok(url.endsWith("/edit_planner"));
    calls.push(JSON.parse(String(init.body)));
    return Response.json({ result: { ...graph, events: [
      { type: "planner_conversation_edited", sequence: 3, timestamp: 50, first_turn: false,
        old_instruction: user.content, instruction: "replacement", planner_cut: {
          prefix: { planning_id: "earlier", end_offset: range[1] }, removed_input_sequences: [], removed_planning_ids: [],
        } },
    ] } });
  });
  for (const projection of ["summary", "cards"] as const) {
    const segment = freshSegmentState({ source: "earlier", startOffset: 0, text: projected.join("\n") });
    const { currentItems } = parseTranscriptChunkLines(projected, [], new Map(), segment,
      { showUserTurns: true, skipFirstUser: false });
    const patches = extractHydratedCardPatches(line({ ...detail, piNRawRange: range }), currentItems, segment.source);
    const rows = applyHydratedCardPatches(currentItems, patches);
    assert.equal(rows[1].content, detail.message.content[0].thinking);
    const end = range[1] + Buffer.byteLength(opening + "\n");
    const selected = plannerHistoryMessage(graph.runId, rows[2], new Map([[segment.source,
      { text: segment.text, start: 0, end, total: end, settled: true, projection }]]));
    const { actions, effects } = fixture({ state: graph, routeType: "graph" });
    assert.equal(await actions.handleEditMessageSubmit(selected, "replacement"), true);
    assert.equal(effects.filter(step => step === "plan").length, 1);
    assert.deepEqual(calls.at(-1), { runId: graph.runId, planningId: "earlier", userTurnOffset: range[1],
      messageTimestamp: 42, oldText: "Original", instruction: "replacement", hasImages: false, compact: true, detail: "metadata" });
  }
});

test("a missing or stale Planner edit receipt cannot roll back the conversation or launch the replacement", async t => {
  const graph = { ...state, planType: "graph" as const, planningId: "plan", events: [
    { type: "planner_conversation_edited", sequence: 3, timestamp: 10, first_turn: true, instruction: "Replacement" },
  ] };
  t.mock.method(conversationApi, "editPlanner", async () => graph);
  const { actions, effects } = fixture({ state: graph, routeType: "graph" });
  assert.equal(await actions.handleEditMessageSubmit(message, "Replacement"), false);
  assert.ok(!effects.some(step => ["messages", "goal", "plan", "cancel"].includes(step)));
});

test("an accepted branch updates its turn without waiting for a paused Run to resume", async t => {
  const receipt = { ...state, paused: true, executions: [executionFixture({ id: "first" })] };
  const resuming = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
  t.mock.method(conversationApi, 'editNode', async () => receipt);
  const { actions, effects } = fixture({ state: receipt, resumeAcceptedConversation: async () => {
    resuming.resolve(); await gate.promise; return receipt;
  } });
  const edit = actions.handleEditMessageSubmit(message, "Replacement");
  await resuming.promise;
  assert.deepEqual(effects, ["run", "repository", "snapshot", "goal", "messages", "cancel"]);
  gate.resolve();
  assert.equal(await edit, true);
});

for (const fails of [false, true]) {
  test(`leaving a conversation retires a delayed edit preflight ${fails ? "failure" : "success"}`, async () => {
    const gate = Promise.withResolvers<void>();
    const generation = { current: 0 };
    const { actions, errors, effects } = fixture({ routeType: "graph", state: { ...state, planningId: "plan" },
      foregroundGeneration: generation, requireRepository: () => gate.promise });
    const edit = actions.handleEditMessageSubmit(message, "Replacement");
    generation.current++;
    if (fails) gate.reject(new Error("Old workspace unavailable"));
    else gate.resolve();
    assert.equal(await edit, false);
    assert.deepEqual(errors, []);
    assert.deepEqual(effects, []);
  });
}

test("retrying the opening Direct message uses the accepted edit time and preserves the original version time", async t => {
  const original = { ...message, timestamp: 1000 };
  const receipt = { ...state, executions: [executionFixture({ id: "first" })],
    events: [{ sequence: 2, timestamp: 2000, type: "conversation_edited", target: "task", first_turn: true }] };
  t.mock.method(conversationApi, "editNode", async () => receipt);
  let entries = [original] as Options["sessionEntries"];
  const { actions } = fixture({ state: { ...receipt, events: [] }, sessionEntries: entries,
    setSessionEntries: next => { entries = typeof next === "function" ? next(entries) : next; } });
  assert.equal(await actions.handleEditMessageSubmit(original, original.text), true);
  assert.equal(entries[0].timestamp, 2000);
  assert.deepEqual(entries[0].versions?.map(version => version.timestamp), [1000, 2000]);
});

test("Direct same-text opening versions use the same executions before and after reload", async t => {
  const first = executionFixture({ id: "first" });
  const next = executionFixture({ id: "replacement", revision: 2, startedAt: 5, completedAt: 6 });
  const before: Options["state"] = { ...state, planType: "serial", executions: [first], events: [
    { sequence: 1, timestamp: 1, type: "started", execution: first },
  ] };
  // The edit commits before its replacement has an execution ID.
  const receipt: Options["state"] = { ...before, supersededExecutionIds: [first.id], events: [...before.events,
    { sequence: 2, timestamp: 3, type: "conversation_edited", target: "task", nodes: ["task"], first_turn: true,
      from_execution_id: first.id, from_event_sequence: 1, old_instruction: message.text, instruction: message.text },
  ] };
  const after: Options["state"] = { ...receipt, executions: [first, next], events: [...receipt.events,
    { sequence: 3, timestamp: 5, type: "started", execution: next },
  ] };
  const edit = t.mock.method(conversationApi, "editNode", async (_input: Parameters<typeof conversationApi.editNode>[0]) => receipt);
  const files = [{ name: "notes.txt", type: "text/plain", size: 42 }];
  const original = { ...message, timestamp: 1000, files };
  let entries: Options["sessionEntries"] = [original];
  const { actions } = fixture({ state: before, sessionEntries: entries, setSessionEntries: update => {
    entries = typeof update === "function" ? update(entries) : update;
  } });
  assert.equal(await actions.handleEditMessageSubmit(original, original.text), true);
  const pending = projectSerialTurns({ state: receipt, index: indexExecutionEvents(receipt), effectiveMessages: entries },
    state.graph.nodes[0], [])[0].userMessage;
  assert.deepEqual(pending.versions?.map(v => v.executionId), ["first", undefined]);
  assert.deepEqual(pending.files, files, "the edit receipt owns metadata even before Started");
  const index = indexExecutionEvents(after);
  const unrelated = { ...entries[0], versions: entries[0].versions?.map((version, i) => i
    ? { ...version, images: [{ type: "image" as const, mimeType: "image/png", data: "AAAA" }] }
    : { ...version, executionId: "foreign" }) };
  const stale = projectSerialTurns({ state: after, index, effectiveMessages: [unrelated] }, state.graph.nodes[0], [next]);
  assert.deepEqual(stale[0].userMessage.versions?.map(v => v.files), [undefined, undefined]);
  for (const effectiveMessages of [entries, []]) {
    const [turn] = projectSerialTurns({ state: after, index, effectiveMessages }, state.graph.nodes[0], [next]);
    assert.deepEqual(turn.userMessage.versions?.map(v => v.executionId), ["first", "replacement"]);
    assert.deepEqual(turn.userMessage.versions?.map(v => v.timestamp), effectiveMessages.length ? [1000, 3] : [1, 3]);
    assert.deepEqual(turn.userMessage.versions?.map(v => v.files), effectiveMessages.length ? [files, files] : [undefined, undefined]);
    const again = fixture({ state: after, sessionEntries: effectiveMessages, effectiveMessages });
    assert.equal(await again.actions.handleEditMessageSubmit(turn.userMessage, message.text, 0), true);
    assert.equal(edit.mock.calls.at(-1)?.arguments[0].executionId, "first");
  }
});

test("Direct inline managed mentions stay hidden but survive unchanged and rewritten follow-ups", async t => {
  const path = "@/data/attachment-inputs/00000000-0000-4000-8000-000000000001/notes.txt";
  const text = `Read ${path} before [README.md](./README.md)`;
  const input = { ...message, id: "user", node: "task", executionId: "follow", text };
  const receipt = { ...state, executions: [executionFixture({ id: "follow" })] };
  const edit = t.mock.method(conversationApi, "editNode", async (_input: Parameters<typeof conversationApi.editNode>[0]) => receipt);
  const { actions } = fixture({ state: receipt, sessionEntries: [message, input] });
  const body = "Read before [README.md](./README.md)";
  assert.equal(await actions.handleEditMessageSubmit(input, body), true);
  assert.equal(await actions.handleEditMessageSubmit(input, body + " now"), true);
  assert.deepEqual(edit.mock.calls.map(call => [call.arguments[0].oldText, call.arguments[0].instruction]),
    [[text, text], [text, `${path} ${body} now`]]);
});

test("Direct follow-up edits keep the exact original payload and reattach only the file prefix", async t => {
  const prefix = "@/data/attachment-inputs/00000000-0000-4000-8000-000000000001/notes.txt ";
  const body = "[@scope/pkg] Read [notes.txt](./notes.txt)";
  const input = { ...message, id: "user", node: "task", executionId: "follow", text: prefix + body };
  const receipt = { ...state, executions: [executionFixture({ id: "follow" })] };
  const edit = t.mock.method(conversationApi, "editNode", async (_input: Parameters<typeof conversationApi.editNode>[0]) => receipt);
  const { actions } = fixture({ state: receipt, sessionEntries: [message, input] });
  assert.equal(await actions.handleEditMessageSubmit(input, body + " now"), true);
  const { instruction, oldText } = edit.mock.calls[0].arguments[0];
  assert.equal(oldText, input.text);
  assert.equal(instruction, input.text + " now");
});

test("an unchanged message retries from its original turn even when later turns have the same text", async t => {
  const executions = ["first", "later"].map((id, index) => executionFixture({ id, attempt: index + 1, startedAt: index + 1, completedAt: index + 2 }));
  const receipt = { ...state, executions };
  const turn = { ...message, id: "steer", node: "task", executionId: "first", userTurnOffset: 128 };
  const edit = t.mock.method(conversationApi, "editNode", async () => receipt);
  const { actions, effects } = fixture({ state: receipt, sessionEntries: [message, turn, { ...turn, id: "next", executionId: "later" }] });
  assert.equal(await actions.handleEditMessageSubmit(turn, turn.text, undefined, []), true);
  assert.equal(edit.mock.callCount(), 1);
  assert.deepEqual(edit.mock.calls[0].arguments[0], {
    runId: "run", node: "task", executionId: "first", userTurnOffset: 128,
    oldText: turn.text, instruction: turn.text, images: undefined,
  });
  assert.deepEqual(effects, ["run", "repository", "snapshot", "messages", "cancel", "resume"]);
});

test("switching an opening back to its image-only version replaces the cached edit and index", async t => {
  const images: ImageAttachment[] = [{ type: "image", mimeType: "image/png", data: "AAAA" }];
  const original = { id: "v1", text: "", executionId: "first", images, timestamp: 1 };
  const edited = { ...message, versions: [original, { id: "v2", text: message.text, timestamp: 2 }], currentVersionIndex: 1 };
  const prior = { ...state, executions: [executionFixture({ id: "first" })] };
  const receipt = { ...prior, events: [{ sequence: 3, timestamp: 3, type: "conversation_edited", target: "task",
    first_turn: true, instruction: "", images, selected_version: 0 }] };
  t.mock.method(conversationApi, "editNode", async () => receipt);
  let entries: Options["sessionEntries"] = [edited];
  const { actions } = fixture({ state: prior, sessionEntries: entries,
    setSessionEntries: next => { entries = typeof next === "function" ? next(entries) : next; } });
  assert.equal(await actions.handleEditMessageSubmit({ ...edited, images }, "", 0), true);
  assert.equal(entries[0].text, "");
  assert.deepEqual(entries[0].images, images);
  assert.equal(entries[0].currentVersionIndex, 0);
});

test("an image-only edit sends empty text but removing the last image rejects an empty edit", async t => {
  const receipt = { ...state, executions: [executionFixture({ id: "first" })] };
  const images: ImageAttachment[] = [{ type: "image", mimeType: "image/png", data: "AAAA" }];
  const edit = t.mock.method(conversationApi, "editNode", async (_input: Parameters<typeof conversationApi.editNode>[0]) => receipt);
  const { actions } = fixture({ state: receipt });
  assert.equal(await actions.handleEditMessageSubmit({ ...message, images }, " ", undefined, []), false);
  assert.equal(await actions.handleEditMessageSubmit(message, " ", undefined, images), true);
  assert.equal(edit.mock.callCount(), 1);
  assert.equal(edit.mock.calls[0].arguments[0].instruction, "");
  assert.deepEqual(edit.mock.calls[0].arguments[0].images, images);
});

test("unchanged text retries with original, added or removed images", async () => {
  const existingImage: ImageAttachment = { type: "image", mimeType: "image/png", data: "AAAA", name: "old.png" };
  const pastedImage: ImageAttachment = { type: "image", mimeType: "image/png", data: "BBBB", name: "pasted.png" };
  const messageWithImage = { ...message, images: [existingImage] };
  const submitted: Array<ImageAttachment[] | undefined> = [];
  const unapprovedState = { ...state, approved: false, runId: "" };

  const { actions, effects } = fixture({
    state: unapprovedState,
    sessionEntries: [messageWithImage],
    effectiveMessages: [messageWithImage],
    startPlanGoal: (_goal, options) => {
      submitted.push(options.images);
      effects.push("plan");
      return { accepted: true, completion: Promise.resolve(true) };
    },
  });

  await actions.handleEditMessageSubmit(messageWithImage, messageWithImage.text, undefined, [existingImage]);
  assert.deepEqual(submitted, [[existingImage]]);
  assert.deepEqual(effects, ["plan", "cancel"]);

  // Unchanged text + added pasted image submits both images.
  submitted.length = 0;
  effects.length = 0;
  await actions.handleEditMessageSubmit(messageWithImage, messageWithImage.text, undefined, [existingImage, pastedImage]);
  assert.deepEqual(submitted, [[existingImage, pastedImage]]);
  assert.ok(effects.includes("plan"));

  // Unchanged text + removed all images submits undefined images.
  submitted.length = 0;
  effects.length = 0;
  await actions.handleEditMessageSubmit(messageWithImage, messageWithImage.text, undefined, []);
  assert.deepEqual(submitted, [undefined]);
  assert.ok(effects.includes("plan"));
});
