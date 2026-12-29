import type { Config } from "../../types";
import { resolveBackendBaseUrl } from "../apiBase";
import { waitForRetry } from "../apiClient";
import { DesktopBackendError, isProtocolMismatch } from "../apiErrors";
import { isTauriDesktop } from "../desktopPlatform";
import { RequestTimeoutError } from "../requestTimeout";
import { request } from "./request";
import { settingsDefaults } from "../configFields";
import { wireId } from "../snapshotDelta";

export const settingsApi = {
  bootstrap: async (signal?: AbortSignal) => {
    for (let attempt = 1; ; attempt++) {
      try {
        // Sidecar readiness has its own budget; it must not consume the HTTP deadline.
        if (isTauriDesktop()) await resolveBackendBaseUrl({ signal });
        const result = await request("bootstrap", {}, signal);
        if (!Array.isArray(result.conversations)) throw new Error("Conversation index is unavailable");
        return { ...result, config: settingsDefaults(result.config) };
      } catch (err) {
        // Three stalled bootstrap attempts must not multiply the wait budget.
        if (signal?.aborted || attempt === 3 || err instanceof RequestTimeoutError) throw err;
        if (isProtocolMismatch(err)) throw err;
        if (
          err instanceof DesktopBackendError &&
          (err.kind === "readiness_timeout" || err.kind === "closed" || err.kind === "ipc_unavailable" || err.kind === "invalid_url")
        ) {
          throw err;
        }
        await waitForRetry(600, signal);
      }
    }
  },
  conversationCatalog: (signal: AbortSignal) => request("conversation_catalog", {}, signal),
  storageUsage: (signal?: AbortSignal) => request("storage_usage", {}, signal, 60_000),
  hostPreflight: (signal?: AbortSignal) => request("host_preflight", {}, signal),
  async saveConfig(config: Config, runId?: string, hideCompileMode?: boolean) {
    if (runId !== undefined && !wireId(runId)) throw new Error("Invalid settings target");
    const result = await request("save_config", { config, hideCompileMode, runId });
    return { ...result, config: settingsDefaults(result.config) };
  },
};
