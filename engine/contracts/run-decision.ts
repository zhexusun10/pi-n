// Capture values from the view that authorized a command. The server decides
// whether any later events replaced that decision while the request waited.
type History = { events: readonly { sequence: number }[] };
export type RunView = History & { runId: string; approvalSequence?: number | null };

export function snapshotEventSequence(view: History): number {
  return view.events.at(-1)?.sequence ?? 0;
}

export function graphDraft(view: RunView) {
  return { runId: view.runId, draftSequence: view.approvalSequence ?? snapshotEventSequence(view) };
}

export type GraphDraft = Readonly<ReturnType<typeof graphDraft>>;

export function recoveryTarget(view: RunView) {
  return { runId: view.runId, recoverySequence: snapshotEventSequence(view) };
}

export type RecoveryTarget = Readonly<ReturnType<typeof recoveryTarget>>;
