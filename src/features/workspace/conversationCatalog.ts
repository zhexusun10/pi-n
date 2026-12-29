import type { ConversationIndex } from "../conversation/conversationIndex";
import type { WorkspaceStore } from "./workspaceStore";
import type { RunSnapshotStore } from "../../services/runSnapshotStore";
import { settingsApi } from "../../services/backend/settings";
import { isRuntimeEventsConnected, subscribeRuntimeEventsStatus, subscribeSnapshotChanges } from "../../services/runtimeEvents";

// Snapshot polling already reconciles known Run revisions. Discover new
// owners on a push or across a connection gap without rebooting the UI.
export function followConversationCatalog(index: ConversationIndex, workspace: WorkspaceStore, snapshots: RunSnapshotStore) {
  let members = index.getSnapshot().workspaceRuns;
  let known = new Set(Object.values(members).flat());
  const stopIndex = index.subscribe(() => {
    const next = index.getSnapshot().workspaceRuns;
    if (members === next) return;
    members = next;
    known = new Set(Object.values(next).flat());
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reading = false, dirty = false;
  const lifetime = new AbortController();
  function schedule(delay = 120) {
    if (lifetime.signal.aborted || document.hidden) return;
    dirty = true;
    if (!reading && timer === undefined) timer = setTimeout(refresh, delay);
  }
  async function refresh() {
    timer = undefined;
    if (document.hidden || lifetime.signal.aborted) return;
    reading = true;
    dirty = false;
    const since = snapshots.capture();
    try {
      const summaries = await settingsApi.conversationCatalog(lifetime.signal);
      if (!lifetime.signal.aborted) workspace.includeOwners(index.discover(summaries, since));
    } catch {
      // Never treat a failed read as an empty history.
      if (!dirty && !lifetime.signal.aborted) timer = setTimeout(refresh, 5000);
    } finally {
      reading = false;
      if (dirty) schedule();
    }
  }
  const stopPush = subscribeSnapshotChanges(({ runId }) => {
    if (runId && !known.has(runId) && !snapshots.isDeleted(runId)) schedule();
  });
  const stopStatus = subscribeRuntimeEventsStatus(({ connected }) => { if (connected) schedule(); });
  const visible = () => schedule();
  document.addEventListener("visibilitychange", visible);
  if (isRuntimeEventsConnected()) schedule();
  return () => {
    lifetime.abort();
    clearTimeout(timer);
    stopStatus();
    stopPush();
    stopIndex();
    document.removeEventListener("visibilitychange", visible);
  };
}
