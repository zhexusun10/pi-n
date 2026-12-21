import { AsyncLocalStorage } from 'node:async_hooks';

export type Bind = () => Promise<void>;

// An async callback can outlive session_start. A small token identifies
// which session the failed attempt may no longer submit to. A timer that
// retains that token does not retain the session, Agent or tool pipeline.
const attempts = new AsyncLocalStorage<{ rejected?: symbol }>();

export function createSessionStartup() {
  const owner = Symbol();
  const abandoned = new Error('Cancelled session startup');
  let disposed = false;

  async function attempt(start: Bind) {
    const scope: { rejected?: symbol } = {};
    try { await attempts.run(scope, start); }
    catch (error) { scope.rejected = owner; throw error; }
  }
  function allowed() {
    return !disposed && attempts.getStore()?.rejected !== owner;
  }
  function commit<T>(work: () => Promise<T>) {
    return allowed() ? work() : Promise.reject(abandoned);
  }
  async function submit<T>(work: () => Promise<T>, cancelled: () => T) {
    try {
      return await commit(work);
    } catch (error) {
      if (error !== abandoned) throw error;
      return cancelled();
    }
  }
  return {
    attempt,
    admission: { allowed, commit, submit },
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
