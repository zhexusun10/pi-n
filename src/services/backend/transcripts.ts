import type { FinalOutputFetcher } from "../completionNotifications";
import { createTranscriptQueries } from "../transcriptQueries";
import { metadata } from "./metadata";

export const transcriptApi = {
  ...createTranscriptQueries(metadata),
  getMergerPrompt: async (runId: string, executionId: string, signal?: AbortSignal): Promise<string> => {
    const res = await metadata<{ runId: string; executionId: string; prompt: string }>(
      "get_merger_prompt", { runId, executionId }, signal
    );
    return res.prompt;
  },
};

const NOTIFICATION_TAIL_BYTES = 64 * 1024;
export const notificationTails: FinalOutputFetcher = {
  async getExecutionOutput(runId, executionId, signal) {
    const page = await transcriptApi.getExecutionOutput(runId, executionId, { kind: "tail", limit: NOTIFICATION_TAIL_BYTES }, signal);
    return { content: page.content, leadingFragment: page.startOffset > 0 };
  },
  async getPlanningOutput(planningId, signal) {
    const page = await transcriptApi.getPlanningOutput(planningId, { kind: "tail", limit: NOTIFICATION_TAIL_BYTES }, signal);
    return { content: page.content, leadingFragment: page.startOffset > 0 };
  },
};
