import { AsyncLocalStorage } from 'node:async_hooks';

export type Bind = () => Promise<void>;

// An async callback can outlive session_start. A small token identifies
// which session the failed attempt may no longer submit to. A timer that
// retains that token does not retain the session, Agent or tool pipeline.
type Attempt = { rejected: boolean; pending?: Set<() => void> };
const attempts = new AsyncLocalStorage<ReadonlyMap<symbol, Attempt> | undefined>();

export function createSessionStartup() {
  const owner = Symbol();
  const abandoned = new Error('Cancelled session startup');
  let disposed = false;

  async function attempt(start: Bind) {
    // A nested session can bind before its parent finishes. It replaces
    // only its own permission and inherits the other sessions' lifetimes.
    const pending = new Set<() => void>();
    const scope: Attempt = { rejected: false, pending };
    const bindings = new Map(attempts.getStore()).set(owner, scope);
    try { await attempts.run(bindings, start); }
    catch (error) {
      scope.rejected = true;
      for (const release of pending) release();
      throw error;
    } finally {
      // A timer can keep the permission token, never the callbacks.
      delete scope.pending;
    }
  }
  function allowed() {
    return !disposed && !attempts.getStore()?.get(owner)?.rejected;
  }
  function commit<T>(work: () => Promise<T>) {
    return allowed() ? work() : Promise.reject(abandoned);
  }
  // Check again when an input reaches the head of the queue. A pending
  // startup can lose its place without waiting for an extension to return.
  function claim(release?: () => void) {
    if (!allowed()) throw abandoned;
    const scope = attempts.getStore()?.get(owner);
    if (!release || !scope?.pending) return;
    scope.pending.add(release);
    return () => scope.pending?.delete(release);
  }
  async function submit<T>(work: () => Promise<T>, cancelled: () => T) {
    try {
      return await commit(work);
    } catch (error) {
      if (error !== abandoned) throw error;
      return cancelled();
    }
  }
  // Deferred input may be invoked from a different turn. Carry just its
  // permissions, without capturing the caller's jobs or model request.
  function capture(): typeof submit {
    const bindings = attempts.getStore();
    return (work, cancelled) => attempts.run(bindings, () => submit(work, cancelled));
  }
  return {
    attempt,
    admission: { allowed, commit, submit, capture, claim },
    dispose() { disposed = true; },
  };
}

export type InputAdmission = ReturnType<typeof createSessionStartup>['admission'];

// Pi can bind a session again before an earlier session_start finishes.
// Each resource has its own lifetime (session settings or one RPC pipeline).
// A successful bind owns it until shutdown. Only the last failed attempt
// rolls back, and asynchronous cleanup must recheck before releasing hooks.
export function sharedStartup(rollback: (unclaimed: () => boolean) => void | Promise<void>) {
  let pending = 0;
  let ready = false;
  const unclaimed = () => !ready && pending === 0;
  return async (bind: Bind) => {
    if (ready) return bind();
    pending++;
    try {
      await bind();
      ready = true;
    } finally {
      pending--;
      if (unclaimed()) await rollback(unclaimed);
    }
  };
}
