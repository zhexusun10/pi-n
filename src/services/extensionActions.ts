import { defaultAction, isSpeedAction, type CommandAction } from "../../engine/contracts/command-actions";
import { t } from "../i18n";
import type { PiCommand, PiCommandCatalog } from "./composerCommands";

export { defaultAction, isSpeedAction };

export function registration(catalog: PiCommandCatalog | undefined, action: CommandAction) {
  return catalog?.commands.find(item => item.source === "extension" && item.action === action);
}

// A pasted task is the only managed exception to literal pasted text.
// A default name can request discovery, but cannot grant that exception.
export function taskCandidate(catalog: PiCommandCatalog | undefined, name: string) {
  const item = catalog?.commands.find(command => command.name === name);
  return (item ? item.action : defaultAction(name)) === "task";
}

export function commandSubtitle(command: PiCommand) {
  if (command.action === "task") return t("执行任务并在结束前复查：/{0} <任务>", command.name);
  return t(command.description ?? "Pi command");
}

// Preserve diagnostics for missing bundled commands without reserving
// their names when Pi actually gives them to another extension.
export function unavailableCommand(action: CommandAction | undefined, node: boolean) {
  if (isSpeedAction(action)) return t("当前会话未挂载 pi-n-fast。请先在设置 → Pi 全局扩展中添加该扩展。");
  if (action === "task") return node ? t("Compile 模式下请在 Planner 主对话中使用 /goal。")
    : t("当前会话未挂载 pi-goal-rail。请在设置 → Pi 全局扩展中添加该扩展。");
  if (action === "jobs") return node ? t("只有 Direct 和 Planner 支持后台任务。")
    : t("当前会话无法使用 /bg。Direct 和 Planner 可用它管理 Code Mode 后台脚本或 pi-simple-timeout 的后台 Bash 任务。");
  if (action === "timeout") return t("当前会话无法使用 /timeout。请启用 pi-simple-timeout。");
}
