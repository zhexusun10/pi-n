import { t } from "../i18n";
import { useEffect, useRef } from "react";
import { connectionApi } from "../services/backend/connection";
import { runQueries } from "../services/backend/runs";
import { notificationTails } from "../services/backend/transcripts";
import type { WireSnapshot } from "../types";
import type { RunSnapshotStore } from "../services/runSnapshotStore";
import { isTauriDesktop } from "../services/desktopPlatform";
import { runCompletionEvidence, sameCompletion, type RunCompletionEvidence } from "../services/runCompletion";
import { workspaceKey } from "../services/workspaceConversations";
import { useCompletionNotificationSound } from "../services/displayPreferences";
import {
  canSendBrowserNotification, resolveFinalAgentOutput, sendCompletionNotification,
} from "../services/completionNotifications";

interface NotificationOptions {
  store: RunSnapshotStore;
  activeWorkspaceKey: string;
  completionNotifications: boolean;
  onOpenNotificationRun: (runId: string) => void;
}

export function useRunCompletionNotifications({
  store, activeWorkspaceKey, completionNotifications, onOpenNotificationRun,
}: NotificationOptions) {
  const sound = useCompletionNotificationSound();
  const preferences = useRef({ sound, activeWorkspaceKey, completionNotifications, onOpenNotificationRun });
  preferences.current = { sound, activeWorkspaceKey, completionNotifications, onOpenNotificationRun };
  useEffect(() => {
    if (!completionNotifications) return;
    const pending = new Map<string, { notice: RunCompletionEvidence; controller: AbortController }>();
    const cancel = (id: string) => {
      const request = pending.get(id);
      pending.delete(id);
      request?.controller.abort();
    };
    // Read the current view again after loading the reply. Workspace selection
    // only decides foreground delivery when no conversation is open.
    const foregroundReason = (runId: string, repository?: string) => {
      const viewedRunId = store.getView().runId;
      if (viewedRunId) return viewedRunId !== runId ? "otherConversation" : undefined;
      const owner = workspaceKey(repository ?? "");
      return owner && owner !== preferences.current.activeWorkspaceKey ? "otherWorkspace" : undefined;
    };
    // Suspending the viewed Run may not change any indicators: its unread
    // flag can already be clear. Do not cancel on ordinary navigation.
    const unsubscribeView = store.subscribeView(() => {
      const id = store.getView().runId;
      if (pending.has(id) && store.status(id).suspended) cancel(id);
    });
    let previous = store.indicators.get();
    // Subscribe to durable completion markers, not renders or changes to the
    // sidebar's working light. A fast turn can start and finish in one batch.
    const unsubscribe = store.indicators.subscribe(() => {
      const indicators = store.indicators.get();
      const before = previous;
      previous = indicators;
      for (const [id, { notice }] of pending) {
        const indicator = indicators[id];
        // A durable snapshot revokes the notice itself when the result
        // changes. A background Planner can be live on the same delivery.
        if (indicator?.notice !== notice || store.status(id).suspended ||
            (indicator.working && !indicator.durableWorking && !before[id]?.working)) cancel(id);
      }
      if (!preferences.current.completionNotifications) return;
      for (const [runId, { completion, notice }] of Object.entries(indicators)) {
        if (!notice || notice.key !== completion || completion === before[runId]?.completion ||
            runId.startsWith("pending-") || store.isDeleted(runId) || store.status(runId).suspended) continue;
        if (!isTauriDesktop() && !canSendBrowserNotification(foregroundReason(runId))) continue;
        const controller = new AbortController();
        pending.set(runId, { notice, controller });
        // A queued completion must not fetch its tail or notify through a replacement sidecar.
        const signal = connectionApi.untilBackendChange(controller.signal);
        const current = () => !signal.aborted && pending.get(runId)?.controller === controller &&
          !store.isDeleted(runId) && !store.status(runId).suspended && preferences.current.completionNotifications;
        // Oversize entries can miss the LRU. A notification-only read must
        // never publish into the store or supply text from an older observation.
        const matches = (value: WireSnapshot) => value.runId === runId &&
          value.eventCursor >= store.status(runId).sequence && sameCompletion(runCompletionEvidence(value), notice);
        void (async () => {
          try {
            const cached = store.latest(runId);
            const fetched = cached ?? await runQueries.snapshotForRun(runId, signal).catch(() => null);
            const snapshot = store.latest(runId) ?? fetched;
            if (!current() || !snapshot || !matches(snapshot)) return;
            const reply = await resolveFinalAgentOutput(runId, snapshot, notificationTails, signal);
            const latest = store.latest(runId) ?? snapshot;
            if (!current() || !matches(latest)) return;
            const status = latest.turnOutcome?.status === "awaiting_approval" ? t("方案已生成，等待确认。") : t("对话已完成");
            await sendCompletionNotification({ reply, status, runId, sound: preferences.current.sound,
              foregroundReason: foregroundReason(runId, latest.config?.repository),
              onClick: id => { if (id) preferences.current.onOpenNotificationRun(id); } });
          } catch (error) {
            if (current()) console.warn("Failed to deliver completion notification:", runId, error);
          } finally {
            controller.abort(); // Detach the backend listener on hosts without AbortSignal.any.
            if (pending.get(runId)?.controller === controller) pending.delete(runId);
          }
        })();
      }
    });
    return () => {
      unsubscribe();
      unsubscribeView();
      for (const id of pending.keys()) cancel(id);
    };
  }, [store, completionNotifications]);
}
