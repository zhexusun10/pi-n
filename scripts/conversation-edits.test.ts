import assert from "node:assert/strict";
import test from "node:test";
import { createElement, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { useSelectedNodeState } from "../src/components/views/workbench/useSelectedNodeState.ts";
import { canEditFollowUp, projectSerialTurns } from "../src/features/workbench/selectors/conversationProjection.ts";
import { indexExecutionEvents } from "../src/services/executionIndex.ts";
import { applySnapshotDelta, validateSnapshot } from "../src/services/snapshotDelta.ts";
import { ApiRequestError, CompletedWithoutResultError } from "../src/services/apiErrors.ts";
import { conversationApi } from "../src/services/backend/conversation.ts";
import { conversationCursor, executionDestination } from "../src/features/conversation/domain/composerTarget.ts";
import { deliverExecutionInput, executionSubmission } from "../src/features/conversation/application/executionDelivery.ts";
import { openEditSession } from "../src/features/conversation/application/editSession.ts";
import { beginSubmission, commandSubmission, submissionId, type BodyEdit, type MessageEdit } from "../src/features/conversation/application/submission.ts";
import { useConversationEdits } from "../src/hooks/useConversationEdits.ts";
import { plannerHistoryMessage } from "../src/services/plannerUserTurns.ts";
import { freshSegmentState } from "../src/services/planningSegments.ts";
import { parseTranscriptChunkLines } from "../src/services/transcriptParser.ts";
import { applyHydratedCardPatches, extractHydratedCardPatches } from "../src/services/cardHydration.ts";
import { advanceCursor, directSnapshot, wireSnapshot } from "./fixtures/wire-snapshot.ts";
import { runFixture } from "./fixtures/run-snapshot.ts";
import { executionFixture } from "./fixtures/execution.ts";
import { defaultConfig, emptySnapshot, type ImageAttachment } from "../src/types.ts";

type Options = Parameters<typeof useConversationEdits>[0];
const bodyEdit = (images: BodyEdit["images"] = "keep"): BodyEdit => ({ ...submissionId(), kind: "body", images });
const pendingHistory = (pendingEditSequence?: number) => ({
  removedPlanningIds: [], removedInputSequences: [], prefixes: [], replacements: [], pendingEditSequence,
});
const reservedCut = (request_id: string) => ({
  removed_planning_ids: [], removed_input_sequences: [], replacement: { planning_id: "reserved", request_id },
});
const message = { id: "msg-initial-goal", parentId: null, role: "user" as const, text: "Original" };
const observed = (cursor: number) => runFixture("run", cursor, { allow: ["editPlanner", "resume"] });
const directObserved = (cursor: number, paused = false) => runFixture("run", cursor, paused
  ? { direct: "resume", canResume: true, allow: ["resume"] } : { direct: "none" });
const task = { nodes: [{ id: "task", task: message.text }], edges: [] };
const state = { ...directSnapshot("run"), ...directObserved(1), phase: "completed" as const,
  originalGoal: message.text, graph: task,
  nodes: { task: { status: "completed" as const, head: null, error: null, revision: 1, instruction: "", intervention: "start" as const } } };
const compile = { ...wireSnapshot("run"), ...observed(1), approved: true, phase: "completed" as const,
  originalGoal: message.text, graph: task };

test("composer routes require the projected mode for the viewed role", () => {
  const writer = executionFixture({ node: "merger", status: "failed" });
  const view = { ...compile, nodes: { merger: { status: "failed" as const, revision: 1,
    head: null, error: null, instruction: "", intervention: "start" as const } } };
  assert.equal(executionDestination(view, "task", writer.node, writer)?.kind, "intervene");
  assert.equal(executionDestination(view, "merger", writer.node, writer), null);
  assert.equal(executionDestination(view, "merger", writer.node, { ...writer, composer: "continue", mergerTarget: { kind: "publication" } })?.kind, "continue");
  const draining = { ...writer, composer: "blocked" as const, status: "running", completedAt: null };
  assert.equal(executionDestination(view, "task", writer.node, draining), null);
  assert.equal(executionDestination(view, "merger", writer.node, draining), null);
});

test("a Direct opening's live recovery action fences automatic continuation", () => {
  for (const action of ["wait", "new", "reinvoke", "none", "resume"] as const) {
    const view = { ...state, paused: true, phase: "paused" as const,
      ...runFixture("run", 4, { direct: action, canResume: true, allow: ["resume"] }) };
    const captured = conversationCursor(view, null);
    assert.equal(captured.recoverySequence, 4);
    assert.equal(captured.resume, action === "resume");
  }
});

for (const timing of ["inline", "deferred"]) {
  test(`idle Direct submissions retain the original branch and ${timing} plugin ticket across preparation`, async () => {
    let view = state;
    const capture = () => ({
      cursor: conversationCursor(view, executionDestination(view, "task", "task", undefined)), follow() {},
    });
    const observed = capture().cursor;
    const inline = timing === "inline" ? beginSubmission("send", {}, () => true, capture) : undefined;
    view = { ...state, ...directObserved(2), events: [...state.events, {
      type: "conversation_edited", sequence: 2, timestamp: 2, first_turn: true, target: "task",
    }] };
    const request = inline ?? beginSubmission("send", {}, () => true, capture, observed);
    const opening = { ticket: "8bd0a26a-1a0c-4d54-ba35-3e0c520a2113", instance: "resident:one", goal: message.text };
    const accepted = await request.dispatch(async submission => {
      const input = commandSubmission(submission, opening, state.runId);
      const destination = input.cursor?.destination;
      assert.ok(destination?.kind === "intervene");
      assert.equal(destination.target.branchSequence, 1);
      assert.equal(view.eventCursor, 2);
      const row = executionSubmission(message, destination, input.requestId);
      const conflict = new ApiRequestError({
        code: "CONFLICT", message: "Conversation branch changed", retryable: false, requestId: "http-receipt",
      }, 409);
      await assert.rejects(deliverExecutionInput({
        control: async (action, fields) => {
          assert.equal(action, "intervene");
          assert.equal(fields.branchSequence, 1);
          assert.equal(fields.executionId, undefined);
          assert.equal(fields.commandInstance, opening.instance);
          assert.equal(fields.requestId, opening.ticket);
          throw conflict;
        },
        snapshotForRun: async () => assert.fail("no disconnected read"),
      }, destination, row, input), error => error === conflict);
      return false;
    });
    assert.equal(accepted, false);
    await request.dispatch(() => assert.fail("do not refresh a refused branch"));
  });
}

test("a history-only delta removes stale messages from the mounted node conversation", () => {
  const history = { retiredIds: [], prefixes: [], editSequences: [], removedInputSequences: [] };
  const before = validateSnapshot({ ...compile, ...runFixture("run", 1), executionHistory: history, events: [
    { type: "node_messaged", queued: true, node: "task", sequence: 1, timestamp: 1, instruction: "retired" },
  ] });
  const after = applySnapshotDelta(before, "a", "b", {
    baseVersion: "a", version: "b", afterSequence: 1, events: [], removed: [],
    set: { ...advanceCursor("run", 2), executionHistory: { ...history, removedInputSequences: [1] } },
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
      conversation: conversationApi, connection: new AbortController().signal, state, routeType: "serial", ownsEdit: () => true, sessionEntries: [message], effectiveMessages: [message],
      isBootstrapReady: true, repository: "/project", repositoryBlocked: false, plannerRunning: false, active: false,
      foregroundGeneration: { current: 0 },
      setSelectedMergerId: () => { effects.push("merger"); },
      setSessionEntries: () => { effects.push("messages"); }, setGoal: () => { effects.push("goal"); },
      cancelEdit: () => { effects.push("cancel"); }, setError: error => { errors.push(error); },
      startDirect: () => { effects.push("direct"); return { accepted: true, completion: Promise.resolve(true) }; },
      startPlanGoal: () => { effects.push("plan"); return { accepted: true, completion: Promise.resolve(true) }; },
      requireRepository: async () => { effects.push("repository"); },
      publishRunReceipt: snapshot => {
        effects.push("snapshot");
        return { status: "accepted", published: true, current: () => snapshot };
      },
      resumeAcceptedConversation: async receipt => { effects.push("resume"); return receipt; },
      run: async work => { effects.push("run"); return (await work()) !== false; },
      ...overrides,
    });
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  const submit = actions.handleEditMessageSubmit;
  actions.handleEditMessageSubmit = (message, text, edit) => {
    const view = overrides.state ?? state;
    const writer = view.mergers?.find(item => item.id === message.executionId);
    const destination = writer && edit.kind === "body"
      ? executionDestination(view, "merger", writer.node, writer) : null;
    const cursor = edit.cursor ?? conversationCursor(view, destination);
    const session = edit.session ?? openEditSession(view, overrides.routeType ?? "serial", message, cursor.destination,
      overrides.effectiveMessages?.[0]?.id, edit.kind);
    return submit(message, text, { ...edit, cursor, session });
  };
  return { actions, errors, effects };
}

for (const reason of ["invalid repository", "running initial turn", "unavailable initial turn"]) {
  test(`a rejected edit reports failure and retains its draft for ${reason}`, async () => {
    const overrides: Partial<Options> = reason === "invalid repository" ? { repositoryBlocked: true, repositoryError: "Offline" }
      : { state: { ...state, executions: reason === "running initial turn" ?
        [executionFixture({ id: "active", status: "running", completedAt: null })] : [] } };
    const { actions, errors, effects } = fixture(overrides);
    const accepted = await actions.handleEditMessageSubmit(message, "Replacement", bodyEdit());
    assert.equal(accepted, false, "transcript editors close unless submission explicitly returns false");
    assert.equal(errors.length, 1);
    assert.deepEqual(effects, [], "a rejected edit does not close or mutate the conversation");
  });
}

test("a rejected fresh-Run preflight does not replace the initial turn or clear the editor", async () => {
  const { actions, effects } = fixture({ state: { ...emptySnapshot, originalGoal: message.text },
    startDirect: () => ({ accepted: false, completion: Promise.resolve(false) }) });
  assert.equal(await actions.handleEditMessageSubmit(message, "Replacement", bodyEdit()), false);
  assert.deepEqual(effects, []);
});

test("Merger edit verifies the original request after a lost reply", async t => {
  const prior = executionFixture({ id: "prior", node: "merge:task", mergerTarget: { kind: "node", value: "task" }, status: "failed", composer: "continue" });
  const next = { ...prior, id: "fresh", status: "running" };
  const input = { ...message, id: "event-3", node: prior.node, executionId: prior.id, conversationKind: "merger" as const,
    steerRequestId: "old" };
  const graph = { ...compile, phase: "needs_attention" as const, mergers: [prior] };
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
    mergers: scenario === "later" ? [prior, next, { ...next, id: "later" }]
      : scenario === "target" ? [prior, { ...next, mergerTarget: { kind: "publication" } }] : [prior, next], events: [
    { type: "merger_continued", sequence: 4, timestamp: 4, node: prior.node, execution_id: next.id, instruction: "Retry",
      previous_execution_id: scenario === "owner" ? "other" : prior.id,
      request_id: scenario === "request" ? input.steerRequestId : requests.at(-1) },
  ] }));
  for (scenario of ["current", "later", "owner", "target", "request"]) {
    const mismatch = scenario === "owner" || scenario === "target" || scenario === "request";
    const { actions, errors, effects } = fixture({ state: graph, routeType: "graph", sessionEntries: [message, input] });
    const before = requests.length;
    assert.equal(await actions.handleEditMessageSubmit(input, "Retry", bodyEdit()), !mismatch);
    assert.equal(requests.length, before + 1, "read-back never replays the write");
    assert.equal(errors.length, mismatch ? 1 : 0);
    assert.deepEqual(effects.filter(effect => effect !== "run" && effect !== "repository"),
      mismatch ? [] : scenario === "later" ? ["snapshot", "cancel"] : ["snapshot", "cancel", "resume", "merger"]);
  }
  assert.equal(new Set(requests).size, requests.length);
});

test("Merger edits send only the images retained in the editor", async t => {
  const writer = executionFixture({ id: "running", node: "merger", mergerTarget: { kind: "publication" }, status: "running", completedAt: null });
  const images: ImageAttachment[] = [{ type: "image", mimeType: "image/png", data: "AAAA" }];
  const input = { ...message, id: "event-3", node: writer.node, executionId: writer.id, images };
  const graph = { ...compile, phase: "merging" as const, mergers: [writer] };
  const control = t.mock.method(conversationApi, "control", async (_action: string, _fields: { images?: ImageAttachment[] }) => graph);
  const { actions } = fixture({ state: graph, routeType: "graph", sessionEntries: [message, input] });
  assert.equal(await actions.handleEditMessageSubmit(input, "Keep", bodyEdit()), true);
  assert.equal(await actions.handleEditMessageSubmit(input, "Remove", bodyEdit([])), true);
  assert.deepEqual(control.mock.calls.map(call => call.arguments[1].images), [images, undefined]);
});

test("a lost live Merger edit response reports its scoped rejection and keeps the editor open", async t => {
  const writer = executionFixture({ id: "running", node: "merger", mergerTarget: { kind: "publication" }, status: "running", completedAt: null });
  const input = { ...message, id: "event-3", node: writer.node, executionId: writer.id, conversationKind: "merger" as const };
  const graph = { ...compile, phase: "merging" as const, mergers: [writer] };
  const { actions, errors, effects } = fixture({ state: graph, routeType: "graph", sessionEntries: [message, input] });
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
  assert.equal(await actions.handleEditMessageSubmit(input, "Retry", bodyEdit()), false);
  assert.match(errors[0], /rejected by writer/);
  assert.deepEqual(effects, ["run", "repository"]);
});

test("Planner edits keep the selected turn's slash intent on replacement", async t => {
  const text = '/goal discuss this';
  const original = { ...message, text };
  const graph = { ...compile, planningId: 'plan', originalGoal: text, graph: state.graph };
  let literal: boolean | undefined;
  t.mock.method(conversationApi, 'editPlanner', async ({ instruction, requestId }: { instruction: string; requestId: string }) => ({ ...graph, ...observed(3), plannerHistory: pendingHistory(3),
    events: [{ type: 'planner_conversation_edited', planner_cut: reservedCut(requestId), instruction, literal_slash: literal, sequence: 3, timestamp: 10, first_turn: true }] }));
  for (literal of [true, false, undefined]) {
    const launches: Array<boolean | undefined> = [];
    const { actions } = fixture({ state: graph, routeType: 'graph', sessionEntries: [original], effectiveMessages: [original],
      startPlanGoal: ({ options }) => { launches.push(options.literalSlash); return { accepted: true, completion: Promise.resolve(true) }; } });
    assert.equal(await actions.handleEditMessageSubmit(original, `${text} again`, bodyEdit()), true);
    assert.deepEqual(launches, [literal ?? true]);
  }
});

test("editing an untagged Planner extension row sends its original byte cursor after summary or card hydration", async t => {
  const graph = { ...compile, planningId: "later" };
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
    if (url.endsWith("/operation_epoch")) return Response.json({ result: {} }, {
      headers: { "x-pi-n-instance": "11111111-1111-4111-8111-111111111111" },
    });
    assert.ok(url.endsWith("/edit_planner"));
    const input = JSON.parse(String(init.body));
    const { requestId, ...fields } = input;
    assert.ok(requestId);
    calls.push(fields);
    return Response.json({ result: { ...graph, ...observed(3), plannerHistory: pendingHistory(3), events: [
      { type: "planner_conversation_edited", sequence: 3, timestamp: 50, first_turn: false,
        old_instruction: user.content, instruction: "replacement", planner_cut: {
          replacement: { planning_id: "replacement", request_id: requestId },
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
    assert.equal(await actions.handleEditMessageSubmit(selected, "replacement", bodyEdit()), true);
    assert.equal(effects.filter(step => step === "plan").length, 1);
    assert.deepEqual(calls.at(-1), { runId: graph.runId, branchSequence: 1, planningId: "earlier", userTurnOffset: range[1],
      messageTimestamp: 42, oldText: "Original", instruction: "replacement", compact: true, detail: "metadata" });
  }
});

test("a missing or stale Planner edit receipt cannot roll back the conversation or launch the replacement", async t => {
  const graph = { ...compile, ...observed(3), planningId: "plan", events: [
    { type: "planner_conversation_edited", sequence: 3, timestamp: 10, first_turn: true, instruction: "Replacement" },
  ] };
  t.mock.method(conversationApi, "editPlanner", async () => graph);
  const { actions, effects } = fixture({ state: graph, routeType: "graph" });
  assert.equal(await actions.handleEditMessageSubmit(message, "Replacement", bodyEdit()), false);
  assert.ok(!effects.some(step => ["messages", "goal", "plan", "cancel"].includes(step)));
});

test("a newer poll claiming the accepted Planner edit wins over its delayed receipt", async t => {
  const graph = { ...compile, planningId: "plan" };
  t.mock.method(conversationApi, "editPlanner", async ({ requestId }: { requestId: string }) => ({
    ...graph, ...observed(3), plannerHistory: pendingHistory(3), events: [
      { type: "planner_conversation_edited", sequence: 3, timestamp: 10, first_turn: true, instruction: "Replacement", planner_cut: reservedCut(requestId) },
    ],
  }));
  const { actions, effects, errors } = fixture({ state: graph, routeType: "graph",
    publishRunReceipt: snapshot => ({ status: "accepted", published: false,
      current: () => ({ ...snapshot, planningId: "replacement", plannerHistory: pendingHistory() }) }),
  });
  assert.equal(await actions.handleEditMessageSubmit(message, "Replacement", bodyEdit()), true);
  assert.deepEqual(effects, ["repository", "cancel"]);
  assert.deepEqual(errors, []);
});

test("an accepted branch updates its turn without waiting for a paused Run to resume", async t => {
  const receipt = { ...state, ...directObserved(1, true), paused: true, phase: "paused" as const,
    executions: [executionFixture({ id: "first" })] };
  const resuming = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
  t.mock.method(conversationApi, 'editNode', async () => receipt);
  const { actions, effects } = fixture({ state: receipt, resumeAcceptedConversation: async () => {
    resuming.resolve(); await gate.promise; return receipt;
  } });
  const edit = actions.handleEditMessageSubmit(message, "Replacement", bodyEdit());
  await resuming.promise;
  assert.deepEqual(effects, ["run", "repository", "snapshot", "goal", "messages", "cancel"]);
  gate.resolve();
  assert.equal(await edit, true);
});

for (const fails of [false, true]) {
  test(`leaving a conversation retires a delayed edit preflight ${fails ? "failure" : "success"}`, async () => {
    const gate = Promise.withResolvers<void>();
    const generation = { current: 0 };
    const { actions, errors, effects } = fixture({ routeType: "graph", state: { ...compile, planningId: "plan" },
      foregroundGeneration: generation, requireRepository: () => gate.promise });
    const edit = actions.handleEditMessageSubmit(message, "Replacement", bodyEdit());
    generation.current++;
    if (fails) gate.reject(new Error("Old workspace unavailable"));
    else gate.resolve();
    assert.equal(await edit, false);
    assert.deepEqual(errors, []);
    assert.deepEqual(effects, []);
  });
}

test("retrying the opening Direct message uses the accepted edit time", async t => {
  const original = { ...message, timestamp: 1000 };
  const receipt = { ...state, ...directObserved(2), executions: [executionFixture({ id: "first" })],
    events: [...state.events, { sequence: 2, timestamp: 2000, type: "conversation_edited", target: "task", first_turn: true }] };
  t.mock.method(conversationApi, "editNode", async () => receipt);
  let entries = [original] as Options["sessionEntries"];
  const { actions } = fixture({ state: { ...state, executions: receipt.executions }, sessionEntries: entries,
    setSessionEntries: next => { entries = typeof next === "function" ? next(entries) : next; } });
  assert.equal(await actions.handleEditMessageSubmit(original, original.text, bodyEdit()), true);
  assert.equal(entries[0].timestamp, 2000);
  assert.equal(original.timestamp, 1000);
});

test("Direct reads back a confirmed edit once and resumes only the original pause", async t => {
  const first = executionFixture({ id: "stopped", status: "failed" });
  const before = { ...state, ...directObserved(2, true), paused: true, phase: "paused" as const,
    executions: [first], events: [...state.events, { sequence: 2, timestamp: 1, type: "started", execution: first }] };
  const cut = { type: "conversation_edited", sequence: 3, timestamp: 2, target: "task", nodes: ["task"],
    from_execution_id: first.id, first_turn: true, instruction: "Replacement" };
  const receipt = { ...before, ...directObserved(3, true), originalGoal: cut.instruction, events: [...before.events, cut] };
  const edit = t.mock.method(conversationApi, "editNode", async () => { throw new CompletedWithoutResultError(); });
  const read = t.mock.method(conversationApi, "snapshotForRun", async (runId: string) => {
    assert.equal(runId, before.runId);
    return receipt;
  });
  const resumed: number[] = [];
  const { actions, effects } = fixture({ state: before, resumeAcceptedConversation: async (view, _, target) => {
    resumed.push(target.recoverySequence);
    return view;
  } });
  assert.equal(await actions.handleEditMessageSubmit(message, cut.instruction, bodyEdit()), true);
  assert.equal(edit.mock.callCount(), 1);
  assert.equal(read.mock.callCount(), 1);
  assert.deepEqual(resumed, [2]);
  assert.deepEqual(effects, ["run", "repository", "snapshot", "goal", "messages", "cancel"]);
});

test("an uncertain Direct edit or a read across reconnect cannot authorize a replacement", async t => {
  const before = { ...state, executions: [executionFixture({ id: "first" })] };
  const connection = new AbortController();
  const edit = t.mock.method(conversationApi, "editNode", async () => {
    throw Object.assign(new Error("unknown outcome"), { outcomeUnknown: true });
  });
  const read = t.mock.method(conversationApi, "snapshotForRun", async () => {
    connection.abort();
    return { ...before, ...directObserved(2), events: [...before.events, {
      sequence: 2, timestamp: 2, type: "conversation_edited", target: "task", instruction: "Replacement",
    }] };
  });
  const { actions, effects } = fixture({ state: before, connection: connection.signal });
  const submit = () => actions.handleEditMessageSubmit(message, "Replacement", bodyEdit());
  assert.equal(await submit(), false);
  assert.equal(read.mock.callCount(), 0);
  edit.mock.mockImplementation(async () => { throw new CompletedWithoutResultError(); });
  assert.equal(await submit(), false);
  assert.equal(read.mock.callCount(), 1);
  assert.deepEqual(effects, ["run", "repository", "run", "repository"]);
});

test("Direct edits a stopped Run's unclaimed follow-up by sequence, not the previous Pi writer", async t => {
  const first = executionFixture({ id: "stopped", status: "failed" });
  const local = { ...message, id: "optimistic", runId: "run", node: "task", steerRequestId: "follow" };
  const input = { sequence: 3, timestamp: 2, type: "invalidated", human: true, request_id: "follow",
    target: "task", nodes: ["task"], instruction: message.text };
  const node = { status: "dirty" as const, head: null, error: null, revision: 2, instruction: message.text,
    pendingMessages: [{ sequence: 3, instruction: message.text }] };
  const before: Options["state"] = { ...state, ...directObserved(3, true), planType: "serial", paused: true, phase: "paused",
    nodes: { task: node }, executions: [first], events: [...state.events,
      { sequence: 2, timestamp: 1, type: "started", execution: first }, input,
    ] };
  const receipt: Options["state"] = { ...before, ...directObserved(4, true), nodes: { task: { ...node, instruction: "new",
    pendingMessages: [{ sequence: 4, instruction: "new" }] } }, events: [...before.events,
    { ...input, sequence: 4, timestamp: 3, instruction: "new", request_id: undefined, replaces_sequence: 3 },
  ] };
  const turns = (view: Options["state"], effectiveMessages = [message, local]) => projectSerialTurns({
    state: view, index: indexExecutionEvents(view), effectiveMessages,
  }, state.graph.nodes[0], view.executions);
  const edit = t.mock.method(conversationApi, "editNode", async (_input: Parameters<typeof conversationApi.editNode>[0]) => receipt);
  const pending = turns(before)[1];
  const row = pending.userMessage;
  assert.equal(row.id, local.id);
  assert.ok(canEditFollowUp(pending));
  const { actions, effects } = fixture({ state: before, sessionEntries: [message, local] });
  assert.equal(await actions.handleEditMessageSubmit(row, "new", bodyEdit()), true);
  assert.deepEqual(edit.mock.calls[0].arguments[0], {
    runId: "run", branchSequence: 3, node: "task", pendingSequence: 3, oldText: message.text, instruction: "new", images: undefined,
  });
  assert.deepEqual(effects, ["run", "repository", "snapshot", "cancel", "resume"]);
  for (const rows of [turns(receipt), turns({ ...receipt, executionHistory: {
    retiredIds: [], prefixes: [], editSequences: [], removedInputSequences: [3],
  } }, [])]) {
    assert.deepEqual(rows.map(turn => turn.userMessage.text), [message.text, "new"]);
    assert.equal(rows[1].userMessage.pendingSequence, 4);
  }
  // A recovered write can already include another edit of the queued row.
  // It must not release the pause for the other window's replacement.
  const newer = { ...receipt, ...directObserved(5, true),
    nodes: { task: { ...node, instruction: "later", pendingMessages: [{ sequence: 5, instruction: "later" }] } },
    events: [...receipt.events, { ...input, sequence: 5, instruction: "later", request_id: undefined, replaces_sequence: 4 }],
    executionHistory: { retiredIds: [], prefixes: [], editSequences: [], removedInputSequences: [3, 4] },
  };
  edit.mock.mockImplementation(async () => newer);
  const delayed = fixture({ state: before, sessionEntries: [message, local] });
  assert.ok(await delayed.actions.handleEditMessageSubmit(row, "new", bodyEdit()));
  assert.deepEqual(delayed.effects, ["run", "repository", "snapshot", "cancel"]);
  const batch = turns({ ...before, nodes: { task: { ...node, pendingMessages: [...node.pendingMessages,
    { sequence: 4, instruction: "later" }] } } });
  assert.equal(canEditFollowUp(batch[1]), false);
  const claimed = turns({ ...receipt, ...directObserved(5), nodes: { task: { ...node, pendingMessages: [] } },
    executions: [first, executionFixture({ id: "next" })], events: [...receipt.events,
      { sequence: 5, timestamp: 4, type: "started", execution: { node: "task", id: "next" }, message_sequences: [4] }] });
  assert.equal(claimed[1].userMessage.pendingSequence, undefined);
  assert.equal(claimed[1].userMessage.executionId, "next");
  assert.ok(canEditFollowUp(claimed[1]));

  // The same follow-up plus a passive queue entry is a single Pi input.
  const combined = turns({ ...receipt, ...directObserved(6), nodes: { task: { ...node, pendingMessages: [] } },
    executions: [first, executionFixture({ id: "next" })], events: [...receipt.events,
      { sequence: 5, timestamp: 4, type: "node_messaged", node: "task", instruction: "later", queued: true },
      { sequence: 6, timestamp: 5, type: "started", execution: { node: "task", id: "next" }, message_sequences: [4, 5] }] });
  assert.deepEqual(combined.slice(1).map(turn => [turn.userMessage.text, turn.userMessage.executionId, canEditFollowUp(turn)]),
    [["new", "next", false], ["later", "next", false]]);
});

test("Direct same-text edits retain only the current file badges and target the replacement after reload", async t => {
  const first = executionFixture({ id: "first" });
  const next = executionFixture({ id: "replacement", revision: 2, startedAt: 5, completedAt: 6 });
  const before: Options["state"] = { ...state, ...directObserved(2), executions: [first], events: [...state.events,
    { sequence: 2, timestamp: 1, type: "started", execution: first },
  ] };
  // The edit commits before its replacement has an execution ID.
  const receipt: Options["state"] = { ...before, ...directObserved(3), supersededExecutionIds: [first.id], events: [...before.events,
    { sequence: 3, timestamp: 3, type: "conversation_edited", target: "task", nodes: ["task"], first_turn: true,
      from_execution_id: first.id, from_event_sequence: 2, old_instruction: message.text, instruction: message.text },
  ] };
  const after: Options["state"] = { ...receipt, ...directObserved(4), executions: [first, next], events: [...receipt.events,
    { sequence: 4, timestamp: 5, type: "started", execution: next },
  ] };
  const edit = t.mock.method(conversationApi, "editNode", async (_input: Parameters<typeof conversationApi.editNode>[0]) => receipt);
  const files = [{ name: "notes.txt", type: "text/plain", size: 42 }];
  const original = { ...message, timestamp: 1000, files };
  let entries: Options["sessionEntries"] = [original];
  const { actions } = fixture({ state: before, sessionEntries: entries, setSessionEntries: update => {
    entries = typeof update === "function" ? update(entries) : update;
  } });
  assert.equal(await actions.handleEditMessageSubmit(original, original.text, bodyEdit()), true);
  const pending = projectSerialTurns({ state: receipt, index: indexExecutionEvents(receipt), effectiveMessages: entries },
    state.graph.nodes[0], [])[0].userMessage;
  assert.deepEqual(pending.files, files, "the edit receipt owns metadata even before Started");
  const index = indexExecutionEvents(after);
  const unrelated = { ...entries[0], openingEditSequence: 1 };
  const stale = projectSerialTurns({ state: after, index, effectiveMessages: [unrelated] }, state.graph.nodes[0], [next]);
  assert.equal(stale[0].userMessage.files, undefined);
  for (const effectiveMessages of [entries, []]) {
    const [turn] = projectSerialTurns({ state: after, index, effectiveMessages }, state.graph.nodes[0], [next]);
    assert.equal(turn.userMessage.timestamp, 3);
    assert.deepEqual(turn.userMessage.files, effectiveMessages.length ? files : undefined);
    const again = fixture({ state: after, sessionEntries: effectiveMessages, effectiveMessages });
    assert.equal(await again.actions.handleEditMessageSubmit(turn.userMessage, message.text, bodyEdit()), true);
    assert.equal(edit.mock.calls.at(-1)?.arguments[0].executionId, "replacement");
  }
});

for (const replay of [false, true]) {
  test(`a superseded Direct edit cannot attach local files or resume a later edit (replay=${replay})`, async t => {
    const first = executionFixture({ id: "first" });
    const second = executionFixture({ id: "second", revision: 2 });
    const before = { ...state, ...directObserved(2), executions: [first], events: [...state.events,
      { type: "started", sequence: 2, timestamp: 1, execution: first }] };
    const cut = { type: "conversation_edited", target: "task", nodes: ["task"], first_turn: true,
      from_execution_id: first.id, from_event_sequence: 2, sequence: 3, timestamp: 3, instruction: "Replacement" };
    const accepted = { ...before, ...directObserved(3), events: [...before.events, cut] };
    const latest = { ...accepted, ...directObserved(5), originalGoal: "Replacement", executions: [first, second],
      events: [...accepted.events, { type: "started", sequence: 4, timestamp: 4, execution: second },
        { ...cut, sequence: 5, timestamp: 5, from_execution_id: second.id, from_event_sequence: 3 }],
      executionHistory: { retiredIds: [], prefixes: [], editSequences: [5], removedInputSequences: [3] } };
    t.mock.method(conversationApi, "editNode", async () => replay ? latest : accepted);
    const { actions, effects } = fixture({ state: before, publishRunReceipt: () => ({
      status: "accepted", published: replay, current: () => latest,
    }) });
    const original = { ...message, files: [{ name: "private-notes.txt" }] };
    assert.ok(await actions.handleEditMessageSubmit(original, "Replacement", bodyEdit()));
    assert.deepEqual(effects, ["run", "repository", "cancel"]);
  });
}

test("Direct inline managed mentions stay hidden but survive unchanged and rewritten follow-ups", async t => {
  const path = "@/data/attachment-inputs/00000000-0000-4000-8000-000000000001/notes.txt";
  const text = `Read ${path} before [README.md](./README.md)`;
  const input = { ...message, id: "user", node: "task", executionId: "follow", text };
  const receipt = { ...state, executions: [executionFixture({ id: "follow" })] };
  const edit = t.mock.method(conversationApi, "editNode", async (_input: Parameters<typeof conversationApi.editNode>[0]) => receipt);
  const { actions } = fixture({ state: receipt, sessionEntries: [message, input] });
  const body = "Read before [README.md](./README.md)";
  assert.equal(await actions.handleEditMessageSubmit(input, body, bodyEdit()), true);
  assert.equal(await actions.handleEditMessageSubmit(input, body + " now", bodyEdit()), true);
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
  assert.equal(await actions.handleEditMessageSubmit(input, body + " now", bodyEdit()), true);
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
  assert.equal(await actions.handleEditMessageSubmit(turn, turn.text, bodyEdit([])), true);
  assert.equal(edit.mock.callCount(), 1);
  assert.deepEqual(edit.mock.calls[0].arguments[0], {
    runId: "run", branchSequence: 1, node: "task", executionId: "first", userTurnOffset: 128,
    oldText: turn.text, instruction: turn.text, images: undefined,
  });
  assert.deepEqual(effects, ["run", "repository", "snapshot", "messages", "cancel", "resume"]);
});

test("Direct keeps the managed file when clearing a caption but never sends a badge alone", async t => {
  const mention = "@/data/attachment-inputs/00000000-0000-4000-8000-000000000001/notes.txt";
  const turn = { ...message, id: "follow", node: "task", executionId: "writer", files: [{ name: "notes.txt" }] };
  const receipt = { ...state, executions: [executionFixture({ id: "writer" })] };
  const edit = t.mock.method(conversationApi, "editNode", async (_input: Parameters<typeof conversationApi.editNode>[0]) => receipt);
  const { actions } = fixture({ state: receipt });
  assert.equal(await actions.handleEditMessageSubmit(turn, " ", bodyEdit([])), false);
  const text = mention + " Read this";
  assert.equal(await actions.handleEditMessageSubmit({ ...turn, text }, " ", bodyEdit([])), true);
  assert.equal(edit.mock.callCount(), 1);
  assert.equal(edit.mock.calls[0].arguments[0].oldText, text);
  assert.equal(edit.mock.calls[0].arguments[0].instruction, mention);
});

test("an image-only edit sends empty text but removing the last image rejects an empty edit", async t => {
  const receipt = { ...state, executions: [executionFixture({ id: "first" })] };
  const images: ImageAttachment[] = [{ type: "image", mimeType: "image/png", data: "AAAA" }];
  const edit = t.mock.method(conversationApi, "editNode", async (_input: Parameters<typeof conversationApi.editNode>[0]) => receipt);
  const { actions } = fixture({ state: receipt });
  assert.equal(await actions.handleEditMessageSubmit({ ...message, images }, " ", bodyEdit([])), false);
  assert.equal(await actions.handleEditMessageSubmit(message, " ", bodyEdit(images)), true);
  assert.equal(edit.mock.callCount(), 1);
  assert.equal(edit.mock.calls[0].arguments[0].instruction, "");
  assert.deepEqual(edit.mock.calls[0].arguments[0].images, images);
});

test("unchanged text retries with original, added or removed images", async () => {
  const existingImage: ImageAttachment = { type: "image", mimeType: "image/png", data: "AAAA", name: "old.png" };
  const pastedImage: ImageAttachment = { type: "image", mimeType: "image/png", data: "BBBB", name: "pasted.png" };
  const messageWithImage = { ...message, images: [existingImage] };
  const submitted: Array<ImageAttachment[] | undefined> = [];
  const localDraft = { ...emptySnapshot, originalGoal: message.text };

  const { actions, effects } = fixture({
    state: localDraft,
    sessionEntries: [messageWithImage],
    effectiveMessages: [messageWithImage],
    startDirect: ({ options }) => {
      submitted.push(options.images);
      effects.push("direct");
      return { accepted: true, completion: Promise.resolve(true) };
    },
  });

  await actions.handleEditMessageSubmit(messageWithImage, messageWithImage.text, bodyEdit([existingImage]));
  assert.deepEqual(submitted, [[existingImage]]);
  assert.deepEqual(effects, ["direct", "cancel"]);

  // Unchanged text + added pasted image submits both images.
  submitted.length = 0;
  effects.length = 0;
  await actions.handleEditMessageSubmit(messageWithImage, messageWithImage.text, bodyEdit([existingImage, pastedImage]));
  assert.deepEqual(submitted, [[existingImage, pastedImage]]);
  assert.ok(effects.includes("direct"));

  // Unchanged text + removed all images submits undefined images.
  submitted.length = 0;
  effects.length = 0;
  await actions.handleEditMessageSubmit(messageWithImage, messageWithImage.text, bodyEdit([]));
  assert.deepEqual(submitted, [undefined]);
  assert.ok(effects.includes("direct"));
});

test("revoked Run permissions cannot authorize send or edit after a newer view appears", async () => {
  const revoked = { ...state };
  Reflect.deleteProperty(revoked, "capabilities");
  const cursor = conversationCursor(revoked, { kind: "revision", target: { runId: state.runId } });
  for (const kind of ["send", "edit"] as const) {
    const transaction = beginSubmission(kind, {}, () => true, () => ({ cursor, follow: () => assert.fail() }));
    assert.equal(await transaction.dispatch(() => assert.fail("write from a revoked view")), false);
  }
  for (const view of [state, revoked]) {
    const { actions, effects } = fixture({ state: view });
    assert.equal(await actions.handleEditMessageSubmit(message, "Changed", { ...bodyEdit(), cursor }), false);
    assert.deepEqual(effects, []);
  }
});

for (const kind of ["send", "edit"] as const) {
  test(`${kind} captures the operation and reader before preparation, and dispatches only once`, async () => {
    const writer = { runId: state.runId, node: "task", executionId: "original" };
    let viewed = conversationCursor({ ...state, ...directObserved(4), events: [...state.events, { type: "started", sequence: 4, timestamp: 4 }] },
      { kind: "steer", role: "task", target: writer });
    let active = true, scroll = 0, follows = 0;
    const capture = () => {
      const baseline = scroll;
      return { cursor: viewed, follow: () => { if (baseline === scroll) follows++; } };
    };
    const submit = () => beginSubmission(kind, { text: "same" }, () => active, capture);
    const pending = submit();
    scroll++;
    viewed = conversationCursor({ ...state, ...directObserved(5), events: [...state.events, { type: "paused", sequence: 5, timestamp: 5 }] }, null);
    const ids = new Set<string>();
    assert.equal(await pending.dispatch(({ requestId, cursor }) => {
      ids.add(requestId);
      assert.equal(cursor?.recoverySequence, 4);
      assert.deepEqual(cursor?.destination?.target, writer);
      return true;
    }), true);
    assert.equal(follows, 0, "a scroll during conversion cancels following");
    assert.equal(await pending.dispatch(() => assert.fail("duplicate write")), false);
    const detached = submit();
    active = false;
    assert.equal(await detached.dispatch(() => assert.fail("stale writer")), false);

    active = true;
    const receipt = Promise.withResolvers<boolean>();
    const dispatch = submit().dispatch(({ requestId }) => {
      ids.add(requestId);
      return receipt.promise;
    });
    assert.equal(follows, kind === "send" ? 1 : 0, "edits wait for their branch receipt");
    receipt.resolve(true);
    assert.equal(await dispatch, true);
    assert.equal(follows, 1);
    assert.equal(ids.size, 2, "equal text still represents different operations");
    const late = submit().dispatch(async () => { active = false; scroll++; return true; });
    assert.equal(await late, true, "navigation cannot undo a write already accepted");
    assert.equal(follows, kind === "send" ? 2 : 1);
  });
}

for (const route of ["direct", "node", "planner", "merger"] as const) {
  test(`${route} body edits preserve managed files while clearing removed images`, async t => {
    const writer = executionFixture({ node: route === "merger" ? "merger" : "task", mergerTarget: route === "merger" ? { kind: "publication" } : undefined, status: "running", completedAt: null });
    const file = "@/data/attachment-inputs/00000000-0000-4000-8000-000000000001/fixture.txt";
    const images: ImageAttachment[] = [{ type: "image", data: "AQ==", mimeType: "image/png" }];
    const row = { ...message, id: "follow", text: `Old ${file} text`, images,
      ...route === "planner" ? {} : { executionId: writer.id, node: writer.node } };
    const snapshot = { ...(route === "direct" ? state : { ...compile, planningId: "plan" }), executions: route === "merger" ? [] : [writer],
      mergers: route === "merger" ? [writer] : [] };
    const calls: { text: string; images?: ImageAttachment[] }[] = [];
    t.mock.method(conversationApi, "editNode", async (request: { instruction: string; images?: ImageAttachment[] }) => {
      calls.push({ text: request.instruction, images: request.images });
      return snapshot;
    });
    t.mock.method(conversationApi, "control", async (_action: string, request: { instruction: string; images?: ImageAttachment[] }) => {
      calls.push({ text: request.instruction, images: request.images });
      return snapshot;
    });
    t.mock.method(conversationApi, "editPlanner", async (request: { instruction: string; requestId: string; images?: ImageAttachment[] }) => {
      assert.equal(request.images, undefined);
      return { ...snapshot, ...observed(2), plannerHistory: pendingHistory(2), events: [{ type: "planner_conversation_edited", planner_cut: reservedCut(request.requestId), first_turn: false,
        sequence: 2, timestamp: 1, instruction: request.instruction }] };
    });
    const { actions } = fixture({ state: snapshot, routeType: route === "direct" ? "serial" : "graph",
      sessionEntries: [message, row], startPlanGoal: ({ goal: text, options }) => {
        calls.push({ text, images: options.images });
        return { accepted: true, completion: Promise.resolve(true) };
      } });
    assert.equal(await actions.handleEditMessageSubmit(row, "New text", bodyEdit([])), true);
    assert.deepEqual(calls, [{ text: `${file} New text`, images: undefined }]);
  });
}

for (const phase of ["running", "stopping"]) {
  test(`a delayed Merger edit cannot continue a ${phase} writer that failed during conversion`, async t => {
    const writer = executionFixture({ node: "merger", mergerTarget: { kind: "publication" }, status: "running", completedAt: null, composer: phase === "running" ? "steer" : "blocked" });
    const row = { ...message, id: "follow", node: writer.node, executionId: writer.id };
    const before = { ...compile, mergers: [writer], events: phase === "running" ? [] : [
      { type: "execution_stop_requested", sequence: 1, timestamp: 1, execution_ids: [writer.id] },
    ] };
    const destination = executionDestination(before, "merger", writer.node, writer);
    assert.equal(destination?.kind, phase === "running" ? "steer" : undefined);
    const cursor = conversationCursor(before, destination);
    const send = t.mock.method(conversationApi, "control", async () => state);
    const { actions, errors } = fixture({ routeType: "graph",
      state: { ...before, mergers: [{ ...writer, status: "failed", completedAt: 2, composer: "continue" }] } });
    assert.equal(await actions.handleEditMessageSubmit(row, "Edited", { ...bodyEdit(), cursor }), false);
    assert.equal(send.mock.callCount(), 0);
    assert.equal(errors.length, 1);
  });
}

for (const route of ["Direct", "Planner"] as const) {
  test(`an opening edit cannot overwrite a newer same-text ${route} branch during image conversion`, async t => {
    const first = executionFixture();
    const planner = route === "Planner";
    const opened = planner ? { ...compile, planningId: "plan" } : { ...state, executions: [first] };
    const cursor = conversationCursor(opened, planner ? { kind: "revision", target: { runId: state.runId } }
      : { kind: "intervene", target: { runId: state.runId, node: first.node, branchSequence: opened.eventCursor } });
    const session = openEditSession(opened, planner ? "graph" : "serial", message, cursor.destination);
    const snapshot = { ...opened, ...(planner ? { ...observed(2), planningId: "new" } : directObserved(2)),
      events: [...opened.events, { type: planner ? "planner_conversation_edited" : "conversation_edited", first_turn: true,
        ...(planner ? { planner_cut: reservedCut("other") } : { retained_steer_sequences: [] }),
        sequence: 2, timestamp: 2, old_instruction: message.text, instruction: message.text,
        target: planner ? undefined : first.node }] };
    const send = t.mock.method(conversationApi, planner ? "editPlanner" : "editNode", async () => snapshot);
    const { actions, errors, effects } = fixture({ state: snapshot, routeType: planner ? "graph" : "serial" });
    assert.equal(await actions.handleEditMessageSubmit(message, "Edited", { ...bodyEdit(), cursor, session }), false);
    assert.equal(send.mock.callCount(), 0);
    assert.deepEqual(effects, [], "reject before preflight, cutting history or starting a replacement");
    assert.equal(errors.length, 1);
  });

  test(`a ${route} edit sends the observed branch sequence across unrelated updates`, async t => {
    const planner = route === "Planner";
    const first = executionFixture();
    const before = { ...(planner ? { ...compile, ...observed(4) } : { ...state, ...directObserved(4) }),
      events: [{ sequence: 4, timestamp: 4, type: planner ? "created" : "direct_opened" }] };
    const cursor = conversationCursor(before, null);
    const session = openEditSession({ ...before, executions: planner ? [] : [first], planningId: planner ? "new" : undefined },
      planner ? "graph" : "serial", message, cursor.destination);
    const snapshot = { ...before, ...(planner ? observed(5) : directObserved(5)), executions: planner ? [] : [first], planningId: planner ? "new" : undefined,
      events: [...before.events, { type: "paused", sequence: 5, timestamp: 5 }] };
    const calls: number[] = [];
    t.mock.method(conversationApi, planner ? "editPlanner" : "editNode", async ({ branchSequence, requestId }: { branchSequence: number; requestId?: string }) => {
      calls.push(branchSequence);
      return { ...snapshot, ...(planner ? { ...observed(6), plannerHistory: pendingHistory(6) } : directObserved(6)), events: [...snapshot.events, {
        ...(planner ? { planner_cut: reservedCut(requestId!) } : { retained_steer_sequences: [] }),
        type: planner ? "planner_conversation_edited" : "conversation_edited",
        first_turn: true, sequence: 6, timestamp: 6, instruction: "Edited", target: planner ? undefined : first.node,
      }] };
    });
    const { actions } = fixture({ state: snapshot, routeType: planner ? "graph" : "serial" });
    assert.equal(await actions.handleEditMessageSubmit(message, "Edited", { ...bodyEdit(), cursor, session }), true);
    assert.deepEqual(calls, [4]);
  });
}

for (const route of ["Direct", "Planner", "Node", "Merger"] as const) {
  test(`${route} binds the displayed input at open but takes recovery authority from Save`, async t => {
    const serial = route === "Direct", planner = route === "Planner", merger = route === "Merger";
    const mode = serial ? "serial" : "graph";
    const writer = executionFixture({ id: "original-writer", node: merger ? "merger" : "task", mergerTarget: merger ? { kind: "publication" } : undefined,
      status: merger ? "running" : "completed", completedAt: merger ? null : 2 });
    const path = "@/data/attachment-inputs/00000000-0000-4000-8000-000000000001/old.txt";
    const original = `Read ${path} before`;
    const images: ImageAttachment[] = [{ type: "image", mimeType: "image/png", data: "AQ==" }];
    const row = { ...message, text: original, images, id: serial ? message.id : "same-row",
      ...(planner ? { plannerSource: { planningId: "original-plan", userTurnOffset: 123 } }
        : !serial ? { node: writer.node, executionId: writer.id, userTurnOffset: 123 } : {}) };
    const before: Options["state"] = { ...(serial ? { ...state, ...directObserved(3) } : { ...compile, ...observed(3) }), planType: mode, planningId: planner ? "original-plan" : undefined,
      events: [{ type: serial ? "direct_opened" : "created", sequence: 3, timestamp: 3 }], originalGoal: original,
      executions: merger || planner ? [] : [writer], mergers: merger ? [writer] : [] };
    const destination = merger ? executionDestination(before, "merger", writer.node, writer) : null;
    const session = openEditSession(before, mode, row, destination);
    const replacement = { ...row, text: "Newer ⬇", images: [{ ...images[0], data: "Ag==" }],
      executionId: "another", userTurnOffset: 789, plannerSource: { planningId: "another-plan", userTurnOffset: 789 } };
    const current = { ...before, ...(serial ? directObserved(4, true) : observed(4)), paused: true, phase: "paused" as const,
      originalGoal: replacement.text, planningId: planner ? "another-plan" : undefined,
      events: [...before.events, { type: "paused", sequence: 4, timestamp: 4 }],
      executions: serial || route === "Node" ? [{ ...writer, id: "another" }] : [] };
    const cursor = conversationCursor(current, destination);
    const expected = `${path} New text`;
    const edits: Array<Record<string, unknown>> = [];
    t.mock.method(conversationApi, "editNode", async (input: Record<string, unknown>) => {
      edits.push(input);
      return current;
    });
    t.mock.method(conversationApi, "editPlanner", async (input: Record<string, unknown>) => {
      edits.push(input);
      return { ...current, ...observed(5), plannerHistory: pendingHistory(5), events: [...current.events,
        { type: "planner_conversation_edited", planner_cut: reservedCut(String(input.requestId)), sequence: 5, timestamp: 5, first_turn: false, instruction: expected }] };
    });
    t.mock.method(conversationApi, "control", async (_operation: string, input: Record<string, unknown>) => {
      edits.push(input);
      return current;
    });
    const recoveries: number[] = [], plans: (ImageAttachment[] | undefined)[] = [];
    const { actions } = fixture({ state: current, routeType: mode,
      resumeAcceptedConversation: async (receipt, _generation, target, authorized) => {
        assert.equal(authorized, true, "the observed Save view authorized recovery");
        recoveries.push(target.recoverySequence);
        return receipt;
      },
      startPlanGoal: ({ options }) => {
        plans.push(options.images);
        return { accepted: true, completion: Promise.resolve(true) };
      },
    });
    assert.equal(await actions.handleEditMessageSubmit(replacement, "New text", { ...bodyEdit(), session, cursor }), true);
    assert.equal(edits.length, 1);
    const sent = edits[0];
    assert.equal(sent.instruction, expected);
    assert.deepEqual(planner ? plans[0] : sent.images, images);
    if (!merger) {
      assert.equal(sent.oldText, original);
      assert.equal(sent.branchSequence, 3);
    }
    if (planner) {
      assert.equal(sent.planningId, "original-plan");
      assert.deepEqual(sent.images, images, "the cut persists the actual replacement images");
    }
    else assert.equal(sent.executionId, writer.id);
    if (planner || route === "Node") assert.equal(sent.userTurnOffset, 123);
    assert.deepEqual(recoveries, planner ? [] : [4]);
  });
}

for (const change of ["cancel", "switch", "another Run"] as const) {
  test(`an editor loses its preflight when interrupted by ${change}`, async t => {
    const opened = { ...state, executions: [executionFixture({ id: "executing" })] };
    const session = openEditSession(opened, "serial", message, null);
    const cursor = conversationCursor(change === "another Run" ? { ...opened, runId: "other" } : opened, null);
    const gate = Promise.withResolvers<void>();
    let current = true;
    const send = t.mock.method(conversationApi, "editNode", async () => opened);
    const { actions, effects } = fixture({ state: opened,
      ownsEdit: () => change !== "switch" || current, requireRepository: () => gate.promise });
    const result = actions.handleEditMessageSubmit(message, "Revised", {
      ...bodyEdit(), cursor, session, isCurrent: () => change !== "cancel" || current,
    });
    current = false;
    gate.resolve();
    assert.equal(await result, false);
    assert.equal(send.mock.callCount(), 0);
    assert.equal(effects.includes("cancel"), false, "the replacement editor still owns its draft");
  });
}

test("a reopened identical Run does not inherit the old Save or the old editor", async t => {
  const view = { ...state, executions: [executionFixture({ id: "original" })] };
  const send = t.mock.method(conversationApi, "editNode", async () => view);
  for (const [opened, saved] of [[0, 0], [0, 2], [2, 0]]) {
    const session = openEditSession(view, "serial", message, null, undefined, "body", opened);
    const cursor = conversationCursor(view, null, saved);
    const { actions, effects } = fixture({ state: view, foregroundGeneration: { current: 2 } });
    assert.equal(await actions.handleEditMessageSubmit(message, "Revised", { ...bodyEdit(), session, cursor }), false);
    assert.deepEqual(effects, []);
  }
  assert.equal(send.mock.callCount(), 0);
});

test("a Merger editor cannot follow a replacement writer with the same continuation mode", async t => {
  const prior = executionFixture({ id: "original", node: "merger", mergerTarget: { kind: "publication" }, status: "failed", composer: "continue" });
  const later = { ...prior, id: "later" };
  const view = { ...compile, mergers: [prior, later] };
  const row = { ...message, id: "input", node: "merger", executionId: prior.id };
  const session = openEditSession(view, "graph", row, executionDestination(view, "merger", prior.node, prior));
  const cursor = conversationCursor(view, executionDestination(view, "merger", later.node, later));
  const send = t.mock.method(conversationApi, "control", async () => view);
  const { actions } = fixture({ state: view, routeType: "graph" });
  assert.equal(await actions.handleEditMessageSubmit(row, "Continue", { ...bodyEdit(), session, cursor }), false);
  assert.equal(send.mock.callCount(), 0);
});


for (const text of ["", "/goal edited"]) {
  test(`a restored Planner edit can start only its saved ${text ? "text" : "image-only"} replacement`, async t => {
    const receipt = { type: "planner_conversation_edited", sequence: 3, timestamp: 4, planner_cut: reservedCut("request"),
      instruction: text, first_turn: true, literal_slash: true };
    const graph = { ...compile, ...observed(3), planningId: "old", events: [receipt] };
    const { actions, effects } = fixture({ routeType: "graph", state: { ...graph, plannerHistory: pendingHistory(3) },
      startPlanGoal: ({ goal, options, target }) => {
        assert.equal(goal, text);
        assert.deepEqual(target, { kind: "replacement", runId: graph.runId, editSequence: receipt.sequence });
        assert.equal(options.literalSlash, true);
        assert.equal(options.images, undefined);
        effects.push("launch");
        return { accepted: true, completion: Promise.resolve(true) };
      } });
    const edit = t.mock.method(conversationApi, "editPlanner", async () => graph);
    assert.deepEqual(effects, [], "reopening does not automatically issue writes");
    assert.ok(actions.retryPlannerReplacement);
    actions.retryPlannerReplacement();
    assert.deepEqual(effects, ["launch"]);
    assert.equal(edit.mock.callCount(), 0);
    const missingOwner = fixture({ state: { ...graph, plannerHistory: pendingHistory(3),
      events: [{ ...receipt, planner_cut: undefined }] }, routeType: "graph" });
    assert.equal(missingOwner.actions.retryPlannerReplacement, undefined);
    for (const plannerHistory of [undefined, pendingHistory(), pendingHistory(4)]) {
      const old = fixture({ state: { ...graph, plannerHistory }, routeType: "graph" });
      assert.equal(old.actions.retryPlannerReplacement, undefined, "no replay for historical or claimed cuts");
    }
  });
}

test("a replayed projection cannot start a later identical Planner edit", async t => {
  const graph = { ...compile, planningId: "old" };
  t.mock.method(conversationApi, "editPlanner", async () => ({
    ...graph, ...observed(4), plannerHistory: pendingHistory(4), events: [
      { sequence: 4, timestamp: 4, type: "planner_conversation_edited", planner_cut: reservedCut("another"), instruction: "Same" },
    ],
  }));
  const { actions, effects } = fixture({ state: graph, routeType: "graph" });
  assert.equal(await actions.handleEditMessageSubmit(message, "Same", bodyEdit()), false);
  assert.ok(!effects.includes("plan"));
});
