import { createConversationCommands } from "../conversationCommands";
import { throwIfAborted } from "../requestTimeout";
import { request } from "./request";
import { runQueries } from "./runs";
import { metadata } from "./metadata";
import type { ApiRequest } from "../apiTypes";
import type { EditorRequest } from "../../../engine/contracts/editor";

export const conversationApi = {
  ...createConversationCommands(request),
  snapshotForRun: runQueries.snapshotForRun,
  // A selection can wait for an interactive session_start. The caller
  // already has the display address from open; catalog is not a handshake.
  workbenchSession: <const B extends ApiRequest<"workbench_session">>(target: B, signal?: AbortSignal) =>
    request("workbench_session", target, signal, target.operation === "select" || target.operation === "prepare" ? 310_000 : 15_000),
  async sessionUi(target: ApiRequest<"session_ui", { policy: { identity: "read" } }>, signal: AbortSignal) {
    const reply = await metadata("session_ui", target, signal);
    throwIfAborted(signal);
    if (!reply || typeof reply.version !== "string" || !reply.version ||
        !Array.isArray(reply.scopes) || !reply.scopes.every(scope => typeof scope === "string" && scope) ||
        (reply.display === null ? reply.version !== target.version :
          !reply.display || Array.isArray(reply.display) !== (target.operation === "run"))) {
      throw new Error("Invalid Pi display response");
    }
    return reply;
  },
  respondSessionUi: (key: string, response: Record<string, unknown>) =>
    metadata("session_ui", { operation: "respond", key, response }),
  sessionTui: (key: string, input: { focus: string; data: string } | { cols: number; rows: number }) =>
    metadata("session_ui", { operation: "tui", key, ...input }),
  sessionEditor: (key: string, request: EditorRequest, signal?: AbortSignal) =>
    metadata("session_ui", { operation: "editor", key, request }, signal),
};
