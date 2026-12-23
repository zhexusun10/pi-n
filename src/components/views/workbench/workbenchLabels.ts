import { t, localizeError } from "../../../i18n";
import type { GraphEvent, RuntimeActivity, Snapshot } from "../../../types";
import type { PlannerSteerRow } from "../../../services/plannerSteers";

export function diskPauseText(events: GraphEvent[]): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.type === "paused") break; // A later user pause or resume supersedes the warning.
    if (event.type === "dispatch_paused") return localizeError(event.error);
    if (event.type !== "workspace_disk_paused" || !event.path) continue;
    if (event.available_bytes == null || event.required_bytes == null) {
      return t("无法估算独立工作区的磁盘空间。请检查 {0} 的访问权限，然后点击「继续」重试。", event.path);
    }
    const size = (bytes: number) => bytes >= 2 ** 30
      ? `${(bytes / 2 ** 30).toFixed(2)} GiB` : `${(bytes / 2 ** 20).toFixed(1)} MiB`;
    return t("独立工作区磁盘空间不足：{0} 预计需要 {1}，可用 {2}。释放空间后点击「继续」重试。",
      event.path, size(event.required_bytes), size(event.available_bytes));
  }
}

// A checkout can fail after scheduling but before a transcript exists. Use
// current node state, not a historical Failed event that survives a retry.
export function checkoutSpaceErrorText(nodes: Snapshot["nodes"]): string | undefined {
  for (const { status, error } of Object.values(nodes)) {
    if (status !== "failed" || !error?.startsWith("Cannot compose Graph workspace ")) continue;
    // Only surface the two host diagnostics, not arbitrary tool output or
    // merge errors. The diagnostic already includes the destination path.
    const detail = error.match(/: ((?:独立工作区磁盘空间不足|无法查询独立工作区的可用磁盘空间)：[\s\S]+)$/)?.[1];
    if (detail) return localizeError(detail);
  }
}

export function plannerSteerLabel(row: PlannerSteerRow): string | undefined {
  switch (row.status) {
    case "submitting": return t("正在提交消息…");
    case "submitted": return t("已提交，等待 Planner 确认…");
    case "queued": return undefined; // The bubble toolbar owns the queued indicator.
    case "accepted": return t("Planner 已接收，等待处理");
    case "consumed": return t("Planner 已取出，正在显示对话…");
    case "handled": return t("已由扩展处理，未必进入对话");
    case "failed": return row.error ? t("提交失败：{0}", localizeError(row.error)) : t("提交失败");
    case "unknown": return t("送达状态未知；请检查对话后再重试");
    // A newer backend may report a state this build does not name yet; never
    // leave the status line silently blank.
    default: return t("送达状态未知；请检查对话后再重试");
  }
}

export function isWaitingForBackgroundJobs(activity: RuntimeActivity[], target: "planner" | { id: string } | undefined): boolean {
  return activity.some(item => target === "planner"
    ? item.kind === "planner_bash_wait"
    : target && item.kind === "bash_wait" && item.nodes.includes(target.id));
}

export function nodeCompletionStatusText(activity: RuntimeActivity[], node?: string): string | undefined {
  const completion = activity.find(item => item.kind === "node_finalize" &&
    (!node || item.nodes.includes(node)));
  if (!completion) return undefined;
  switch (completion.phase) {
    case "snapshot": return t("正在保存节点快照");
    case "environment": return t("正在保存节点运行环境");
    default: return t("正在保存节点结果");
  }
}

export function publicationActivityStatusText(activity: RuntimeActivity[]): string | undefined {
  switch (activity.find(item => item.kind === "publication")?.phase) {
    case "capture": return t("正在准备发布用的源快照");
    case "compose": return t("正在合并节点结果以发布");
    case "verify_source": return t("正在核对源目录以发布");
    case "write": return t("正在写回工作文件夹");
    case "verify_result": return t("正在验证发布结果");
  }
}

/** Transient I/O status takes precedence over the durable phase copy. */
export function activityStatusText(activity: RuntimeActivity[]): string | null {
  if (!activity.length) return null;
  const byKind = (kind: string) => activity.find(item => item.kind === kind);
  const prepare = byKind("workspace_prepare");
  if (prepare) {
    // Preparation also covers reused workspaces, validation and environments.
    // Missing/unknown phases (including mixed concurrent stages) do not imply
    // copying. Keep the label generic unless the backend names a specific step.
    switch (prepare.phase) {
      case "copy":
        return t("正在复制节点工作区");
      case "conflict":
        return t("正在准备节点工作区（解决合并冲突）");
      default:
        return t("正在准备节点工作区");
    }
  }
  if (byKind("source_materialize")) return t("正在建立临时 Git 快照（首次收录项目文件）");
  if (byKind("source_capture")) return t("正在记录 Git 源快照");
  return nodeCompletionStatusText(activity) ?? null;
}
