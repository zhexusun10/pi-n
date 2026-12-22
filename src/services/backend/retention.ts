import type { Snapshot } from "../../types";
import { RunNotFoundError } from "../apiErrors";
import { invalidateTranscriptCaches } from "../transcriptCache";
import { forgetWorkspaceCatalog } from "./catalog";
import { request } from "./request";

export const retentionApi = {
  resetWorkspace: async () => {
    const snapshot = await request<Snapshot>("reset_workspace");
    invalidateTranscriptCaches();
    return snapshot;
  },
  clearHistory: async () => {
    await request<void>("clear_history");
    invalidateTranscriptCaches();
  },
  deleteRun: async (runId: string) => {
    try {
      await request<void>("delete_run", { runId });
    } catch (error) {
      // A previous request or another tab may already have deleted this Run.
      // Still let the caller retire its stale card and cached transcript.
      if (!(error instanceof RunNotFoundError) || error.runId !== runId) throw error;
    }
    invalidateTranscriptCaches(runId);
  },
  deleteWorkspace: async (repository: string) => {
    const deleted = await request<string[]>("delete_workspace", { repository });
    for (const runId of deleted) invalidateTranscriptCaches(runId);
    forgetWorkspaceCatalog(repository);
    return deleted;
  },
};
