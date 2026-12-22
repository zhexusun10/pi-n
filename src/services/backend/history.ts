import { t } from "../../i18n";
import type { Snapshot } from "../../types";
import { getApiTransportSignal } from "../apiBase";
import { jsonRequest } from "../apiClient";
import type { ConversationSearchResponse } from "../apiContract.generated";
import { validateSnapshot } from "../snapshotDelta";
import { currentHistoryRevision, request } from "./request";

// Share only requests in flight, on the same backend and between writes.
const pending = new Map<string, { owner: AbortSignal; revision: number; task: Promise<Snapshot> }>();

export const historyApi = {
  conversationPreview: (runId: string, signal?: AbortSignal) =>
    request<{ firstPrompt: string; updatedAt: number } | null>("history", { runId, view: "sidebar" }, signal),
  // Only trace bypasses the server's receipt projection and keeps raw events.
  exportHistory: (runId: string, format: "markdown" | "trace") => jsonRequest<Snapshot>("history",
    format === "trace" ? { runId } : { runId, detail: "metadata" }, { validate: validateSnapshot }),
  exportPiSession: (runId: string) => jsonRequest<{ runId: string; content: string } | null>("history", { runId, view: "pi-session" }, { timeoutMs: 60_000 }),
  history(runId: string) {
    const owner = getApiTransportSignal();
    const revision = currentHistoryRevision();
    const previous = pending.get(runId);
    if (previous?.owner === owner && previous.revision === revision) return previous.task;
    const task = request<Snapshot>("history", { runId });
    pending.set(runId, { owner, revision, task });
    const release = () => { if (pending.get(runId)?.task === task) pending.delete(runId); };
    void task.then(release, release);
    return task;
  },
  loadRun: async (runId: string) => {
    const snapshot = await request<Snapshot>("load_run", { runId });
    if (!snapshot || snapshot.runId !== runId) throw new Error(t("执行记录与请求不匹配"));
    return snapshot;
  },
  searchConversations: (
    repository: string,
    query: string,
    options?: { role?: "all" | "user" | "assistant"; limit?: number; warm?: boolean },
    signal?: AbortSignal,
  ) =>
    request<ConversationSearchResponse>(
      "search_conversations",
      {
        repository,
        query,
        ...(options?.role && options.role !== "all" ? { role: options.role } : {}),
        ...(options?.limit !== undefined ? { limit: options.limit } : {}),
        ...(options?.warm ? { warm: true } : {}),
      },
      signal,
    ),
};
