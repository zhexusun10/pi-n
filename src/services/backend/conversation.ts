import { createConversationCommands } from "../conversationCommands";
import { request } from "./request";
import { runQueries } from "./runs";
import { metadata } from "./metadata";
import type { ApiRequest } from "../apiTypes";
import type { EditorRequest } from "../../../engine/contracts/editor";

export const conversationApi = {
  ...createConversationCommands(request),
  snapshotForRun: runQueries.snapshotForRun,
  async sessionUi(target: ApiRequest<"session_ui", { policy: { identity: "read" } }>, signal: AbortSignal) {
    const reply = await metadata("session_ui", target, signal);
    signal.throwIfAborted();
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
