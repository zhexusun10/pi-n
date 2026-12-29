import { t } from "../i18n";
import type { ApiErrorInfo } from "./apiContract.generated";
import { RequestTimeoutError } from "./requestTimeout";

// Shared failure identities and diagnostics only. Transport owns retries,
// cancellation and attaching request identity or an uncertain write outcome.
export type DesktopBackendErrorKind =
  | "not_ready"
  | "readiness_timeout"
  | "closed"
  | "invalid_url"
  | "ipc_unavailable"
  | "disconnected";

export class DesktopBackendError extends Error {
  readonly kind: DesktopBackendErrorKind;
  readonly detail: string;

  constructor(kind: DesktopBackendErrorKind, message: string, detail = "") {
    super(message);
    this.name = "DesktopBackendError";
    this.kind = kind;
    this.detail = detail;
  }
}

export function classifyBackendUrlError(error: unknown): DesktopBackendError {
  if (error instanceof DesktopBackendError) return error;
  if (error instanceof RequestTimeoutError) return new DesktopBackendError("readiness_timeout", error.message);
  // Tauri rejects with the serialized command error, not an Error instance.
  // stderr is diagnostic text only; never let it decide whether to reconnect.
  const failure = error && typeof error === "object" && !Array.isArray(error)
    ? error as Record<string, unknown> : undefined;
  const kind = failure?.kind;
  if (!failure || !Object.hasOwn(failure, "kind") || !Object.hasOwn(failure, "message") ||
      typeof failure.message !== "string" || (kind !== "not_ready" && kind !== "readiness_timeout" && kind !== "closed")) {
    return new DesktopBackendError("ipc_unavailable", t("桌面通信通道不可用，请重启应用。"));
  }
  const detail = failure.message.trim();
  const message = kind === "closed"
    ? (detail ? t("桌面后端已停止运行：{0}", detail) : t("桌面后端已停止运行，请重启应用。"))
    : (detail ? t("桌面后端尚未就绪：{0}", detail) : t("桌面后端尚未就绪，请稍后重试。"));
  return new DesktopBackendError(kind, message, detail);
}

/** Only an explicit backend response proves that a Run no longer exists. */
export class RunNotFoundError extends Error {
  readonly runId: string;

  constructor(runId: string) {
    super("Run not found");
    this.name = "RunNotFoundError";
    this.runId = runId;
  }
}

// Distinguish transport failures from invalid envelopes and cursor mismatches.
export class ReadTransportError extends Error {}

/** A successful write stays confirmed even if its result cannot be reloaded. */
export class CompletedWithoutResultError extends Error {
  /** Only a checked receipt projection can supply the target of a new Run. */
  readonly confirmedRunId?: string;
  constructor(cause?: unknown, confirmedRunId?: string) {
    super(t('操作已完成，但无法恢复返回内容。请刷新查看结果，不要重复提交。'), { cause });
    this.confirmedRunId = confirmedRunId;
  }
}

export class ApiRequestError extends Error {
  readonly code: ApiErrorInfo['code'];
  readonly retryable: boolean;
  readonly requestId: string;
  readonly info: ApiErrorInfo;
  readonly status: number;
  readonly operationId?: string;
  constructor(info: ApiErrorInfo, status: number, operationId?: string, displayMessage = info.message) {
    super(displayMessage);
    this.name = 'ApiRequestError';
    this.info = info; this.status = status; this.operationId = operationId;
    this.code = info.code;
    this.retryable = info.retryable;
    this.requestId = info.requestId;
  }
  override toString(): string {
    return this.message ? `Error: ${this.message}` : 'Error';
  }
}

/** A confirmed write with a missing result is not an unknown outcome. */
export function hasUnknownOutcome(error: unknown): error is Error & { outcomeUnknown: true } {
  return error instanceof Error && "outcomeUnknown" in error && error.outcomeUnknown === true;
}

export function isProtocolMismatch(error: unknown): error is ApiRequestError & { code: "PROTOCOL_MISMATCH" } {
  return error instanceof ApiRequestError && error.code === "PROTOCOL_MISMATCH";
}

export function isTransientReadError(error: unknown) {
  if (error instanceof ApiRequestError) {
    return error.code !== "RUN_NOT_FOUND" && error.code !== "NOT_FOUND" &&
      (error.retryable || error.status === 408 || error.status === 429 || error.status >= 500);
  }
  if (error instanceof DesktopBackendError) {
    return ["not_ready", "readiness_timeout", "disconnected"].includes(error.kind);
  }
  return error instanceof RequestTimeoutError || error instanceof ReadTransportError;
}

export function responseError(body: unknown, httpStatus: number | undefined, requestId: string, operationId?: string): ApiRequestError {
  const envelope = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  const raw = envelope.errorInfo as Partial<ApiErrorInfo> | undefined;
  // SSE has already sent 200 when a Planner turn fails; use the frame's status.
  const status = httpStatus ?? (typeof raw?.status === 'number' ? raw.status : 400);
  if (status === 415) {
    const message = t("应用与后端的接口版本不匹配，请重启后端并重新加载应用。");
    return new ApiRequestError({ code: "PROTOCOL_MISMATCH", status, message, retryable: false, requestId }, status, operationId);
  }
  const message = typeof raw?.message === 'string' ? raw.message :
    typeof envelope.error === 'string' ? envelope.error : t('后端请求失败 ({0})', status);
  // Diagnostics are display text, never a protocol discriminator.
  const code = typeof raw?.code === 'string' ? raw.code : 'INVALID_REQUEST';
  const displayMessage = code === 'OPERATION_IN_PROGRESS' ? t('操作仍在处理中，请稍后刷新查看结果。') :
    code === 'OPERATION_OUTCOME_UNKNOWN' ? t('请刷新查看最新内容，避免重复操作。') :
    code === 'IDEMPOTENCY_CONFLICT' ? t('请求与先前提交的操作不一致，请刷新后再试。') :
    code === 'RUN_LOOKUP_BUSY' ? t('会话暂时繁忙，请稍后重试。') :
    code === 'CAPACITY_EXCEEDED' ? t('后端正在处理过多操作，请稍后重试。') : message;
  return new ApiRequestError({ code, status, message, retryable: raw?.retryable === true,
    requestId: typeof raw?.requestId === 'string' ? raw.requestId : requestId }, status, operationId, displayMessage);
}
