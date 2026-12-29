import { t } from "../../i18n";
import type { WorkspaceDirectory } from "../../types";
import { getTauriInvoke } from "../desktopPlatform";
import { metadata } from "./metadata";

const inspectWorkspace = (path?: string | null, signal?: AbortSignal) =>
  metadata("detect_repository", { path: path || null }, signal);

export const repositoryApi = {
  async repositoryStatus(repository: string, signal?: AbortSignal, includeBranch = false) {
    const status = await metadata("repository_status", { repository, ...(includeBranch && { includeBranch }) }, signal);
    // The sidebar and the pre-write check must validate the same binding.
    if (status?.repository !== repository || typeof status.valid !== "boolean") throw new Error("Unexpected repository status");
    return status;
  },
  async localChangeCount(repository: string, signal: AbortSignal) {
    const status = await metadata(
      "repository_status", { repository, includeLocalChangeCount: true }, signal,
    );
    if (status?.repository !== repository || status.valid !== true) return null;
    const count = status.localChangeCount;
    return count != null && Number.isSafeInteger(count) && count >= 0 ? count : null;
  },
  syncWorkspaceBranch: (repository: string, branch: string, upstream: string, operation: "fetch" | "pull", signal: AbortSignal) =>
    metadata("sync_workspace_branch", { repository, branch, upstream, operation }, signal),
  inspectWorkspace,
  browseFolders(path: string | undefined, after: string | undefined, signal: AbortSignal) {
    return metadata("browse_folders", { path, after }, signal);
  },
  async pickRepository(): Promise<WorkspaceDirectory | null> {
    const invoke = getTauriInvoke();
    if (invoke) {
      let picked: string | null | undefined;
      let nativePickerAvailable = true;
      try {
        picked = await invoke<string | null>("pick_desktop_folder", {
          prompt: t("请选择本地项目文件夹"),
        });
      } catch (err) {
        // Any IPC failure (missing command/permission, COM or AppKit error)
        // means the window-modal picker is unusable; use the backend picker.
        nativePickerAvailable = false;
        console.warn("Desktop folder picker failed or unavailable, fallback to backend picker", err);
      }
      if (nativePickerAvailable) {
        const path = picked?.trim();
        if (!path) return null;
        const info = await inspectWorkspace(path);
        if (!info) {
          throw new Error(t("所选目录「{0}」无法初始化为有效工作区。", path));
        }
        return info;
      }
    }
    const res = await metadata("pick_repository", {});
    if (res.supported) return res.cancelled ? null : res.repository;
    if (res.supported !== false) throw new Error("Invalid repository picker response");
    const path = window.prompt(t("输入本地项目文件夹绝对路径（支持 Git 仓库或普通文件夹）"));
    if (!path?.trim()) return null;
    const info = await inspectWorkspace(path.trim());
    if (!info) throw new Error(t("无法加载该路径为有效工作区。"));
    return info;
  },
};
