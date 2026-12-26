import { t } from "../../i18n";
import type { GitBranchStatus, WorkspaceDirectory } from "../../types";
import { ApiRequestError } from "../apiErrors";
import { getTauriInvoke } from "../desktopPlatform";
import { metadata } from "./metadata";

const inspectWorkspace = (path?: string | null) =>
  metadata<WorkspaceDirectory | null>("detect_repository", { path: path || null });

export const repositoryApi = {
  async repositoryStatus(repository: string, signal?: AbortSignal, includeBranch = false) {
    const status = await metadata<{
      repository: string; valid: boolean; error: string | null;
      directOnly?: boolean; missing?: boolean; sizeLimitExceeded?: boolean; branchStatus?: GitBranchStatus | null;
    }>("repository_status", { repository, ...(includeBranch && { includeBranch }) }, signal);
    // The sidebar and the pre-write check must validate the same binding.
    if (status?.repository !== repository || typeof status.valid !== "boolean") throw new Error("Unexpected repository status");
    return status;
  },
  async localChangeCount(repository: string, signal: AbortSignal) {
    const status = await metadata<{ repository: string; valid: boolean; localChangeCount?: number | null }>(
      "repository_status", { repository, includeLocalChangeCount: true }, signal,
    );
    if (status?.repository !== repository || status.valid !== true) return null;
    const count = status.localChangeCount;
    // An older backend may support the list but not this fast count.
    if (count === undefined) return undefined;
    return count !== null && Number.isSafeInteger(count) && count >= 0 ? count : null;
  },
  syncWorkspaceBranch: (repository: string, branch: string, upstream: string, operation: "fetch" | "pull", signal: AbortSignal) =>
    metadata<GitBranchStatus | null>("sync_workspace_branch", { repository, branch, upstream, operation }, signal),
  inspectWorkspace,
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
    try {
      const res = await metadata<{
        supported: boolean;
        repository: WorkspaceDirectory | null;
        cancelled: boolean;
      }>("pick_repository");
      if (res.supported) {
        if (res.cancelled) return null;
        return res.repository;
      }
    } catch (err) {
      if (err instanceof ApiRequestError && (err.code === "UNKNOWN_COMMAND" || err.status === 404)) {
        console.warn("Native file picker failed or unsupported, fallback to prompt", err);
      } else {
        throw err;
      }
    }
    const path = window.prompt(t("输入本地项目文件夹绝对路径（支持 Git 仓库或普通文件夹）"));
    if (!path?.trim()) return null;
    const info = await inspectWorkspace(path.trim());
    if (!info) throw new Error(t("无法加载该路径为有效工作区。"));
    return info;
  },
};
