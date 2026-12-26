import { t } from "../../i18n";
import { emptySnapshot, type Bootstrap, type Snapshot } from "../../types";
import type { ApiCommand, OperationOutcome } from "../apiContract.generated";
import { requestPolicy } from "../apiClient";
import { CompletedWithoutResultError } from "../apiErrors";
import { validateSnapshot } from "../snapshotDelta";
import { sendMetadata } from "./metadata";

// The history adapter owns its pending reads. Writers only advance a fence:
// a read started before or during a mutation cannot satisfy a later request.
let historyRevision = 0;
export function currentHistoryRevision() { return historyRevision; }

// Streams settle before notifying a terminal observer. The caller also
// closes the fence in finally on abort, transport loss or callback failure.
export function beginSnapshotWrite() {
  historyRevision++;
  let open = true;
  return () => {
    if (!open) return;
    open = false;
    historyRevision++;
  };
}

function normalizeSnapshotResult<T>(result: T): T {
  if (!result || typeof result !== "object") return result;
  if ("snapshot" in result) {
    const envelope = result as T & { snapshot: Snapshot | null };
    if (!envelope.snapshot) return result;
    const snapshot = validateSnapshot(envelope.snapshot);
    return snapshot === envelope.snapshot ? result : { ...result, snapshot };
  }
  if ("runId" in result && "graph" in result && "nodes" in result) {
    return validateSnapshot(result) as T;
  }
  return result;
}

async function readSnapshot(runId: string, signal?: AbortSignal) {
  const snapshot = await sendMetadata<Snapshot>("snapshot", { runId }, { signal, validate: validateSnapshot });
  if (snapshot.runId !== runId) throw new Error(t("执行记录与请求不匹配"));
  return snapshot;
}

type Projection = Pick<OperationOutcome, "runId" | "projection">;

// Both a cached response and a compact receipt identify the original write.
// Refresh by command and named Run, never by whichever Run is selected now.
function receiptReads<T>(command: ApiCommand, requestedRun: unknown) {
  async function refresh({ runId, projection }: Projection, signal?: AbortSignal, home?: Snapshot | null) {
    if (runId !== null && (typeof runId !== "string" || !runId.trim())) throw new Error("Invalid operation Run");
    if (typeof requestedRun === "string" && requestedRun &&
        (command === "branch_conversation" ? runId === requestedRun : runId !== requestedRun)) {
      throw new Error(t("执行记录与请求不匹配"));
    }
    if (command === "save_config") {
      // A Settings save omits the conversations catalog. Refresh the global
      // defaults even for a full receipt and keep Home detached from other Runs.
      if (projection !== "bootstrap") throw new Error("Invalid settings projection");
      const bootstrap = await request<Bootstrap>("bootstrap", {}, signal);
      if (!bootstrap?.config || typeof bootstrap.dataPath !== "string" || !("snapshot" in bootstrap)) {
        throw new Error("Invalid settings result");
      }
      if (runId) return { ...bootstrap, snapshot: await readSnapshot(runId, signal) };
      const detached = home === undefined ? bootstrap.snapshot : home;
      return { ...bootstrap, snapshot: detached?.runId ? emptySnapshot : detached };
    }
    if (projection !== "snapshot" || !runId || command === "reset_workspace") throw new Error("Invalid operation projection");
    if (command !== "save_graph" || requestedRun) return readSnapshot(runId, signal);
    // A new graph has no request Run. A validated compact or full receipt
    // identifies it even if the following read fails. Preserve only that ID.
    try { return await readSnapshot(runId, signal); }
    catch (error) {
      signal?.throwIfAborted();
      throw new CompletedWithoutResultError(error, runId);
    }
  }

  return {
    recoverProjection: async (outcome: OperationOutcome, signal?: AbortSignal) => await refresh(outcome, signal) as T,
    async revalidateReplay(result: T, signal?: AbortSignal): Promise<T> {
      // Reset returns its own empty view. A default snapshot read could instead
      // resurrect an unrelated conversation that started after the reset.
      if (command === "reset_workspace") {
        if (validateSnapshot(result).runId) throw new Error(t("执行记录与请求不匹配"));
        return result;
      }
      const wrapped = !!result && typeof result === "object" && "snapshot" in result;
      const state = (wrapped ? result.snapshot : result) as Snapshot | null;
      if (command === "save_config") {
        if (!wrapped || (state !== null && typeof state?.runId !== "string")) throw new Error("Invalid settings result");
        return await refresh({ projection: "bootstrap", runId: state?.runId || null }, signal, state) as T;
      }
      if (!state || typeof state !== "object" || !("graph" in state) || !("nodes" in state)) return result;
      const snapshot = await refresh({ projection: "snapshot", runId: state.runId }, signal);
      return (wrapped ? { ...result, snapshot } : snapshot) as T;
    },
  };
}

export async function request<T>(command: ApiCommand, body: Record<string, unknown> = {}, signal?: AbortSignal, timeoutMs?: number | null): Promise<T> {
  const { mutatesSnapshot } = requestPolicy(command, body);
  const settle = mutatesSnapshot ? beginSnapshotWrite() : undefined;
  try {
    return await sendMetadata<T>(command, body, {
      signal, timeoutMs,
      timeoutMessage: command === "save_config" || command === "composer_models"
        ? t("保存设置请求超时，请刷新确认是否已生效后再重试。") : undefined,
      operationKey: typeof body.requestId === "string" ? JSON.stringify([command, body.operation, body.action,
        body.runId, body.node, body.executionId, body.planningId, body.queuedMessageId, body.requestId]) : undefined,
      validate: result => normalizeSnapshotResult(result as T),
      ...(mutatesSnapshot && receiptReads<T>(command, body.runId)),
    });
  } finally {
    settle?.();
  }
}
