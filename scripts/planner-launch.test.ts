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

test("Planner launch destinations exclude conflicting wire selectors and local previews", async () => {
  const { plannerRequest } = await import("../src/features/planner/application/launch.ts");
  const { defaultConfig: config } = await import("../src/types.ts");
  const images = [{ type: "image" as const, mimeType: "image/png", data: "local preview" }];
  const input = { goal: " /goal ", options: { images, extensionDraftId: "home", literalSlash: true } };
  const base = { goal: "/goal", mode: "graph", config };
  for (const [target, expected] of [
    [{ kind: "new", mode: "serial" }, { mode: "serial", images, literalSlash: true, extensionDraftId: "home" }],
    [{ kind: "revision", runId: "r" }, { revisionRunId: "r", images, literalSlash: true }],
    [{ kind: "continue", runId: "r", planningId: "p" }, { revisionRunId: "r", continuePlanningId: "p" }],
    [{ kind: "replacement", runId: "r", editSequence: 12 }, { revisionRunId: "r", editSequence: 12 }],
  ] as const) {
    assert.deepEqual(plannerRequest({ ...input, target }, config), { ...base, ...expected });
  }
});
