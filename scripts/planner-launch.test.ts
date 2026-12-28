import assert from "node:assert/strict";
import test from "node:test";
import { runFixture } from "./fixtures/run-snapshot.ts";
import { wireSnapshot } from "./fixtures/wire-snapshot.ts";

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
  claim.reject();
  assert.equal(await select("serial"), current, "a refusal retains the same binding");
  const late = refs.claim("/repo", current)!;
  claim.finish();
  assert.equal(refs.claim("/repo", current), undefined, "a late completion cannot release a newer claim");
  const replacement = await select("serial");
  assert.ok(replacement && replacement.workbenchSessionId !== current.workbenchSessionId);
  late.reject();
  late.reject();
  assert.equal(await select("serial"), replacement);
  assert.equal(writes.filter(op => op === "release").length, 1);
  const earlier = refs.claim("/repo", replacement)!;
  const later = await select("serial");
  assert.ok(later);
  refs.claim("/repo", later)!.finish();
  earlier.reject();
  earlier.finish();
  assert.equal(refs.displayId("/repo"), undefined, "the earlier refusal cannot revive a retired Home");
  const final = await select("graph");
  assert.ok(final);
  const removed = refs.claim("/repo", final)!;
  refs.forget("/repo");
  removed.reject();
  assert.equal(refs.displayId("/repo"), undefined);
  backend.abort();
  assert.equal(refs.claim("/repo", replacement), undefined);
  await assert.rejects(select("graph"), { name: "AbortError" });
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
  unknown.finish(false);
  accepted.finish();
  refs.leave();
  inFlight.reject();
  refs.leave();
  assert.deepEqual(abandoned, [[leases[0]], [leases[1], leases[3], leases[4]]]);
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
  const { defaultConfig: config } = await import("../src/types.ts");
  const images = [{ type: "image" as const, mimeType: "image/png", data: "local preview" }];
  const workbench = { workbenchSessionId: "home:selected", sessionBinding: "binding" };
  const input = { goal: " /goal ", options: { images, literalSlash: true } };
  const opening = { instance: workbench.workbenchSessionId, sessionBinding: workbench.sessionBinding,
    ticket: "ticket", goal: "/goal" };
  const target = { kind: "new", mode: "serial", workbench } as const;
  assert.deepEqual(plannerRequest({ ...input, target, options: { ...input.options, opening } }, config),
    { goal: "/goal", mode: "serial", config, images, literalSlash: true, ...workbench, openingTicket: "ticket" });
  assert.throws(() => plannerRequest({ ...input, target: { ...target, workbench: undefined },
    options: { ...input.options, opening } }, config), /another workbench/);
  const base = { goal: "/goal", mode: "graph", config };
  assert.throws(() => plannerRequest({ ...input, target,
    options: { ...input.options, opening: { ...opening, sessionBinding: "stale" } } }, config), /another workbench/);
  for (const [target, expected] of [
    [{ kind: "new", mode: "serial" }, { mode: "serial", images, literalSlash: true }],
    [{ kind: "new", mode: "serial", workbench }, { mode: "serial", images, literalSlash: true, ...workbench }],
    [{ kind: "revision", runId: "r" }, { revisionRunId: "r", images, literalSlash: true }],
    [{ kind: "continue", runId: "r", planningId: "p" }, { revisionRunId: "r", continuePlanningId: "p" }],
    [{ kind: "replacement", runId: "r", editSequence: 12 }, { revisionRunId: "r", editSequence: 12 }],
  ] as const) {
    assert.deepEqual(plannerRequest({ ...input, target }, config), { ...base, ...expected });
  }
});
