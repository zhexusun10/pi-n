import {
  getApiTransportSignal, getDesktopBackendState, resolveBackendBaseUrl, subscribeDesktopBackendState,
} from "../apiBase";
import { combineAbortSignals } from "../requestTimeout";

export const connectionApi = {
  getDesktopBackendState,
  subscribeDesktopBackendState,
  /** Background work scoped to this backend must stop even on same-port replacement. */
  untilBackendChange: (signal: AbortSignal) => combineAbortSignals(signal, getApiTransportSignal()),
  async retryDesktopBackend(): Promise<void> {
    await resolveBackendBaseUrl({ forceRefresh: true });
  },
};
