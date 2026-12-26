import { t } from "../i18n";
import type { CapabilityReason, RunAction, RunCapabilities } from "../services/apiContract.generated";
import type { Snapshot } from "../types";
import { currentDecision } from "../../engine/contracts/run-decision";

export type CapabilityView = Partial<Pick<Snapshot, "runId" | "events" | "capabilities">>;

// An optimistic view can retain the same UI controls across a Run switch.
// Only consume decisions belonging to this Run and at least its visible cursor.
export function runCapabilities(view?: CapabilityView | null) {
  return view && currentDecision(view, view.capabilities) ? view.capabilities : undefined;
}

// Exhaustiveness here matters: a new wire action must be checked before it
// can authorize a click. A partial projection may never grant legacy fallback.
export const capabilityActions = {
  approve: true, reject: true, pause: true, resume: true, retryPublication: true,
  continuePlanner: true, editGraph: true, addManualNode: true, editPlanner: true,
} satisfies Record<Exclude<keyof RunCapabilities, "runId" | "version" | "active" | "live" | "scheduling">, true>;

// JSON from an older server has no capabilities key. Local revocation
// explicitly sets it to undefined; structural sharing and object spread
// retain the key, without minting a server decision or a synthetic version.
export type PermissionSource = "legacy" | "current" | "revoked";
export function permissionSource(view: CapabilityView): PermissionSource {
  const permissions = runPermissions(view);
  return !permissions ? "legacy" : permissions === revokedPermissions ? "revoked" : "current";
}

export function canDispatchFrom(source: PermissionSource, current: CapabilityView) {
  const latest = permissionSource(current);
  return source !== "revoked" && latest !== "revoked" && (source !== "current" || latest === "current");
}

const revoked = { allowed: false, reason: "stale" } as const;
export type ActionPermission = RunAction | typeof revoked;
const revokedPermissions = Object.fromEntries(Object.keys(capabilityActions).map(key => [key, revoked])) as
  Record<keyof typeof capabilityActions, typeof revoked>;

// Only legacy views return undefined and may use local eligibility hints.
// Display facts (live, active, scheduling) stay independent of this write gate.
export function runPermissions(view: CapabilityView) {
  if (!Object.hasOwn(view, "capabilities")) return;
  return runCapabilities(view) ?? revokedPermissions;
}

// Graph previews can reuse the current decision. A locally projected
// lifecycle transition cannot inherit either the decision or legacy grants.
export function optimisticProjection(previous: Snapshot, next: Snapshot, projected: boolean): Snapshot {
  if (!next.runId && !next.capabilities) return next;
  if (permissionSource(next) === "legacy" && !projected &&
      (next.runId !== previous.runId || permissionSource(previous) === "legacy")) return next;
  if (runCapabilities(next) && next.capabilities === runCapabilities(previous) &&
    next.phase === previous.phase && next.paused === previous.paused && next.approved === previous.approved &&
    next.planType === previous.planType && next.planningId === previous.planningId &&
    next.planning === previous.planning && next.events === previous.events) return next;
  const nodes = Object.values(next.nodes).some(node => node.canResume)
    ? Object.fromEntries(Object.entries(next.nodes).map(([id, node]) =>
      [id, node.canResume ? { ...node, canResume: false } : node]))
    : next.nodes;
  return { ...next, nodes, capabilities: undefined, activityFacts: undefined, approvalSequence: undefined,
    canResume: false, canContinuePlanner: false, reviewState: undefined, turnOutcome: undefined };
}

const explanations = {
  no_run: () => t("请先打开对话。"),
  not_draft: () => t("当前计划没有可用的草稿。"),
  not_approved: () => t("请先批准执行计划。"),
  planning: () => t("请等待 Planner 完成。"),
  publishing: () => t("请先等待回写或追问完成，或处理回写失败。"),
  running: () => t("请等待正在执行的任务结束。"),
  paused: () => t("执行已暂停。"),
  no_recovery: () => t("当前没有可恢复的任务。"),
  no_publication: () => t("当前没有需要重试的回写。"),
  no_planner: () => t("当前没有可继续的 Planner 任务。"),
  wrong_mode: () => t("当前对话模式不支持此操作。"),
  pending_edit: () => t("请先处理尚未完成的消息编辑。"),
  stopped: () => t("执行已停止。"),
} satisfies Record<CapabilityReason, () => string>;

export function capabilityReason(action?: ActionPermission) {
  if (action?.reason === "stale") return t("操作资格已过期，请刷新后重试。");
  return action && !action.allowed && action.reason ? explanations[action.reason]() : undefined;
}

export function validRunAction(value: unknown): value is RunAction {
  if (!value || typeof value !== "object" || !("allowed" in value)) return false;
  const reason = "reason" in value ? value.reason : undefined;
  return value.allowed === true ? reason === undefined :
    value.allowed === false && typeof reason === "string" && Object.hasOwn(explanations, reason);
}
