/** A view owns only its own work. Detaching does not abort a backend write;
 * a late receipt may still be committed to its original Run. */
export function createForeground(
  cancelNavigation: () => void,
  setBusy: (busy: boolean) => void,
  setError: (message: string) => void,
) {
  let generation = 0;
  let active = 0;
  const foregroundGeneration = { get current() { return generation; } };

  const run = async (work: () => Promise<boolean | void>, { acceptWhenDetached = false } = {}): Promise<boolean> => {
    const owner = generation;
    if (++active === 1) setBusy(true);
    setError("");
    try {
      const result = await work();
      return (acceptWhenDetached || owner === generation) && result !== false;
    } catch (error) {
      if (owner === generation) {
        setError(error instanceof Error ? error.message : typeof error === "string" ? error : JSON.stringify(error));
      }
      return false;
    } finally {
      if (owner === generation) {
        active--;
        if (!active) setBusy(false);
      }
    }
  };

  // Retire work before abort listeners can synchronously start new work.
  // Replacing a read alone uses navigation.cancel(), not retire().
  const retire = () => {
    generation++;
    if (active) {
      active = 0;
      setBusy(false);
    }
    cancelNavigation();
  };

  return { foregroundGeneration, run, retire };
}

export type ForegroundOwner = Readonly<{ runId: string; generation: number }>;

interface ForegroundView {
  foregroundGeneration: { readonly current: number };
  runNavigation: { readonly pendingId: string | null };
  snapshots: {
    getView(): { runId: string };
    isDeleted(runId: string): boolean;
  };
}

/** Dispatch and visible effects require a stable visit. A pending reload of
 * this very Run is not a claim on the incoming editor. The acknowledgement
 * itself still belongs to the original command. */
export function ownsForegroundRun(view: ForegroundView, { runId, generation }: ForegroundOwner) {
  return generation === view.foregroundGeneration.current && view.runNavigation.pendingId === null &&
    view.snapshots.getView().runId === runId && !view.snapshots.isDeleted(runId);
}
