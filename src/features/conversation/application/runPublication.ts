import { t } from "../../../i18n";
import { CompletedWithoutResultError, hasUnknownOutcome } from "../../../services/apiErrors";
import type { RunSnapshotStore } from "../../../services/runSnapshotStore";
import { decisionVersion } from "../../../services/snapshotOrdering";
import { snapshotBelongsToWorkspace } from "../../../services/workspaceConversations";
import type { Config, Snapshot } from "../../../types";
import type { ConversationIndex } from "../conversationIndex";
import { ownsForegroundRun, type ForegroundOwner } from "./foreground";

export interface RunContext {
  config: Config;
  index: ConversationIndex;
  snapshots: RunSnapshotStore;
}

export interface RunReceipt {
  status: "accepted";
  /** Whether this response advanced the store. A newer poll may have won. */
  published: boolean;
  missingProjection?: { runId?: string };
  /** Recheck after any await, even when this response initially owned the view. */
  current(): Snapshot | undefined;
}

/** Read back a named Run when the transport cannot supply the projection.
 * Creation has no known destination and must not refresh the source template. */
export function reconcileMissingReceipt(error: unknown, snapshots: Pick<RunSnapshotStore, "isDeleted" | "push">,
  runId?: string): RunReceipt | { status: "unknown" } | undefined {
  if (!(error instanceof CompletedWithoutResultError) && !hasUnknownOutcome(error)) return;
  if (runId && !snapshots.isDeleted(runId)) snapshots.push(runId);
  return error instanceof CompletedWithoutResultError
    ? { status: "accepted", published: false, missingProjection: { runId: error.confirmedRunId }, current: () => undefined }
    : { status: "unknown" };
}

interface ReceiptOptions {
  /** Only creation may switch Runs. Composer and metadata writes preserve
   * an attached graph preview. Metadata changes never reopen a sidebar card. */
  mode?: "run" | "create" | "composer" | "metadata";
  since?: number;
}

/** A valid acknowledgement settles its operation. Publication is ordered by
 * the store and UI effects belong to the visible generation of the target. */
export function createRunPublication(
  { snapshots, repository, recordRunToWorkspace }: {
    snapshots: Pick<RunSnapshotStore, "commit" | "getView" | "isDeleted" | "selectLatest">;
    repository: string;
    recordRunToWorkspace: (runId: string, repository: string) => void;
  },
  foregroundGeneration: { readonly current: number },
  hasPreview: () => boolean,
  runNavigation: { readonly pendingId: string | null },
) {
  const foreground = { snapshots, foregroundGeneration, runNavigation };
  const belongs = (snapshot: Snapshot) => snapshotBelongsToWorkspace(snapshot, repository);

  return function publishRunReceipt(snapshot: Snapshot, owner: ForegroundOwner, options: ReceiptOptions = {}): RunReceipt {
    const runId = snapshot?.runId;
    const create = options.mode === "create";
    if (!runId || (create ? runId === owner.runId : runId !== owner.runId)) {
      throw new Error(t("执行记录与请求不匹配"));
    }
    const target = { runId, generation: owner.generation };
    const select = ownsForegroundRun(foreground, owner) && belongs(snapshot);
    const holdDraft = (options.mode === "composer" || options.mode === "metadata") && hasPreview();
    const version = decisionVersion(snapshot);
    const fresh = (candidate: Snapshot) => belongs(candidate) && decisionVersion(candidate) >= version;
    const published = snapshots.commit(snapshot, {
      view: select ? "select" : "background", holdDraft, since: options.since,
    });
    // Creation can discover a newer background projection before its HTTP
    // response. Select that projection without replacing its poll cursor.
    const selected = select && (published || !!snapshots.selectLatest(runId, fresh, holdDraft));
    if ((published || create) && options.mode !== "metadata" && !snapshots.isDeleted(runId) && snapshot.config?.repository) {
      recordRunToWorkspace(runId, snapshot.config.repository);
    }
    return {
      status: "accepted", published,
      current() {
        if (!selected || !ownsForegroundRun(foreground, target)) return;
        const view = snapshots.getView();
        if (fresh(view)) return view;
      },
    };
  };
}

export type PublishRunReceipt = ReturnType<typeof createRunPublication>;
