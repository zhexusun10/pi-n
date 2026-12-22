import { createConversationCommands } from "../conversationCommands";
import { request } from "./request";
import { runQueries } from "./runs";

export const conversationApi = {
  ...createConversationCommands(request),
  snapshotForRun: runQueries.snapshotForRun,
};
