import type { Bootstrap, Config, HostPreflight } from "../../types";
import { resolveBackendBaseUrl } from "../apiBase";
import { waitForRetry } from "../apiClient";
import type { StorageUsage } from "../apiContract.generated";
import { ApiRequestError, DesktopBackendError } from "../apiErrors";
import { isTauriDesktop } from "../desktopPlatform";
import { RequestTimeoutError } from "../requestTimeout";
import { request } from "./request";

export const settingsApi = {
  bootstrap: async (signal?: AbortSignal) => {
    for (let attempt = 1; ; attempt++) {
      try {
        // Sidecar readiness has its own budget; it must not consume the HTTP deadline.
        if (isTauriDesktop()) await resolveBackendBaseUrl({ signal });
        const result = await request<Bootstrap>("bootstrap", {}, signal);
        if (!Array.isArray(result.conversations)) throw new Error("Conversation index is unavailable");
        return result;
      } catch (err) {
        // Three stalled bootstrap attempts must not multiply the wait budget.
        if (signal?.aborted || attempt === 3 || err instanceof RequestTimeoutError) throw err;
        if (err instanceof ApiRequestError && err.code === "PROTOCOL_MISMATCH") throw err;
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
  storageUsage: (signal?: AbortSignal) => request<StorageUsage>("storage_usage", {}, signal, 60_000),
  hostPreflight: (signal?: AbortSignal) => request<HostPreflight>("host_preflight", {}, signal),
  saveConfig: (config: Config, runId?: string, hideCompileMode?: boolean) =>
    request<Bootstrap>("save_config", { config, hideCompileMode, ...(runId ? { runId } : {}) }),
};
