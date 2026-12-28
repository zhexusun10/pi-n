import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { claimPlannerDraft } from "../src/features/planner/application/plannerDraft";
import { openingAdmission } from "../src/features/planner/application/openingAdmission";
import { WorkbenchRefs } from "../src/features/conversation/application/workbenchRefs";
import { CompletedWithoutResultError, RunNotFoundError } from "../src/services/apiErrors";
import { PlanningNotDispatchedError } from "../src/services/planningErrors";
import { ComposerDrafts } from "../src/services/composerDrafts";
import {
  LandingGoal,
  loadLandingDraft,
  openLandingDraft,
  saveLandingDraft,
  clearLandingDraft,
  takeLandingDraft,
  landingDraftKey,
  LANDING_GOAL_STORAGE_KEY,
} from "../src/services/landingDraft";

const LEGACY_LANDING_GOAL_STORAGE_KEY = "pi_n_landing_goal_draft";

class MemoryStorage implements Storage {
  private data = new Map<string, string>();
  get length(): number { return this.data.size; }
  clear(): void { this.data.clear(); }
  getItem(key: string): string | null { return this.data.get(key) ?? null; }
  key(index: number): string | null { return Array.from(this.data.keys())[index] ?? null; }
  removeItem(key: string): void { this.data.delete(key); }
  setItem(key: string, value: string): void { this.data.set(key, String(value)); }
}

function useDraftStorage(t: TestContext) {
  const store = new MemoryStorage();
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: store });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  return store;
}

test("landingDraftKey handles paths, aliases and unbound repos", () => {
  assert.equal(landingDraftKey(""), "__unbound__");
  assert.equal(landingDraftKey(undefined), "__unbound__");
  assert.equal(landingDraftKey("C:\\Projects\\Alpha"), "c:/projects/alpha");
  assert.equal(landingDraftKey("c:/projects/alpha/"), "c:/projects/alpha");
  assert.equal(landingDraftKey("\\\\?\\C:\\Projects\\Alpha"), "c:/projects/alpha");
});

test("retired shared draft maps are neither read nor rewritten", () => {
  const store = new MemoryStorage();
  const raw = JSON.stringify({ "/a": "old", "/b": "keep", __unbound__: "unbound" });
  store.setItem(LANDING_GOAL_STORAGE_KEY, raw);
  assert.equal(loadLandingDraft("/a", store), "");
  assert.equal(loadLandingDraft("", store), "");
  saveLandingDraft("/a", "current", store);
  assert.equal(loadLandingDraft("/a", store), "current");
  clearLandingDraft("/a", store);
  assert.equal(loadLandingDraft("/a", store), "");
  assert.equal(store.getItem(LANDING_GOAL_STORAGE_KEY), raw);
});

test("rollback fits a standalone multiline draft beside unrelated data at quota", () => {
  const store = new MemoryStorage();
  const legacy = JSON.stringify({ "/b": "B".repeat(450) });
  const text = "\n".repeat(100) + "end";
  const key = `${LANDING_GOAL_STORAGE_KEY}:/a`;
  store.setItem(LANDING_GOAL_STORAGE_KEY, legacy);
  store.setItem(key, text);
  const write = store.setItem.bind(store);
  store.setItem = (name, value) => {
    // The raw draft fits the space it freed, but JSON-escaping it would not.
    if (name !== key || value.length > text.length) throw new DOMException("full", "QuotaExceededError");
    write(name, value);
  };
  const restore = takeLandingDraft("/a", text, store);
  assert.equal(loadLandingDraft("/a", store), "");
  restore();
  assert.equal(loadLandingDraft("/a", store), text);
  assert.equal(store.getItem(LANDING_GOAL_STORAGE_KEY), legacy);
});

test("clearing at quota removes the last saved draft, not another window's text", t => {
  const store = new MemoryStorage();
  const key = `${LANDING_GOAL_STORAGE_KEY}:/a`;
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: store });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  const seed = store.setItem.bind(store);
  store.setItem = () => { throw new DOMException("full", "QuotaExceededError"); };
  for (const mode of ["pending", "flushed", "desktop", "replaced"]) {
    seed(key, "old");
    const goal = new LandingGoal("/a");
    goal.edit("/a", "old and too long", mode === "desktop");
    if (mode === "flushed") goal.flush();
    if (mode === "replaced") seed(key, "newer");
    goal.edit("/a", "", mode === "desktop");
    goal.flush();
    assert.equal(loadLandingDraft("/a"), mode === "replaced" ? "newer" : "", mode);
  }
});

test("browser batches do not overwrite newer edits and desktop changes always write through", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const store = new MemoryStorage();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: store });
  try {
    const goal = new LandingGoal("/a");
    goal.edit("/a", "one", false);
    goal.edit("/a", "two", false);
    assert.equal(loadLandingDraft("/a"), "one");
    saveLandingDraft("/a", "newer");
    goal.flush();
    assert.equal(loadLandingDraft("/a"), "newer");
    goal.edit("/a", "resumed", false);
    goal.flush();
    assert.equal(loadLandingDraft("/a"), "resumed");
    goal.edit("/a", "native", true);
    assert.equal(loadLandingDraft("/a"), "native");
  } finally {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("a rejected Home claim belongs to its repository and cannot resurrect an abandoned draft", t => {
  useDraftStorage(t);
  const drafts = new ComposerDrafts();
  const goal = new LandingGoal("/a");
  goal.edit("/a", "first", false);
  const first = goal.claim("/a");
  goal.open("/b", drafts);
  saveLandingDraft("", "unrelated unbound draft");
  goal.edit("/b", "unrelated", false);
  assert.equal(first.restore(), true);
  assert.equal(loadLandingDraft(""), "unrelated unbound draft");
  clearLandingDraft("");
  assert.equal(goal.getSnapshot(), "unrelated");
  goal.open("/a", drafts);
  assert.equal(goal.getSnapshot(), "first");
  const second = goal.claim("/a");
  goal.edit("/a", "new", false);
  goal.edit("/a", "", false);
  assert.equal(second.restore(""), false);
  assert.equal(loadLandingDraft("/a"), "");
  goal.edit("/a", "discard", false);
  const removed = goal.claim("/a");
  goal.clear("/a");
  assert.equal(removed.restore(""), false);
  assert.equal(goal.getSnapshot(), "");
  goal.edit("/a", "original", false);
  const overwritten = goal.claim("/a");
  saveLandingDraft("/a", "other window");
  assert.equal(overwritten.restore(""), false);
  assert.equal(loadLandingDraft("/a"), "other window");
});

test("one admission result settles the original Home and its submitted draft, independent of view promotion", async t => {
  useDraftStorage(t);
  for (const [scenario, outcome] of [
    ["local", "rejected"], ["refused", "rejected"], ["lost", "unknown"],
    ["missing result", "accepted"], ["deleted", "accepted"], ["detached", "accepted"], ["recovered", "accepted"],
  ] as const) {
    const repo = "/" + scenario, landing = new LandingGoal(repo);
    landing.edit(repo, "question", false);
    const refs = new WorkbenchRefs(async body => {
      assert.ok(body.operation === "open" || body.operation === "select");
      return { workbenchSessionId: "home:test", sessionBinding: body.operation };
    }, new AbortController().signal);
    let leases: readonly string[] = [];
    refs.watchLeases(ids => { leases = ids; });
    const ref = (await refs.select(repo, { mode: "serial", model: "test/a", thinkingLevel: "off" }, 0, () => {}))!;
    const binding = refs.claim(repo, ref)!;
    assert.ok(binding);
    const draft = claimPlannerDraft(new ComposerDrafts(), repo, landing);
    const submission = openingAdmission(binding, draft, () => "fallback");
    if (scenario !== "local") {
      const accept = submission.dispatch();
      if (scenario === "recovered") assert.equal(submission.fail(new Error("headers lost")), "unknown");
      if (scenario === "detached" || scenario === "recovered") {
        accept();
        accept();
        assert.equal(leases.length, 0, "transfer need not wait for the end of the stream");
      }
      const failure = scenario === "refused" ? new PlanningNotDispatchedError("not sent")
        : scenario === "missing result" ? new CompletedWithoutResultError()
        : scenario === "deleted" ? new RunNotFoundError("removed") : new Error("lost reply");
      assert.equal(submission.fail(failure), outcome, scenario);
    }
    submission.finish();
    assert.equal(submission.fail(new Error("late failure")), outcome, scenario);
    submission.finish();
    assert.equal(refs.owns(repo, ref), outcome === "rejected", scenario);
    assert.equal(leases.length, outcome === "accepted" ? 0 : 1, scenario);
    assert.equal(landing.getSnapshot(), outcome === "rejected" ? "question" : "", scenario);
    assert.equal(landing.deliveryUnknown(), outcome === "unknown", scenario);
  }
});

test("ordinary image input is claimed once, restored on refusal and never overwrites a new image", t => {
  useDraftStorage(t);
  const drafts = new ComposerDrafts(), repo = "/project", key = landingDraftKey(repo);
  const landing = new LandingGoal(repo);
  const image = { type: "image" as const, mimeType: "image/png", data: "YWJj" };
  drafts.setImages(key, [image]);
  const first = claimPlannerDraft(drafts, repo, landing);
  assert.deepEqual(drafts.recall(key).images, []);
  first.settle("rejected");
  assert.deepEqual(drafts.recall(key).images, [image]);
  const second = claimPlannerDraft(drafts, repo, landing);
  const newer = { ...image, data: "ZGVm" };
  drafts.setImages(key, [newer]);
  second.settle("rejected");
  assert.deepEqual(drafts.recall(key).images, [newer]);
  claimPlannerDraft(drafts, repo, landing).settle("accepted");
  assert.deepEqual(drafts.recall(key).images, []);
});

test("a plugin turn carries the unsent Home draft and attachments into the conversation or back on rejection", t => {
  useDraftStorage(t);
  for (const rejected of [false, true]) {
    const drafts = new ComposerDrafts(), next = new ComposerDrafts();
    const landing = new LandingGoal("/project");
    const key = landingDraftKey("/project"), main = ComposerDrafts.viewKey();
    landing.edit("/project", "unsent text", false);
    const file = { file: new File(["mine"], "draft.txt"), imagePreview: null, attachmentId: "mine" };
    drafts.setAttachment(key, file);
    const claim = claimPlannerDraft(drafts, "/project", landing, next);
    assert.equal(landing.getSnapshot(), "");
    assert.equal(next.get(main), "unsent text");
    assert.equal(next.attachment(main), file);
    if (rejected) claim.settle("rejected", "extension text");
    else {
      claim.transferred();
      claim.settle("accepted");
    }
    assert.equal(landing.getSnapshot(), rejected ? "unsent text" : "");
    assert.equal(drafts.attachment(key), rejected ? file : null);
    assert.equal(next.attachment(main), rejected ? null : file);
  }
});

test("a delayed plugin opening returns only the unsent draft, including edits, images and files", t => {
  useDraftStorage(t);
  for (const outcome of ["rejected", "unknown", "accepted", "newer"] as const) {
    const drafts = new ComposerDrafts(), carry = new ComposerDrafts();
    const repo = "/" + outcome, key = landingDraftKey(repo), main = ComposerDrafts.viewKey();
    const landing = new LandingGoal(repo);
    const image = { type: "image" as const, mimeType: "image/png", data: "YWJj" };
    const file = { file: new File(["mine"], "mine.txt"), imagePreview: null, attachmentId: "mine" };
    landing.edit(repo, "not the plugin input", false);
    drafts.setImages(key, [image]);
    drafts.setAttachment(key, file);
    const claim = claimPlannerDraft(drafts, repo, landing, carry);
    assert.deepEqual(drafts.recall(key).images, []);
    assert.deepEqual(carry.recall(main).images, [image]);
    carry.set(main, "edited while waiting");
    const edited = { ...image, data: "ZGVm" };
    carry.setImages(main, [edited]);
    if (outcome === "newer") {
      landing.edit(repo, "another draft", false);
      drafts.setImages(key, [image]);
    }
    claim.settle(outcome === "newer" ? "rejected" : outcome, "plugin input must not replace the draft");
    const newer = outcome === "newer";
    assert.equal(landing.getSnapshot(), newer ? "another draft" : "edited while waiting");
    assert.deepEqual(drafts.recall(key).images, [newer ? image : edited]);
    assert.equal(drafts.attachment(key), newer ? null : file);
    assert.equal(carry.attachment(main), newer ? file : null);
  }
});

test("a detached plugin returns the edited provisional draft to its own Home, including a clear", t => {
  useDraftStorage(t);
  const drafts = new ComposerDrafts(), landing = new LandingGoal("/a");
  const main = ComposerDrafts.viewKey(), key = landingDraftKey("/a");
  for (const latest of ["edited while waiting", ""]) {
    const carry = new ComposerDrafts();
    landing.edit("/a", "original", true);
    const claim = claimPlannerDraft(drafts, "/a", landing, carry);
    const image = { type: "image" as const, mimeType: "image/png", data: "YWJj" };
    const file = { file: new File(["mine"], "note.txt"), imagePreview: null, attachmentId: "new" };
    if (latest) carry.set(main, latest);
    else carry.delete(main); // handleComposerChange removes an empty Run slot.
    carry.setImages(main, [image]);
    carry.setAttachment(main, file);
    landing.open("/b", drafts);
    landing.edit("/b", "other project", true);
    claim.settle("accepted"); // A receipt without a Run projection.
    carry.dispose();
    assert.equal(landing.getSnapshot(), "other project");
    assert.equal(loadLandingDraft("/a"), latest);
    landing.open("/a", drafts);
    assert.equal(landing.getSnapshot(), latest);
    assert.deepEqual(drafts.recall(key).images, [image]);
    assert.equal(drafts.attachment(key), file);
  }
});

test("returning Home during submission cannot replace a claimed draft with unbound text or files", t => {
  useDraftStorage(t);
  const drafts = new ComposerDrafts();
  const goal = new LandingGoal("/a");
  const unbound = landingDraftKey();
  for (const withFile of [false, true]) {
    goal.edit("/a", "submitted", true);
    drafts.setAttachment("/a", { file: new File(["a"], "sent.txt"), imagePreview: null, attachmentId: "a" });
    saveLandingDraft("", "other draft");
    if (withFile) drafts.setAttachment(unbound, { file: new File(["b"], "other.txt"), imagePreview: null, attachmentId: "b" });
    const claim = claimPlannerDraft(drafts, "/a", goal);
    goal.open("/a", drafts);
    assert.equal(goal.getSnapshot(), "");
    assert.equal(drafts.attachment("/a"), null);
    claim.settle("rejected");
    assert.equal(goal.getSnapshot(), "submitted");
    assert.equal(drafts.attachment("/a")?.file.name, "sent.txt");
    assert.equal(loadLandingDraft(""), "other draft");
    assert.equal(drafts.attachment(unbound)?.file.name, withFile ? "other.txt" : undefined);
  }
});

test("quota rollback restores the submitted text and attachments together across workspace changes", t => {
  const store = useDraftStorage(t);
  const drafts = new ComposerDrafts();
  const goal = new LandingGoal("/a");
  const write = store.setItem.bind(store);
  store.setItem = (key, value) => {
    if (value.length > 5) throw new DOMException("full", "QuotaExceededError");
    write(key, value);
  };
  for (const saved of ["old", ""]) {
    goal.clear("/a");
    goal.edit("/a", saved, true);
    goal.edit("/a", "newer unsaved text", false);
    drafts.setAttachment("/a", { file: new File(["a"], "note.txt"), imagePreview: null, attachmentId: "a" });
    const claim = claimPlannerDraft(drafts, "/a", goal);
    assert.equal(loadLandingDraft("/a"), "");
    goal.open("/b", drafts);
    goal.edit("/b", "other", true);
    claim.settle("rejected");
    assert.equal(goal.getSnapshot(), "other");
    goal.open("/a", drafts);
    assert.equal(goal.getSnapshot(), "newer unsaved text");
    assert.equal(drafts.attachment("/a")?.file.name, "note.txt");
    assert.equal(loadLandingDraft("/a"), saved);
    const retry = claimPlannerDraft(drafts, "/a", goal);
    retry.settle("accepted");
    goal.open("/a", drafts);
    assert.equal(goal.getSnapshot(), "", "a successful retry retires both copies");
    assert.equal(drafts.attachment("/a"), null);
  }
});

test("Home claims the observed storage slot, not a newer project with identical text", t => {
  useDraftStorage(t);
  saveLandingDraft("", "same");
  const goal = new LandingGoal("/a");
  saveLandingDraft("/a", "same", undefined, "other window");
  const pending = goal.claim("/a");
  assert.equal(loadLandingDraft(""), "");
  assert.equal(loadLandingDraft("/a"), "same");
  assert.equal(pending.restore(""), false);
  goal.open("/b", new ComposerDrafts());
  goal.edit("/b", "current", true);
  goal.edit("/a", "late callback", true);
  assert.equal(goal.getSnapshot(), "current");
  assert.equal(loadLandingDraft("/a"), "same");
});

test("attaching a file after project selection binds the inherited text too", t => {
  const store = useDraftStorage(t);
  const drafts = new ComposerDrafts();
  const goal = new LandingGoal("");
  goal.edit("", "inherited", true);
  goal.open("/a", drafts);
  drafts.setAttachment("/a", { file: new File(["a"], "note.txt"), imagePreview: null, attachmentId: "a" });
  store.setItem = () => { throw new DOMException("full", "QuotaExceededError"); };
  goal.open("/b", drafts);
  assert.equal(goal.getSnapshot(), "");
  goal.open("/a", drafts);
  assert.equal(goal.getSnapshot(), "inherited");
  assert.equal(drafts.attachment("/a")?.file.name, "note.txt");
});

for (const mode of ["edited", "attached", "memory-only"]) test(
  `inherited drafts keep their project and files when storage cannot bind them (${mode})`, t => {
    const store = useDraftStorage(t);
    if (mode !== "memory-only") saveLandingDraft("", "inherited");
    store.setItem = () => { throw new DOMException("full", "QuotaExceededError"); };
    const drafts = new ComposerDrafts();
    const goal = new LandingGoal("");
    if (mode === "memory-only") goal.edit("", "inherited", true);
    const attachment = { file: new File(["a"], "note.txt"), imagePreview: null, attachmentId: mode };
    if (mode !== "edited") drafts.setAttachment(landingDraftKey(), attachment);
    goal.open("/a", drafts);
    assert.equal(goal.getSnapshot(), "inherited", mode);
    if (mode === "edited") {
      goal.edit("/a", "updated", false);
      drafts.setAttachment("/a", attachment);
    }
    goal.open("/b", drafts);
    assert.equal(goal.getSnapshot(), "", mode);
    assert.equal(drafts.attachment("/b"), null);
    goal.open("/a", drafts);
    const expected = mode === "edited" ? "updated" : "inherited";
    assert.equal(goal.getSnapshot(), expected, mode);
    assert.equal(drafts.attachment("/a"), attachment);
    const sent = claimPlannerDraft(drafts, "/a", goal);
    sent.settle("rejected");
    assert.equal(goal.getSnapshot(), expected, mode);
    assert.equal(drafts.attachment("/a"), attachment);
    claimPlannerDraft(drafts, "/a", goal).settle("accepted");
    goal.open("/a", drafts);
    assert.equal(goal.getSnapshot(), "", mode);
    assert.equal(loadLandingDraft(""), "");
  });

test("a newer edit retires rollback but not the pending submission's delivery notice", t => {
  useDraftStorage(t);
  const goal = new LandingGoal("/a");
  const pending = goal.claim("/a");
  goal.edit("/a", "new draft", true);
  pending.uncertain();
  assert.equal(goal.getSnapshot(), "new draft");
  assert.equal(goal.deliveryUnknown(), true);
  assert.equal(pending.restore("old"), false);
  const removed = goal.claim("/a");
  goal.clear("/a");
  removed.uncertain();
  assert.equal(goal.deliveryUnknown(), false);
});

test("uncertain Home sends remain notices in their own workspace, never editable retries", t => {
  useDraftStorage(t);
  const drafts = new ComposerDrafts();
  const goal = new LandingGoal("/a");
  const pending = goal.claim("/a");
  goal.open("/b", drafts);
  pending.uncertain();
  assert.equal(goal.deliveryUnknown(), false);
  goal.open("/a", drafts);
  assert.equal(goal.deliveryUnknown(), true);
  assert.equal(pending.restore("do not resend"), false);
  assert.equal(goal.getSnapshot(), "");
  const notices: boolean[] = [];
  goal.subscribe(() => notices.push(goal.deliveryUnknown()));
  goal.dismissUnknown();
  goal.claim("/a").uncertain();
  goal.clear("/a");
  assert.deepEqual(notices, [false, true, false], "attachment-only drafts still publish notice changes");
});

test("save and load drafts per repository", () => {
  const store = new MemoryStorage();
  const repoA = "C:\\Projects\\Alpha";
  const repoB = "C:\\Projects\\Beta";

  assert.equal(loadLandingDraft(repoA, store), "");

  saveLandingDraft(repoA, "Goal for Alpha", store);
  assert.equal(loadLandingDraft(repoA, store), "Goal for Alpha");
  assert.equal(loadLandingDraft(repoB, store), "");

  saveLandingDraft(repoB, "Goal for Beta", store);
  assert.equal(loadLandingDraft(repoA, store), "Goal for Alpha");
  assert.equal(loadLandingDraft(repoB, store), "Goal for Beta");
});

test("unbound draft is inherited when repository has no draft yet", () => {
  const store = new MemoryStorage();
  const repo = "C:\\Projects\\Alpha";

  saveLandingDraft("", "Draft typed before opening a project", store);
  // When repository is opened, it inherits the unbound draft
  assert.equal(loadLandingDraft(repo, store), "Draft typed before opening a project");

  // Once saved for the repository, unbound draft is consumed
  saveLandingDraft(repo, "Draft typed before opening a project", store);
  assert.equal(store.getItem(`${LANDING_GOAL_STORAGE_KEY}:__unbound__`), null);
  assert.equal(store.getItem(`${LANDING_GOAL_STORAGE_KEY}:c:/projects/alpha`), "Draft typed before opening a project");
});

test("opening a project keeps unbound text and files together and never mixes them into an existing draft", () => {
  const store = new MemoryStorage();
  const drafts = new ComposerDrafts();
  const unbound = landingDraftKey(undefined);
  const file = new File(["data"], "note.txt");
  const waiting = { attachmentId: "waiting", file, imagePreview: null };
  drafts.setAttachment(unbound, waiting);
  saveLandingDraft("", "For a new project", store);
  saveLandingDraft("/a", "Existing", store);
  assert.equal(openLandingDraft("/a", drafts, store), "Existing");
  assert.equal(drafts.attachment("/a"), null);
  drafts.setAttachment("/b", { ...waiting, attachmentId: "existing" });
  assert.equal(openLandingDraft("/b", drafts, store), "");
  assert.equal(drafts.attachment(unbound), waiting);
  assert.equal(openLandingDraft("/c", drafts, store), "For a new project");
  assert.equal(drafts.attachment("/c"), waiting);
  assert.equal(drafts.attachment(unbound), null);
  assert.equal(openLandingDraft("/d", drafts, store), "");
  assert.equal(openLandingDraft("/c", drafts, store), "For a new project");
});

test("editing an inherited draft consumes the original before submission", () => {
  const store = new MemoryStorage();
  saveLandingDraft("", "ABC", store);
  const inherited = loadLandingDraft("/a", store);
  saveLandingDraft("/a", "ABCD", store, inherited);
  assert.equal(loadLandingDraft("/a", store), "ABCD");
  assert.equal(loadLandingDraft("/b", store), "");
  const restore = takeLandingDraft("/a", "ABCD", store);
  assert.equal(loadLandingDraft("/a", store), "");
  restore();
  assert.equal(loadLandingDraft("/a", store), "ABCD");
  assert.equal(loadLandingDraft("/b", store), "");
});

test("editing a project draft leaves unrelated and newer unbound text alone", () => {
  const store = new MemoryStorage();
  saveLandingDraft("", "Original", store);
  const inherited = loadLandingDraft("/a", store);
  saveLandingDraft("", "Newer", store);
  saveLandingDraft("/a", "Edited", store, inherited);
  assert.equal(loadLandingDraft("", store), "Newer");
  saveLandingDraft("/a", "Newer", store, "Edited");
  saveLandingDraft("/a", "Updated", store, "Newer");
  assert.equal(loadLandingDraft("", store), "Newer");
});

test("clearLandingDraft cleans up the workspace draft", () => {
  const store = new MemoryStorage();
  const repo = "C:\\Projects\\Alpha";

  saveLandingDraft(repo, "Alpha goal to submit", store);
  assert.equal(loadLandingDraft(repo, store), "Alpha goal to submit");

  clearLandingDraft(repo, store);
  assert.equal(loadLandingDraft(repo, store), "");
  assert.equal(store.getItem(LANDING_GOAL_STORAGE_KEY), null);
  assert.equal(store.getItem(LEGACY_LANDING_GOAL_STORAGE_KEY), null);
});

test("only a submitted draft can be restored, and a newer edit takes precedence", () => {
  const store = new MemoryStorage();
  saveLandingDraft("", "Inherited", store);
  const restore = takeLandingDraft("/a", "Inherited", store);
  assert.equal(loadLandingDraft("/b", store), "");
  restore();
  assert.equal(loadLandingDraft("/a", store), "Inherited");
  assert.equal(loadLandingDraft("/b", store), "");
  const lateRestore = takeLandingDraft("/a", "Inherited", store);
  saveLandingDraft("/a", "New text", store);
  lateRestore();
  assert.equal(loadLandingDraft("/a", store), "New text");
  saveLandingDraft("", "Unrelated", store);
  clearLandingDraft("/a", store);
  assert.equal(loadLandingDraft("", store), "Unrelated");
});

test("saving empty string clears draft", () => {
  const store = new MemoryStorage();
  const repo = "C:\\Projects\\Alpha";

  saveLandingDraft(repo, "Some goal", store);
  assert.equal(loadLandingDraft(repo, store), "Some goal");

  saveLandingDraft(repo, "   ", store);
  assert.equal(loadLandingDraft(repo, store), "");
  assert.equal(store.getItem(LANDING_GOAL_STORAGE_KEY), null);
});

test("clearing drafts leaves retired storage untouched", () => {
  const store = new MemoryStorage();
  store.setItem(LANDING_GOAL_STORAGE_KEY, "null");
  store.setItem(LEGACY_LANDING_GOAL_STORAGE_KEY, "Already submitted draft");
  clearLandingDraft("/current", store);
  assert.equal(loadLandingDraft("/current", store), "");
  assert.equal(store.getItem(LEGACY_LANDING_GOAL_STORAGE_KEY), "Already submitted draft");
});

for (const operation of ["save", "clear"] as const) {
  test(`a failed draft-storage read cannot erase other workspaces during ${operation}`, () => {
    const store = new MemoryStorage();
    saveLandingDraft("/other", "Keep the other workspace's draft", store);
    const getItem = store.getItem.bind(store);
    const before = [getItem(LANDING_GOAL_STORAGE_KEY), getItem(LEGACY_LANDING_GOAL_STORAGE_KEY)];
    store.getItem = key => {
      if (key === `${LANDING_GOAL_STORAGE_KEY}:/current`) throw new Error("Storage temporarily unreadable");
      return getItem(key);
    };
    if (operation === "save") saveLandingDraft("/current", "New draft", store);
    else clearLandingDraft("/current", store);
    assert.deepEqual([getItem(LANDING_GOAL_STORAGE_KEY), getItem(LEGACY_LANDING_GOAL_STORAGE_KEY)], before,
      "a failed read is not evidence that the draft map is empty");
    store.getItem = getItem;
    saveLandingDraft("/current", "Recovered write", store);
    assert.equal(loadLandingDraft("/other", store), "Keep the other workspace's draft");
    assert.equal(loadLandingDraft("/current", store), "Recovered write");
  });
}

test("retired single-draft key is never read or written", () => {
  const store = new MemoryStorage();
  store.setItem(LEGACY_LANDING_GOAL_STORAGE_KEY, "Legacy draft content");

  assert.equal(loadLandingDraft("C:\\Projects\\Alpha", store), "");
  saveLandingDraft("/current", "Current draft", store);
  clearLandingDraft("/current", store);
  assert.equal(store.getItem(LEGACY_LANDING_GOAL_STORAGE_KEY), "Legacy draft content");
});
