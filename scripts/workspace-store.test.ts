import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { ConversationIndex } from "../src/features/conversation/conversationIndex.ts";
import { WorkspaceStore } from "../src/features/workspace/workspaceStore.ts";
import { readStorageJson, STORAGE_KEYS, writeStorageJson, writeStorageString } from "../src/services/appStorage.ts";
import { RunSnapshotStore } from "../src/services/runSnapshotStore.ts";
import { DEFAULT_PIN_DOT_COLOR, emptySnapshot } from "../src/types.ts";
import { groupSidebarRuns } from "../src/features/conversation/sidebarGroups.ts";

test("sidebar group offsets preserve pin priority, provisional date and archive isolation", () => {
  const today = new Date(2026, 2, 10).getTime();
  const input = { today, runs: ["early", "new", "hook", "pin", "archived"],
    runCardKeys: { new: `pending-${today}` }, runUpdatedAt: { early: today - 1 },
    archivedRunIds: new Set(["archived"]), hookAuthors: new Set(["hook", "pin", "archived"]),
    pinnedRuns: { pin: DEFAULT_PIN_DOT_COLOR } };
  const { groups } = groupSidebarRuns({ ...input, showArchivedRuns: false });
  assert.deepEqual(groups.map(g => [g.start, ...g.ids]), [[0, "pin"], [1, "hook"], [2, "new"], [3, "early"]]);
  const archived = groupSidebarRuns({ ...input, showArchivedRuns: true, collapsedGroups: ["更早"], runSections: { archived: "Work" } });
  assert.deepEqual(archived.groups.map(g => [g.label, g.start, ...g.ids]), [["更早", 0, "archived"]]);
});

test("sidebar sections have independent keys and folded groups consume no drag slots", () => {
  const { groups, sectionNames } = groupSidebarRuns({
    runs: ["pin", "a", "new", "hook", "b", "early"], pinnedRuns: { pin: DEFAULT_PIN_DOT_COLOR },
    runSections: { a: "今天的任务", b: "今天的任务", pin: "今天的任务", other: "Elsewhere" }, collapsedGroups: ["置顶", "今天"],
    showArchivedRuns: false, hookAuthors: new Set(["hook", "b"]), runCardKeys: {}, runUpdatedAt: { new: Date.now() }, today: Date.now() - 1000,
  });
  assert.deepEqual(sectionNames, ["今天的任务"]);
  assert.deepEqual(groups.map(g => [g.key, g.start, ...g.ids]), [
    ["置顶", 0], ["section:今天的任务", 0, "a", "b"], ["Ambient", 2, "hook"], ["今天", 3], ["更早", 3, "early"],
  ]);
});

function fixture(t: TestContext) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const values = new Map<string, string>();
  const writes: string[] = [];
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); writes.push(key); },
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  const snapshots = new RunSnapshotStore(emptySnapshot);
  return { index: new ConversationIndex(snapshots), snapshots, writes, values };
}

test("a fresh remote browser opens the most recent host project without replacing an existing selection", t => {
  fixture(t);
  const workspace = new WorkspaceStore();
  const history = [{ repository: "/other", updatedAt: 1 }, { repository: "/latest", updatedAt: 9 }];
  const cwd = { path: "/installation", name: "Installation" };
  assert.equal(workspace.restore(cwd, cwd.path, history).repository, "/latest");
  workspace.open({ path: "/chosen", name: "Chosen" });
  assert.equal(new WorkspaceStore().restore(cwd, cwd.path, history).repository, "/chosen");
});

test("other devices add missing workspaces and conversations without stealing the active draft", t => {
  const { index, snapshots } = fixture(t);
  const workspace = new WorkspaceStore();
  workspace.open({ name: "Local", path: "/local" });
  const first = { repository: "/local", runId: "local", title: "Local" };
  index.restore([first], [], snapshots.capture());
  index.recordRunToWorkspace("pending-message", "/local", "Waiting");
  const incoming = [
    { repository: "/other", runId: "other", title: "New project" },
    { repository: "/local", runId: "remote", title: "Phone" },
    { ...first, title: "Stale" },
  ];
  workspace.includeOwners(index.discover(incoming, snapshots.capture()));
  assert.equal(workspace.preferredProject()?.path, "/local");
  assert.equal(workspace.findProject("/other")?.name, "other");
  assert.deepEqual(index.getSnapshot().workspaceRuns["/local"], ["remote", "pending-message", "local"]);
  assert.deepEqual(index.getSnapshot().workspaceRuns["/other"], ["other"]);
  assert.equal(index.getSnapshot().runLabels.local, "Local");
  assert.deepEqual(index.discover(incoming, snapshots.capture()), []);
});

test("Hook wakes date new and existing cards without refreshing history on reconnect", t => {
  const { index, snapshots } = fixture(t);
  const today = new Date(2026, 2, 10).getTime();
  const tomorrow = new Date(2026, 2, 11).getTime();
  const sentAt = { existing: today - 1, recent: today + 100 };
  writeStorageJson(STORAGE_KEYS.runLastSentAt, sentAt);
  index.restore(["existing", "recent", "writer"].map(runId => ({
    runId, repository: "/repo", title: runId, updatedAt: today - 1,
  })), [], snapshots.capture());
  const entries = [
    { runId: "writer", name: "Ambient Hook" },
    { runId: "existing", name: "Ambient Hook", lastWakeAt: today },
    { runId: "new", name: "Build", lastWakeAt: today + 1 },
    { runId: "recent", name: "Review", lastWakeAt: today - 1 },
    { runId: "old", name: "Test", lastWakeAt: today - 1 },
  ];
  const { hookAuthors, hookTargets } = index.recordHookRuns("/repo", entries);
  const state = index.getSnapshot();
  assert.deepEqual(hookTargets, new Set(["existing", "new", "recent", "old"]));
  assert.equal(state.runLabels.existing, "existing");
  assert.equal(state.runLabels.new, "Build");
  assert.deepEqual(state.runLastSentAt, sentAt);
  const groups = (day: number) => groupSidebarRuns({
    runs: state.workspaceRuns["/repo"], runUpdatedAt: state.runUpdatedAt, runCardKeys: state.runCardKeys,
    pinnedRuns: state.pinnedRuns, showArchivedRuns: false, hookAuthors, today: day,
  }).groups.map(g => [g.key, ...g.ids]);
  assert.deepEqual(groups(today), [
    ["Ambient", "writer"], ["今天", "new", "recent", "existing"], ["昨天", "old"],
  ]);
  index.recordHookRuns("/repo", entries);
  assert.equal(index.getSnapshot(), state);
  assert.deepEqual(groups(tomorrow), [
    ["Ambient", "writer"], ["昨天", "new", "recent", "existing"], ["更早", "old"],
  ]);
});

test("bootstrap hydrates the validated data path and only retains unavailable hints", t => {
  const { snapshots } = fixture(t);
  writeStorageString(STORAGE_KEYS.dataPath, "/old");
  writeStorageJson(STORAGE_KEYS.pinnedRuns, { other: "coral" });
  writeStorageJson(STORAGE_KEYS.archivedRuns, ["offline"]);
  const index = new ConversationIndex(snapshots);
  assert.deepEqual(index.getSnapshot().archivedRuns, ["offline"]);
  assert.deepEqual(index.getSnapshot().pinnedRuns, { other: "coral" });
  writeStorageString(STORAGE_KEYS.dataPath, "/new");
  writeStorageJson(STORAGE_KEYS.workspaceRuns, { "/repo": ["missing", "offline", "current"] });
  writeStorageJson(STORAGE_KEYS.runLabels, { offline: "Cached", current: "Obsolete" });
  writeStorageJson(STORAGE_KEYS.runModes, { offline: "serial" });
  writeStorageJson(STORAGE_KEYS.runLastSentAt, { missing: 1, offline: 2 });
  writeStorageJson(STORAGE_KEYS.pinnedRuns, { missing: "yellow", current: "coral" });
  writeStorageJson(STORAGE_KEYS.archivedRuns, ["missing", "current"]);
  assert.deepEqual(index.getSnapshot().workspaceRuns, {});
  index.restore([{ runId: "current", repository: "/repo", title: "Authoritative", updatedAt: 10 }], ["offline"], snapshots.capture());
  const state = index.getSnapshot();
  assert.deepEqual(state.workspaceRuns, { "/repo": ["offline", "current"] });
  assert.deepEqual(state.runLabels, { offline: "Cached", current: "Authoritative" });
  assert.deepEqual(state.runModes, { offline: "serial" });
  assert.deepEqual(state.archivedRuns, ["current"]);
  assert.deepEqual(state.pinnedRuns, {});
  assert.equal(snapshots.status("offline").suspended, true);
  assert.deepEqual(state.runUpdatedAt, { current: 10, offline: 2 });
  assert.deepEqual(readStorageJson(STORAGE_KEYS.runLastSentAt), { offline: 2 });
  assert.deepEqual(readStorageJson(STORAGE_KEYS.pinnedRuns), {});
  assert.deepEqual(readStorageJson(STORAGE_KEYS.archivedRuns), ["current"]);
  writeStorageString(STORAGE_KEYS.dataPath, "/old");
  assert.deepEqual(readStorageJson(STORAGE_KEYS.pinnedRuns), { other: "coral" });
});

test("sidebar sections reject reserved headings on restore and batch moves without unpinning", t => {
  const { index, snapshots } = fixture(t);
  writeStorageJson(STORAGE_KEYS.runSections, { a: "昨天", b: "Today’s tasks" });
  index.restore(["a", "b"].map(runId => ({ runId, repository: "/repo", title: runId, updatedAt: 10 })), [], snapshots.capture());
  assert.deepEqual(index.getSnapshot().runSections, { b: "Today’s tasks" });
  assert.deepEqual(index.getSnapshot().workspaceSections, { "/repo": ["Today’s tasks"] });
  index.pin("a", "/repo", "blue");
  const before = index.getSnapshot();
  for (const name of ["今天", " 昨天 ", "更早", "置顶", "Today", "yesterday", "Earlier", " PINNED "]) {
    index.moveToSection("/repo", ["a", "b"], name);
    assert.equal(index.getSnapshot(), before);
  }
});

test("sidebar section moves persist as a single workspace-scoped change and preserve the remaining pins", t => {
  const { index, snapshots } = fixture(t);
  const summaries = ["a", "b", "pin", "archived", "foreign"].map(runId => ({
    runId, repository: runId === "foreign" ? "/other" : "/repo", title: runId, updatedAt: 10,
  }));
  index.restore(summaries, [], snapshots.capture());
  index.pin("pin", "/repo", "blue");
  index.pin("b", "/repo", "coral");
  index.archive("archived", "/repo");
  index.recordRunToWorkspace("pending-1", "/repo");
  index.setGroupCollapsed("/repo", "section:Work", true);
  index.setGroupCollapsed("/other", "section:Work", true);
  let changes = 0;
  index.subscribe(() => changes++);
  const ids = ["pending-1", "b", "a", "archived", "foreign", "missing"];
  index.moveToSection("/repo", ids, "   ");
  index.moveToSection("/repo/", ids, " Work ");
  assert.equal(changes, 1);
  assert.deepEqual(index.getSnapshot().pinnedRuns, { pin: "blue" });
  assert.equal(index.getSnapshot().workspaceRuns["/repo"][0], "pin");
  assert.deepEqual(index.getSnapshot().runSections, { a: "Work", b: "Work" });
  assert.deepEqual(index.getSnapshot().collapsedRunGroups, { "/repo": [], "/other": ["section:Work"] });
  index.archive("a", "/repo");
  const restored = new ConversationIndex(snapshots);
  restored.restore(summaries, [], snapshots.capture());
  restored.unarchive("a");
  assert.deepEqual(restored.getSnapshot().runSections, { a: "Work", b: "Work" });
  restored.moveToSection("/repo", ["a"], null);
  restored.remove(new Set(["b"]));
  assert.deepEqual(readStorageJson(STORAGE_KEYS.runSections), {});
  assert.deepEqual(readStorageJson(STORAGE_KEYS.workspaceSections), { "/repo": ["Work"] });
});

test("sidebar sections never follow a conversation when its workspace ownership is corrected", t => {
  const { index, snapshots } = fixture(t);
  const ids = ["a", "b", "c"];
  for (const id of ids) index.recordRunToWorkspace(id, "/old");
  index.moveToSection("/old", ids, "Private");
  index.recordRunToWorkspace("a", "/new");
  index.recordHookRuns("/new", [{ runId: "b", name: "Hook" }]);
  const live = index.getSnapshot();
  const restored = new ConversationIndex(snapshots);
  restored.restore(ids.map(runId => ({ runId, title: runId, repository: "/new", updatedAt: 10 })), [], snapshots.capture());
  assert.deepEqual(live.runSections, { c: "Private" });
  assert.deepEqual(restored.getSnapshot().runSections, {});
  assert.deepEqual(restored.getSnapshot().workspaceSections, { "/old": ["Private"] });
});

test("empty sidebar sections survive reload and deletion only detaches members in their own workspace", t => {
  const { index, snapshots } = fixture(t);
  const summaries = ["a", "b", "other"].map(runId => ({
    runId, repository: runId === "other" ? "/other" : "/repo", title: runId, updatedAt: 10,
  }));
  index.restore(summaries, [], snapshots.capture());
  index.moveToSection("/repo", ["a", "b"], "First");
  index.moveToSection("/repo", ["a", "b"], "Work");
  index.moveToSection("/other", ["other"], "Work");
  index.pin("a", "/repo", "blue");
  index.archive("b", "/repo");
  index.setGroupCollapsed("/repo", "section:Work", true);
  const restored = new ConversationIndex(snapshots);
  restored.restore(summaries, [], snapshots.capture());
  const before = restored.getSnapshot();
  assert.deepEqual(before.workspaceSections["/repo"], ["First", "Work"]);
  restored.deleteSection("/repo/", "Work");
  const after = restored.getSnapshot();
  assert.deepEqual(after.workspaceSections, { "/repo": ["First"], "/other": ["Work"] });
  assert.deepEqual(after.runSections, { other: "Work" });
  assert.deepEqual(after.collapsedRunGroups["/repo"], []);
  assert.deepEqual(after.pinnedRuns, { a: "blue" });
  assert.deepEqual(after.archivedRuns, ["b"]);
  assert.equal(after.workspaceRuns, before.workspaceRuns);
  restored.remove(new Set(["a", "b"]));
  restored.restore([summaries[2]], [], snapshots.capture());
  assert.deepEqual(restored.getSnapshot().workspaceSections["/repo"], ["First"]);
  restored.deleteSection("/repo", "First");
  assert.deepEqual(readStorageJson(STORAGE_KEYS.workspaceSections)?.["/repo"], []);
});

test("an image-only Direct opening replaces its old sidebar caption but not an explicit name", t => {
  const { index } = fixture(t);
  index.recordRunToWorkspace("a", "/repo", "Removed caption", "serial");
  const imageOnly = { ...emptySnapshot, runId: "a", planType: "serial" as const, originalGoal: "",
    events: [{ type: "direct_opened" as const, sequence: 1, timestamp: 1 },
      { type: "conversation_edited" as const, sequence: 2, timestamp: 2, target: "task", first_turn: true, instruction: "",
        images: [{ type: "image" as const, mimeType: "image/png", data: "AAAA" }] }] };
  index.syncSnapshotLabel(imageOnly);
  assert.equal(index.getSnapshot().runLabels.a, "");
  assert.equal(readStorageJson(STORAGE_KEYS.runLabels)?.a, "");
  index.syncSnapshotLabel({ ...imageOnly, title: "My conversation" });
  assert.equal(index.getSnapshot().runLabels.a, "My conversation");
});

test("a provisional card cannot overwrite a newer cached title from another window", t => {
  const { index, writes } = fixture(t);
  index.recordRunToWorkspace("a", "/repo", "Old title", "serial");
  writeStorageJson(STORAGE_KEYS.runLabels, { a: "Renamed elsewhere" });
  writes.length = 0;
  index.recordRunToWorkspace("pending-1", "/repo", "Not accepted yet", "graph");
  assert.equal(readStorageJson(STORAGE_KEYS.runLabels)?.a, "Renamed elsewhere");
  index.remove(new Set(["pending-1"]));
  assert.equal(writes.length, 0, "creating and cancelling a pending card has no durable changes");
});

test("a provisional card keeps its slot and key without saving the full prompt", t => {
  const { index, values } = fixture(t);
  index.recordRunToWorkspace("a", "/repo", "A", "serial");
  index.pin("a", "/repo", "blue");
  const prompt = "x".repeat(600);
  index.recordRunToWorkspace("pending-1", "/repo", prompt, "graph");
  assert.equal(index.getSnapshot().runLabels["pending-1"], prompt);
  // A concurrent durable update still needs to filter out the pending card.
  index.setLabel("a", "Updated title");
  assert.equal(readStorageJson(STORAGE_KEYS.runLabels)?.a, "Updated title");
  assert.ok([...values.values()].every(value => !value.includes(prompt) && !value.includes("pending-1")));
  const before = index.getSnapshot();
  let changes = 0;
  const unsubscribe = index.subscribe(() => changes++);
  index.replaceProvisional("pending-1", "b", prompt, "/repo");
  assert.equal(changes, 1);
  assert.deepEqual(before.workspaceRuns["/repo"], ["a", "pending-1"]);
  assert.deepEqual(index.getSnapshot().runCardKeys, { b: "pending-1" });
  assert.deepEqual(readStorageJson(STORAGE_KEYS.workspaceRunOrder), { "/repo": ["a", "b"] });
  assert.deepEqual(readStorageJson(STORAGE_KEYS.runModes), { a: "serial", b: "graph" });
  assert.equal(readStorageJson(STORAGE_KEYS.runLabels)?.b, `${prompt.slice(0, 512)}…`);
  unsubscribe();
  index.archive("a", "/repo");
  assert.equal(changes, 1);
  assert.deepEqual(readStorageJson(STORAGE_KEYS.pinnedRuns), {});
});

for (const workspace of [false, true]) test(`${workspace ? "workspace" : "single Run"} deletion prunes metadata in one publication`, t => {
  const { index, snapshots, writes } = fixture(t);
  index.recordRunToWorkspace("keep", "/other", "Keep", "serial");
  index.recordRunToWorkspace("stale-owner", "/repo", "Not confirmed", "serial");
  index.recordRunToWorkspace("pending-1", "/repo", "Delete", "graph");
  index.replaceProvisional("pending-1", "deleted", "Delete", "/repo");
  index.pin("deleted", "/repo", "blue");
  index.noteRunMessage("deleted", "/repo");
  const deleted = new Set(["deleted"]);
  if (workspace) {
    // The server may return IDs that were filed under a different project here.
    index.recordRunToWorkspace("elsewhere", "/other", "Also deleted", "serial");
    index.archive("elsewhere", "/other");
    deleted.add("elsewhere");
  }
  let changes = 0;
  index.subscribe(() => changes++);
  writes.length = 0;
  deleted.forEach(snapshots.remove);
  index.remove(deleted, workspace ? "/repo" : undefined);
  const after = index.getSnapshot();
  assert.equal(changes, 1);
  assert.equal(writes.length, new Set(writes).size, "each changed field is persisted at most once");
  assert.deepEqual(after.workspaceRuns["/repo"], workspace ? undefined : ["stale-owner"]);
  assert.deepEqual(after.workspaceRuns["/other"], ["keep"]);
  assert.deepEqual(after.runLabels, { keep: "Keep", "stale-owner": "Not confirmed" });
  assert.deepEqual(after.runModes, { keep: "serial", "stale-owner": "serial" });
  assert.deepEqual(after.runCardKeys, {});
  assert.deepEqual(after.runUpdatedAt, {});
  assert.deepEqual(after.runLastSentAt, {});
  assert.deepEqual(after.pinnedRuns, {});
  assert.deepEqual(after.archivedRuns, []);
  for (const key of ["workspaceRuns", "workspaceRunOrder", "runLabels", "runModes", "runLastSentAt", "pinnedRuns"] as const) {
    assert.deepEqual(readStorageJson(STORAGE_KEYS[key]), after[key]);
  }
  const count = writes.length;
  index.recordHookRuns("/repo", [{ runId: "deleted", name: "Late Hook" }]);
  index.noteRunMessage("deleted", "/repo");
  index.remove(deleted);
  assert.equal(index.getSnapshot(), after);
  assert.equal(writes.length, count);
});

test("discovery does not restore stale projects cleared while bootstrap was pending", t => {
  const { values } = fixture(t);
  writeStorageJson(STORAGE_KEYS.projects, [{ path: "/stale", name: "Old" }]);
  const workspace = new WorkspaceStore();
  assert.equal(workspace.getSnapshot().length, 1);
  values.delete(STORAGE_KEYS.projects);
  assert.equal(workspace.restore(null, "").discover, true);
  assert.deepEqual(workspace.getSnapshot(), []);
  assert.equal(readStorageJson(STORAGE_KEYS.projects), null, "do not disable discovery before it succeeds");
  workspace.open({ path: "/detected", name: "Found" });
  assert.deepEqual(readStorageJson(STORAGE_KEYS.projects)?.map(item => item.path), ["/detected"]);
});

test("project order survives re-opening an alias and an explicitly empty list suppresses discovery", t => {
  fixture(t);
  const workspace = new WorkspaceStore();
  const first = { path: "C:\\Repo", name: "Repo" };
  assert.equal(workspace.restore(null, "").discover, true);
  workspace.open(first);
  workspace.open({ path: "/other", name: "Other" });
  workspace.reorder(["/other", "c:/repo"], 1, 0);
  workspace.open({ ...first, path: "c:/repo/" });
  assert.deepEqual(new WorkspaceStore().getSnapshot().map(item => item.name), ["Repo", "Other"]);
  workspace.remove(first.path);
  assert.deepEqual(readStorageJson(STORAGE_KEYS.projectOrder), ["/other"]);
  workspace.remove("/other");
  assert.deepEqual(new WorkspaceStore().restore(first, first.path), { repository: "", repoInfo: null, discover: false });
});
