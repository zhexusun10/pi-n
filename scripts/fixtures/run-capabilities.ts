import type { RunCapabilities } from "../../src/services/apiContract.generated.ts";

/** Deny everything by default. Each scenario grants only the action it uses. */
export function runCapabilitiesFixture(runId: string, version: number, permissions: Partial<RunCapabilities> = {}): RunCapabilities {
  return {
    runId, version, scheduling: false, active: false, live: false,
    approve: { allowed: false, reason: "not_draft" }, reject: { allowed: false, reason: "not_draft" },
    pause: { allowed: false, reason: "stopped" }, resume: { allowed: false, reason: "no_recovery" },
    retryPublication: { allowed: false, reason: "no_publication" }, continuePlanner: { allowed: false, reason: "no_planner" },
    editPlanner: { allowed: false, reason: "pending_edit" }, editGraph: { allowed: false, reason: "running" },
    addManualNode: { allowed: false, reason: "publishing" }, ...permissions,
  };
}
