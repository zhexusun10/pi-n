import { t } from "../i18n";
import type { RunAction } from "../services/apiContract.generated";
import type { Snapshot } from "../types";
import { currentDecision, validSequence, type RunView } from "../../engine/contracts/run-decision";
import { RUN_ACTION_KEYS } from "../../engine/contracts/run-vocabulary.generated";

export type CapabilityView = Partial<RunView> & Pick<Snapshot, "capabilities">;

export function runCapabilities(view?: CapabilityView | null) {
  return view && currentDecision(view) ? view.capabilities : undefined;
}

export function permissionSource(view: CapabilityView) {
  return runCapabilities(view) ? "current" : "revoked";
}

// A background acknowledgement can advance the durable Run while the
// visible editor is held. Do not borrow that newer view to refresh a click.
export function currentObservation(view: CapabilityView, durable?: CapabilityView) {
  const current = runCapabilities(view);
  return !!current && durable?.runId === current.runId && runCapabilities(durable)?.version === current.version;
}

// Capture scalars, not a pointer to the view (or its potentially huge log).
// A visit is distinct even if it reopens exactly the same committed Run.
export function captureDecision(view: CapabilityView, generation: number) {
  const c = runCapabilities(view);
  return c && { runId: c.runId, version: c.version, generation };
}

export type Decision = ReturnType<typeof captureDecision>;

// Branch edits and addressed inputs can cross unrelated commits. Their
// original branch/attempt is still checked under the backend Run lock.
export function sameVisit(source: Decision, current: CapabilityView, generation: number) {
  const c = runCapabilities(current);
  return !!source && !!c && source.generation === generation && source.runId === c.runId &&
    validSequence(source.version) && source.version <= c.version;
}

export function canDispatchFrom(source: Decision, current: CapabilityView, generation: number) {
  return sameVisit(source, current, generation) && source?.version === current.eventCursor;
}

const revoked = { allowed: false, reason: "stale" } as const;
export type ActionPermission = RunAction | typeof revoked;
const revokedPermissions = Object.fromEntries(RUN_ACTION_KEYS.map(key => [key, revoked])) as
  Record<typeof RUN_ACTION_KEYS[number], typeof revoked>;

export function runPermissions(view: CapabilityView) {
  return runCapabilities(view) ?? revokedPermissions;
}

// Neither a graph-only overlay nor promotion to a durable id is an
// observation. Even an unchanged cursor must not preserve old grants.
export function optimisticProjection(_previous: Snapshot, next: Snapshot, _projected?: boolean) {
  return revokeDecisions(next);
}

export function revokeDecisions(next: Snapshot): Snapshot {
  const nodes = Object.values(next.nodes).some(node => node.canResume)
    ? Object.fromEntries(Object.entries(next.nodes).map(([id, node]) =>
      [id, node.canResume ? { ...node, canResume: false } : node]))
    : next.nodes;
  return { ...next, nodes, eventCursor: undefined, capabilities: undefined, activityFacts: undefined, approvalSequence: undefined,
    canResume: false, canContinuePlanner: false, turnOutcome: undefined };
}

const staleReason = () => t("操作资格已过期，请刷新后重试。");
type DenialReason = NonNullable<RunAction["reason"]>;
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
} satisfies Record<DenialReason, () => string>;

export function capabilityReason(action?: ActionPermission) {
  if (action?.reason === "stale") return staleReason();
  return action && !action.allowed && action.reason ? explanations[action.reason]() : undefined;
}
