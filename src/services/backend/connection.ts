import {
  getBackendInstance, getDesktopBackendState, resolveBackendBaseUrl, subscribeDesktopBackendState, subscribeProtocolMismatch,
} from "../apiBase";
import { combineAbortSignals } from "../requestTimeout";

export const connectionApi = {
  getDesktopBackendState,
  subscribeDesktopBackendState,
  subscribeProtocolMismatch,
  subscribeLifetime(changed: () => void) {
    let current = getBackendInstance().lifetime;
    function rotate() {
      current = getBackendInstance().lifetime;
      current.addEventListener("abort", rotate, { once: true });
      changed();
    }
    current.addEventListener("abort", rotate, { once: true });
    return () => current.removeEventListener("abort", rotate);
  },
  get lifetime() { return getBackendInstance().lifetime; },
  get epoch() { return getBackendInstance().epoch; },
  get started() { return getBackendInstance().started; },
  /** Background work scoped to this backend must stop even on same-port replacement. */
  untilBackendChange: (signal: AbortSignal) => combineAbortSignals(signal, getBackendInstance().lifetime),
  async retryDesktopBackend(): Promise<void> {
    await resolveBackendBaseUrl({ forceRefresh: true });
  },
};
