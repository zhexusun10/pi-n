import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { runtimeService } from "../src/services/runtime.ts";
import { useConversationEdits } from "../src/hooks/useConversationEdits.ts";
import { defaultConfig, emptySnapshot, type Execution, type ImageAttachment } from "../src/types.ts";

type Options = Parameters<typeof useConversationEdits>[0];
const message = { id: "msg-initial-goal", parentId: null, role: "user" as const, text: "Original" };
const state = { ...emptySnapshot, runId: "run", approved: true, phase: "completed",
  originalGoal: message.text, graph: { nodes: [{ id: "task", task: message.text }], edges: [] } };

function fixture(overrides: Partial<Options>) {
  let actions!: ReturnType<typeof useConversationEdits>;
  const errors: string[] = [], effects: string[] = [];
  function Harness() {
    actions = useConversationEdits({
      state, routeType: "serial", selected: "", selectedMergerId: "", sessionEntries: [message], effectiveMessages: [message],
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
        [{ id: "active", node: "task", status: "running", output: "", startedAt: 1 } as Execution] : [] } };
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

test("Planner edits and version switches keep the selected turn's slash intent on replacement", async t => {
  const text = '/goal discuss this';
  const original = { ...message, text, versions: [{ id: 'v1', text, timestamp: 1 }] };
  const graph = { ...state, planType: 'graph' as const, planningId: 'plan', originalGoal: text, graph: state.graph };
  let literal: boolean | undefined;
  t.mock.method(runtimeService, 'editPlanner', async ({ instruction }: { instruction: string }) => ({ ...graph,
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

test("an accepted branch updates its turn without waiting for a paused Run to resume", async t => {
  const receipt = { ...state, paused: true, executions: [{ id: "first", node: "task", status: "completed" } as Execution] };
  const resuming = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
  t.mock.method(runtimeService, 'editNode', async () => receipt);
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
  const receipt = { ...state, executions: [{ id: "first", node: "task", status: "completed" } as Execution],
    events: [{ sequence: 2, timestamp: 2000, type: "conversation_edited", target: "task", first_turn: true }] };
  t.mock.method(runtimeService, "editNode", async () => receipt);
  let entries = [original] as Options["sessionEntries"];
  const { actions } = fixture({ state: { ...receipt, events: [] }, sessionEntries: entries,
    setSessionEntries: next => { entries = typeof next === "function" ? next(entries) : next; } });
  assert.equal(await actions.handleEditMessageSubmit(original, original.text), true);
  assert.equal(entries[0].timestamp, 2000);
  assert.deepEqual(entries[0].versions?.map(version => version.timestamp), [1000, 2000]);
});

test("an unchanged message retries from its original turn even when later turns have the same text", async t => {
  const executions = ["first", "later"].map(id => ({ id, node: "task", status: "completed" } as Execution));
  const receipt = { ...state, executions };
  const turn = { ...message, id: "steer", node: "task", executionId: "first", userTurnOffset: 128 };
  const edit = t.mock.method(runtimeService, "editNode", async () => receipt);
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
  const prior = { ...state, executions: [{ id: "first", node: "task", status: "completed" } as Execution] };
  const receipt = { ...prior, events: [{ sequence: 3, timestamp: 3, type: "conversation_edited", target: "task",
    first_turn: true, instruction: "", images, selected_version: 0 }] };
  t.mock.method(runtimeService, "editNode", async () => receipt);
  let entries: Options["sessionEntries"] = [edited];
  const { actions } = fixture({ state: prior, sessionEntries: entries,
    setSessionEntries: next => { entries = typeof next === "function" ? next(entries) : next; } });
  assert.equal(await actions.handleEditMessageSubmit({ ...edited, images }, "", 0), true);
  assert.equal(entries[0].text, "");
  assert.deepEqual(entries[0].images, images);
  assert.equal(entries[0].currentVersionIndex, 0);
});

test("an image-only edit sends empty text but removing the last image rejects an empty edit", async t => {
  const receipt = { ...state, executions: [{ id: "first", node: "task", status: "completed" } as Execution] };
  const images: ImageAttachment[] = [{ type: "image", mimeType: "image/png", data: "AAAA" }];
  const edit = t.mock.method(runtimeService, "editNode", async () => receipt);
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
