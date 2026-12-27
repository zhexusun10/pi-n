import { createConversationCommands } from "../conversationCommands";
import { request } from "./request";
import { runQueries } from "./runs";
import { metadata } from "./metadata";
import type { ApiRequest } from "../apiTypes";
import type { EditorRequest } from "../../../engine/contracts/editor";

export const conversationApi = {
  ...createConversationCommands(request),
  snapshotForRun: runQueries.snapshotForRun,
  sessionUi: <const B extends ApiRequest<"session_ui">>(target: B, signal: AbortSignal) =>
    metadata("session_ui", target, signal),
  respondSessionUi: (key: string, response: Record<string, unknown>) =>
    metadata("session_ui", { operation: "respond", key, response }),
  sessionTui: (key: string, input: { focus: string; data: string } | { cols: number; rows: number }) =>
    metadata("session_ui", { operation: "tui", key, ...input }),
  sessionEditor: (key: string, request: EditorRequest, signal?: AbortSignal) =>
    metadata("session_ui", { operation: "editor", key, request }, signal),
};
