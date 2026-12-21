import { AsyncLocalStorage } from 'node:async_hooks';

// An async callback can outlive session_start. A small token identifies
// which session the failed attempt may no longer submit to. A timer that
// retains that token does not retain the session, Agent or tool pipeline.
type Attempt = { rejected: boolean };
const attempts = new AsyncLocalStorage<ReadonlyMap<symbol, Attempt> | undefined>();

export function createSessionStartup() {
  const owner = Symbol();
  const abandoned = new Error('Cancelled session startup');
  // The session, not a captured token, holds preflight release callbacks.
  // Disposal must also release inputs submitted outside any startup.
  const claims = new Map<() => void, Attempt | undefined>();
  let disposed = false;

  function check() {
    if (!allowed()) throw new Error('Cannot start a closed session');
  }
  async function attempt(start: () => Promise<void>) {
    check();
    // A nested session can bind before its parent finishes. It replaces
    // only its own permission and inherits the other sessions' lifetimes.
    const scope: Attempt = { rejected: false };
    const bindings = new Map(attempts.getStore()).set(owner, scope);
    return attempts.run(bindings, async () => {
      try {
        await start();
        check();
      } catch (error) {
        scope.rejected = true;
        for (const [release, claimant] of claims) if (claimant === scope) release();
        throw error;
      }
    });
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
    if (!release) return;
    claims.set(release, attempts.getStore()?.get(owner));
    return () => claims.delete(release);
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
    attempt, check,
    admission: { allowed, commit, submit, capture, claim },
    dispose() {
      disposed = true;
      for (const release of claims.keys()) release();
      claims.clear();
    },
  };
}

export type InputAdmission = ReturnType<typeof createSessionStartup>['admission'];

// Join only when Pi is about to start extensions. Reload can fail (or skip
// startup entirely) before this point. Each resource belongs to the first
// successful attempt; the last failure rolls back if nobody adopted it.
export function sharedStartup(rollback: (unclaimed: () => boolean) => void | Promise<void>) {
  let pending = 0;
  let ready = false;
  const unclaimed = () => !ready && pending === 0;
  function finish(success: boolean) {
    ready ||= success;
    pending--;
    if (unclaimed()) return rollback(unclaimed);
  }
  return () => {
    if (ready) return;
    pending++;
    return finish;
  };
}
