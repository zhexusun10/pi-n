import { t } from "../i18n";

// A write can be accepted even when its Run projection is unavailable.
export type PlanningDisposition = "accepted" | "rejected" | "unknown";

export interface PlannerAdmission {
  runId?: string;
  planningId?: string;
  started?: "run" | "attempt";
}

type Identity = { runId?: unknown; planningId?: unknown };
type Claim = Identity & { summary?: Identity | null; planning?: Identity | null };

function agree(current: string | undefined, id: unknown, key: "runId" | "planningId") {
  if (id == null) return current;
  if (typeof id !== "string" || !id.trim() || (current && current !== id)) {
    throw new Error(key === "runId" ? "Invalid planning receipt Run" : t("执行记录与请求不匹配"));
  }
  return id;
}

/** Compare envelopes and summaries within one operation OR one projection. */
export function plannerIdentity(...claims: (Claim | undefined)[]) {
  let runId: string | undefined, planningId: string | undefined;
  for (const claim of claims) {
    for (const evidence of [claim, claim?.summary, claim?.planning]) {
      runId = agree(runId, evidence?.runId, "runId");
      planningId = agree(planningId, evidence?.planningId, "planningId");
    }
  }
  return { runId, planningId };
}

/** A revision constrains the Run before confirmation. Only run_started grants
 * a live queue; a recovered log can constrain its ID, not grant that queue.
 * Supply only operation evidence here, never a later Run projection. */
export function admitPlanner(
  owner: PlannerAdmission,
  kind: "run_started" | "planning_recovery" | "complete" | "error",
  claim: Claim,
  ...wrappers: (Claim | undefined)[]
): PlannerAdmission {
  let { started } = owner;
  if (kind !== "error" && !claim.runId) throw new Error("Invalid planning receipt Run");
  if (kind === "planning_recovery" && (!owner.runId || !claim.planningId)) throw new Error(t("执行记录与请求不匹配"));
  const { runId, planningId } = plannerIdentity(owner, claim, ...wrappers);
  // A failure can omit both IDs or repeat an already pinned attempt. It
  // cannot pair a new attempt with just the caller's requested revision.
  if (planningId && !owner.planningId && !claim.runId && !claim.summary?.runId) throw new Error("Invalid planning receipt Run");
  if (kind === "run_started") started = claim.planningId ? "attempt" : started ?? "run";
  return { runId, planningId, started };
}
