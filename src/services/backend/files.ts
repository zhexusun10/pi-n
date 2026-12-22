import { t } from "../../i18n";
import type { FileChangeSummary, FileDiffRequest, FileDiffResult, OpenWorkspaceFileRequest } from "../../types";
import { metadata } from "./metadata";

export const fileApi = {
  getFileChanges: async (
    runId: string,
    execution?: string | string[],
    signal?: AbortSignal,
    pagination?: { offset?: number; limit?: number },
  ) => {
    const result = await metadata<{
      runId: string;
      executionId: string | null;
      executionIds: string[] | null;
      offset?: number;
      limit?: number;
      orderVersion?: string;
      summary: FileChangeSummary;
    }>(
      "get_file_changes", {
      runId,
      ...(Array.isArray(execution) ? { executionIds: execution } : execution ? { executionId: execution } : {}),
      ...(pagination?.offset !== undefined ? { offset: pagination.offset } : {}),
      ...(pagination?.limit !== undefined ? { limit: pagination.limit } : {}),
    }, signal);
    const expectedId = typeof execution === "string" && execution ? execution : null;
    const optionalStrings = (value: unknown) => value === undefined ||
      (Array.isArray(value) && value.every(item => typeof item === "string"));
    if (!result || result.runId !== runId || result.executionId !== expectedId ||
      (!Array.isArray(execution) && result.executionIds !== null) ||
      (result.orderVersion !== undefined && typeof result.orderVersion !== "string") || !result.summary ||
      (result.summary.incomplete !== undefined && typeof result.summary.incomplete !== "boolean") ||
      !Array.isArray(result.summary.files) || result.summary.files.some(file =>
        !file || typeof file.path !== "string" || !["added", "modified", "deleted", "renamed"].includes(file.status) ||
        (file.oldPath !== undefined && typeof file.oldPath !== "string") ||
        (file.contentVersion !== undefined && typeof file.contentVersion !== "string") ||
        !optionalStrings(file.nodes) || !optionalStrings(file.executionIds) ||
        [file.additions, file.deletions].some(value => !Number.isSafeInteger(value) || value < 0)) ||
      [result.summary.totalFiles, result.summary.addedCount, result.summary.modifiedCount,
      result.summary.deletedCount, result.summary.renamedCount, result.summary.totalAdditions,
      result.summary.totalDeletions].some(value => !Number.isInteger(value) || value < 0)) {
      throw new Error("Invalid file changes response");
    }
    // Returned data must describe the requested execution scope.
    if (Array.isArray(execution) && (!Array.isArray(result.executionIds) ||
      result.executionIds.length !== execution.length || result.executionIds.some((id, index) => id !== execution[index]))) {
      throw new Error(t("后端不支持按执行范围读取文件变更，请更新后端后重试。"));
    }
    return result;
  },
  getFileDiff: (input: FileDiffRequest, signal?: AbortSignal) =>
    metadata<FileDiffResult>("get_file_diff", { ...input }, signal),
  getWorkspaceFilePreview: (runId: string, path: string, executionId?: string, signal?: AbortSignal) =>
    metadata<{ path: string; content: string | null }>("get_workspace_file_preview", { runId, path, executionId }, signal),
  openWorkspaceFile: (input: OpenWorkspaceFileRequest) =>
    metadata<{ path: string }>("open_workspace_file", { ...input }),
};
