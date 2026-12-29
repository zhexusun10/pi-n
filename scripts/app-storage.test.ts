import assert from "node:assert/strict";
import test from "node:test";
import { RunComposerDrafts } from "../src/services/composerDrafts.ts";
import { getRegisteredImageBlob, registerImageBlobUrl } from "../src/services/originalImagePreview.ts";
import { readStorageJson, readStorageString, storageJsonKey, STORAGE_KEYS, writeStorageJson, writeStorageString } from "../src/services/appStorage.ts";

test("Run caches require both the current format and the backend data directory", () => withStorage(values => {
  values.set(STORAGE_KEYS.workspaceRuns, JSON.stringify({ "/repo": ["retired"] }));
  assert.equal(readStorageJson(STORAGE_KEYS.workspaceRuns), null);
  writeStorageString(STORAGE_KEYS.dataPath, "/data/a");
  writeStorageJson(STORAGE_KEYS.workspaceRuns, { "/repo": ["current-a"] });
  assert.deepEqual(readStorageJson(STORAGE_KEYS.workspaceRuns), { "/repo": ["current-a"] });
  writeStorageString(STORAGE_KEYS.dataPath, "/data/b");
  assert.equal(readStorageJson(STORAGE_KEYS.workspaceRuns), null);
  writeStorageString(STORAGE_KEYS.dataPath, "/data/a");
  assert.deepEqual(readStorageJson(STORAGE_KEYS.workspaceRuns), { "/repo": ["current-a"] });
  assert.ok(values.has(STORAGE_KEYS.workspaceRuns), "retired cache remains untouched");
}));

async function withStorage(work: (values: Map<string, string>) => void | Promise<void>) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  } });
  try { await work(values); }
  finally {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
}

test("composer drafts follow promotion to a durable Run and stay local to its data directory", () => withStorage(values => {
  const runs = new RunComposerDrafts("/data/a");
  const pending = runs.forRun("pending-1", "/repo");
  pending.set("main", "typed before run_started");
  pending.setImages("main", [{ type: "image", mimeType: "image/png", data: "session-only" }]);
  assert.equal(values.size, 0);
  runs.promote("pending-1", "run");
  assert.equal(runs.forRun("run", "/repo"), pending);
  assert.equal(new RunComposerDrafts("/data/a").forRun("run", "/repo").get("main"), "typed before run_started");
  assert.equal(new RunComposerDrafts("/data/b").forRun("run", "/repo").get("main"), undefined);
  assert.equal([...values.values()].some(value => value.includes("session-only")), false);
  pending.set("main", "updated after promotion");
  runs.forRun("other", "/repo").set("main", "unrelated");
  const reopened = new RunComposerDrafts("/data/a");
  assert.equal(reopened.forRun("run", "/repo").get("main"), "updated after promotion");
  reopened.forRun("run", "/repo").delete("main");
  const restored = new RunComposerDrafts("/data/a");
  assert.equal(restored.forRun("run", "/repo").get("main"), undefined);
  assert.equal(restored.forRun("other", "/repo").get("main"), "unrelated");
}));

test("a late acceptance cannot delete newer text in this window or another window", () => withStorage(async () => {
  const open = () => new RunComposerDrafts("/data").forRun("run", "/repo");
  const sender = open();
  sender.set("main", "submitted");
  const clearSent = sender.captureSubmission("main").dispatch(async () => true);
  const other = open();
  other.set("main", "new in another window");
  other.set("node", "another composer");
  assert.ok(await clearSent);
  assert.equal(sender.get("main"), undefined);
  assert.equal(open().get("main"), "new in another window");
  assert.equal(open().get("node"), "another composer");
  const clearOther = other.captureSubmission("main").dispatch(async () => true);
  other.set("main", "new in this window");
  assert.ok(await clearOther);
  assert.equal(other.get("main"), "new in this window");
  assert.equal(open().get("main"), "new in this window");
  const beforeRetype = other.captureSubmission("main").dispatch(async () => true);
  other.delete("main");
  other.set("main", "new in this window");
  assert.ok(await beforeRetype);
  assert.equal(open().get("main"), "new in this window", "text equality does not identify a submitted draft");
}));

test("rejected sends restore before recalls without replacing another window's draft", () => withStorage(async () => {
  const open = () => new RunComposerDrafts("/data").forRun("run", "/repo");
  const sender = open();
  const key = "main";
  const target = { runId: "run", node: "task", executionId: "first" };
  sender.set(key, "  original  ");
  const response = Promise.withResolvers<boolean>();
  const pending = sender.captureSubmission(key).dispatch(() => response.promise);
  const other = open();
  assert.equal(other.get(key), undefined);
  other.set(key, "other window");
  await sender.recoverStopped(key, target, async () => [{ text: "unread" }], rows => rows);
  assert.equal(open().get(key), "other window");
  response.resolve(false);
  assert.equal(await pending, false);
  assert.equal(sender.get(key), "  original  \n\nunread");
  assert.equal(open().get(key), "other window");
}));

test("deleting a Run removes unopened drafts and late updates cannot recreate them", () => withStorage(values => {
  const runs = new RunComposerDrafts("/data");
  const active = runs.forRun("active", "/repo");
  active.set("main", "first");
  new RunComposerDrafts("/data").forRun("unopened", "/repo").set("node", "second");
  runs.remove("unopened");
  runs.remove("active");
  active.set("main", "late recall");
  assert.equal(values.size, 0);
  assert.equal(runs.forRun("active", "/repo").get("main"), undefined);
}));

test("deleting a Run releases all its draft previews without revoking a different Run's files", context => withStorage(() => {
  const revoke = context.mock.method(URL, "revokeObjectURL", () => {});
  const runs = new RunComposerDrafts("/data");
  const first = runs.forRun("pending-1", "/repo");
  const other = runs.forRun("other", "/repo");
  const attach = (drafts: typeof first, key: string) => {
    const file = new File([key], `${key}.png`, { type: "image/png" });
    const imagePreview = registerImageBlobUrl(`blob:test/${key}`, file);
    drafts.setAttachment(key, { attachmentId: key, file, imagePreview, previewIsObjectUrl: true });
    return imagePreview;
  };
  const main = attach(first, "main"), node = attach(first, "node"), retained = attach(other, "other");
  runs.promote("pending-1", "accepted");
  assert.equal(runs.forRun("accepted", "/repo").attachment("main")?.imagePreview, main);
  assert.equal(revoke.mock.callCount(), 0);
  runs.remove("accepted");
  runs.remove("accepted");
  assert.deepEqual(revoke.mock.calls.map(call => call.arguments[0]), [main, node]);
  assert.equal(getRegisteredImageBlob(main), null);
  assert.equal(getRegisteredImageBlob(node), null);
  assert.equal(first.attachment("main"), null);
  assert.equal(getRegisteredImageBlob(retained), other.attachment("other")?.file);
  runs.remove("other");
}));

test("stored projects discard corrupt entries but preserve explicit empty lists and recoverable paths", () => withStorage(values => {
  const key = STORAGE_KEYS.projects;
  for (const value of [null, {}, "old", [null, 42, { path: 7 }]]) {
    values.set(key, JSON.stringify(value));
    assert.equal(readStorageJson(key), null);
  }
  values.set(key, "[]");
  assert.deepEqual(readStorageJson(key), [], "an intentionally empty sidebar must not restore removed workspaces");
  values.set(key, JSON.stringify([null, { path: "\\\\?\\C:\\repo", name: {}, id: 42, lastOpened: "new", branch: null },
    { path: "/good", id: "/good", name: "Good", branch: "main", clean: true, lastOpened: 123 }]));
  assert.deepEqual(readStorageJson(key), [
    { path: "C:\\repo", id: "C:\\repo", name: "repo", branch: "", clean: false, lastOpened: 0 },
    { path: "/good", id: "/good", name: "Good", branch: "main", clean: true, lastOpened: 123 },
  ]);
}));

test("valid stored settings and workspace identities survive decoding unchanged", () => withStorage(values => {
  const settings = { repository: "/repo", model: "test/default", thinkingLevel: "high", maxParallel: 4, maxFeedback: 3,
    feedbackEnabled: false, autoApprove: false, postTaskReview: true, isolatedWorkspacesEnabled: true,
    roleModels: { planner: { model: "test/planner", thinkingLevel: "off" }, nodeAgent: { model: "test/node" } } };
  writeStorageJson(STORAGE_KEYS.config, settings);
  assert.deepEqual(readStorageJson(STORAGE_KEYS.config), settings);
  const project = { id: "retained-card-id", path: "/repo", name: "Repo", branch: "main", clean: true, isShadow: false, lastOpened: 100 };
  values.set(STORAGE_KEYS.projects, JSON.stringify([project]));
  assert.deepEqual(readStorageJson(STORAGE_KEYS.projects), [project]);
}));

test("stored settings retain valid fields instead of trusting wrong scalar or nested types", () => withStorage(values => {
  values.set(storageJsonKey(STORAGE_KEYS.config), JSON.stringify({ repository: null, model: "test/model", thinkingLevel: "unsupported",
    maxParallel: 4, maxFeedback: "many", feedbackEnabled: false, autoApprove: "no", roleModels: {
      planner: { model: "test/planner", thinkingLevel: "high" }, nodeAgent: { model: 5 }, partitioner: null,
    } }));
  assert.deepEqual(readStorageJson(STORAGE_KEYS.config), { model: "test/model", maxParallel: 4, feedbackEnabled: false,
    roleModels: { planner: { model: "test/planner", thinkingLevel: "high" } } });
}));

test("stored conversation indexes reject invalid shapes and retain only renderable values", () => withStorage(values => {
  values.set(storageJsonKey(STORAGE_KEYS.workspaceRuns), JSON.stringify({ "/repo": ["run", null, 3], "/invalid": "run" }));
  values.set(storageJsonKey(STORAGE_KEYS.runLabels), JSON.stringify({ run: "Saved title", corrupt: { title: "not a React child" } }));
  values.set(storageJsonKey(STORAGE_KEYS.runModes), JSON.stringify({ run: "serial", corrupt: "unknown" }));
  assert.deepEqual(readStorageJson(STORAGE_KEYS.workspaceRuns), { "/repo": ["run"] });
  assert.deepEqual(readStorageJson(STORAGE_KEYS.runLabels), { run: "Saved title" });
  assert.deepEqual(readStorageJson(STORAGE_KEYS.runModes), { run: "serial" });
  values.set(storageJsonKey(STORAGE_KEYS.runLabels), "[]");
  assert.equal(readStorageJson(STORAGE_KEYS.runLabels), null);
  values.set(storageJsonKey(STORAGE_KEYS.config), "{incomplete");
  assert.equal(readStorageJson(STORAGE_KEYS.config), null);
  writeStorageJson(STORAGE_KEYS.runLabels, { run: "New title" });
  assert.deepEqual(readStorageJson(STORAGE_KEYS.runLabels), { run: "New title" });
}));

test("retired settings and incompatible model preferences cannot override defaults", () => withStorage(values => {
  const key = storageJsonKey(STORAGE_KEYS.config);
  assert.match(key, /^pi-n-format-v1:/);
  values.set(key.replace("format-v1:", "format-v0:"), JSON.stringify({ feedbackEnabled: true }));
  assert.equal(readStorageJson(STORAGE_KEYS.config), null);
  values.set(key, JSON.stringify({ model: "unqualified", maxParallel: -3, maxFeedback: 2.5,
    autoApprove: false, roleModels: { planner: { model: "old/" }, nodeAgent: { model: "provider/model" } } }));
  assert.deepEqual(readStorageJson(STORAGE_KEYS.config), {
    autoApprove: false, roleModels: { nodeAgent: { model: "provider/model" } },
  });
}));

test("unsupported pin colors are ignored", () => withStorage(values => {
  values.set(storageJsonKey(STORAGE_KEYS.pinnedRuns), JSON.stringify({
    black: "black", white: "white", royal: "royal-blue", blue: "blue", invalid: "unsupported", "pending-old": "white",
  }));
  assert.deepEqual(readStorageJson(STORAGE_KEYS.pinnedRuns), {
    black: "black", blue: "blue",
  });
}));

test("browser hint and custom order keys canonicalize at the same storage boundary", () => withStorage(() => {
  for (const key of [STORAGE_KEYS.workspaceRuns, STORAGE_KEYS.workspaceRunOrder] as const) {
    writeStorageJson(key, {
      "\\\\?\\UNC\\Server\\Share": ["a", "b"], "//SERVER/share/": ["b", "c"], "c:/": ["root", "pending-1"],
    });
    const expected = { "//server/share": ["a", "b", "c"], "c:/": ["root"] };
    const decoded = readStorageJson(key);
    assert.deepEqual(decoded, expected);
    writeStorageJson(key, decoded);
    assert.deepEqual(readStorageJson(key), expected);
  }
}));

test("unavailable browser storage does not break startup or writes", () => withStorage(() => {
  Object.defineProperty(globalThis, "localStorage", { configurable: true, get() { throw new Error("Blocked"); } });
  assert.equal(readStorageString(STORAGE_KEYS.projects), null);
  assert.equal(readStorageJson(STORAGE_KEYS.config), null);
  assert.doesNotThrow(() => writeStorageJson(STORAGE_KEYS.projects, []));
  const runs = new RunComposerDrafts("/data");
  const draft = runs.forRun("run", "/repo");
  draft.set("main", "still editable");
  assert.equal(draft.get("main"), "still editable");
  runs.remove("run");
}));
