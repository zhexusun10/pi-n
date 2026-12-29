import { t } from "../../i18n";
import { throwIfAborted } from "../requestTimeout";
import { canonicalUuid } from "../../lib/uuid";
import type { WireSnapshot } from "../../types";
import type { OperationOutcome } from "../apiContract.generated";
import type { ApiContract, ApiRequest, ApiResult, JsonCommand } from "../apiTypes";
import { requestContract } from "../apiClient";
import { recordProjectionRead } from "../observationOrder";
import { CompletedWithoutResultError } from "../apiErrors";
import { checkSnapshotOrder, isHomeSnapshot, validateRunSnapshot, validateSnapshot, validWireConfig, wireId, wireSequence } from "../snapshotDelta";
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

function checkOwner(view: ApiContract["view"], requested: unknown, runId: string | null) {
  if (runId !== null && !wireId(runId)) throw new Error("Invalid operation Run");
  if (requested === undefined && (view === "Draft" || view === "Created")) {
    if (runId) return;
  } else if (view === "Settings" && requested === undefined) {
    if (runId === null) return;
  } else if (wireId(requested) && runId && (view === "Fork" ? runId !== requested : runId === requested)) {
    return;
  }
  throw new Error(t("执行记录与请求不匹配"));
}

function readSnapshot(runId: string, signal?: AbortSignal, original?: WireSnapshot | null) {
  return sendMetadata("snapshot", { runId }, { signal, validate(value, readStart) {
    const next = validateRunSnapshot(value, runId);
    if (original) checkSnapshotOrder(original, next);
    recordProjectionRead(next, readStart);
    return next;
  } });
}

// Decode by the requested shape, not by guessing from keys in a successful
// reply. In particular {} or {snapshot:null} cannot stand for a Run write.
// The read-only snapshot/poll variants are decoded by createRunQueries.
function projectionPolicy(contract: ApiContract, body: Record<string, unknown>) {
  const { view } = contract;
  const direct = view === "Run" || view === "Draft" || view === "Created" || view === "Fork";
  const requested = body.runId;
  const opening = contract.input === "DirectRequest";
  function checkOpening(snapshot: WireSnapshot) {
    if (opening && snapshot.planType !== "serial") throw new Error("Unexpected Direct receipt");
    if (contract.input === "PlanOpening" && snapshot.planType !== "graph") throw new Error("Unexpected Compile receipt");
    return snapshot;
  }
  const queue = view === "Queue" || view === "StoppedQueue";
  const settings = view === "Settings";
  let original: WireSnapshot | null | undefined;

  function validate(result: unknown, readStart?: number) {
    if (contract.result === "WorkbenchSessionRef") {
      if (!result || typeof result !== "object" ||
          !("workbenchSessionId" in result) || typeof result.workbenchSessionId !== "string" ||
          !result.workbenchSessionId.startsWith("home:") || !canonicalUuid(result.workbenchSessionId.slice(5)) ||
          !("sessionBinding" in result) || !canonicalUuid(result.sessionBinding) ||
          (body.operation === "select" && (body.workbenchSessionId !== result.workbenchSessionId ||
            body.sessionBinding === result.sessionBinding))) {
        throw new Error("Invalid workbench session binding");
      }
      return { workbenchSessionId: result.workbenchSessionId, sessionBinding: result.sessionBinding };
    }
    if (view === "Bootstrap" || settings || queue) {
      if (view === "StoppedQueue" && result && typeof result === "object" &&
          "pending" in result && result.pending === true && !("snapshot" in result)) return result;
      if (!result || typeof result !== "object" || !("snapshot" in result)) throw new Error("Missing snapshot envelope");
      if (settings && (!("config" in result) || !validWireConfig(result.config))) {
        throw new Error("Invalid settings result");
      }
      // A detached settings receipt can explicitly carry no view. Never use
      // that case for a named save or for the startup Bootstrap.
      original = settings && requested === undefined && result.snapshot === null
        ? null : validateSnapshot(result.snapshot);
      if (view !== "Bootstrap") checkOwner(view, requested, original?.runId || null);
      else if (original) recordProjectionRead(original, readStart);
      if ("runId" in result && result.runId !== original?.runId) throw new Error("Conflicting snapshot envelope");
      if (queue && ((view === "StoppedQueue" && (!("pending" in result) || result.pending !== false)) ||
          !("messages" in result) || !Array.isArray(result.messages) ||
          ("executionId" in result ? result.executionId : undefined) !== body.executionId ||
          ("planningId" in result ? result.planningId : undefined) !== body.planningId)) {
        throw new Error(t("执行记录与请求不匹配"));
      }
    } else if (view === "Home") {
      if (!isHomeSnapshot(validateSnapshot(result))) throw new Error(t("执行记录与请求不匹配"));
    } else if (direct || (view === "History" && body.view === undefined)) {
      original = checkOpening(validateRunSnapshot(result));
      checkOwner(view, requested, original.runId);
    }
    return result;
  }

  async function refresh(runId: string | null, signal?: AbortSignal) {
    checkOwner(view, requested, runId);
    if (settings) {
      const preferences = await request("get_settings", {}, signal);
      if (preferences.snapshot !== null || typeof preferences.dataPath !== "string") throw new Error("Invalid settings result");
      return runId ? { ...preferences, snapshot: await readSnapshot(runId, signal, original) } : preferences;
    }
    if (!runId || (!direct && !queue)) throw new Error("Invalid operation projection");
    let projection: unknown;
    try { projection = await readSnapshot(runId, signal, original); }
    catch (error) {
      throwIfAborted(signal);
      // Only creation can pin a new Run when the subsequent read fails.
      if ((view === "Draft" || view === "Created") && requested === undefined) throw new CompletedWithoutResultError(error, runId);
      throw error;
    }
    return checkOpening(validateRunSnapshot(projection, runId));
  }

  return {
    validate,
    recoverProjection(outcome: OperationOutcome, signal?: AbortSignal) {
      // The transport already matched the permitted compact projection.
      if (outcome.planningId != null && (opening || !wireId(outcome.planningId))) throw new Error("Invalid compact receipt");
      return refresh(outcome.runId, signal);
    },
    async revalidateReplay(result: unknown, signal?: AbortSignal) {
      if (original === undefined) return result; // Reset retains its validated Home.
      // The full reply, unlike a compact receipt, still owns the queue data.
      const next = await refresh(original?.runId || null, signal);
      return queue && result && typeof result === "object" ? { ...result, snapshot: next } : next;
    },
  };
}

export function request<C extends JsonCommand, const B extends ApiRequest<C>>(
  command: C, body: B, signal?: AbortSignal, timeoutMs?: number | null,
): Promise<ApiResult<C, B>>;
export async function request(command: JsonCommand, body: Record<string, unknown>, signal?: AbortSignal, timeoutMs?: number | null): Promise<unknown> {
  const contract = requestContract(command, body);
  const { input, policy: { mutatesSnapshot } } = contract;
  if ((input === "PlannerEdit" || input === "NodeEdit" || input === "UpdateTask") &&
      (!wireId(body.runId) || !wireSequence(body.branchSequence))) throw new Error("Invalid branch target");
  const settle = mutatesSnapshot ? beginSnapshotWrite() : undefined;
  try {
    const { validate, ...receipts } = projectionPolicy(contract, body);
    return await sendMetadata(command, body, {
      signal, timeoutMs, ...(input === "WorkbenchAbandon" && { keepalive: true }),
      timeoutMessage: input === "SaveConfig" || input === "ModelSelection"
        ? t("保存设置请求超时，请刷新确认是否已生效后再重试。") : undefined,
      operationKey: typeof body.requestId === "string" ? JSON.stringify([command, body.operation, body.action,
        body.runId, body.node, body.executionId, body.planningId, body.queuedMessageId, body.requestId]) : undefined,
      validate, ...(mutatesSnapshot && receipts),
    });
  } finally {
    settle?.();
  }
}
