import assert from "node:assert/strict";
import test from "node:test";
import { runFixture } from "./fixtures/run-snapshot.ts";
import { directSnapshot, wireSnapshot } from "./fixtures/wire-snapshot.ts";

test("a newer authoritative attempt owns Continue even with an old local failure", async () => {
  const { plannerContinuation } = await import("../src/services/planningRecovery.ts");
  const previous = { runId: "run", planningId: "old", status: "failed", planType: "graph" as const,
    roles: {}, modelDuration: 0, totalPlanningDuration: 0 };
  const planning = { ...previous, planningId: "current" };
  const state = { ...wireSnapshot("run"), planType: "graph" as const, planningId: "current", planning };
  const granted = { ...state, ...runFixture("run", 2, { allow: ["continuePlanner"], canContinuePlanner: true }) };
  assert.equal(plannerContinuation(granted), planning);
  assert.equal(plannerContinuation({ ...state, canContinuePlanner: true }), undefined);
  assert.equal(plannerContinuation({ ...state, canContinuePlanner: false }), undefined);
  assert.equal(plannerContinuation({ ...granted, runId: "other" }), undefined);
  assert.equal(plannerContinuation({ ...granted, planning: previous }), undefined);
  assert.equal(plannerContinuation({ ...granted, planningId: undefined }), undefined);
  assert.equal(plannerContinuation({ ...granted, planning: { ...planning, runId: "other" } }), undefined);
  const missing = { ...granted };
  Reflect.deleteProperty(missing, "capabilities");
  assert.equal(plannerContinuation(missing), undefined);
});

test("workbench selections serialize across a rapid role switch and never reuse a claimed reference", async () => {
  const { WorkbenchRefs } = await import("../src/features/conversation/application/workbenchRefs.ts");
  const backend = new AbortController();
  const first = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  const writes: string[] = [];
  let next = 0;
  const refs = new WorkbenchRefs(async body => {
    writes.push(body.operation);
    if (body.operation === "open") return { workbenchSessionId: "home:" + ++next, sessionBinding: "initial" };
    if (body.operation === "release" || body.operation === "abandon") return null;
    if (writes.length === 2) {
      waiting.resolve();
      await first.promise;
    }
    return { workbenchSessionId: body.workbenchSessionId, sessionBinding: body.sessionBinding + ":" + body.mode };
  }, backend.signal);
  const ids: string[] = [];
  const select = (mode: "serial" | "graph") => refs.select("/repo", {
    mode, model: "test/a", thinkingLevel: "off",
  }, 0, id => ids.push(id));
  const a = select("serial"), b = select("graph"), c = select("serial");
  await waiting.promise;
  assert.deepEqual(writes, ["open", "select"]);
  assert.deepEqual(ids, ["home:1"], "startup UI has an address before selection settles");
  first.resolve();
  const [old, middle, current] = await Promise.all([a, b, c]);
  assert.ok(old && middle && current);
  assert.equal(current.sessionBinding, "initial:serial:graph:serial");
  assert.equal(refs.claim("/repo", old), undefined);
  const claim = refs.claim("/repo", current);
  assert.ok(claim);
  assert.equal(refs.claim("/repo", current), undefined);
  claim.settle("rejected");
  assert.equal(await select("serial"), current, "a refusal retains the same binding");
  const late = refs.claim("/repo", current)!;
  claim.settle("accepted");
  assert.equal(refs.claim("/repo", current), undefined, "a late completion cannot release a newer claim");
  const replacement = await select("serial");
  assert.ok(replacement && replacement.workbenchSessionId !== current.workbenchSessionId);
  late.settle("rejected");
  late.settle("rejected");
  assert.equal(await select("serial"), replacement);
  assert.equal(writes.filter(op => op === "release").length, 1);
  const earlier = refs.claim("/repo", replacement)!;
  const later = await select("serial");
  assert.ok(later);
  refs.claim("/repo", later)!.settle("accepted");
  earlier.settle("rejected");
  earlier.settle("accepted");
  assert.equal(refs.displayId("/repo"), undefined, "the earlier refusal cannot revive a retired Home");
  const final = await select("graph");
  assert.ok(final);
  const removed = refs.claim("/repo", final)!;
  refs.forget("/repo");
  removed.settle("rejected");
  assert.equal(refs.displayId("/repo"), undefined);
  backend.abort();
  assert.equal(refs.claim("/repo", replacement), undefined);
  await assert.rejects(select("graph"), { name: "AbortError" });
});

test("the visible role can select and claim during another role's initial preparation", { timeout: 3000 }, async () => {
  const { WorkbenchRefs } = await import("../src/features/conversation/application/workbenchRefs.ts");
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const calls: string[] = [];
  let visible = "serial";
  const base = { workbenchSessionId: "home:first", sessionBinding: "initial" };
  const refs = new WorkbenchRefs(async body => {
    if (body.operation === "open") { calls.push("open"); return base; }
    if (body.operation !== "select" && body.operation !== "prepare") throw Error("unexpected write");
    assert.equal(body.sessionBinding, "initial");
    calls.push(body.operation + ":" + body.mode);
    if (body.operation === "prepare") {
      if (body.mode === "serial") { entered.resolve(); await release.promise; }
      return null;
    }
    return { ...base, sessionBinding: body.mode };
  }, new AbortController().signal);
  const start = (mode: "serial" | "graph") => refs.select("/repo", {
    mode, model: "local/first", thinkingLevel: "off",
  }, 0, () => {}, "speculate", () => visible === mode);
  const first = start("serial");
  await entered.promise;
  visible = "graph";
  const graph = await start("graph");
  assert.ok(graph);
  refs.claim("/repo", graph)!.settle("accepted");
  release.resolve();
  assert.equal(await first, undefined);
  assert.deepEqual(calls, ["open", "prepare:serial", "prepare:graph", "select:graph"]);
  assert.equal(refs.displayId("/repo"), undefined);
});

test("a lost startup response cannot replay preparation on the same role", async () => {
  const { WorkbenchRefs } = await import("../src/features/conversation/application/workbenchRefs.ts");
  const lost = Object.assign(Error("unknown"), { outcomeUnknown: true });
  const calls: string[] = [];
  const refs = new WorkbenchRefs(async body => {
    calls.push(body.operation);
    if (body.operation === "prepare") throw lost;
    return { workbenchSessionId: "home:first", sessionBinding: "initial" };
  }, new AbortController().signal);
  const start = (automatic: boolean) => refs.select("/repo", {
    mode: "serial", model: "local/first", thinkingLevel: "off",
  }, 0, () => {}, automatic ? "speculate" : "select");
  await assert.rejects(start(true), error => error === lost);
  await assert.rejects(start(false), error => error === lost);
  assert.deepEqual(calls, ["open", "prepare"]);
});

test("selection and submission cannot both take the last ready binding", async () => {
  const { WorkbenchRefs } = await import("../src/features/conversation/application/workbenchRefs.ts");
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const writes: string[] = [];
  const refs = new WorkbenchRefs(async body => {
    writes.push(body.operation);
    if (body.operation === "select" && body.mode === "graph") {
      entered.resolve();
      await release.promise;
      throw new Error("selection refused");
    }
    return { workbenchSessionId: "home:one", sessionBinding: body.operation };
  }, new AbortController().signal);
  const select = (mode: "serial" | "graph") => refs.select("/repo", {
    mode, model: "test/a", thinkingLevel: "off",
  }, 0, () => {});
  const original = (await select("serial"))!;
  const switching = select("graph");
  await entered.promise;
  assert.equal(refs.owns("/repo", original), false);
  assert.equal(refs.claim("/repo", original), undefined);
  release.resolve();
  await assert.rejects(switching, /selection refused/);
  assert.equal(refs.owns("/repo", original), true, "a definite refusal preserves the prior selection");

  const queued = select("graph");
  const claim = refs.claim("/repo", original)!;
  assert.ok(claim);
  assert.equal(await queued, undefined, "a queued write cannot rotate a synchronously claimed binding");
  assert.deepEqual(writes, ["open", "select", "select"]);
  claim.settle("rejected");
  assert.equal(await select("serial"), original);

  const obsolete = select("graph");
  refs.claim("/repo", original)!.settle("rejected");
  assert.equal(await obsolete, undefined, "an immediate refusal cannot revive a pre-claim selection");
  assert.deepEqual(writes, ["open", "select", "select"]);
});

test("lost open cannot initialize twice and forgetting it cannot release a replacement", async () => {
  const { WorkbenchRefs } = await import("../src/features/conversation/application/workbenchRefs.ts");
  const lost = Object.assign(new Error("open reply lost"), { outcomeUnknown: true });
  const leases: string[] = [], abandoned: string[][] = [];
  const refs = new WorkbenchRefs(async body => {
    if (body.operation === "abandon") { abandoned.push(body.leaseIds); return null; }
    if (body.operation === "open") {
      leases.push(body.leaseId);
      if (leases.length === 1) throw lost;
    }
    return { workbenchSessionId: "home:replacement", sessionBinding: body.operation };
  }, new AbortController().signal);
  const select = () => refs.select("/repo", { mode: "serial", model: "test/a", thinkingLevel: "off" }, 0, () => {});
  await assert.rejects(select(), error => error === lost);
  await assert.rejects(select(), error => error === lost);
  assert.equal(leases.length, 1);
  refs.forget("/repo");
  const current = (await select())!;
  assert.equal(leases.length, 2);
  assert.notEqual(leases[0], leases[1]);
  assert.deepEqual(abandoned, [[leases[0]]]);
  assert.ok(refs.owns("/repo", current));
});

test("a late selection after project deletion cannot replace another project or a reopened Home", async () => {
  const { WorkbenchRefs } = await import("../src/features/conversation/application/workbenchRefs.ts");
  const entered = Promise.withResolvers<void>(), reply = Promise.withResolvers<void>();
  const abandoned: string[][] = [], leases: string[] = [];
  const refs = new WorkbenchRefs(async body => {
    if (body.operation === "open") {
      leases.push(body.leaseId);
      return { workbenchSessionId: "home:" + leases.length, sessionBinding: "new" };
    }
    if (body.operation === "abandon") { abandoned.push(body.leaseIds); return null; }
    assert.equal(body.operation, "select");
    if (body.workbenchSessionId === "home:1") { entered.resolve(); await reply.promise; }
    return { workbenchSessionId: body.workbenchSessionId, sessionBinding: "selected" };
  }, new AbortController().signal);
  const select = (repo: string) => refs.select(repo, { mode: "graph", model: "test/a", thinkingLevel: "off" }, 0, () => {});
  const first = select("/a");
  await entered.promise;
  const other = (await select("/b"))!;
  refs.forget("/a");
  const next = (await select("/a"))!;
  reply.resolve();
  assert.equal(await first, undefined);
  assert.ok(refs.owns("/a", next) && refs.owns("/b", other));
  assert.deepEqual(abandoned, [[leases[0]]]);
});

test("the page observes lease snapshots, not the live set of Home owners", async () => {
  const { WorkbenchRefs } = await import("../src/features/conversation/application/workbenchRefs.ts");
  const leases: string[] = [];
  const refs = new WorkbenchRefs(async body => {
    if (body.operation === "open") leases.push(body.leaseId);
    return { workbenchSessionId: "home:test", sessionBinding: body.operation };
  }, new AbortController().signal);
  const snapshots: Iterable<string>[] = [];
  const unsubscribe = refs.watchLeases(ids => snapshots.push(ids));
  const select = () => refs.select("/repo", { mode: "serial", model: "test/a", thinkingLevel: "off" }, 0, () => {});
  const first = await select();
  assert.ok(first);
  refs.claim("/repo", first)!.settle("accepted");
  unsubscribe();
  await select();
  assert.equal(leases.length, 2);
  assert.deepEqual(snapshots.map(ids => [...ids]), [[], [leases[0]], []]);
});

test("workbench departure covers displaced claims and interactive disposal never waits on Pi", async () => {
  const { WorkbenchRefs } = await import("../src/features/conversation/application/workbenchRefs.ts");
  const leases: string[] = [], abandoned: string[][] = [];
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const refs = new WorkbenchRefs(async body => {
    if (body.operation === "open") {
      leases.push(body.leaseId);
      return { workbenchSessionId: "home:" + leases.length, sessionBinding: "initial" };
    }
    if (body.operation === "abandon") { abandoned.push(body.leaseIds); return null; }
    if (body.operation !== "select") throw new Error("Never guess a release binding");
    if (body.repository === "/waiting") { entered.resolve(); await finish.promise; }
    return { workbenchSessionId: body.workbenchSessionId, sessionBinding: "ready" };
  }, new AbortController().signal);
  const select = (repo = "/project") => refs.select(repo, {
    mode: "serial", model: "test/a", thinkingLevel: "off",
  }, 0, () => {});
  const waiting = select("/waiting");
  await entered.promise;
  refs.forget("/waiting");
  assert.deepEqual(abandoned, [[leases[0]]]);
  finish.resolve();
  assert.equal(await waiting, undefined);
  const unknown = refs.claim("/project", (await select())!)!;
  const accepted = refs.claim("/project", (await select())!)!;
  const inFlight = refs.claim("/project", (await select())!)!;
  await select();
  unknown.settle("unknown");
  accepted.settle("accepted");
  refs.leave();
  inFlight.settle("rejected");
  refs.leave();
  assert.deepEqual(abandoned, [[leases[0]], [leases[1], leases[3], leases[4]]]);
});

test("a missing selection result preserves the display address but never grants a stale binding", async () => {
  const { WorkbenchRefs } = await import("../src/features/conversation/application/workbenchRefs.ts");
  const { CompletedWithoutResultError } = await import("../src/services/apiErrors.ts");
  const writes: string[] = [];
  const refs = new WorkbenchRefs(async body => {
    writes.push(body.operation);
    if (body.operation === "select" && body.mode === "graph") return null;
    return { workbenchSessionId: "home:test", sessionBinding: body.operation };
  }, new AbortController().signal);
  const select = (mode: "graph" | "serial") => refs.select("/repo", {
    mode, model: "test/a", thinkingLevel: "off",
  }, 0, () => {});
  const original = (await select("serial"))!;
  await assert.rejects(select("graph"), CompletedWithoutResultError);
  assert.equal(refs.displayId("/repo"), original.workbenchSessionId);
  assert.equal(refs.owns("/repo", original), false);
  assert.equal(refs.claim("/repo", original), undefined);
  await assert.rejects(select("serial"), CompletedWithoutResultError);
  refs.forget("/repo");
  assert.deepEqual(writes, ["open", "select", "select", "abandon"]);
});

test("workbench remount does not replay an unconfirmed selection", async () => {
  const { WorkbenchRefs } = await import("../src/features/conversation/application/workbenchRefs.ts");
  const writes: string[] = [];
  const refs = new WorkbenchRefs(async body => {
    writes.push(body.operation);
    if (body.operation === "open") return { workbenchSessionId: "home:test", sessionBinding: "initial" };
    throw Object.assign(new Error("lost reply"), { outcomeUnknown: true });
  }, new AbortController().signal);
  const select = () => refs.select("/repo", { mode: "graph", model: "test/a", thinkingLevel: "off" }, 0, () => {});
  await assert.rejects(select(), /lost reply/);
  await assert.rejects(select(), /lost reply/);
  assert.deepEqual(writes, ["open", "select"]);
});

test("Planner launch destinations exclude conflicting wire selectors and local previews", async () => {
  const { plannerRequest } = await import("../src/features/planner/application/launch.ts");
  const { defaultConfig } = await import("../src/types.ts");
  const config = { ...defaultConfig, repository: "/repo", model: "test/base", feedbackEnabled: true,
    postTaskReview: true, isolatedWorkspacesEnabled: true, autoApprove: true,
    roleModels: { nodeAgent: { model: "test/node", thinkingLevel: "high" as const }, planner: { model: "test/planner" } },
  };
  const direct = { repository: "/repo", model: "test/base", thinkingLevel: config.thinkingLevel,
    roleModels: { nodeAgent: { model: "test/node", thinkingLevel: "high" } } };
  const images = [{ type: "image" as const, mimeType: "image/png", data: "local preview" }];
  const workbench = { workbenchSessionId: "home:selected", sessionBinding: "binding" };
  const input = { goal: " /goal ", options: { images, literalSlash: true } };
  const opening = { instance: workbench.workbenchSessionId, sessionBinding: workbench.sessionBinding,
    ticket: "ticket", goal: "/goal" };
  const { directRequest } = await import("../src/features/direct/application/launch.ts");
  const prepared = { ...input, options: { ...input.options, opening } };
  assert.deepEqual(directRequest({ ...prepared, workbench }, config),
    { goal: "/goal", config: direct, images, literalSlash: true, ...workbench, openingTicket: "ticket" });
  assert.throws(() => directRequest(prepared, config), /another workbench/);
  assert.throws(() => directRequest({ ...prepared, workbench: { ...workbench, sessionBinding: "stale" } }, config),
    /another workbench/);
  assert.deepEqual(directRequest(input, config), { goal: "/goal", config: direct, images, literalSlash: true });
  assert.deepEqual(directRequest({ ...input, workbench }, config),
    { goal: "/goal", config: direct, images, literalSlash: true, ...workbench });
  const base = { goal: "/goal", mode: "graph", config };
  for (const [target, expected] of [
    [{ kind: "new", mode: "graph" }, { images, literalSlash: true }],
    [{ kind: "new", mode: "graph", workbench }, { images, literalSlash: true, ...workbench }],
    [{ kind: "revision", runId: "r" }, { revisionRunId: "r", images, literalSlash: true }],
    [{ kind: "continue", runId: "r", planningId: "p" }, { revisionRunId: "r", continuePlanningId: "p" }],
    [{ kind: "replacement", runId: "r", editSequence: 12 }, { revisionRunId: "r", editSequence: 12 }],
  ] as const) {
    assert.deepEqual(plannerRequest({ ...input, target }, config), { ...base, ...expected });
  }
});

test("Direct provisional views and wire snapshots carry only the source and Node settings", async () => {
  const { defaultConfig } = await import("../src/types.ts");
  const { openingView } = await import("../src/features/conversation/application/openingLifecycle.ts");
  const { directConfig } = await import("../src/services/configFields.ts");
  const { validateSnapshot, applySnapshotDelta } = await import("../src/services/snapshotDelta.ts");
  const config = { ...defaultConfig, repository: "/direct", model: "test/base",
    roleModels: { planner: { model: "test/planner" } }, autoApprove: true,
    isolatedWorkspacesEnabled: true, feedbackEnabled: true, postTaskReview: true };
  const expected = { repository: "/direct", model: "test/base", thinkingLevel: config.thinkingLevel };
  const msg = { id: "turn", role: "user" as const, text: "open" };
  assert.deepEqual(openingView("pending-1", "serial", config, msg.text, msg).state.config, expected);
  assert.equal(openingView("pending-2", "graph", config, msg.text, msg).state.config, config);
  assert.deepEqual(directConfig(config), expected);
  const direct = validateSnapshot({ ...directSnapshot("direct"), config: expected });
  const graph = validateSnapshot({ ...wireSnapshot("compile"), config });
  assert.deepEqual(graph.config, config);
  assert.throws(() => validateSnapshot({ ...graph, config: expected }), /snapshot/);
  const delta = { baseVersion: "a", version: "b", afterSequence: 1, events: [], removed: [] };
  for (const field of ["maxParallel", "maxFeedback", "autoApprove", "postTaskReview",
    "feedbackEnabled", "isolatedWorkspacesEnabled", "environment"]) {
    const mixed = { ...expected, [field]: false };
    assert.throws(() => validateSnapshot({ ...direct, config: mixed }), /snapshot/);
    assert.throws(() => applySnapshotDelta(direct, "a", "b", { ...delta, set: { config: mixed } }), /snapshot/);
  }
  const planner = { model: "test/base", thinkingLevel: "off", roleModels: config.roleModels };
  assert.throws(() => validateSnapshot({ ...direct, config: { ...expected, ...planner } }), /snapshot/);
  assert.throws(() => validateSnapshot({ ...direct, modelConfig: planner }), /snapshot/);
  assert.throws(() => validateSnapshot({ ...direct, isolatedWorkspaces: false }), /snapshot/);
  assert.deepEqual(config.roleModels.planner, { model: "test/planner" });
});
