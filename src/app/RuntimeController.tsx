import { memo, useEffect, useMemo, useSyncExternalStore } from "react";
import type { ConversationIndex } from "../features/conversation/conversationIndex";
import { useDesktopUnreadBadge } from "../hooks/useDesktopUnreadBadge";
import { useRunCompletionNotifications } from "../hooks/useRunCompletionNotifications";
import { useRunIndicators } from "../hooks/useRunIndicators";
import { useSnapshotPolling } from "../hooks/useSnapshotPolling";
import { subscribeDesktopNotificationClicks } from "../services/completionNotifications";
import { useCompletionNotifications } from "../services/displayPreferences";
import type { RunSnapshotStore } from "../services/runSnapshotStore";
import { workspaceKey } from "../services/workspaceConversations";

interface Props {
  snapshots: RunSnapshotStore;
  index: ConversationIndex;
  repository: string;
  enabled: boolean;
  viewedRunId: string;
  viewedPhase: string;
  viewedHasActiveExecutions: boolean;
  livePlannerRunId: string;
  onOpenNotificationRun: (id: string) => void;
}

// Both polling lanes and completion tracking survive navigation, workbench
// loading and modal transitions. No background state is lifted into App.
export const RuntimeController = memo(function RuntimeController({
  snapshots, index, repository, enabled, viewedRunId, viewedPhase, viewedHasActiveExecutions,
  livePlannerRunId, onOpenNotificationRun,
}: Props) {
  const completionNotifications = useCompletionNotifications();
  const workspaceRuns = useSyncExternalStore(index.subscribe, () => index.getSnapshot().workspaceRuns);
  const archivedRuns = useSyncExternalStore(index.subscribe, () => index.getSnapshot().archivedRuns);
  const { runIndicators } = useRunIndicators(snapshots);
  useEffect(() => {
    if (enabled) return subscribeDesktopNotificationClicks(onOpenNotificationRun);
  }, [enabled, onOpenNotificationRun]);
  useRunCompletionNotifications({
    store: snapshots, getRunLabel: id => index.getSnapshot().runLabels[id], activeWorkspaceKey: workspaceKey(repository),
    completionNotifications, onOpenNotificationRun,
  });

  // Reordering cards should not restart snapshot polling.
  const allRunIdsKey = useMemo(
    () => [...new Set(Object.values(workspaceRuns).flat().filter(id => !!id && !id.startsWith("pending-")))].sort().join("\u0000"),
    [workspaceRuns],
  );
  const allRunIds = useMemo(() => allRunIdsKey ? allRunIdsKey.split("\u0000") : [], [allRunIdsKey]);
  const unreadBadge = useDesktopUnreadBadge(snapshots, runIndicators, allRunIds, archivedRuns);
  const workingKey = useMemo(() => Object.entries(runIndicators)
    .filter(([id, indicator]) => indicator.working && id && !id.startsWith("pending-") && !snapshots.isDeleted(id))
    .map(([id]) => id).sort().join("\u0000"), [runIndicators, snapshots]);
  const activeWorkingRunIds = useMemo(() => workingKey ? workingKey.split("\u0000") : [], [workingKey]);
  // A live Planner owns the draft topology until its terminal snapshot arrives.
  const heldRunId = livePlannerRunId.startsWith("pending-") ? "" : livePlannerRunId;
  useSnapshotPolling(snapshots, allRunIds, viewedRunId, viewedPhase, viewedHasActiveExecutions,
    heldRunId, enabled, activeWorkingRunIds, completionNotifications || unreadBadge);
  return null;
});
