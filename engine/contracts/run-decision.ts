import { CAPABILITY_REASONS, RUN_ACTION_KEYS, TURN_STATUSES } from "./run-vocabulary.generated.ts";

// The browser decoder owns wire admission. Scripts and the UI share this
// smaller decision boundary: a visible log position is NEVER a write token.
type History = { events: readonly { sequence: number; type?: string }[] };
type Version = { runId: string; version: number };
export type RunView = History & {
  runId: string; eventCursor?: number; approvalSequence?: number; capabilities?: Version;
  phase?: string; planType?: string; approved?: boolean; paused?: boolean; activityFacts?: object; turnOutcome?: { status: string; sequence?: number };
  canResume?: boolean; canContinuePlanner?: boolean;
};

export function wireRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const reasons: ReadonlySet<string> = new Set(CAPABILITY_REASONS);
const statuses: ReadonlySet<string> = new Set(TURN_STATUSES);
const capabilityKeys: ReadonlySet<string> = new Set([...RUN_ACTION_KEYS, "runId", "version", "active", "live", "scheduling"]);
const activity = ["plannerRunning", "executionRunning", "nodeRunning", "mergerRunning", "resultRunning", "publishing"];

function validAction(action: unknown): action is { allowed: boolean; reason?: typeof CAPABILITY_REASONS[number] } {
  if (!wireRecord(action) || !Object.hasOwn(action, "allowed")) return false;
  for (const key in action) if (key !== "allowed" && key !== "reason") return false;
  if (action.allowed === true) return !("reason" in action);
  const reason = action.reason;
  return action.allowed === false && Object.hasOwn(action, "reason") &&
    typeof reason === "string" && reasons.has(reason);
}

function eventOfRun(event: unknown, runId: string): event is { sequence: number; type: string } {
  if (!wireRecord(event) || !validSequence(event.sequence) || typeof event.type !== "string" || !event.type ||
      (event.runId !== undefined && event.runId !== runId)) return false;
  const plan = event.planning;
  return plan == null || (wireRecord(plan) && (plan.runId === undefined || plan.runId === runId));
}

// The decoder checks the entire ordered log once. On the render path only
// look up the evidence being used, even when receipts moved the watermark.
export function visibleEventIndex(events: readonly unknown[], sequence: number, runId: string) {
  let lo = 0, hi = events.length - 1;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const event = events[mid];
    if (!Object.hasOwn(events, mid) || !wireRecord(event) || !validSequence(event.sequence)) break;
    if (event.sequence === sequence) return eventOfRun(event, runId) && event.type !== "output" ? mid : -1;
    if (event.sequence < sequence) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}

export function validSequence(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function validDecisionId(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id) && !id.startsWith("pending-");
}

// No history cache here: a spread can replace any grant on an identical log.
export function decisionError(view: unknown): string | undefined {
  const invalid = "Invalid Run capabilities";
  if (!wireRecord(view) || "snapshot" in view) return invalid;
  const { runId, eventCursor, approvalSequence, events, turnOutcome, activityFacts, capabilities: c } = view;
  const home = runId === "";
  const direct = view.planType === "serial";
  if (home ? view.planType !== undefined : !direct && view.planType !== "graph") return invalid;
  if (view.planType === "graph" ? typeof view.approved !== "boolean" :
      "approved" in view || "approvalSequence" in view || view.canContinuePlanner) return invalid;
  if (typeof runId !== "string" || typeof eventCursor !== "number" ||
      (home ? eventCursor !== 0 : !validDecisionId(runId) || !validSequence(eventCursor)) ||
      !wireRecord(c) || c.runId !== runId || c.version !== eventCursor ||
      !Array.isArray(events) || Object.getPrototypeOf(events) !== Array.prototype ||
      !wireRecord(activityFacts) || typeof view.phase !== "string" ||
      typeof view.paused !== "boolean" ||
      typeof view.canResume !== "boolean" || typeof view.canContinuePlanner !== "boolean" ||
      typeof c.active !== "boolean" || typeof c.live !== "boolean" || typeof c.scheduling !== "boolean") return invalid;
  if (home && (events.length || view.phase || view.paused || view.canResume ||
      view.canContinuePlanner || c.active || c.live || c.scheduling)) return invalid;
  for (const key of activity) {
    if (!Object.hasOwn(activityFacts, key) || typeof activityFacts[key] !== "boolean" || (home && activityFacts[key])) return invalid;
  }
  if (events.length) {
    const tail = events[events.length - 1];
    if (!Object.hasOwn(events, events.length - 1) || !eventOfRun(tail, runId) || tail.sequence > eventCursor) return invalid;
  }
  // A draft is addressed by the backend's proposal sequence, not a display phase.
  if (approvalSequence !== undefined && (view.approved ||
      !validSequence(approvalSequence) || approvalSequence > eventCursor ||
      visibleEventIndex(events, approvalSequence, runId) < 0)) return invalid;
  for (const key in c) if (!capabilityKeys.has(key)) return invalid;
  for (const key of RUN_ACTION_KEYS) {
    const action = c[key];
    if (!Object.hasOwn(c, key) || !validAction(action) || (action.reason === "no_run") !== home ||
        (direct && ["approve", "reject", "editGraph", "editPlanner", "continuePlanner", "addManualNode", "retryPublication"].includes(key) && action.allowed) ||
        ((key === "approve" || key === "reject") && action.allowed && approvalSequence === undefined)) return invalid;
  }
  const { planningId, planning } = view;
  if (direct && (planningId !== undefined || planning != null || activityFacts.plannerRunning ||
      !["running", "followup", "paused", "needs_attention", "completed"].includes(view.phase))) return invalid;
  if ((planningId !== undefined && !validDecisionId(planningId)) ||
      (planning != null && (!wireRecord(planning) || (planningId !== undefined && planningId !== planning.planningId) ||
        (planning.runId !== undefined && planning.runId !== runId)))) return "Invalid Run planning identity";
  if (!wireRecord(turnOutcome) || typeof turnOutcome.status !== "string" || !statuses.has(turnOutcome.status)) {
    return "Invalid turn outcome";
  }
  for (const key in turnOutcome) {
    if (key !== "status" && key !== "sequence" && key !== "notification") return "Invalid turn outcome";
  }
  const { status, sequence } = turnOutcome;
  if (status === "pending") {
    if (sequence !== undefined || "notification" in turnOutcome) return "Invalid pending outcome";
  } else if (!validSequence(sequence) || sequence > eventCursor ||
      (status === "awaiting_approval" && sequence !== approvalSequence) ||
      (sequence !== approvalSequence && visibleEventIndex(events, sequence, runId) < 0)) return "Invalid turn outcome evidence";
}

export function currentDecision(view: Partial<RunView>) {
  // The wire decoder checks mode while reading the event prefix. A local
  // view may have been spread or relabelled since it was received.
  return view?.runId !== "" && !decisionError(view)
    && (view.planType === "serial") === (view.events?.[0]?.type === "direct_opened");
}

export function decisionVersion(view: RunView) {
  if (!currentDecision(view)) throw new Error("Missing or stale Run decision");
  return view.eventCursor!;
}

export function snapshotEventSequence(view: History): number {
  return view.events.at(-1)?.sequence ?? 0;
}

export function graphDraft(view: RunView) {
  if (!currentDecision(view) || view.approvalSequence === undefined) throw new Error("Missing or stale Run draft");
  return { runId: view.runId, draftSequence: view.approvalSequence };
}

export type GraphDraft = Readonly<ReturnType<typeof graphDraft>>;

export function recoveryTarget(view: RunView) {
  return { runId: view.runId, recoverySequence: decisionVersion(view) };
}

export type RecoveryTarget = Readonly<ReturnType<typeof recoveryTarget>>;
