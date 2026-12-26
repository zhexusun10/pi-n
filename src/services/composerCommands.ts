import { createContext } from "react";
import type { Config, ModelRole, PlanMode, RoleModelConfig, Snapshot } from "../types";
import type { QueueOwner } from "./composerDrafts";

export interface ComposerScope { runId?: string; node?: string; role: ModelRole }
export interface HookAuthorOptions { preserveLandingDraft: boolean; separateWriter: boolean }
export interface HookConversationIndex {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => {
    workspaceRuns: Record<string, string[]>;
    archivedRuns: string[];
    runLabels: Record<string, string>;
    runModes: Record<string, PlanMode>;
  };
}
export const ComposerModels = createContext<{
  config: Config;
  snapshot: Pick<Snapshot, "planType" | "nodes">;
  envOverrides: Record<string, string>;
  ready?: boolean;
  navigationPending?: boolean;
  compileError?: string;
  save: (scope: ComposerScope, settings: RoleModelConfig) => Promise<void>;
  supportsAmbientHooks?: boolean;
  hookIndex?: HookConversationIndex;
  openHookRun?: (id: string) => void;
  authorHook?: (prompt: string, sourceRunId: string | undefined, options: HookAuthorOptions) => boolean | Promise<boolean>;
  rename?: (runId: string, title: string) => Promise<void>;
} | null>(null);

export const blockedCommands = new Set([
  "quit", "exit", "new", "tree", "fork", "clone", "resume", "import", "sessions",
  "login", "logout", "settings",
]);
// Completion and dispatch share the same command token. Only a space or tab
// separates arguments; a newline after a quoted command starts ordinary prose.
const commandLine = /^\/([a-zA-Z0-9_][a-zA-Z0-9_.:-]*)(?:[ \t]+([\s\S]*))?$/;
export function slashQuery(text: string): string | undefined {
  if (text === "/") return "";
  const match = commandLine.exec(text);
  return match && match[2] === undefined ? match[1].toLowerCase() : undefined;
}
export function parseSlashCommand(text: string): { name: string; args: string } | null {
  const match = commandLine.exec(text);
  if (!match) return null;
  const args = (match[2] ?? "").trim();
  if (match[1] === "ambient" && /^hook(?:\s|$)/.test(args)) {
    return { name: "ambienthook", args: args.slice(4).trim() };
  }
  if (match[1] === "scoped" && /^(model|models)$/.test(args)) return { name: "scoped-models", args: "" };
  return { name: match[1], args };
}
export const builtinCommands = [
  { name: "ambienthook", description: "编写项目事件 Hook" },
  { name: "model", description: "选择当前会话 / 节点的模型" },
  { name: "thinking", description: "选择思考等级" },
  { name: "scoped-models", description: "全局管理可见模型" },
  { name: "compact", description: "压缩当前 Pi 会话上下文" },
  { name: "session", description: "查看当前 Pi 会话统计" },
  { name: "stats", description: "查看当前 Pi 会话统计" },
  { name: "copy", description: "复制当前 Pi 会话的最后回复" },
  { name: "name", description: "重命名当前对话" },
];
export interface PiCommand { name: string; description?: string; source?: string }
export interface PiCommandCatalog { instance: string; commands: PiCommand[] }
export type CommandInvocation = { instance: string; commandId: string };
export type ExtensionAnswer = { value?: string; confirmed?: boolean; cancelled?: boolean };
export type LiveComposerCommand = QueueOwner & (
  | { operation: "catalog" }
  | (CommandInvocation & (
    | { operation: "execute"; text: string }
    | { operation: "poll" }
    | { operation: "respond"; response: ExtensionAnswer & { type: "extension_ui_response"; id: string } }
  ))
);
export interface ExtensionUIRequest {
  type: string; id: string; method?: string; title?: string; message?: string;
  options?: string[]; prefill?: string; placeholder?: string; text?: string;
  error?: string; timeout?: number; statusText?: string; widgetLines?: string[];
  notifyType?: "info" | "warning" | "error";
}
export function mergeCommands(commands: PiCommand[]): PiCommand[] {
  const result = new Map(builtinCommands.map(command => [command.name, command]));
  for (const command of commands) {
    if (!blockedCommands.has(command.name.toLowerCase()) && !result.has(command.name)) {
      result.set(command.name, { name: command.name, description: command.description ?? "Pi command" });
    }
  }
  return [...result.values()];
}
