import type { Config, DirectConfig, RunActivityFacts, RunCapabilities, Snapshot, TurnOutcome } from "../../src/services/apiContract.generated.ts";
import { runCapabilitiesFixture } from "./run-capabilities.ts";

type Action = Exclude<keyof RunCapabilities, "runId" | "version" | "active" | "live" | "scheduling">;
type Observation = Pick<Snapshot, "workbench" | "runId" | "eventCursor" | "activityFacts" | "capabilities" |
  "canResume" | "canContinuePlanner" | "approvalSequence" | "turnOutcome">;
type Scenario = Partial<Pick<Observation, "canResume" | "canContinuePlanner" | "approvalSequence" | "turnOutcome">> &
  Partial<Pick<RunCapabilities, "active" | "live" | "scheduling">> & {
    allow?: Action[];
    direct?: "resume" | "wait" | "new" | "reinvoke" | "none";
    workbench?: Partial<Snapshot["workbench"]>;
    activity?: (keyof RunActivityFacts)[];
  };

export function fixtureConfig(fields: Partial<Config> & { repository: string }): Config {
  return { model: "test/model", thinkingLevel: "off", maxParallel: 2, maxFeedback: 3, autoApprove: false, ...fields };
}

// Match the Direct wire allowlist independently of the application mapper.
export function fixtureDirectConfig(fields: Partial<DirectConfig> & { repository: string }): DirectConfig {
  const { repository, model = "test/model", thinkingLevel = "off", roleModels } = fields;
  return { repository, model, thinkingLevel, ...(roleModels?.nodeAgent && { roleModels: { nodeAgent: roleModels.nodeAgent } }) };
}

const idleWorkbench = { blocksEdits: false, sourceFollowup: false, resumingPausedWork: false, hasOtherFailures: false };
const idle: RunActivityFacts = {
  plannerRunning: false, executionRunning: false, nodeRunning: false,
  mergerRunning: false, resultRunning: false, publishing: false,
};

export function homeFixture(): Snapshot & { runId: ""; eventCursor: 0 } {
  const capabilities = runCapabilitiesFixture("", 0);
  for (const action of Object.values(capabilities)) {
    if (typeof action === "object") action.reason = "no_run";
  }
  return {
    runId: "", phase: "", graph: { nodes: [], edges: [] }, nodes: {}, executions: [], mergers: [], events: [],
    originalGoal: "", config: null, plan: null, paused: false, base: "", feedbackCounts: {},
    eventCursor: 0, capabilities, workbench: { ...idleWorkbench }, activityFacts: { ...idle },
    canResume: false, canContinuePlanner: false, turnOutcome: { status: "pending" },
  };
}

// A new observation replaces ALL previous decisions, even on a spread of the
// same Run. Never infer authority, completion or a cursor from rendered rows.
export function runFixture(runId: string, eventCursor: number, scenario: Scenario = {}): Observation {
  if (!runId || !Number.isSafeInteger(eventCursor) || eventCursor <= 0) throw new Error("Expected a named Run and cursor");
  const { allow = [], activity = [], active = false, live = false, scheduling = false,
    approvalSequence, canResume = false, canContinuePlanner = false, turnOutcome = { status: "pending" } } = scenario;
  const capabilities = runCapabilitiesFixture(runId, eventCursor, { active, live, scheduling });
  for (const key of allow) capabilities[key] = { allowed: true };
  const activityFacts = { ...idle };
  for (const key of activity) activityFacts[key] = true;
  const direct = scenario.direct;
  return { runId, eventCursor, capabilities, activityFacts, ...(!direct && { approvalSequence }),
    canResume, canContinuePlanner, turnOutcome, workbench: { ...idleWorkbench,
      ...(direct && { directRecovery: { action: direct, reason: "fixture", recoverySequence: eventCursor } }),
      ...scenario.workbench } };
}

// Explicit live observations. Activity is never a grant.
export const planningActivity: Scenario = { active: true, live: true, activity: ["plannerRunning"] };
export const workerActivity: Scenario = {
  active: true, live: true, activity: ["executionRunning", "nodeRunning"],
};

// For static history with no transcript. Never overwrite a scenario's own log.
export function settledFixture(runId: string, sequence: number, allow: Action[] = []) {
  return {
    ...runFixture(runId, sequence, { allow, turnOutcome: completed(sequence) }),
    events: [{ type: "settled", sequence, timestamp: sequence }],
  };
}

// Historical completions are silent unless the scenario supplies a notification.
export function completed(sequence: number, notification?: TurnOutcome["notification"]): TurnOutcome {
  return { status: "completed", sequence, ...(notification && { notification }) };
}
