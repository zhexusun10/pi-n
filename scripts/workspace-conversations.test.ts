import assert from "node:assert/strict";
import test from "node:test";
import { defaultConfig, emptySnapshot, type Snapshot } from "../src/types.ts";
import {
  bindRunToWorkspace,
  normalizeWorkspaceRuns,
  orderProjects,
  pinRunInWorkspace,
  promoteRunInWorkspace,
  reconcileWorkspaceConversations,
  removeWorkspaceRuns,
  reorderRunsInWorkspace,
  reorderSubset,
  selectWorkspaceProject,
  snapshotBelongsToWorkspace,
  unpinRunInWorkspace,
  workspaceKey,
} from "../src/services/workspaceConversations.ts";

const snapshot = (runId: string, repository: string): Snapshot => ({
  ...emptySnapshot, runId, config: { ...defaultConfig, repository },
});

test("authoritative summaries preserve backend order and normalize workspace ownership", () => {
  const summaries = [
    { runId: "newest", repository: "\\\\?\\C:\\Projects\\App\\", title: "Newest" },
    { runId: "foreign", repository: "/other", title: "Other" },
    { runId: "older", repository: "c:/projects/app", title: "" },
    { runId: "newest", repository: "/wrong", title: "Duplicate" },
    { runId: "pending-old", repository: "/other", title: "Provisional" },
    { runId: "unbound", repository: "", title: "Unbound" },
  ];
  const { runs, acceptedSummaries } = reconcileWorkspaceConversations(summaries);
  assert.deepEqual(runs, { "c:/projects/app": ["newest", "older"], "/other": ["foreign"] });
  assert.equal(acceptedSummaries.get("newest"), summaries[0], "the duplicate cannot replace owning metadata");
  assert.deepEqual(reconcileWorkspaceConversations([], runs).runs, {}, "an empty backend list is authoritative");
});

test("failed summary reads keep cached positions without disturbing authoritative order or owners", () => {
  const summaries = [
    { runId: "new", repository: "/cached", title: "New" },
    { runId: "healthy", repository: "/actual", title: "Healthy" },
    { runId: "later", repository: "/cached", title: "Later" },
    { runId: "unbound", repository: "", title: "Unbound" },
  ];
  const cache = { "/cached": ["damaged", "healthy", "later", "deleted", "unbound", "pending-old"], "/duplicate": ["damaged"] };
  const unavailable = new Set(["damaged", "healthy", "unbound", "pending-old", "no-owner"]);
  const first = reconcileWorkspaceConversations(summaries, cache, unavailable);
  assert.deepEqual(first.runs, { "/actual": ["healthy"], "/cached": ["new", "damaged", "later"] });
  assert.deepEqual(first.retainedUnavailable, ["damaged"]);
  assert.deepEqual(reconcileWorkspaceConversations(summaries, first.runs, unavailable).runs, first.runs);
});

test("Windows path aliases round-trip as keys without changing POSIX case or backslashes", () => {
  const aliases = [
    ["c:/projects/app", "\\\\?\\C:\\Projects\\App\\"],
    ["//server/share/app", "//Server/Share/App/", "\\\\?\\unc\\Server\\Share\\App", "//?/UNC/Server/Share/App", "\\\\server\\share\\app\\"],
    ["c:/", "C:\\", "C:/", "\\\\?\\C:\\", "//?/C:/"],
  ];
  for (const [key, ...spellings] of aliases) {
    for (const path of [key, ...spellings]) {
      assert.equal(workspaceKey(path), key, path);
      assert.equal(workspaceKey(workspaceKey(path)), key, path);
    }
  }
  assert.notEqual(workspaceKey("C:"), workspaceKey("C:/"));
  assert.notEqual(workspaceKey("C:/İ"), workspaceKey("C:/i\u0307"));
  for (const path of ["//?/UNC/host/", "\\\\?\\Volume{abc}\\", "\\\\?\\C:relative", "/", "/work/App", "/work/app", "/work/a\\b", "/work/a/b", "/\\Server\\Share", "///Not/UNC", "//./Root", "//Root"]) {
    assert.equal(workspaceKey(path), path);
  }
});

test("persisted aliases merge in first-seen order across repeated normalization", () => {
  const index = normalizeWorkspaceRuns({
    "\\\\Server\\Share\\App": ["a", "b"], "//?/UNC/SERVER/SHARE/App/": ["b", "c", "pending-1"],
    "c:/": ["root"], "C:/": ["root", "more"], default: ["foreign"],
  });
  assert.deepEqual(index, { "//server/share/app": ["a", "b", "c"], "c:/": ["root", "more"] });
  assert.deepEqual(normalizeWorkspaceRuns(index), index);
});

test("a Run has exactly one workspace even when cached in multiple workspaces", () => {
  const original = { "/a": ["newer", "a", "b"], "/b": ["a", "b"] };
  const repaired = bindRunToWorkspace(original, "a", "/a");
  assert.deepEqual(repaired, { "/a": ["newer", "a", "b"], "/b": ["b"] });
  assert.deepEqual(original, { "/a": ["newer", "a", "b"], "/b": ["a", "b"] }, "must not mutate React state");
  assert.equal(bindRunToWorkspace(repaired, "a", "/a"), repaired, "repeated observations are stable");
});

test("detached planning replaces its provisional ID in the originating workspace", () => {
  assert.deepEqual(bindRunToWorkspace({ "/a": ["newer", "pending-1", "older"], "/b": ["b", "pending-1"] }, "real-a", "/a", "pending-1"), {
    "/a": ["newer", "real-a", "older"], "/b": ["b"],
  });
});

test("repeated detached completion events do not reorder an already replaced card", () => {
  const index = { "/a": ["newer", "real-a", "older"], "/b": ["b"] };
  assert.equal(bindRunToWorkspace(index, "real-a", "/a", "pending-1"), index);
});

test("a Run without a workspace cannot acquire the active workspace", () => {
  const original = { "/a": ["a"] };
  assert.equal(bindRunToWorkspace(original, "unbound", ""), original);
});

test("pinning requires an indexed card and follows its actual workspace", () => {
  const index = { "/active": ["a"], "/other": ["b", "c"] };
  assert.equal(pinRunInWorkspace(index, "removed", "/active", new Set(["removed"])), index);
  assert.deepEqual(pinRunInWorkspace(index, "c", "/active", new Set(["c"])), {
    "/active": ["a"], "/other": ["c", "b"],
  });
});

test("opening a card validates snapshot ownership independently of the selected workspace", () => {
  assert.equal(snapshotBelongsToWorkspace(snapshot("a", "C:\\Projects\\A"), "\\\\?\\c:\\projects\\a\\"), true);
  assert.equal(snapshotBelongsToWorkspace(snapshot("a", "/a"), "/b"), false);
  assert.equal(snapshotBelongsToWorkspace(emptySnapshot, ""), false);
});

test("pinned conversations stay at the top and are never pushed down by new conversations", () => {
  const initial = { "/a": ["c3", "c2", "c1"] };
  const pinned1 = new Set(["c1"]);
  const afterPin1 = pinRunInWorkspace(initial, "c1", "/a", pinned1);
  assert.deepEqual(afterPin1, { "/a": ["c1", "c3", "c2"] });

  const pinned2 = new Set(["c1", "c2"]);
  const afterPin2 = pinRunInWorkspace(afterPin1, "c2", "/a", pinned2);
  assert.deepEqual(afterPin2, { "/a": ["c2", "c1", "c3"] });

  // New provisional conversation inserts below pinned cards, then adopts durable ID in place.
  const withPending = bindRunToWorkspace(afterPin2, "pending-1", "/a", undefined, pinned2);
  assert.deepEqual(withPending, { "/a": ["c2", "c1", "pending-1", "c3"] });
  const withDurable = bindRunToWorkspace(withPending, "c4", "/a", "pending-1", pinned2);
  assert.deepEqual(withDurable, { "/a": ["c2", "c1", "c4", "c3"] });

  // Observing an existing conversation again keeps its position instead of moving it to the top.
  assert.equal(bindRunToWorkspace(withDurable, "c3", "/a", undefined, pinned2), withDurable);
  assert.equal(bindRunToWorkspace(withDurable, "c1", "/a", undefined, pinned2), withDurable);

  // Unpinning c2 moves it below remaining pinned card c1.
  const remainingPinned = new Set(["c1"]);
  const afterUnpin = unpinRunInWorkspace(withDurable, "c2", "/a", remainingPinned);
  assert.deepEqual(afterUnpin, { "/a": ["c1", "c2", "c4", "c3"] });
});

test("accepted sends promote across their own workspace without changing pinned order", () => {
  const index = { "/a": ["p2", "p1", "newer", "older"], "/b": ["other"] };
  const pins = new Set(["p1", "p2"]);
  const promoted = promoteRunInWorkspace(index, "older", "/b", pins);
  assert.deepEqual(promoted, { "/a": ["p2", "p1", "older", "newer"], "/b": ["other"] });
  assert.equal(promoted["/b"], index["/b"]);
  assert.equal(promoteRunInWorkspace(promoted, "older", "/a", pins), promoted);
  assert.equal(promoteRunInWorkspace(promoted, "p1", "/a", pins), promoted);
  assert.equal(promoteRunInWorkspace(promoted, "removed", "/a", pins), promoted);

  const summaries = index["/a"].map(runId => ({ runId, repository: "/a", title: runId }));
  const lastSentAt = { older: 10, p1: 20 };
  assert.deepEqual(reconcileWorkspaceConversations(summaries, {}, new Set(), pins, {}, lastSentAt).runs["/a"], promoted["/a"]);
});

test("reordering and reload reconciliation preserve custom order and pinned conversations", () => {
  const pinned = new Set(["c1"]);
  const index = { "/a": ["c1", "arch", "c3", "c2"] };
  // Reordering visible active runs leaves archived runs untouched and preserves pinned grouping.
  const reordered = reorderRunsInWorkspace(index, "/a", ["c1", "c3", "c2"], 2, 1, pinned);
  assert.deepEqual(reordered, { "/a": ["c1", "arch", "c2", "c3"] });

  // On bootstrap reload, custom order and pinned runs survive while newly discovered runs insert after pinned.
  const summaries = [
    { runId: "fresh", repository: "/a", title: "Fresh" },
    { runId: "c3", repository: "/a", title: "C3" },
    { runId: "c2", repository: "/a", title: "C2" },
    { runId: "c1", repository: "/a", title: "C1" },
  ];
  assert.deepEqual(
    reconcileWorkspaceConversations(summaries, {}, new Set(), pinned, { "/a": ["c1", "c2", "c3"] }).runs,
    { "/a": ["c1", "fresh", "c2", "c3"] },
  );

  // Workspace ordering falls back to lastOpened unless explicit drag order exists.
  const projects = [
    { id: "/p1", path: "/p1", name: "P1", branch: "", clean: true, lastOpened: 10 },
    { id: "/p2", path: "/p2", name: "P2", branch: "", clean: true, lastOpened: 30 },
    { id: "/p3", path: "/p3", name: "P3", branch: "", clean: true, lastOpened: 20, archived: true },
  ];
  assert.deepEqual(orderProjects(projects).map(p => p.path), ["/p2", "/p3", "/p1"]);
  assert.deepEqual(orderProjects(projects, ["/p1", "/p2", "/p3"]).map(p => p.path), ["/p1", "/p2", "/p3"]);
  assert.deepEqual(
    reorderSubset(projects, ["/p1", "/p2"], 1, 0, p => p.path).map(p => p.path),
    ["/p2", "/p1", "/p3"],
  );
});

test("workspace cards deduplicate aliases without changing explicit order or selection by recency", () => {
  const project = (path: string, lastOpened: number, archived = false) => ({ id: path, path, name: path, branch: "", clean: true, lastOpened, archived });
  const items = [project("C:\\", 1), project("c:/", 5), project("/Posix", 4), project("/posix", 3), project("/archived", 9, true)];
  const ordered = orderProjects(items, ["/posix", "C:", "/Posix", "C:/"]);
  assert.deepEqual(ordered.map(p => p.path), ["/archived", "/posix", "/Posix", "c:/"]);
  assert.equal(selectWorkspaceProject(ordered, "/Posix")?.path, "/Posix");
  assert.equal(selectWorkspaceProject(ordered, "/archived")?.path, "c:/");
  assert.deepEqual(reorderSubset(items, ["c:/", "c:/", "/Posix"], 2, 0, p => workspaceKey(p.path)), items);
  assert.deepEqual(reorderSubset(items, ["c:/", "/missing"], 1, 0, p => workspaceKey(p.path)), items);
});

test("pin, reorder, reload and removal use the same persisted UNC owner", () => {
  const owner = "//server/share";
  const summaries = ["fresh", "b", "a"].map(runId => ({ runId, repository: "\\\\Server\\Share", title: runId }));
  const cached = normalizeWorkspaceRuns({ "//?/UNC/SERVER/Share": ["a", "damaged", "b"] });
  const order = normalizeWorkspaceRuns({ "\\\\Server\\SHARE": ["a", "damaged", "b", "stale", "unowned"], "/elsewhere": ["a"] });
  const unavailable = new Set(["damaged", "unowned"]);
  const loaded = reconcileWorkspaceConversations(summaries, cached, unavailable, new Set(["a"]), order);
  assert.deepEqual(loaded.runs, { [owner]: ["a", "fresh", "damaged", "b"] });
  assert.deepEqual(loaded.runOrder, { [owner]: ["a", "damaged", "b", "unowned"] });
  const pins = new Set(["a", "b"]);
  const pinned = pinRunInWorkspace(loaded.runs, "b", "//Server/SHARE/", pins);
  assert.deepEqual(pinned[owner], ["b", "a", "fresh", "damaged"]);
  const reordered = reorderRunsInWorkspace(pinned, owner, pinned[owner], 3, 2, pins);
  assert.deepEqual(reordered[owner], ["b", "a", "damaged", "fresh"]);
  assert.deepEqual(reconcileWorkspaceConversations(summaries, reordered, unavailable, pins, reordered).runs, reordered);
  assert.deepEqual(removeWorkspaceRuns({ ...reordered, "/elsewhere": ["before", "b", "damaged", "after"] }, new Set(["b"]), owner), {
    "/elsewhere": ["before", "damaged", "after"],
  }, "only backend-confirmed deletions are removed from other workspaces");
});
