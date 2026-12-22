/// <reference types="vite/client" />
import { locale, translate } from "../i18n";
import { HOOK_GUIDE_SEPARATOR, HOOK_MESSAGE_PREFIX } from "./ambientHookMessage";
import zh from "./ambientHook.zh.txt?raw";
import en from "./ambientHook.en.txt?raw";

export interface HookDestination {
  definitionPath: string;
  statusPath: string;
  checkCommand?: string;
  scriptsDirectory: string;
  localData: string;
  dataRoot: string;
  referenceDirectory: string;
  currentRunId?: string;
  currentMode?: "direct" | "compile";
  sourceLogPath?: string;
  modelCatalogPath?: string;
}

export interface HookRun {
  runId: string;
  name: string;
  /** Milliseconds since the epoch. Absent for writers and older sidecars. */
  lastWakeAt?: number;
}

export interface HookActivity {
  at: number | null;
  status: "accepted" | "unknown" | "ignored" | "completed" | "submitted" | "failed";
  event: string | null;
  runId: string | null;
  error?: string;
}

export interface HookListenerRuntime {
  index: number;
  state: "running" | "restarting";
  restarts: number;
  invalidLines?: number;
  rejectedEvents?: number;
  issue?: "restart-failed" | "invalid-line" | "reserved" | "id-conflict" | "rejected" | "stdout-closed" | "read-failed";
}

export interface HookArtifacts {
  // Older sidecars only return files. Never infer activation from those paths.
  id?: string;
  name?: string | null;
  status?: "inactive" | "pending" | "active" | "degraded" | "invalid" | "paused" | "finished";
  error?: string | null;
  activity?: HookActivity[];
  listenerRuntime?: HookListenerRuntime[];
  checkCommand?: string | null;
  directory: string;
  files: string[];
  truncated: boolean;
}

export interface ProjectHook extends Pick<HookArtifacts, "name" | "error" | "listenerRuntime" | "activity"> {
  id: string;
  status: Exclude<HookArtifacts["status"], "inactive" | undefined>;
  authorRunId: string | null;
}

type HookDescription = { description: string; target?: string; continueCurrent?: boolean; separateWriter?: boolean };

export function ambientHookPrompt(destination: HookDestination, form: HookDescription, language = locale) {
  const chinese = language === "zh-CN";
  const fields: Record<string, string> = {
    DEFINITION: destination.definitionPath,
    STATUS: destination.statusPath,
    CHECK: destination.checkCommand
      ? `${translate(language, "写完后运行以下命令检查配置，按错误提示修正并重查：")}\n${destination.checkCommand}`
      : `${chinese ? "用 read 查看状态，未出现稍等再查，invalid 按 error 修正：" : "Read the status, retry if absent and fix any reported error: "}${destination.statusPath}`,
    REFERENCE: destination.referenceDirectory,
    SCRIPTS: destination.scriptsDirectory,
    LOCAL: destination.localData,
    CURRENT: binding(destination, chinese, form),
  };
  // Use the backend's binding, never a later sidebar selection. One pass keeps
  // native paths and user text literal even when they look like placeholders.
  const body = (chinese ? zh : en).replace(/\r\n/g, "\n").trimEnd()
    .replace(/@@(DEFINITION|STATUS|CHECK|REFERENCE|SCRIPTS|LOCAL|CURRENT)@@/g, (_, key: string) => fields[key]);
  const colon = chinese ? "：" : ": ";
  const target = form.target ? `\n${translate(language, "目标对话")}${colon}${form.target}` : "";
  return HOOK_MESSAGE_PREFIX + form.description + target + HOOK_GUIDE_SEPARATOR + body;
}

function binding({ currentRunId, currentMode, sourceLogPath }: HookDestination, chinese: boolean, form: HookDescription) {
  if (!currentRunId) return chinese
    ? '本草稿没有绑定，不能用 "current"。续接本次编写对话时，从 PI_N_ACTIVE_RUN_ID 取实际 ID。'
    : 'No binding: do not use "current". To continue the writer, use the actual ID from PI_N_ACTIVE_RUN_ID.';
  if (form.separateWriter || form.continueCurrent || currentMode === "compile") {
    const mode = currentMode === "compile" ? "Compile" : currentMode === "direct" ? "Direct" : chinese ? "对话" : "conversation";
    const reference = sourceLogPath ? "events.md" : "history.md";
    if (chinese) {
      const route = form.continueCurrent
        ? '写顶层 "target":"current"，核对 defaultTarget 应为 current。'
        : '若要续接编写者，从 PI_N_ACTIVE_RUN_ID 取实际 ID。';
      return `"target":"current" 指打开草稿的 ${mode}（${currentRunId}），不是本次编写的 Direct。${route}用户的需求可能与该来源对话有关，可按需通过 ${reference} 查阅其上下文。`;
    }
    const route = form.continueCurrent
      ? 'Set top-level "target":"current" and verify that defaultTarget is current.'
      : 'To continue the writer, use the actual ID from PI_N_ACTIVE_RUN_ID.';
    return `"target":"current" means the selected ${mode} (${currentRunId}), not the writing Direct. ${route} The request may refer to that source conversation. Consult ${reference} for its context if needed.`;
  }
  if (currentMode === 'direct') return chinese
    ? `若要求续接本次编写的 Direct（${currentRunId}），写 "target":"current"，验收时 defaultTarget 应为 current。`
    : `To continue this writing Direct (${currentRunId}), set "target":"current" and verify that defaultTarget is current.`;
  return chinese
    ? `续接打开草稿的对话（${currentRunId}）写 "target":"current"。`
    : `To continue the conversation selected at draft time (${currentRunId}), write "target":"current".`;
}
