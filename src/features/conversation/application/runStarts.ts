import type { PlanMode } from "../../../types";

// Stop follows one submitted opening. A Direct receipt names its initial
// dispatch slot, a Planner receipt must also name its attempt.
export function createRunStarts() {
  const attached: { current: AbortController | null } = { current: null };
  // Leaving a view releases its stream, not the operation or its receipt.
  let observer: AbortController | null = null;
  // Before admission even a known Run can still show the previous Planner.
  // Keep each submission addressable through promotion and navigation.
  type Admission = { runId: string; planningId?: string };
  type Start = { ready: Promise<Admission | undefined>; stopping?: Promise<void>; mode: PlanMode };
  const pendingStarts = new Map<string, Start>();
  // A second creation in this view would replace a still-owned preview.
  // Detached requests keep their own Stop targets and receipts.
  let foreground: Start | undefined;
  let lastStart = 0;
  // Home can reserve a stable rendering key without registering a request or Stop target.
  const nextProvisionalId = () => {
    lastStart = Math.max(Date.now(), lastStart + 1);
    return `pending-${lastStart}`;
  };
  const beginRun = (mode: PlanMode, revisionId?: string, previewId?: string) => {
    if (foreground) return { blockedBy: foreground.mode };
    const key = revisionId || previewId || nextProvisionalId();
    const starts = pendingStarts;
    let resolve!: (owner?: Admission) => void;
    const ready = new Promise<Admission | undefined>(done => { resolve = done; });
    const start: Start = { ready, mode };
    foreground = start;
    starts.set(key, start);
    let admittedId: string | undefined;
    let controller: AbortController | undefined;
    let observation: AbortController | undefined;
    return {
      blockedBy: undefined,
      get detached() { return observation?.signal; },
      provisionalId: revisionId ? undefined : key,
      stopping: () => start.stopping,
      // Completion can arrive in the same packet as admission. Do not
      // hand the live stream to log recovery in the middle of a Stop.
      settleStop() {
        resolve(); // a completed stream cannot later acquire a missing attempt
        return start.stopping;
      },
      attach() {
        controller = new AbortController();
        observation = new AbortController();
        attached.current = controller;
        observer = observation;
        return controller.signal;
      },
      confirm(runId: string, planningId?: string) {
        if (!admittedId && !revisionId) starts.set(runId, start);
        admittedId = runId;
        if (mode === "serial" || planningId) resolve({ runId, planningId });
      },
      finish() {
        if (foreground === start) foreground = undefined;
        if (attached.current === controller) attached.current = null;
        if (observer === observation) observer = null;
        resolve();
        if (starts.get(key) === start) starts.delete(key);
        if (admittedId && starts.get(admittedId) === start) starts.delete(admittedId);
      },
    };
  };

  return {
    nextProvisionalId, beginRun, pendingStarts, attached,
    hasAttachedRequest: () => attached.current !== null,
    detach() {
      foreground = undefined;
      attached.current = null;
      observer?.abort();
      observer = null;
    },
  };
}

export type RunStarts = ReturnType<typeof createRunStarts>;
