import { isActor } from "../../lib/actor";
import { t } from "../../i18n";
import type { FileChangeSummary, FileDiffRequest, LocalFileRequest, OpenWorkspaceFileRequest } from "../../types";
import { metadata } from "./metadata";

function invalidSummary(summary: FileChangeSummary) {
  const optionalStrings = (value: unknown) => value === undefined ||
    (Array.isArray(value) && value.every(item => typeof item === "string"));
  return !summary ||
    (summary.incomplete !== undefined && typeof summary.incomplete !== "boolean") ||
    !Array.isArray(summary.files) || summary.files.some(file =>
      !file || typeof file.path !== "string" || !["added", "modified", "deleted", "renamed"].includes(file.status) ||
      (file.oldPath !== undefined && typeof file.oldPath !== "string") ||
      (file.contentVersion !== undefined && typeof file.contentVersion !== "string") ||
      "nodes" in file || (file.owners !== undefined && (!Array.isArray(file.owners) || !file.owners.every(isActor))) ||
      !optionalStrings(file.executionIds) ||
      [file.additions, file.deletions].some(value => !Number.isSafeInteger(value) || value < 0)) ||
    [summary.totalFiles, summary.addedCount, summary.modifiedCount,
      summary.deletedCount, summary.renamedCount, summary.totalAdditions,
      summary.totalDeletions].some(value => !Number.isInteger(value) || value < 0);
}

export const fileApi = {
  getLocalFileChanges: async (repository: string, limit: number, signal?: AbortSignal) => {
    const result = await metadata("get_local_file_changes", { repository, limit }, signal);
    if (result !== null && (!result || result.repository !== repository ||
      (result.branch !== null && typeof result.branch !== "string") ||
      invalidSummary(result.staged) || invalidSummary(result.unstaged) ||
      !Number.isSafeInteger(result.totalFiles) ||
      result.totalFiles < Math.max(result.staged.totalFiles, result.unstaged.totalFiles) ||
      result.totalFiles > result.staged.totalFiles + result.unstaged.totalFiles)) {
      throw new Error("Invalid local file changes response");
    }
    return result;
  },
  getLocalFileDiff: (input: LocalFileRequest, signal?: AbortSignal) =>
    metadata("get_local_file_diff", { ...input }, signal),
  getFileChanges: async (
    runId: string,
    execution?: string | string[],
    signal?: AbortSignal,
    pagination?: { offset?: number; limit?: number },
  ) => {
    const result = await metadata(
      "get_file_changes", {
      runId,
      ...(Array.isArray(execution) ? { executionIds: execution } : execution ? { executionId: execution } : {}),
      ...(pagination?.offset !== undefined ? { offset: pagination.offset } : {}),
      ...(pagination?.limit !== undefined ? { limit: pagination.limit } : {}),
    }, signal);
    const expectedId = typeof execution === "string" && execution ? execution : null;
    if (!result || result.runId !== runId || result.executionId !== expectedId ||
      (!Array.isArray(execution) && result.executionIds !== null) ||
      typeof result.orderVersion !== "string" || !result.orderVersion ||
      result.offset !== (pagination?.offset ?? 0) || !Number.isSafeInteger(result.limit) || result.limit < 1 ||
      (pagination?.limit !== undefined && result.limit !== pagination.limit) ||
      invalidSummary(result.summary) ||
      result.summary.files.length !== Math.min(result.limit, Math.max(0, result.summary.totalFiles - result.offset))) {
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
    metadata("get_file_diff", { ...input }, signal),
  getWorkspaceFilePreview: (runId: string, path: string, executionId?: string, signal?: AbortSignal) =>
    metadata("get_workspace_file_preview", { runId, path, executionId }, signal),
  openWorkspaceFile: (input: OpenWorkspaceFileRequest | LocalFileRequest) =>
    "repository" in input ? metadata("open_local_file", { ...input }) : metadata("open_workspace_file", { ...input }),
};
