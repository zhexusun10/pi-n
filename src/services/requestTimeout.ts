export class RequestTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RequestTimeoutError";
  }
}

export function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("Cancelled", "AbortError");
}

// Monterey's original WebKit exposes aborted but neither throwIfAborted nor reason.
export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason === undefined ? abortReason(signal) : signal.reason;
}

export function waitForRetry(delay: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cancel = () => { clearTimeout(timer); reject(signal?.reason ?? new DOMException("Cancelled", "AbortError")); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", cancel); resolve(); }, delay);
    if (signal?.aborted) cancel();
    else signal?.addEventListener("abort", cancel, { once: true });
  });
}

/** Leave a shared request immediately without cancelling the work for other observers. */
export function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    // Observe the shared result even if a synchronous subscriber just cancelled.
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Combine a local effect signal with a shared lifetime signal without requiring `AbortSignal.any`. */
export function combineAbortSignals(local: AbortSignal, lifetime?: AbortSignal | null): AbortSignal {
  if (!lifetime) return local;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([local, lifetime]);
  if (local.aborted || lifetime.aborted) {
    const controller = new AbortController();
    controller.abort(local.aborted ? local.reason : lifetime.reason);
    return controller.signal;
  }
  const controller = new AbortController();
  const onLocalAbort = () => {
    lifetime.removeEventListener("abort", onLifetimeAbort);
    controller.abort(local.reason);
  };
  const onLifetimeAbort = () => {
    local.removeEventListener("abort", onLocalAbort);
    controller.abort(lifetime.reason);
  };
  local.addEventListener("abort", onLocalAbort, { once: true });
  lifetime.addEventListener("abort", onLifetimeAbort, { once: true });
  return controller.signal;
}

/** Bound the whole response (including its body), even if a transport ignores
 * abort. Caller cancellation retains its own reason; all timers/listeners end. */
export async function withRequestTimeout<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  message: string,
  parent?: AbortSignal,
): Promise<T> {
  // Do not start work that has already lost its owner. Some transports ignore
  // abort, and `work` may perform synchronous side effects before observing it.
  if (parent?.aborted) throw parent.reason ?? new DOMException("Cancelled", "AbortError");
  const controller = new AbortController();
  let reject!: (reason: unknown) => void;
  const cancelled = new Promise<never>((_, fail) => { reject = fail; });
  const abort = (reason: unknown) => {
    controller.abort(reason);
    reject(reason);
  };
  const onAbort = () => abort(parent?.reason ?? new DOMException("Cancelled", "AbortError"));
  const timer = setTimeout(() => abort(new RequestTimeoutError(message)), timeoutMs);
  parent?.addEventListener("abort", onAbort, { once: true });
  if (parent?.aborted) onAbort();
  try {
    return await Promise.race([cancelled, work(controller.signal)]);
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener("abort", onAbort);
  }
}
