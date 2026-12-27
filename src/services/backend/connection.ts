import {
  getBackendInstance, getDesktopBackendState, resolveBackendBaseUrl, subscribeDesktopBackendState,
} from "../apiBase";
import { combineAbortSignals } from "../requestTimeout";

export const connectionApi = {
  getDesktopBackendState,
  subscribeDesktopBackendState,
  get lifetime() { return getBackendInstance().lifetime; },
  get started() { return getBackendInstance().started; },
  /** Background work scoped to this backend must stop even on same-port replacement. */
  untilBackendChange: (signal: AbortSignal) => combineAbortSignals(signal, getBackendInstance().lifetime),
  async retryDesktopBackend(): Promise<void> {
    await resolveBackendBaseUrl({ forceRefresh: true });
  },
};
