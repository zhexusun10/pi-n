import { createContext } from "react";
import type { CommandAction } from "../../engine/contracts/command-actions";
import type { Config, ModelRole, PlanMode, RoleModelConfig, Snapshot, ThinkingLevel } from "../types";

export interface ComposerScope { runId?: string; node?: string; role: ModelRole }
export type ComposerModelPatch = RoleModelConfig | { model?: never; thinkingLevel: ThinkingLevel };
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
  save: (scope: ComposerScope, settings: ComposerModelPatch) => Promise<void>;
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
// Pi supplies the invocation name, including any conflict suffix. A name is
// one opaque token. Keep line breaks out of the command/argument separator.
const commandLine = /^\/([^\s\p{Cc}]+)(?:[ \t]+([\s\S]*))?$/u;
// Without a matching catalog entry, paths and slash-prefixed prose must
// stay literal. This only controls speculative lookup and prompt expansion.
export function canExpandWithoutCatalog(name: string): boolean {
  return /^[a-zA-Z0-9_][a-zA-Z0-9_.:-]*$/.test(name);
}
export function slashQuery(text: string, catalog?: PiCommandCatalog): string | undefined {
  if (text === "/") return "";
  const match = commandLine.exec(text);
  if (!match || match[2] !== undefined) return;
  const query = match[1].toLowerCase();
  if (canExpandWithoutCatalog(query) || catalog?.commands.some(item => item.name.toLowerCase().includes(query))) return query;
}
export function parseSlashCommand(text: string): { name: string; args: string } | null {
  const match = commandLine.exec(text);
  if (!match) return null;
  return { name: match[1], args: (match[2] ?? "").trim() };
}

// Only expand a convenience spelling after checking Pi's actual invocation
// names. A registered /ambient or /scoped owns its entire argument string.
export function localAlias({ name, args }: { name: string; args: string }) {
  if (name === "ambient" && /^hook(?:\s|$)/.test(args)) {
    return { name: "ambienthook", args: args.slice(4).trim() };
  }
  if (name === "scoped" && /^(model|models)$/.test(args)) return { name: "scoped-models", args: "" };
  if (name === "ambienthook") return { name, args };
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
export interface PiCommand { name: string; description?: string; source?: string; action?: CommandAction }
export interface PiCommandCatalog { instance: string; commands: PiCommand[] }
export type CommandInvocation = { instance: string; commandId: string };
export type ExtensionAnswer = { value?: string; confirmed?: boolean; cancelled?: boolean };
// Pi renders each string in a widget array as its own Text component.
export type PluginTextSource = string | readonly string[];
export interface ExtensionUIRequest {
  editorRevision?: string; caret?: number;
  type: string; id: string; method?: string; title?: string; message?: string;
  options?: string[]; prefill?: string; placeholder?: string; text?: string;
  error?: string; timeout?: number; statusText?: string; widgetLines?: string[];
  notifyType?: "info" | "warning" | "error";
}

// Both command receipts and unsolicited session requests speak Pi's UI
// vocabulary. The transport only determines where a response goes.
export function interactionKind(method: string | undefined) {
  switch (method) {
    case "select": case "confirm": case "input": case "editor": return "dialog";
    case "notify": return "notice";
    case "set_editor_text": return "write";
  }
}
export type InteractionKind = NonNullable<ReturnType<typeof interactionKind>>;

// Pi defaults notify() to info. Status and widget lifetimes belong to the
// extension and are independent of how long we display a notification.
export function extensionNotice(request: ExtensionUIRequest) {
  const severity = request.type === "extension_error" ? "error" : request.notifyType ?? "info";
  return { severity, autoDismissMs: severity === "info" ? 6000 : undefined };
}

export function mergeCommands(commands: PiCommand[]): PiCommand[] {
  const result = new Map<string, PiCommand>(builtinCommands.map(command => [command.name, command]));
  for (const command of commands) {
    if (commandLine.exec("/" + command.name)?.[1] === command.name &&
        !blockedCommands.has(command.name.toLowerCase()) && (!result.has(command.name) || command.name === "ambienthook")) {
      result.set(command.name, command);
    }
  }
  return [...result.values()];
}
