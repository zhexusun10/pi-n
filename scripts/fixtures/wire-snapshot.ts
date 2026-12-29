import type { Snapshot } from "../../src/services/apiContract.generated.ts";
import { executionFixture } from "./execution.ts";
import { fixtureConfig, fixtureDirectConfig, homeFixture, runFixture } from "./run-snapshot.ts";

/** Explicit sidecar reply, not a local preview with a Run ID spliced in. */
export function wireSnapshot(runId: string, cursor = runId ? 1 : 0): Snapshot {
  if (!runId) return homeFixture();
  const observation = runFixture(runId, cursor);
  // The wire omits undefined fields rather than returning own properties.
  if (observation.approvalSequence === undefined) delete observation.approvalSequence;
  return { ...homeFixture(), phase: "draft", planType: "graph", approved: false, ...observation };
}

export function directSnapshot(runId: string, cursor = 1): Snapshot {
  return {
    ...homeFixture(), ...runFixture(runId, cursor, { active: true, live: true, direct: "none",
      workbench: { directStop: { directStartIndex: 0, directStartSequence: cursor } } }),
    config: fixtureDirectConfig({ repository: "/direct" }), planType: "serial", phase: "running", originalGoal: "work",
    graph: { nodes: [{ id: "task", task: "work" }], edges: [] },
    nodes: { task: { status: "waiting", pendingWork: "dispatch", revision: 1, head: null, instruction: "", error: null, canResume: false } },
    events: [{ type: "direct_opened", sequence: 1, timestamp: 1 }],
  };
}

// Same delivered work and failed attempt, before/after a hidden decision
// change. Never infer Continue from the failed transcript or the cursor.
export function failedReviewSnapshot(blocked = false): Snapshot {
  const runId = "review-owner", planningId = "review", executionId = "delivery";
  const config = fixtureConfig({ repository: "/desktop-transport-project", postTaskReview: true });
  const planning = { runId, planningId, roles: {}, totalPlanningDuration: 1, modelDuration: 1,
    repository: config.repository, status: "failed", error: "Post-task review interrupted", createdAt: 3 };
  return {
    ...homeFixture(), ...runFixture(runId, blocked ? 8 : 7, {
      allow: blocked ? [] : ["continuePlanner"], canContinuePlanner: !blocked,
      turnOutcome: { status: "completed", sequence: 2 },
    }),
    config, planType: "graph", phase: "completed", approved: true, originalGoal: "Verify delivery",
    graph: { nodes: [{ id: "worker", task: "Deliver" }], edges: [] },
    nodes: { worker: { status: "completed", revision: 1, head: null, instruction: "", error: null, canResume: false } },
    executions: [executionFixture({ id: executionId, node: "worker" })], planning, planningId,
    events: [
      { sequence: 1, timestamp: 1, type: "created" },
      { sequence: 2, timestamp: 2, type: "finished", execution_id: executionId },
      { sequence: 3, timestamp: 3, type: "planner_review_started", planning_id: planningId },
      { sequence: 4, timestamp: 4, type: "planner_review_finished", planning_id: planningId, planning },
    ],
  };
}

export function advanceCursor(runId: string, eventCursor: number) {
  return { eventCursor, capabilities: runFixture(runId, eventCursor).capabilities };
}

export function wireExecution(id: string, node = "worker") {
  return executionFixture({ id, node, outputBytes: 2 });
}
