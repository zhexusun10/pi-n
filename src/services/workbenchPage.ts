import { canonicalUuid, createUuid } from "../lib/uuid";
import { connectionApi } from "./backend/connection";

// The browser releases an exclusive Web Lock when the document dies. A
// surviving page must actually *acquire* it, not infer death from a missing
// heartbeat, closed event stream, elapsed time or an inventory snapshot.
// Store only release capabilities, never a binding, repository or draft.
const prefix = "pi-n:workbench:";

export function watchWorkbenchPage(lifetime: AbortSignal, events: {
  onOrphans(ids: string[]): void;
  onLeave(): void;
}) {
  const key = prefix + createUuid();
  let leases: readonly string[] = [];
  let release: (() => void) | undefined;
  let cached = false;
  let scanned = false;

  const recover = () => {
    if (cached || lifetime.aborted || !navigator.locks || !connectionApi.epoch) return;
    scanned = true;
    try {
      for (const other of Object.keys(localStorage)) {
        if (other === key || !other.startsWith(prefix) || !canonicalUuid(other.slice(prefix.length))) continue;
        void navigator.locks.request(other, { ifAvailable: true }, lock => {
          if (!lock || cached || lifetime.aborted) return;
          const marker = localStorage.getItem(other);
          if (!marker) return;
          const [epoch, ...ids] = marker.split(",");
          if (!canonicalUuid(epoch) || !ids.length || !ids.every(canonicalUuid)) return;
          // Claim once before dispatch. Never replay a lost write or send
          // an earlier backend's release capabilities to a new instance.
          localStorage.removeItem(other);
          if (epoch === connectionApi.epoch) events.onOrphans(ids);
        }).catch(() => {});
      }
    } catch { /* Storage denied: leave the backend alone. */ }
  };

  const publish = () => {
    if (!release || cached || lifetime.aborted) return;
    try {
      const epoch = connectionApi.epoch;
      if (epoch && leases.length) localStorage.setItem(key, [epoch, ...leases].join(","));
      else localStorage.removeItem(key);
    } catch { /* Optional crash recovery must never block a send. */ }
  };

  const acquire = () => {
    if (release || !navigator.locks || lifetime.aborted) return;
    void navigator.locks.request(key, async () => {
      if (cached || lifetime.aborted) return;
      await new Promise<void>(done => { release = done; publish(); });
    }).catch(() => {});
  };

  const suspend = (persisted = false) => {
    cached = true;
    // On connection loss leave the marker for a same-epoch reconnect.
    // A cached document still owns its Homes: erase before yielding.
    if (!lifetime.aborted) {
      try { localStorage.removeItem(key); }
      catch {
        // If the cached page cannot retract its marker, it must not
        // relinquish the only evidence that the owner is still alive.
        if (persisted) return;
      }
    }
    release?.();
    release = undefined;
  };
  const hide = (event: PageTransitionEvent) => {
    suspend(event.persisted);
    if (!event.persisted) events.onLeave();
  };
  const show = (event: PageTransitionEvent) => {
    if (event.persisted) { cached = false; acquire(); publish(); }
    recover();
  };
  const update = (ids: readonly string[]) => {
    leases = ids;
    publish();
    if (!scanned) recover();
  };
  acquire();
  window.addEventListener("pagehide", hide);
  window.addEventListener("pageshow", show);
  window.addEventListener("focus", recover);
  const retire = () => suspend();
  lifetime.addEventListener("abort", retire, { once: true });
  const dispose = () => {
    suspend();
    lifetime.removeEventListener("abort", retire);
    window.removeEventListener("pagehide", hide);
    window.removeEventListener("pageshow", show);
    window.removeEventListener("focus", recover);
  };
  return { update, dispose };
}
