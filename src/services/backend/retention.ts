import { RunNotFoundError } from "../apiErrors";
import { invalidateTranscriptCaches } from "../transcriptCache";
import { forgetLocalChanges } from "../localChanges";
import { forgetWorkspaceCatalog } from "./catalog";
import { request } from "./request";

export const retentionApi = {
  resetWorkspace: async () => {
    const snapshot = await request("reset_workspace", {});
    invalidateTranscriptCaches();
    return snapshot;
  },
  clearHistory: async () => {
    await request("clear_history", {});
    invalidateTranscriptCaches();
  },
  deleteRun: async (runId: string) => {
    try {
      await request("delete_run", { runId });
    } catch (error) {
      // A previous request or another tab may already have deleted this Run.
      // Still let the caller retire its stale card and cached transcript.
      if (!(error instanceof RunNotFoundError) || error.runId !== runId) throw error;
    }
    invalidateTranscriptCaches(runId);
  },
  deleteWorkspace: async (repository: string) => {
    const deleted = await request("delete_workspace", { repository });
    for (const runId of deleted) invalidateTranscriptCaches(runId);
    forgetWorkspaceCatalog(repository);
    forgetLocalChanges(repository);
    return deleted;
  },
};
