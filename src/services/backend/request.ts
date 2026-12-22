import { t } from "../../i18n";
import type { Bootstrap, Snapshot } from "../../types";
import type { ApiCommand } from "../apiContract.generated";
import { requestPolicy } from "../apiClient";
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
  const snapshot = await sendMetadata<Snapshot>("snapshot", runId ? { runId } : {}, { signal, validate: validateSnapshot });
  if (runId && snapshot.runId !== runId) throw new Error(t("执行记录与请求不匹配"));
  return snapshot;
}

async function refreshReplayedResult<T>(result: T, signal?: AbortSignal): Promise<T> {
  if (!result || typeof result !== "object") return result;
  const wrapped = "snapshot" in result;
  const state = (wrapped ? (result as { snapshot: unknown }).snapshot : result) as Snapshot | null;
  if (!state || typeof state.runId !== "string" || !("graph" in state)) return result;
  const refresh = () => readSnapshot(state.runId, signal);
  if ("conversations" in result && wrapped) {
    const bootstrap = await request<Bootstrap>("bootstrap", {}, signal);
    return (state.runId ? { ...bootstrap, snapshot: await refresh() } : bootstrap) as T;
  }
  const fresh = await refresh();
  return (wrapped ? { ...result, snapshot: fresh } : fresh) as T;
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
      revalidateReplay: refreshReplayedResult,
      recoverProjection: async (outcome, deadline) => {
        const { runId, projection } = outcome;
        if (runId !== null && (typeof runId !== "string" || !runId)) throw new Error("Invalid operation Run");
        if (typeof body.runId === "string" && body.runId && runId !== body.runId && command !== "branch_conversation") {
          throw new Error(t("执行记录与请求不匹配"));
        }
        if (projection === "bootstrap" && command === "save_config") {
          const bootstrap = await request<Bootstrap>("bootstrap", {}, deadline);
          return (runId ? { ...bootstrap, snapshot: await readSnapshot(runId, deadline) } : bootstrap) as T;
        }
        if (projection !== "snapshot" || !runId || !mutatesSnapshot) throw new Error("Invalid operation projection");
        return await readSnapshot(runId, deadline) as T;
      },
    });
  } finally {
    settle?.();
  }
}
