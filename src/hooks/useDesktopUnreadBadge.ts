import { useEffect, useMemo, useReducer } from "react";
import { isWindowUnfocused } from "../services/completionNotifications";
import { isMacosTauriDesktop, isWindowsTauriDesktop } from "../services/desktopPlatform";
import { setDesktopUnreadBadge } from "../services/desktopUnreadBadge";
import type { RunIndicator } from "../services/runIndicators";
import type { RunSnapshotStore } from "../services/runSnapshotStore";

export function useDesktopUnreadBadge(store: RunSnapshotStore, indicators: Record<string, RunIndicator>,
  runIds: readonly string[], archivedRuns: readonly string[]) {
  const windows = isWindowsTauriDesktop();
  const supported = windows || isMacosTauriDesktop();
  const [taskbarRevision, refreshTaskbar] = useReducer(n => n + 1, 0);
  useEffect(() => {
    if (!supported) return;
    const sync = () => store.setWindowFocused(!isWindowUnfocused());
    const blur = () => store.setWindowFocused(false);
    const visibility = () => {
      sync();
      // Restoring from the Windows tray recreates the taskbar button.
      if (windows && !document.hidden) refreshTaskbar();
    };
    sync();
    window.addEventListener("focus", sync);
    window.addEventListener("blur", blur);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      window.removeEventListener("focus", sync);
      window.removeEventListener("blur", blur);
      document.removeEventListener("visibilitychange", visibility);
      setDesktopUnreadBadge(0);
    };
  }, [store, supported, windows]);

  const archived = useMemo(() => new Set(archivedRuns), [archivedRuns]);
  const count = supported ? runIds.reduce((sum, id) =>
    sum + Number(!!indicators[id]?.unread && !archived.has(id)), 0) : 0;
  useEffect(() => {
    if (supported) setDesktopUnreadBadge(count);
  }, [supported, count, taskbarRevision]);
  return supported;
}
