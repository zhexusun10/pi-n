// Capture values from the view that authorized a command. The server decides
// whether any later events replaced that decision while the request waited.
type History = { events: readonly { sequence: number }[] };
type Version = { runId: string; version: number };
export type RunView = History & { runId: string; approvalSequence?: number | null; capabilities?: Version };

// Hidden output events may put the server cursor ahead of the browser log.
export function currentDecision(view: Partial<History> & { runId?: string }, decision?: Version): decision is Version {
  return !!decision && decision.runId === view.runId && Number.isSafeInteger(decision.version)
    && decision.version >= (view.events?.at(-1)?.sequence ?? 0);
}

export function decisionVersion(view: History & Partial<RunView>) {
  return currentDecision(view, view.capabilities) ? view.capabilities.version : snapshotEventSequence(view);
}

export function snapshotEventSequence(view: History): number {
  return view.events.at(-1)?.sequence ?? 0;
}

export function graphDraft(view: RunView) {
  return { runId: view.runId, draftSequence: view.approvalSequence ?? decisionVersion(view) };
}

export type GraphDraft = Readonly<ReturnType<typeof graphDraft>>;

export function recoveryTarget(view: RunView) {
  return { runId: view.runId, recoverySequence: decisionVersion(view) };
}

export type RecoveryTarget = Readonly<ReturnType<typeof recoveryTarget>>;
