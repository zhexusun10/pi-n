import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type SetStateAction } from "react";

const apply = <T,>(previous: T, action: SetStateAction<T>): T =>
  typeof action === "function" ? (action as (value: T) => T)(previous) : action;

function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && Boolean(document.hidden);
}

export interface FrameSnapshot<T> {
  getSnapshot: () => T;
  subscribe: (listener: () => void) => () => void;
}

/** Batch presentation updates, never events. Immediate actions drain the queue in order.
 * The owner need not render on each frame. Keep the published snapshot separate
 * from the latest value so hidden updates stay invisible until the next flush. */
export function useFrameBatchedStore<T>(initial: T) {
  const [store] = useState(() => {
    let published = initial;
    const listeners = new Set<() => void>();
    return {
      getSnapshot: () => published,
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      publish(value: T) {
        if (Object.is(published, value)) return;
        published = value;
        listeners.forEach(listener => listener());
      },
    };
  });
  const latest = useRef(initial);
  const pending = useRef<SetStateAction<T>[]>([]);
  const dirtyWhileHidden = useRef(false);
  const frame = useRef<number | null>(null);
  const timeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelTimers = useCallback(() => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    if (timeout.current !== null) clearTimeout(timeout.current);
    frame.current = null;
    timeout.current = null;
  }, []);
  const drainPendingIntoLatest = useCallback(() => {
    const actions = pending.current;
    if (!actions.length) return false;
    pending.current = [];
    latest.current = actions.reduce(apply<T>, latest.current);
    return true;
  }, []);
  const flush = useCallback(() => {
    cancelTimers();
    const hadPending = drainPendingIntoLatest();
    if (hadPending || dirtyWhileHidden.current) {
      dirtyWhileHidden.current = false;
      store.publish(latest.current);
    }
  }, [cancelTimers, drainPendingIntoLatest, store]);
  const setState = useCallback((action: SetStateAction<T>) => {
    cancelTimers();
    drainPendingIntoLatest();
    latest.current = apply(latest.current, action);
    dirtyWhileHidden.current = false;
    store.publish(latest.current);
  }, [cancelTimers, drainPendingIntoLatest, store]);
  const queueState = useCallback((action: SetStateAction<T>, leading = false) => {
    if (isDocumentHidden()) {
      cancelTimers();
      drainPendingIntoLatest();
      latest.current = apply(latest.current, action);
      dirtyWhileHidden.current = true;
      return;
    }
    // A leading update is urgent only for a visible reader. Drain older
    // changes first, without publishing an intermediate frame.
    if (leading) return setState(action);
    pending.current.push(action);
    if (frame.current !== null || timeout.current !== null) return;
    frame.current = requestAnimationFrame(flush);
    // Bound latency if RAF is delayed while still visible.
    timeout.current = setTimeout(flush, 50);
  }, [cancelTimers, drainPendingIntoLatest, flush, setState]);
  useEffect(() => {
    if (typeof document === "undefined") {
      return () => { cancelTimers(); pending.current = []; dirtyWhileHidden.current = false; };
    }
    const onVisibilityChange = () => {
      if (isDocumentHidden()) {
        cancelTimers();
        if (drainPendingIntoLatest()) {
          dirtyWhileHidden.current = true;
        }
        return;
      }
      if (dirtyWhileHidden.current || pending.current.length > 0) {
        flush();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      cancelTimers();
      pending.current = [];
      dirtyWhileHidden.current = false;
    };
  }, [cancelTimers, drainPendingIntoLatest, flush]);
  return useMemo(() => ({
    subscribe: store.subscribe, getSnapshot: store.getSnapshot, setState, queueState, flush,
  }), [store, setState, queueState, flush]);
}

export function useFrameBatchedState<T>(initial: T) {
  const store = useFrameBatchedStore(initial);
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  return [state, store.setState, store.queueState, store.flush] as const;
}
