import { ApiRequestError, CompletedWithoutResultError, responseError, RunNotFoundError } from "./apiErrors";

type Disposition = "accepted" | "rejected" | "unknown";

/** The connection failed before delivering any bytes of the Planner command. */
export class PlanningNotDispatchedError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

/** Failure of a planning request is not necessarily refusal of the submission.
 * Keep the operation's evidence even if the UI suppresses a deleted Run. */
export class PlanningRequestError extends ApiRequestError {
  readonly disposition: Disposition;
  readonly outcomeUnknown: boolean;

  constructor(body: { error?: string; errorInfo?: { message?: string } }, status: number | undefined,
    requestId: string, operationId: string | undefined, admitted: boolean) {
    const error = responseError(body, status, requestId, operationId);
    super(error.info, error.status, error.operationId, error.message);
    // A fallback message from responseError is not evidence of a refusal.
    const message = body.errorInfo?.message ?? body.error;
    const refused = this.code === "PROTOCOL_MISMATCH" || typeof message === "string" && !!message.trim() &&
      ((this.status >= 400 && this.status < 500 && this.status !== 408) ||
        this.code === "CAPACITY_EXCEEDED" || this.code === "RUN_LOOKUP_BUSY" || this.code === "PLANNING_NOT_ADMITTED") &&
      !["OPERATION_IN_PROGRESS", "OPERATION_OUTCOME_UNKNOWN", "IDEMPOTENCY_CONFLICT"].includes(this.code);
    this.disposition = admitted ? "accepted" : refused ? "rejected" : "unknown";
    this.outcomeUnknown = this.disposition === "unknown";
  }
}

export function planningFailureDisposition(error: unknown, admitted: boolean): Disposition {
  // RunNotFound here comes from the read following a successful receipt.
  if (admitted || error instanceof CompletedWithoutResultError || error instanceof RunNotFoundError) return "accepted";
  if (error instanceof PlanningNotDispatchedError) return "rejected";
  return error instanceof PlanningRequestError ? error.disposition : "unknown";
}
