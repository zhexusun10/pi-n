import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PlannerAcceptance } from "../src/components/PlannerAcceptance.tsx";
import { emptySnapshot } from "../src/types.ts";
import type { Acceptance, Requirement } from "../src/services/apiContract.generated.ts";
import { validateSnapshot, applySnapshotDelta } from "../src/services/snapshotDelta.ts";

const item: Requirement = {
  id: "goal-2-0", source: "goal", text: "Check <input>", sequence: 2, offset: 0,
  verdict: "passed", evidence: "Verified <output>",
};
const render = (review?: Acceptance) => renderToStaticMarkup(createElement(PlannerAcceptance, { review }));
test("Planner acceptance is absent for legacy or disabled reviews", () => assert.equal(render(), ""));
for (const [status, label] of [
  ["passed", "Review passed"], ["pending", "Review in progress"],
  ["changes_requested", "Changes requested"], ["unverified", "Review incomplete"],
] as const) test(`Planner acceptance keeps evidence, source and aggregate for ${status}`, () => {
  const second: Requirement = { ...item, id: "steer-4-0", sequence: 4, source: "steer",
    verdict: status === "passed" ? "passed" : status === "changes_requested" ? "failed" : undefined,
    evidence: status === "passed" || status === "changes_requested" ? "Observed the replay" : undefined };
  const review = { executionId: "exec", status, items: [item, second] };
  validateSnapshot({ ...emptySnapshot, planning: { acceptance: review } });
  const html = render(review);
  assert.ok(html.includes(label));
  assert.ok(html.includes(status === "passed" ? "2/2" : "1/2"));
  assert.equal(html.match(/Check &lt;input&gt;/g)?.length, 2);
  assert.match(html, /Original goal.*Verified &lt;output&gt;.*Steer/);
  if (status === "unverified") assert.match(html, /Unverified/);
});

for (const [name, items] of [
  ["duplicate", [item, item]], ["missing evidence", [{ ...item, evidence: " " }]],
  ["empty", []], ["failed item", [{ ...item, verdict: "failed" }]],
] as const) test(`Planner acceptance rejects ${name} in full and incremental success`, () => {
  const planning = { acceptance: { executionId: "exec", status: "passed", items: [...items] } };
  assert.throws(() => validateSnapshot({ ...emptySnapshot, planning }), /Invalid Planner acceptance/);
  const base = validateSnapshot({ ...emptySnapshot, runId: "r" });
  assert.throws(() => applySnapshotDelta(base, "a", "b", {
    baseVersion: "a", version: "b", afterSequence: 0, events: [], removed: [], set: { planning },
  }), /Invalid Planner acceptance/);
});

test("image-only instructions retain their own checklist item", () => {
  const image = { ...item, imageIndex: 0, text: "goal.png" };
  const review: Acceptance = { executionId: "exec", status: "passed", items: [image] };
  validateSnapshot({ ...emptySnapshot, planning: { acceptance: review } });
  assert.match(render(review), /Image 1.*goal.png/);
  assert.throws(() => validateSnapshot({ ...emptySnapshot, planning: {
    acceptance: { ...review, items: [{ ...image, imageIndex: -1 }] },
  } }), /Invalid Planner acceptance/);
});
