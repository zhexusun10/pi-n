import { locale } from "../../i18n";
import { metadata } from "./metadata";

export const ambientApi = {
  ambientHookDraft: (repository: string, sourceRunId?: string) =>
    metadata("ambient_hook_draft", {
      repository, sourceRunId, modelCatalog: true, language: locale,
    }),
  deleteAmbientHook: (repository: string, hookId: string) =>
    metadata("ambient_hook_delete", { repository, hookId }),
  setAmbientHookPaused: (repository: string, hookId: string, paused: boolean) =>
    metadata("ambient_hook_pause", { repository, hookId, paused }),
  ambientHookRuns: async (repository: string) => {
    const result = await metadata("ambient_hook_runs", { repository });
    if (typeof result?.hasHooks !== "boolean" || !Array.isArray(result.runs)) {
      throw new Error("Unsupported Hook run list");
    }
    return result;
  },
  ambientHookList: (repository: string, signal: AbortSignal) =>
    metadata("ambient_hook_list", { repository }, signal),
  ambientHookArtifacts: async (repository: string, hookIds: string[], signal: AbortSignal) => {
    const groups = await metadata("ambient_hook_artifacts", { repository, hookIds }, signal);
    if (!Array.isArray(groups) || groups.some(group => !group?.id || !hookIds.includes(group.id) ||
        !["inactive", "pending", "active", "invalid", "paused", "finished"].includes(group.status) ||
        !Array.isArray(group.files) || typeof group.directory !== "string")) {
      throw new Error("Unsupported Hook artifacts");
    }
    return groups;
  },
};
