import React, { useState } from "react";
import "../../src/styles.css";
import { createRoot } from "react-dom/client";
import { useDesktopUnreadBadge } from "../../src/hooks/useDesktopUnreadBadge";
import { useRunCompletionNotifications } from "../../src/hooks/useRunCompletionNotifications";
import { useRunIndicators } from "../../src/hooks/useRunIndicators";
import { RunSnapshotStore } from "../../src/services/runSnapshotStore";
import { workspaceKey } from "../../src/services/workspaceConversations";
import { emptySnapshot, type WireSnapshot } from "../../src/types";
import { invalidateBackendBaseUrl } from "../../src/services/apiBase";
import { validateRunSnapshot } from "../../src/services/snapshotDelta";
import { executionFixture } from "./execution";
import { completed, fixtureConfig, homeFixture, runFixture } from "./run-snapshot";

const store = new RunSnapshotStore(emptySnapshot);
function snapshot(fields: Partial<WireSnapshot> & ReturnType<typeof runFixture>) {
  const value = validateRunSnapshot({ ...homeFixture(), planType: "graph", approved: true, ...fields });
  if (!store.commit(value)) throw new Error(`Rejected ${value.runId} at ${value.eventCursor}`);
}

let sequence = 0;
function commit(id: string, running: boolean, repository = "") {
  ++sequence;
  const turn = running ? runFixture("run", sequence, { live: true, active: true, activity: ["executionRunning"] })
    : runFixture("run", sequence, { turnOutcome: completed(sequence, { sequence, source: { kind: "execution", executionId: id } }) });
  snapshot({
    ...turn, phase: running ? "running" : "completed",
    config: repository ? fixtureConfig({ repository }) : null,
    events: [{ sequence, timestamp: sequence, type: running ? "started" : "finished", execution_id: id }],
    executions: [executionFixture({ id, startedAt: sequence, completedAt: running ? null : sequence,
      status: running ? "running" : "completed" })],
  });
}
commit("first", true);

function Notifications() {
  const { runIndicators } = useRunIndicators(store);
  const [enabled, setEnabled] = useState(true);
  useDesktopUnreadBadge(store, runIndicators, ["run", "other", "archived"], ["archived"]);
  const [workspace, setWorkspace] = useState("");
  useRunCompletionNotifications({ store, activeWorkspaceKey: workspaceKey(workspace),
    completionNotifications: enabled, onOpenNotificationRun: () => {} });
  Object.assign((window as any).notificationsAudit, { setEnabled, setWorkspace });
  return <output data-working data-workspace={workspace}>{String(runIndicators.run?.working)}</output>;
}

const root = createRoot(document.getElementById("root")!);
(window as any).notificationsAudit = { commit, remove: () => store.remove("run"), unmount: () => root.unmount(),
  select: (id: string) => store.updateView(store.latest(id)!),
  snapshot,
  view: () => store.getView().runId,
  disconnect: invalidateBackendBaseUrl,
  suspend: () => store.suspend("run"),
  startLocal: () => store.indicators.beginLocalWork("local", "run"),
  finishLocal: () => { store.indicators.endLocalWork("local"); commit("second", false); },
  rejectLocal: () => store.indicators.endLocalWork("local"),
};
root.render(<Notifications />);
