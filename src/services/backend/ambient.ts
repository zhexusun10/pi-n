import { locale } from "../../i18n";
import type { HookArtifacts, HookDestination, HookRun, ProjectHook } from "../ambientHook";
import { metadata } from "./metadata";

export const ambientApi = {
  ambientHookDraft: (repository: string, sourceRunId?: string) =>
    metadata<HookDestination>("ambient_hook_draft", {
      repository, sourceRunId, modelCatalog: true, language: locale,
    }),
  deleteAmbientHook: (repository: string, hookId: string) =>
    metadata<{ deleted: boolean; busy?: boolean }>("ambient_hook_delete", { repository, hookId }),
  setAmbientHookPaused: (repository: string, hookId: string, paused: boolean) =>
    metadata<{ paused: boolean }>("ambient_hook_pause", { repository, hookId, paused }),
  ambientHookRuns: async (repository: string) => {
    const result = await metadata<HookRun[] | { runs: HookRun[]; hasHooks: boolean }>(
      "ambient_hook_runs", { repository, includeAvailability: true });
    return Array.isArray(result) ? { runs: result, hasHooks: false } : result;
  },
  ambientHookList: (repository: string, signal: AbortSignal) =>
    metadata<ProjectHook[]>("ambient_hook_list", { repository }, signal),
  ambientHookArtifacts: (repository: string, hookIds: string[], signal: AbortSignal) =>
    metadata<HookArtifacts[]>("ambient_hook_artifacts", { repository, hookIds }, signal),
};
