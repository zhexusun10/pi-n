import { t } from "../i18n";
import { useEffect, useRef } from "react";
import { connectionApi } from "../services/backend/connection";
import { runQueries } from "../services/backend/runs";
import { notificationTails } from "../services/backend/transcripts";
import type { RunSnapshotStore } from "../services/runSnapshotStore";
import { isTauriDesktop } from "../services/desktopPlatform";
import { runCompletionEvidence } from "../services/runCompletion";
import { workspaceKey } from "../services/workspaceConversations";
import { useCompletionNotificationSound } from "../services/displayPreferences";
import {
  formatNotificationBody, isWindowUnfocused, resolveFinalAgentOutput,
  sendCompletionNotification,
} from "../services/completionNotifications";

interface NotificationOptions {
  store: RunSnapshotStore;
  getRunLabel: (runId: string) => string | undefined;
  activeWorkspaceKey: string;
  completionNotifications: boolean;
  onOpenNotificationRun: (runId: string) => void;
}

export function useRunCompletionNotifications({
  store, getRunLabel, activeWorkspaceKey, completionNotifications, onOpenNotificationRun,
}: NotificationOptions) {
  const sound = useCompletionNotificationSound();
  const preferences = useRef({ sound, getRunLabel, activeWorkspaceKey, completionNotifications, onOpenNotificationRun });
  preferences.current = { sound, getRunLabel, activeWorkspaceKey, completionNotifications, onOpenNotificationRun };
  const pending = useRef(new Map<string, { completion: string; controller: AbortController }>());
  useEffect(() => {
    let previous = store.indicators.get();
    // Subscribe to durable completion markers, not renders or changes to the
    // sidebar's working light. A fast turn can start and finish in one batch.
    const unsubscribe = store.indicators.subscribe(() => {
      const indicators = store.indicators.get();
      const before = previous;
      previous = indicators;
      for (const [id, { completion, controller }] of pending.current) {
        const indicator = indicators[id];
        if (!indicator || indicator.completion !== completion || indicator.durableWorking ||
            (indicator.working && !before[id]?.working)) {
          controller.abort();
          pending.current.delete(id);
        }
      }
      if (!preferences.current.completionNotifications || (!isTauriDesktop() && !isWindowUnfocused())) return;
      for (const [runId, { completion }] of Object.entries(indicators)) {
        if (!completion || completion === before[runId]?.completion || runId.startsWith("pending-") || store.isDeleted(runId)) continue;
        const controller = new AbortController();
        pending.current.set(runId, { completion, controller });
        // A queued completion must not fetch its tail or notify through a replacement sidecar.
        const signal = connectionApi.untilBackendChange(controller.signal);
        const current = () => !signal.aborted && pending.current.get(runId)?.controller === controller &&
          !store.isDeleted(runId) && preferences.current.completionNotifications;
        void (async () => {
          try {
            const cached = store.latest(runId);
            const fetched = cached ?? await runQueries.snapshotForRun(runId, signal).catch(() => null);
            const snapshot = store.latest(runId) ?? fetched;
            if (!snapshot || !current() || runCompletionEvidence(snapshot)?.key !== completion) return;
            const finalOutput = await resolveFinalAgentOutput(runId, snapshot, notificationTails, signal);
            const latest = store.latest(runId) ?? snapshot;
            if (!current() || runCompletionEvidence(latest)?.key !== completion) return;
            const { activeWorkspaceKey, getRunLabel, sound } = preferences.current;
            const owner = workspaceKey(latest.config?.repository ?? "");
            const isOtherWorkspace = !!owner && owner !== activeWorkspaceKey;
            const fallback = latest.phase === "awaiting_approval" ? t("方案已生成，等待确认。") : t("对话已完成");
            const title = getRunLabel(runId) || latest.title || latest.originalGoal || "Pi^n";
            await sendCompletionNotification({ title: formatNotificationBody(title, 80) || "Pi^n", body: finalOutput || fallback,
              runId, sound, isOtherWorkspace, onClick: id => { if (id) preferences.current.onOpenNotificationRun(id); } });
          } catch (error) {
            if (current()) console.warn("Failed to deliver completion notification:", runId, error);
          } finally {
            controller.abort(); // Detach the backend listener on hosts without AbortSignal.any.
            if (pending.current.get(runId)?.controller === controller) pending.current.delete(runId);
          }
        })();
      }
    });
    return () => {
      unsubscribe();
      pending.current.forEach(({ controller }) => controller.abort());
      pending.current.clear();
    };
  }, [store]);
  useEffect(() => {
    if (!completionNotifications) {
      pending.current.forEach(({ controller }) => controller.abort());
      pending.current.clear();
    }
  }, [completionNotifications]);
}
