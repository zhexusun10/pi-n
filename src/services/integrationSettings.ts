interface Integration<View, Patch> {
  read(signal: AbortSignal): Promise<View>;
  write(patch: Patch): Promise<View>;
  preview(view: View, patch: Patch): View;
  pollDelayMs?(view: View): number | null;
}

interface Snapshot<View> {
  view?: View;
  reading: boolean;
  saving: boolean;
  readError: string;
  actionError: string;
}

/** Each integration owns one write queue, including while Settings is closed.
 * Only reads and stats polling belong to the lifetime of visible panels. */
export function createIntegrationSettings<View extends object, Patch extends object>(source: Integration<View, Patch>) {
  const initial: Snapshot<View> = { reading: false, saving: false, readError: '', actionError: '' };
  let snapshot = initial;
  const listeners = new Set<() => void>();
  let watchers = 0;
  let reader: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let queued: Patch | undefined;

  function publish(update: Partial<Snapshot<View>>) {
    snapshot = { ...snapshot, ...update };
    for (const listener of listeners) listener();
  }

  function stopReading() {
    reader?.abort();
    reader = undefined;
    clearTimeout(timer);
  }

  function schedulePoll(view: View) {
    const delay = source.pollDelayMs?.(view);
    if (watchers && delay != null) timer = setTimeout(load, delay);
  }

  async function load() {
    if (!watchers || snapshot.saving) return;
    stopReading();
    const controller = new AbortController();
    reader = controller;
    publish({ reading: true });
    try {
      const view = await source.read(controller.signal);
      if (controller.signal.aborted) return;
      publish({ view, reading: false, readError: '' });
      schedulePoll(view);
    } catch (reason) {
      if (!controller.signal.aborted) publish({ reading: false, readError: String(reason) });
    } finally {
      if (reader === controller) reader = undefined;
    }
  }

  async function change(patch: Patch) {
    if (!snapshot.view) return;
    const { view, saving } = snapshot;
    stopReading();
    queued = { ...queued, ...patch };
    publish({ view: source.preview(view, patch), saving: true, reading: false, actionError: '', readError: '' });
    if (saving) return;

    let confirmed = view;
    while (queued) {
      const next = queued;
      queued = undefined;
      try { confirmed = await source.write(next); }
      catch (reason) { publish({ actionError: String(reason) }); }
    }
    // Intermediate receipts must not replace later optimistic edits. A failed
    // final write rolls back to the last confirmed view, not the opening one.
    publish({ view: confirmed, saving: false });
    schedulePoll(confirmed);
    if (!listeners.size) snapshot = initial;
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size && !snapshot.saving) snapshot = initial;
      };
    },
    watch() {
      if (++watchers === 1) void load();
      return () => {
        if (--watchers) return;
        stopReading();
        if (snapshot.reading) publish({ reading: false });
      };
    },
    reload() {
      if (snapshot.saving) return;
      publish({ actionError: '' });
      void load();
    },
    setActionError: (actionError: string) => publish({ actionError }),
    change,
  };
}

export type IntegrationSettings<View extends object, Patch extends object> =
  ReturnType<typeof createIntegrationSettings<View, Patch>>;
