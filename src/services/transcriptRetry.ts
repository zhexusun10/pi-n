import { isTransientReadError } from "./apiErrors";

// One deadline per mounted forward reader. Neither a push storm nor a pending
// wake during a failed read may bypass backoff. Older pages have their own UI.
export function transcriptRetry() {
  let failures = 0;
  let retryAt = 0;
  return {
    remaining: () => Math.max(0, retryAt - performance.now()),
    failed(error: unknown, live: boolean) {
      // Do not keep polling a dormant history indefinitely during an outage.
      if (!isTransientReadError(error) || (!live && failures >= 2)) return null;
      const delay = Math.min(5000, 250 * 2 ** Math.min(failures++, 5));
      retryAt = performance.now() + delay;
      return delay;
    },
    recovered() {
      const retried = failures > 0;
      failures = retryAt = 0;
      return retried;
    },
  };
}
