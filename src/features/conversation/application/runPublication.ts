import { t } from "../../../i18n";
import type { RunSnapshotStore } from "../../../services/runSnapshotStore";
import { snapshotBelongsToWorkspace } from "../../../services/workspaceConversations";
import type { Config, Snapshot } from "../../../types";
import type { ConversationIndex } from "../conversationIndex";

export interface RunContext {
  config: Config;
  index: ConversationIndex;
  snapshots: RunSnapshotStore;
}

/** Publishing a durable receipt and selecting a view are different decisions.
 * An older receipt can confirm acceptance even if a poll already won publication. */
export function createRunPublication(
  { snapshots, repository, recordRunToWorkspace }: {
    snapshots: Pick<RunSnapshotStore, "commit" | "isDeleted">;
    repository: string;
    recordRunToWorkspace: (runId: string, repository: string) => void;
  },
  foregroundGeneration: { readonly current: number },
  hasPreview: () => boolean,
) {
  const setComposerSnapshot = (snapshot: Snapshot) => snapshots.commit(snapshot, { holdDraft: hasPreview() });
  const commitOperationSnapshot = (snapshot: Snapshot, generation: number, composerMutation = false) => {
    const ownsView = generation === foregroundGeneration.current && !snapshots.isDeleted(snapshot.runId) &&
      snapshotBelongsToWorkspace(snapshot, repository);
    const published = snapshots.commit(snapshot, { view: ownsView ? "select" : "background", holdDraft: composerMutation && hasPreview() });
    if (published && snapshot.runId && snapshot.config?.repository) recordRunToWorkspace(snapshot.runId, snapshot.config.repository);
    return { ownsView, published };
  };
  const applyForegroundSnapshot = (snapshot: Snapshot, generation: number, composerMutation = false) => {
    const { ownsView, published } = commitOperationSnapshot(snapshot, generation, composerMutation);
    return ownsView && published;
  };

  const acceptConversationSnapshot = (snapshot: Snapshot, runId: string, generation: number) => {
    if (snapshot.runId !== runId) throw new Error(t("执行记录与请求不匹配"));
    return commitOperationSnapshot(snapshot, generation).ownsView;
  };

  return { setComposerSnapshot, applyForegroundSnapshot, acceptConversationSnapshot };
}
