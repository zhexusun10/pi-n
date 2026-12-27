import { sendApiJson, type ApiRequestOptions } from "../apiClient";
import type { ApiRequest, ApiResult, JsonCommand, MetadataCommand } from "../apiTypes";
import { ApiRequestError, RunNotFoundError } from "../apiErrors";

// The registry excludes every command with a Run projection, including
// operations hidden behind an otherwise independent command.
export function metadata<C extends MetadataCommand, const B extends ApiRequest<C>>(
  command: C, body: B, signal?: AbortSignal,
): Promise<ApiResult<C, B>>;
export function metadata(command: MetadataCommand, body: Record<string, unknown>, signal?: AbortSignal) {
  return sendMetadata(command, body, { signal });
}

/** Only the Run request adapter adds projection and receipt policies. */
export async function sendMetadata(
  command: JsonCommand, body: Record<string, unknown>, options: ApiRequestOptions<unknown>,
): Promise<unknown> {
  try {
    return await sendApiJson(command, { ...body, compact: true, detail: "metadata" }, options);
  } catch (error) {
    if (error instanceof ApiRequestError && error.code === "RUN_NOT_FOUND" && error.status === 404 && typeof body.runId === "string" && body.runId) {
      throw new RunNotFoundError(body.runId);
    }
    throw error;
  }
}
