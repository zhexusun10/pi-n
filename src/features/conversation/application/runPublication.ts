import { t } from "../../../i18n";
import { CompletedWithoutResultError, hasUnknownOutcome } from "../../../services/apiErrors";
import type { ConversationPort } from "../../../services/conversationCommands";
import type { RunSnapshotStore } from "../../../services/runSnapshotStore";
import { projectionReadStart } from "../../../services/observationOrder";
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

/** A confirmed write may lose its projection. Read only the original Run
 * on the same connection; the caller still verifies the edit or queue.
 * Never substitute a snapshot for an unconfirmed write. */
export async function readConfirmedRun(error: unknown, conversation: Pick<ConversationPort, "snapshotForRun">,
  runId: string, connection: AbortSignal) {
  if (!(error instanceof CompletedWithoutResultError) || connection.aborted) throw error;
  const snapshot = await conversation.snapshotForRun(runId, connection).catch(() => undefined);
  if (connection.aborted || snapshot?.runId !== runId) throw error;
  return snapshot;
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
    snapshots: Pick<RunSnapshotStore, "capture" | "commit" | "getView" | "isDeleted" | "selectLatest"> &
      { readonly connection?: AbortSignal };
    repository: string;
    recordRunToWorkspace: (runId: string, repository: string) => void;
  },
  foregroundGeneration: { readonly current: number },
  hasPreview: () => boolean,
  runNavigation: { readonly pendingId: string | null },
) {
  // A render-bound publisher also fences callers which have no separate
  // dispatch timestamp (e.g. queued settings saves). Never date a response
  // when it arrives: an equal-cursor poll may already have won.
  const captured = snapshots.capture();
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
    // A recovered creation has a separately validated read of the new Run.
    // A plain write response still belongs to the original dispatch.
    const readStart = create ? projectionReadStart(snapshot) : undefined;
    const since = readStart ?? options.since ?? captured;
    const connection = snapshots.connection;
    const published = snapshots.commit(snapshot, {
      view: select ? "select" : "background", holdDraft, since,
    });
    const selected = select && (published || (ownsForegroundRun(foreground, owner) &&
      !!snapshots.selectLatest(snapshot, belongs, since, true)));
    if ((published || (create && selected)) && options.mode !== "metadata" && !snapshots.isDeleted(runId) && snapshot.config?.repository) {
      recordRunToWorkspace(runId, snapshot.config.repository);
    }
    // If even the receipt read was superseded, retain the confirmed ID
    // for a named refresh, never the stale projection or a second write.
    if (readStart !== undefined && !published && !selected && !snapshots.isDeleted(runId) && belongs(snapshot)) {
      return { status: "accepted", published: false, missingProjection: { runId }, current: () => undefined };
    }
    return {
      status: "accepted", published,
      current() {
        if (!selected || connection?.aborted || !ownsForegroundRun(foreground, target)) return;
        const view = snapshots.getView();
        // Only callers explicitly preserving a preview may consult that
        // display-only view. It carries no decision for a follow-up command.
        if ((view.eventCursor !== undefined || holdDraft) && belongs(view)) return view;
      },
    };
  };
}

export type PublishRunReceipt = ReturnType<typeof createRunPublication>;
