import { jsonRequest, type ApiRequestOptions } from "../apiClient";
import type { ApiCommand, COMMAND_POLICIES } from "../apiContract.generated";
import { ApiRequestError, RunNotFoundError } from "../apiErrors";

// Every operation of a command must be non-mutating with respect to the
// Run. A policy change in Rust must not silently bypass the history fence.
type IndependentCommand = {
  [C in ApiCommand]: typeof COMMAND_POLICIES[C] extends Record<string, { mutatesSnapshot: false }> ? C : never;
}[ApiCommand];
type MetadataCommand = Exclude<IndependentCommand,
  "bootstrap" | "history" | "snapshot" | "snapshot_if_changed" | "get_planning_snapshot">;

export function metadata<T>(command: MetadataCommand, body: Record<string, unknown> = {}, signal?: AbortSignal) {
  return sendMetadata<T>(command, body, { signal });
}

/** Only the Run request adapter adds projection and receipt policies. */
export async function sendMetadata<T>(
  command: ApiCommand, body: Record<string, unknown>, options: ApiRequestOptions<T>,
): Promise<T> {
  try {
    return await jsonRequest<T>(command, { ...body, compact: true, detail: "metadata" }, options);
  } catch (error) {
    if (error instanceof ApiRequestError && error.code === "RUN_NOT_FOUND" && typeof body.runId === "string" && body.runId) {
      throw new RunNotFoundError(body.runId);
    }
    throw error;
  }
}
