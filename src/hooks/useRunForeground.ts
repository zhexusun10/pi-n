import { useLayoutEffect, useState } from "react";
import { createForeground } from "../features/conversation/application/foreground";
import { createRunNavigation } from "../services/runNavigation";
import type { RunQueries } from "../services/runQueries";
import type { RunSnapshotStore } from "../services/runSnapshotStore";

export function useRunForeground(snapshots: RunSnapshotStore, read: RunQueries["navigationSnapshot"]) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [loadingRunId, setLoadingRunId] = useState<string | null>(null);
  const [runNavigation] = useState(() => createRunNavigation(snapshots, read, setLoadingRunId));
  const [foreground] = useState(() => createForeground(runNavigation.cancel, setBusy, setError));
  useLayoutEffect(() => foreground.retire, [foreground]);

  return { ...foreground, busy, error, setError, loadingRunId, runNavigation };
}

export type RunForeground = ReturnType<typeof useRunForeground>;
