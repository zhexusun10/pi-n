import { fixtureGraphView } from "./fixtures/graph-view.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { createPlannerEventHandler } from "../src/features/planner/application/plannerEvents.ts";
import { claimOpeningDraft } from "../src/features/conversation/application/openingDraft.ts";
import { livePlannerSteerId } from "../src/services/plannerText.ts";
import { ComposerDrafts } from "../src/services/composerDrafts.ts";
import { landingDraftKey, LandingGoal } from "../src/services/landingDraft.ts";
import { registerImageBlobUrl, getRegisteredImageBlob } from "../src/services/originalImagePreview.ts";
import { plannerInputView, resolvePlannerQueue } from "../src/services/planningRecovery.ts";
import { initialPlannerStream, type PlannerStreamState } from "../src/services/plannerStream.ts";
import { runFixture, planningActivity } from "./fixtures/run-snapshot.ts";
import { emptySnapshot, type PlannerAgentEvent, type PlanningSummary, type Snapshot } from "../src/types.ts";

const serverGraph = (graph: Snapshot["graph"], eventCursor = 1) => ({
  type: "graph_preview" as const, eventCursor, graph, graphView: fixtureGraphView(graph),
});
const draft = (task: string, eventCursor = 1) => serverGraph({ nodes: [{ id: "task", task }], edges: [] }, eventCursor);

function request(expectedRunId?: string, initial: Snapshot = emptySnapshot) {
  const effects: string[] = [];
  const completed: (string | undefined)[] = [];
  const admissions: [string, string][] = [];
  const failures: [PlanningSummary?, string?][] = [];
  const flags = { current: true, deleted: false, preview: true };
  let stream = initialPlannerStream;
  let state: Snapshot = initial;
  const queue: Array<(prev: PlannerStreamState) => PlannerStreamState> = [];
  const flush = () => { for (const update of queue.splice(0)) stream = update(stream); };
  const send = createPlannerEventHandler({
    current: () => flags.current, deleted: () => flags.deleted, canPreview: () => flags.preview,
    attemptAdmitted(runId, id) { admissions.push([runId, id]); },
    confirm: id => effects.push(`confirm:${id}`), started: id => effects.push(`start:${id}`),
    complete(snapshot, foreground, id) {
      completed.push(id);
      effects.push(`${foreground ? "view" : "background"}:${snapshot.runId}`);
    },
    fail(summary, id) { failures.push([summary, id]); effects.push("failed"); },
    setRoute: route => effects.push(route),
    updateStream(update) { flush(); stream = update(stream); },
    queueStream(update, leading) { queue.push(update); if (leading) flush(); },
    preview(update) { state = update(state); },
  }, expectedRunId);
  const agent = (event: PlannerAgentEvent) => send({ type: "planner", event });
  const start = (id: string, task: string) => agent({ type: "tool_execution_start", toolCallId: id,
    toolName: "edit_graph", args: { nodes: [{ id: "task", task }] } });
  const end = (id: string, exitCode = 0) => agent({ type: "tool_execution_end", toolCallId: id,
    toolName: "edit_graph", isError: exitCode !== 0, result: { details: { exitCode }, content: [{ type: "text", text: "done" }] } });
  const text = (delta: string) => agent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta } });
  return { send, agent, text, start, end, flush, flags, effects, admissions, completed, failures, view: () => state, stream: () => stream, graph: () => state.graph };
}

const snapshot = { ...emptySnapshot, ...runFixture("run", 1), planType: "graph" as const, approved: false, phase: "draft" as const, originalGoal: "goal", graph: { nodes: [{ id: "task", task: "server" }], edges: [] } };

test("live Planner keeps background Bash running until its own result", () => {
  const run = request();
  const call = { toolName: "bash", toolCallId: "job" };
  run.agent({ ...call, type: "tool_execution_start", args: { command: "test", background: true } });
  assert.equal(run.stream().tools[0].toolDelivery, undefined, "requested background is not a handoff");
  run.agent({ type: "pi_n_bash_backgrounded", toolCallId: call.toolCallId });
  run.agent({ type: "agent_end" });
  run.agent({ type: "agent_settled" });
  run.agent({ type: "message_start", message: { role: "assistant" } });
  assert.equal(run.stream().tools[0].status, "running");
  run.agent({ ...call, type: "tool_execution_end", isError: true, durationMs: 1300,
    result: { content: [{ type: "text", text: "Full output: job.log" }],
      details: { bashStatus: "failed", exitCode: 7, truncation: { truncated: false } } } });
  assert.deepEqual(run.stream().tools.map(t => [t.args?.command, t.status, t.exitCode, t.truncated, t.durationMs]),
    [["test", "error", 7, false, 1300]]);
});

test("sending a project draft leaves unrelated unbound files and previews intact", () => {
  const drafts = new ComposerDrafts();
  const file = new File(["preview"], "image.png");
  const url = registerImageBlobUrl(URL.createObjectURL(file), file);
  const unbound = landingDraftKey(undefined);
  drafts.setAttachment(unbound, { attachmentId: "waiting", file, imagePreview: url, previewIsObjectUrl: true });
  drafts.setAttachment(landingDraftKey("/repo"), { attachmentId: "sent", file, imagePreview: null });
  try {
    claimOpeningDraft(drafts, "/repo", new LandingGoal("/repo")).settle("accepted");
    assert.equal(drafts.attachment(landingDraftKey("/repo")), null);
    assert.equal(drafts.attachment(unbound)?.attachmentId, "waiting");
    assert.equal(getRegisteredImageBlob(url), file);
  } finally {
    drafts.clearAllAttachments();
  }
});

test("rejected Planner drafts recover attachments once without displacing a newer draft", () => {
  const drafts = new ComposerDrafts();
  const key = landingDraftKey("/repo");
  const image = new File(["preview"], "image.png");
  const url = registerImageBlobUrl(URL.createObjectURL(image), image);
  const attachment = { attachmentId: "old", file: image, imagePreview: url, previewIsObjectUrl: true };
  drafts.setAttachments(key, [attachment]);
  const landing = new LandingGoal("/repo");
  const first = claimOpeningDraft(drafts, "/repo", landing);
  assert.equal(drafts.attachment(key), null);
  first.settle("rejected");
  assert.equal(getRegisteredImageBlob(url), image);
  assert.equal(drafts.attachment(key), attachment);
  const second = claimOpeningDraft(drafts, "/repo", landing);
  drafts.setAttachments(key, [{ attachmentId: "new", file: image, imagePreview: null }]);
  second.settle("rejected");
  assert.equal(getRegisteredImageBlob(url), null);
  assert.equal(drafts.attachment(key)?.attachmentId, "new");
});

test("live Planner steers use the recorded message time, not the time of rendering", () => {
  const run = request();
  const id = "12345678-1234-4234-8234-123456789abc";
  run.agent({ type: "message_start", message: { role: "user", piNPlannerSteerId: id,
    content: "change direction", timestamp: 1700000000123 } });
  const row = run.stream().items.at(-1)!;
  assert.equal(row.timestamp, 1700000000123);
  assert.equal(livePlannerSteerId(row), id);
  assert.equal(livePlannerSteerId({ ...row, plannerSteerId: undefined }), undefined);
  assert.equal(livePlannerSteerId({ ...row, id: "other" }), id);
});

test("a terminal Planner event fences late frames and duplicate completion", () => {
  const run = request();
  run.send({ type: "complete", snapshot });
  run.send({ type: "complete", snapshot });
  run.text("stale");
  run.send(serverGraph(snapshot.graph, 20));
  run.flush();
  assert.deepEqual(run.effects, ["confirm:run", "view:run"]);
  assert.equal(run.stream(), initialPlannerStream);
  assert.equal(run.graph(), emptySnapshot.graph);
});

test("Planner preserves quoted thinking tags across deltas while separating real reasoning", () => {
  const run = request();
  const chunks = ["``a ` ", "<thought>", "``\n`", "``xml\n", "<think>\n", "```\n", "~~~\n<thought>\n~~~\n"];
  const text = chunks.join("") + "done";
  for (const chunk of chunks) run.text(chunk);
  run.text("<think>private</think>done");
  run.agent({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: chunks.join("") + "<think>private</think>done" }] } });
  assert.equal(run.stream().plannerText, text);
  assert.equal(run.stream().plannerThinking, "private");
  assert.equal(run.stream().items.at(-1)?.reply?.text, text);
});

test("Planner preserves wire order for coalesced and fragmented tags and backfills only missing text", () => {
  const source = "first<think>one</think>second<thought>two</thought>last <";
  for (const chunks of [[source], [...source], ["first<think>on"], []]) {
    const run = request();
    for (const chunk of chunks) run.text(chunk);
    run.agent({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: source }] } });
    assert.deepEqual(run.stream().items.map(row => [row.type, row.content]), [
      ["text", "first"], ["thinking", "one"], ["text", "second"], ["thinking", "two"], ["text", "last <"],
    ]);
    assert.equal(run.stream().plannerText, "firstsecondlast <");
    assert.equal(run.stream().items.at(-1)?.reply?.text, "firstsecondlast <");
  }
});

test("Planner publishes the first visible phrase immediately and batches the rest in order", () => {
  const run = request();
  run.text(" <thi");
  run.text("nk>private</think>");
  assert.equal(run.stream(), initialPlannerStream);
  run.text("answer");
  assert.equal(run.stream().plannerThinking, "private");
  assert.equal(run.stream().plannerText.trim(), "answer");
  run.text(" later");
  assert.equal(run.stream().plannerText.trim(), "answer");
  run.flush();
  assert.equal(run.stream().plannerText.trim(), "answer later");
  run.agent({ type: "message_start", message: { role: "assistant" } });
  run.text("next");
  assert.ok(run.stream().plannerText.endsWith("next"));
});

test("Planner never appends a new reply to an aborted message with a partial tag", () => {
  const run = request();
  run.text("before <th");
  run.agent({ type: "message_end", message: { role: "assistant", stopReason: "aborted", content: [] } });
  run.agent({ type: "message_start", message: { role: "assistant" } });
  run.text("after");
  run.agent({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "after" }] } });
  assert.deepEqual(run.stream().items.map(row => row.content), ["before <th", "after"]);
});

test("each Planner request owns its tool arguments and text cursor, including delayed frame updates", () => {
  const a = request(), b = request();
  a.text("<think>private");
  b.text("visible");
  assert.equal(b.stream().plannerText, "visible");
  assert.equal(a.stream(), initialPlannerStream);
  a.start("same", "A");
  b.start("same", "B");
  assert.equal(a.stream().plannerThinking, "private");
  assert.equal(b.stream().plannerText, "visible");
  b.end("same");
  a.end("same");
  assert.deepEqual(a.graph().nodes, []);
  b.send(draft("B", 50));
  a.send(draft("A", 1));
  assert.equal(a.graph().nodes[0].task, "A");
  assert.equal(b.graph().nodes[0].task, "B");
  a.text("</think>answer");
  a.flush();
  assert.equal(a.stream().plannerText, "answer");
});

test("unidentified arguments cannot be reused by another assistant message or another call ID", () => {
  const run = request();
  run.agent({ type: "tool_execution_start", toolName: "edit_graph", args: { nodes: [{ id: "stale" }] } });
  run.agent({ type: "tool_execution_end", toolCallId: "", isError: false, toolName: "edit_graph", result: { content: [] } });
  assert.deepEqual(run.graph().nodes, []);
  run.agent({ type: "message_start", message: { role: "assistant" } });
  run.agent({ type: "tool_execution_start", toolName: "edit_graph", toolCallId: "new" });
  run.end("new");
  assert.deepEqual(run.graph().nodes, []);
  run.agent({ type: "message_update", assistantMessageEvent: { type: "toolcall_end", contentIndex: 0,
    toolCall: { name: "edit_graph", id: "known", arguments: { nodes: [{ id: "current" }] } } } });
  run.agent({ type: "tool_execution_start", toolName: "edit_graph", toolCallId: "known" });
  run.end("known");
  assert.deepEqual(run.graph().nodes, []);
  run.send(serverGraph({ nodes: [{ id: "current", task: "known" }], edges: [] }));
  assert.deepEqual(run.graph().nodes.map(node => node.id), ["current"]);
});

test("missing tool verdicts cannot approve Planner edits", () => {
  const run = request();
  run.start("bad", "not confirmed");
  // Simulate invalid wire data that bypassed the Rust host.
  run.agent({ type: "tool_execution_end", toolName: "edit_graph", toolCallId: "bad",
    result: { isError: false } } as PlannerAgentEvent);
  assert.deepEqual(run.graph().nodes, []);
  assert.equal(run.stream().tools[0].status, "interrupted");
  run.start("good", "confirmed");
  run.end("good");
  assert.deepEqual(run.graph().nodes, []);
  run.send(draft("confirmed"));
  assert.equal(run.graph().nodes[0].task, "confirmed");
});

test("a duplicate buffered tool result cannot erase an accepted out-of-order edit", () => {
  const run = request();
  run.start("first", "old");
  run.start("second", "new");
  run.send(draft("new", 2));
  run.end("second");
  run.end("second");
  run.end("first");
  run.send(draft("old", 1));
  run.send(draft("duplicate", 2));
  assert.equal(run.graph().nodes[0].task, "new");
});

test("Planner cards settle independently while the graph waits for a persisted preview", () => {
  const run = request();
  run.start("bad", "ignored");
  run.start("first", "old");
  run.start("second", "new");
  run.end("second");
  run.end("first");
  assert.equal(run.stream().tools.at(-1)?.status, "success");
  assert.equal(run.graph().nodes.length, 0);
  run.end("bad", 1);
  assert.equal(run.graph().nodes.length, 0);
  run.send(draft("new", 18));
  assert.equal(run.graph().nodes[0].task, "new");
  assert.equal(run.stream().tools[0].status, "error");
  run.start("late", "local");
  run.send(serverGraph(snapshot.graph, 20));
  run.end("late");
  assert.equal(run.graph(), snapshot.graph);
  assert.equal(run.stream().tools.at(-1)?.status, "success");
});

test("a resumed execution blocks both preview sources without dropping Planner transcript rows", () => {
  const run = request();
  run.start("one", "local");
  run.flags.preview = false;
  run.end("one");
  run.send(serverGraph(snapshot.graph, 20));
  assert.equal(run.graph().nodes.length, 0);
  assert.equal(run.stream().tools[0].status, "success");
});

test("Planner identity is pinned to the revision or first confirmation, including replayed events", () => {
  const revision = request("run");
  assert.throws(() => revision.send({ type: "run_started", runId: "other" }));
  revision.text("late");
  revision.flush();
  assert.equal(revision.stream(), initialPlannerStream);
  assert.deepEqual(revision.effects, []);
  const run = request();
  run.send({ type: "run_started", runId: "run" });
  run.send({ type: "run_started", runId: "run" });
  assert.deepEqual(run.effects, ["confirm:run", "start:run"]);
  assert.throws(() => run.send({ type: "complete", snapshot: { ...snapshot, runId: "other" } }));
  assert.deepEqual(run.effects, ["confirm:run", "start:run"]);
});

test("Planner rejects a foreign failure or completion before rendering; the terminal fence still holds", () => {
  const admitted = { runId: "run", planningId: "A" };
  const summary = { ...admitted, roles: {}, totalPlanningDuration: 1, modelDuration: 1 };
  for (const terminal of [
    { type: "error", error: "foreign", planningId: "B" },
    { type: "error", error: "foreign", planningId: "A", summary: { ...summary, runId: "other" } },
    { type: "error", error: "foreign", planningId: "A", summary: { ...summary, planningId: "B" } },
    { type: "complete", snapshot, completedPlanningId: "B" },
  ] as const) {
    const run = request();
    run.send({ type: "run_started", ...admitted });
    assert.throws(() => run.send(terminal));
    run.text("late");
    run.send({ type: "complete", snapshot });
    run.flush();
    assert.deepEqual(run.effects, ["confirm:run", "start:run"]);
    assert.deepEqual(run.stream().items, []);
  }
  const accepted = request();
  accepted.send({ type: "run_started", ...admitted });
  accepted.send({ type: "error", planningId: "A", summary, error: "failed" });
  assert.deepEqual(accepted.failures, [[summary, "A"]]);
});

test("Planner recovery cannot change logs or grant a live queue before a matching start", () => {
  const run = request("run");
  const recovery = { type: "planning_recovery", runId: "run", planningId: "A" } as const;
  run.send(recovery);
  assert.throws(() => run.send({ ...recovery, planningId: "B" }));
  assert.equal(run.stream().recoveringPlanningId, "A");
  assert.equal(run.stream().planningId, undefined);
  assert.deepEqual(run.effects, []);
  run.send({ ...recovery, type: "run_started" });
  assert.equal(run.stream().planningId, "A");

  const conflict = request("run");
  conflict.send(recovery);
  assert.throws(() => conflict.send({ ...recovery, type: "run_started", planningId: "B" }));
  assert.deepEqual(conflict.effects, []);
});

test("a detached revision admits exactly one Stop owner even if the stream fails", () => {
  const run = request("run");
  run.send({ type: "run_started", runId: "run" });
  assert.deepEqual(run.admissions, []);
  run.flags.current = false;
  run.send({ type: "run_started", runId: "run", planningId: "A" });
  run.send({ type: "run_started", runId: "run", planningId: "A" });
  run.send({ type: "error", planningId: "A", error: "stopped" });
  run.send({ type: "run_started", runId: "run", planningId: "B" });
  assert.deepEqual(run.admissions, [["run", "A"]]);
  assert.equal(run.stream(), initialPlannerStream);
});

test("the optimistic Planner turn belongs to the completed operation, not the refreshed projection", () => {
  const later = { ...snapshot, planningId: "B" };
  for (const current of [true, false]) {
    const run = request("run");
    run.send({ type: "run_started", runId: "run" });
    run.send({ type: "run_started", runId: "run", planningId: "A" });
    run.send({ type: "run_started", runId: "run" });
    run.flags.current = current;
    run.send({ type: "complete", snapshot: later, completedPlanningId: "A" });
    assert.deepEqual(run.effects, ["confirm:run", "start:run", current ? "view:run" : "background:run"]);
    assert.deepEqual(run.completed, ["A"]);
  }
  const silent = request("run");
  silent.send({ type: "complete", snapshot: later });
  assert.deepEqual(silent.completed, [undefined], "a projection alone cannot bind the input");
});

test("neither graph preview grants rights; a confirmed stream may use only its own durable queue", () => {
  const owner = { runId: "run", planningId: "new" };
  const base = { ...snapshot, ...runFixture("run", 7, { ...planningActivity, allow: ["editGraph"] }),
    planningId: "new", planning: { ...owner, roles: {}, modelDuration: 0, totalPlanningDuration: 0, status: "running" } };
  const stream = { ...initialPlannerStream, ...owner, stage: "planning" as const };
  for (const tool of [true, false]) {
    const run = request("run", base);
    run.send({ type: "run_started", ...owner });
    if (tool) { run.start("tool", "draft"); run.send(draft("draft", 8)); run.end("tool"); }
    else run.send(serverGraph(snapshot.graph, 20));
    const preview = run.view();
    assert.equal(preview.eventCursor, undefined);
    assert.equal(preview.capabilities, undefined);
    assert.equal(resolvePlannerQueue(preview, { stream }), undefined);
    assert.equal(plannerInputView(preview, undefined, stream), undefined);
    assert.equal(plannerInputView(preview, { ...base, runId: "other" }, stream), undefined);
    assert.equal(plannerInputView(preview, base, { ...stream, planningId: "other" }), undefined);
    assert.equal(plannerInputView(preview, base, stream), base);
    assert.deepEqual(resolvePlannerQueue(base, { stream }), owner);
  }
});

test("diagnostic text never converts a Planner failure into cancellation", () => {
  const run = request("run");
  const error = "Planning was stopped for this Run";
  run.send({ type: "error", error });
  assert.equal(run.failures.length, 1);
  assert.equal(run.stream().items.at(-1)?.content, error);
});

test("Planner queue targets require one consistent live owner, not a represented or continued-from log", () => {
  const run = request("run");
  const owner = { runId: "run", planningId: "new" };
  const history: Snapshot = { ...snapshot, planningId: "old", planning: { runId: "run", planningId: "old", status: "failed",
    roles: {}, modelDuration: 0, totalPlanningDuration: 0 } };
  const active = { ...snapshot, ...runFixture("run", 2, planningActivity), planningId: "new",
    planning: { ...owner, status: "running", roles: {}, modelDuration: 0, totalPlanningDuration: 0 } };
  const resolve = (state = history) => resolvePlannerQueue(state, {
    stream: { ...run.stream(), representedPlanningIds: ["old"] } as PlannerStreamState,
  });
  run.send({ type: "run_started", runId: "run" });
  assert.equal(resolve(), undefined);
  assert.equal(resolve(active), undefined, "a local launch cannot borrow even a running attempt before admission");
  run.send({ type: "run_started", ...owner });
  assert.deepEqual(run.effects, ["confirm:run", "start:run"]);
  assert.deepEqual(resolve(), owner);
  assert.deepEqual(resolve(active), owner);
  assert.deepEqual(resolvePlannerQueue(active, {}), owner, "a reopened Run uses its running summary");
  assert.equal(resolvePlannerQueue(history, {}), undefined);
  assert.equal(resolve({ ...active, runId: "other" }), undefined);
  assert.equal(resolve({ ...active, planningId: "other" }), undefined);
  assert.equal(resolve({ ...active, planning: { ...active.planning!, runId: "other" } }), undefined);
  assert.equal(resolve({ ...active, planning: { ...active.planning!, status: "success" } }), undefined);
  assert.equal(resolve({ ...active, planType: "serial" }), undefined);
  assert.equal(resolvePlannerQueue(active, { recovered: { ...active.planning!, planningId: "other" } }), undefined);
  assert.equal(resolvePlannerQueue(active, { stream: { ...owner, recoveringPlanningId: "other" } }), undefined);
  assert.throws(() => run.send({ type: "planning_recovery", ...owner, planningId: "other" }));
  assert.throws(() => run.send({ type: "run_started", ...owner, planningId: "other" }));
  assert.equal(run.stream().planningId, owner.planningId);
  const detached = request();
  detached.flags.current = false;
  detached.send({ type: "run_started", ...owner });
  assert.equal(detached.stream(), initialPlannerStream);
});

test("a receipt already deleted before confirmation cannot promote the provisional Run", () => {
  const run = request();
  run.flags.deleted = true;
  run.send({ type: "complete", snapshot });
  assert.deepEqual(run.effects, []);
});

test("detached receipts can confirm and commit in the background but cannot render; deletion wins", () => {
  const detached = request();
  detached.flags.current = false;
  detached.text("late");
  detached.send({ type: "route_decision", planType: "graph" });
  detached.send(serverGraph(snapshot.graph, 20));
  detached.send({ type: "complete", snapshot });
  detached.flush();
  assert.deepEqual(detached.effects, ["confirm:run", "background:run"]);
  assert.equal(detached.stream(), initialPlannerStream);
  assert.equal(detached.graph(), emptySnapshot.graph);
  const deleted = request();
  deleted.send({ type: "run_started", runId: "run" });
  deleted.flags.deleted = true;
  deleted.send({ type: "complete", snapshot });
  assert.deepEqual(deleted.effects, ["confirm:run", "start:run"]);
});

test("Planner recovery switches only the current owner to its saved log", () => {
  const run = request("run");
  const recovery = { type: "planning_recovery" as const, runId: "run", planningId: "plan" };
  assert.throws(() => run.send({ ...recovery, runId: "other" }));
  run.flags.current = false;
  run.send(recovery);
  assert.equal(run.stream().recoveringPlanningId, undefined);
  run.flags.current = true;
  run.send(recovery);
  assert.equal(run.stream().recoveringPlanningId, "plan");
  run.send({ type: "complete", snapshot });
  run.send({ ...recovery, planningId: "late" });
  assert.equal(run.stream().recoveringPlanningId, "plan");
});

test("Planner preserves Code Mode nesting while applying graph edits independently", () => {
  const run = request();
  const script = { toolName: "codemode", toolCallId: "script" };
  run.agent({ ...script, type: "tool_execution_start" });
  run.agent({ type: "tool_execution_start", toolName: "edit_graph", toolCallId: "script/1", parentToolCallId: "script",
    args: { nodes: [{ id: "task", task: "nested" }] } });
  run.end("script/1");
  run.send(draft("nested"));
  run.agent({ ...script, type: "tool_execution_end", isError: false });
  assert.equal(run.graph().nodes[0].task, "nested");
  assert.equal(run.stream().tools[1].parentToolCallId, "script");
  assert.equal(run.stream().tools[1].status, "success");
});
