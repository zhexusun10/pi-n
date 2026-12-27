import type { WireSnapshot } from "../../types";
import { getApiTransportSignal } from "../apiBase";
import { jsonRequest } from "../apiClient";
import { validateHistoryTrace, validateRunSnapshot } from "../snapshotDelta";
import { currentHistoryRevision, request } from "./request";

// Share only requests in flight, on the same backend and between writes.
const pending = new Map<string, { owner: AbortSignal; revision: number; task: Promise<WireSnapshot> }>();

export const historyApi = {
  async conversationPreview(runId: string, signal?: AbortSignal) {
    const value = await request("history", { runId, view: "sidebar" }, signal);
    if (value === null) return null;
    if (!value || typeof value !== "object" || !("firstPrompt" in value) || typeof value.firstPrompt !== "string" ||
        !("updatedAt" in value) || typeof value.updatedAt !== "number" || !Number.isSafeInteger(value.updatedAt) ||
        ("runId" in value && value.runId !== runId)) throw new Error("Invalid conversation preview");
    return { firstPrompt: value.firstPrompt, updatedAt: value.updatedAt };
  },
  // Only trace bypasses the server's receipt projection and keeps raw events.
  exportHistory: (runId: string, format: "markdown" | "trace") =>
    format === "trace"
      ? jsonRequest("history", { runId }, { validate: value => validateHistoryTrace(value, runId) })
      : jsonRequest("history", { runId, detail: "metadata" }, { validate: value => validateRunSnapshot(value, runId) }),
  exportPiSession: (runId: string) => jsonRequest("history", { runId, view: "pi-session" }, {
    timeoutMs: 60_000,
    validate(value) {
      if (value === null) return null;
      if (!value || typeof value !== "object" || !("runId" in value) || value.runId !== runId ||
          !("content" in value) || typeof value.content !== "string") throw new Error("Invalid session export");
      return { runId, content: value.content };
    },
  }),
  history(runId: string) {
    const owner = getApiTransportSignal();
    const revision = currentHistoryRevision();
    const previous = pending.get(runId);
    if (previous?.owner === owner && previous.revision === revision) return previous.task;
    const task = request("history", { runId });
    pending.set(runId, { owner, revision, task });
    const release = () => { if (pending.get(runId)?.task === task) pending.delete(runId); };
    void task.then(release, release);
    return task;
  },
  loadRun: (runId: string) => request("load_run", { runId }),
  searchConversations: (
    repository: string,
    query: string,
    options?: { role?: "all" | "user" | "assistant"; limit?: number; warm?: boolean },
    signal?: AbortSignal,
  ) =>
    request(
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
