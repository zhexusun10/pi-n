import { sidebarLabels } from "./sidebarLabels";

type Locale = "zh-CN" | "en";
export type LanguagePreference = "auto" | Locale;
export const LANGUAGE_PREFERENCE_KEY = "pi_n_language_v1";

export function readLanguagePreference(storage?: Pick<Storage, "getItem">): LanguagePreference {
  try {
    const value = (storage ?? (typeof localStorage === "undefined" ? undefined : localStorage))
      ?.getItem(LANGUAGE_PREFERENCE_KEY);
    return value === "zh-CN" || value === "en" ? value : "auto";
  } catch {
    return "auto";
  }
}

/** Follow the primary browser/system language, not a secondary fallback language. */
export function detectLocale(languages?: readonly string[], language?: string): Locale {
  const primary = languages?.find(value => value.trim()) || language || "en";
  return /^zh(?:[-_]|$)/i.test(primary.trim()) ? "zh-CN" : "en";
}

export function resolveLocale(preference: LanguagePreference, languages?: readonly string[], language?: string): Locale {
  return preference === "auto" ? detectLocale(languages, language) : preference;
}

export const languagePreference = readLanguagePreference();
export const locale: Locale = resolveLocale(languagePreference,
  typeof navigator === "undefined" ? undefined : navigator.languages,
  typeof navigator === "undefined" ? undefined : navigator.language);

// Module-level labels must see the final dictionary on their first evaluation.
// Browser language changes reload the page; non-browser callers can translate
// into either locale regardless of the machine's language.
const en: Record<string, string> = locale === "zh-CN" && typeof document !== "undefined" ? {} :
  await import("./en.ts").then(module => ({ ...module.en, ...sidebarLabels }), error => {
    console.error("Could not load English translations; using source labels", error);
    return {};
  });

/** Called only after confirmation. Persist first; storage failure must not reload. */
export function restartFrontendWithLanguage(
  preference: LanguagePreference,
  storage?: Pick<Storage, "setItem" | "removeItem">,
  reload: () => void = () => window.location.reload(),
): void {
  let store = storage;
  if (store === undefined) {
    try { store = typeof localStorage === "undefined" ? undefined : localStorage; } catch { store = undefined; }
  }
  if (!store || typeof store.setItem !== "function" || typeof store.removeItem !== "function") {
    throw new Error("Local storage unavailable");
  }
  if (preference === "auto") store.removeItem(LANGUAGE_PREFERENCE_KEY);
  else store.setItem(LANGUAGE_PREFERENCE_KEY, preference);
  reload();
}

export function translate(language: Locale, key: string, ...values: unknown[]): string {
  const text = language === "zh-CN" ? key : (en[key] ?? key);
  // Replace once: user-provided values (including braces, code and Chinese) stay intact.
  return text.replace(/\{(\d+)\}/g, (placeholder, index: string) =>
    Number(index) < values.length ? String(values[Number(index)]) : placeholder);
}

export function t(key: string, ...values: unknown[]): string {
  return translate(locale, key, ...values);
}

function annotateProviderError(message: string, language: Locale): string {
  if (!message) return message;

  let text = message;
  if (language === "zh-CN") {
    text = text
      .replace(/^Planner failed:\s*/i, "任务规划器 (Planner) 失败: ")
      .replace(
        /OAuth callback port \(1455\) is in use or restricted\. Check that port 1455 is free, or switch to API Key authentication\./i,
        "OAuth 回调端口 (1455) 已被占用或权限受限。请检查是否有其他程序占用该端口，或改用 API Key 方式登录。"
      );
  }

  const isBalance =
    /\b402\b/i.test(text) ||
    /insufficient\s*(?:balance|quota)/i.test(text) ||
    /quota\s*exceeded/i.test(text) ||
    /credit\s*(?:expired|exceeded|insufficient)/i.test(text);

  const isAuth =
    (/\b401\b/i.test(text) ||
    /invalid[_\s]*api[_\s]*key/i.test(text) ||
    /authentication\s*failed/i.test(text) ||
    /unauthorized/i.test(text)) &&
    !/1455|callback port/i.test(text);

  const isRateLimit =
    /\b429\b/i.test(text) ||
    /rate[_\s]*limit/i.test(text) ||
    /too\s*many\s*requests/i.test(text);

  const isAbortCode = /0xc0000409/i.test(text);

  let hint = "";
  if (isBalance) {
    hint =
      language === "zh-CN"
        ? "提示：模型服务商账户余额不足或额度耗尽 (Insufficient Balance)，请充值或在设置中更换可用模型。"
        : "Tip: Model provider account balance or quota is insufficient (Insufficient Balance). Please recharge or switch models in settings.";
  } else if (isAuth) {
    hint =
      language === "zh-CN"
        ? "提示：服务商认证失败或凭据无效/已过期，请在 Provider 配置中重新登录，或检查 API Key 与模型设置。"
        : "Tip: Provider authentication failed or the credential is invalid or expired. Sign in again in Provider settings, or check the API key and model settings.";
  } else if (isRateLimit) {
    hint =
      language === "zh-CN"
        ? "提示：已超出服务商调用频率限制 (Rate Limit)，请稍后重试。"
        : "Tip: Provider rate limit exceeded. Please retry later.";
  } else if (isAbortCode && !text.includes("402") && !text.includes("Insufficient")) {
    hint =
      language === "zh-CN"
        ? "提示：子进程异常退出 (0xc0000409)，通常由服务商 API 调用报错中止或运行时异常导致。"
        : "Tip: Process aborted with exit code 0xc0000409, typically caused by a provider API error or runtime abort.";
  }

  if (hint && !text.includes(hint)) {
    return `${text}\n${hint}`;
  }
  return text;
}

const W303_SENT_REGEX =
  /^(?:W303:\s*)?If\s+<FEEDBACK>\s+is\s+sent\s+from\s+(.+?)\s+to\s+(.+?),\s+these\s+nodes\s+will\s+rerun:\s*(.+?)\.(?:\s*.+?\s+resumes\s+its\s+own\s+session\s+on\s+rework\.?)?$/i;

// Older saved plans retain the original longer warning.
const W303_REGEX =
  /^(?:W303:\s*)?If\s+<FEEDBACK>\s+from\s+(.+?)\s+to\s+(.+?)\s+is\s+applied,\s+the\s+target\s+and\s+dependency\s+descendants\s+will\s+be\s+invalidated:\s*(.+?)\.\s*Completed\s+results\s+must\s+be\s+recomputed;\s*(.+?)\s+continues\s+(?:from\s+its\s+own\s+conversation\s+history|its\s+conversation)\.\s*Nodes\s+outside\s+this\s+set\s+are\s+unaffected\.?$/i;

const W301_REGEX =
  /^(?:W301:\s*)?Nodes\s+(.+?)\s+have\s+identical\s+task\s+text;\s*they\s+may\s+duplicate\s+work\.\s*Confirm\s+that\s+this\s+is\s+intentional\.?$/i;

const W302_REGEX =
  /^(?:W302:\s*)?(.+?)\s+mentions\s+<FEEDBACK>\s+but\s+has\s+no\s+outgoing\s+feedback\s+edge;\s*the\s+marker\s+cannot\s+send\s+feedback\.?$/i;

const GENERIC_WARNING_CODE_REGEX = /^W\d+:\s*(.*)$/;

/** Localize execution graph plan warnings and strip machine diagnostic codes (e.g. W303). */
export function localizePlanWarning(warning: string, language: Locale = locale): string {
  const message = (warning ?? "").trim();
  const sent303 = message.match(W303_SENT_REGEX);
  if (sent303) {
    return translate(
      language,
      "若 {0} 向 {1} 发送 <FEEDBACK>，这些节点将重跑：{2}。",
      sent303[1],
      sent303[2],
      sent303[3]
    );
  }
  const m303 = message.match(W303_REGEX);
  if (m303) {
    return translate(
      language,
      "若应用从 {0} 到 {1} 的 <FEEDBACK>，目标节点及其依赖后代将被置为失效：{2}。已完成的结果必须重新计算；{1} 将基于自己的会话历史继续执行。该集合之外的节点不受影响。",
      m303[1],
      m303[2],
      m303[3]
    );
  }
  const m301 = message.match(W301_REGEX);
  if (m301) {
    return translate(
      language,
      "节点 {0} 包含相同的任务描述，可能存在重复工作。请确认这是否符合预期。",
      m301[1]
    );
  }
  const m302 = message.match(W302_REGEX);
  if (m302) {
    return translate(
      language,
      "{0} 提及了 <FEEDBACK>，但没有向外发出的反馈边；该标记无法发送反馈。",
      m302[1]
    );
  }
  const generic = message.match(GENERIC_WARNING_CODE_REGEX);
  if (generic) {
    return generic[1];
  }
  return message;
}

interface CompiledTemplate {
  regex: RegExp;
  indices: number[];
  english: string;
}

let compiledErrorTemplates: CompiledTemplate[] | null = null;

function getCompiledErrorTemplates(): CompiledTemplate[] {
  if (compiledErrorTemplates) return compiledErrorTemplates;
  const templates: CompiledTemplate[] = [];
  for (const [key, english] of Object.entries(en)) {
    if (!/\{\d+\}/.test(key)) continue;
    const indices: number[] = [];
    const escaped = key.split(/(\{\d+\})/).map(part => {
      if (/^\{\d+\}$/.test(part)) {
        indices.push(Number(part.slice(1, -1)));
        return "([\\s\\S]*?)";
      }
      return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }).join("");
    templates.push({ regex: new RegExp(`^${escaped}$`), indices, english });
  }
  compiledErrorTemplates = templates;
  return templates;
}

const APP_ERRORS_ZH: Record<string, string> = {
  "This message is no longer queued": "这条消息已不在队列中。",
  "Pi did not start the queued message": "Pi 未能发送这条排队消息。",
  "Pi did not withdraw the queued message": "Pi 未能撤回这条排队消息。",
  "Graph changed while editing; reopen the editor and review the current draft": "编辑期间执行图已变更，请重新打开编辑器并检查最新草稿。",
  "Reload the graph before saving this draft": "请重新加载执行图后再保存草稿。",
  "The plan changed; reload and review it before approving": "执行计划已变更，请刷新并重新检查后再批准。",
  "The plan changed; reload and review the current draft": "执行计划已变更，请刷新并重新检查当前草稿。",
  "This plan is no longer awaiting approval": "此计划已不再等待审批。",
  "Recovery target changed; reload and review before continuing": "暂停状态或待重试的任务已变更，请刷新并确认后再继续。",
  "Manual nodes require an existing Graph run": "只能在已有的 Compile 运行中添加节点。",
  "Wait for the published result to finish before adding a node": "请等待已发布结果的运行结束后再添加节点。",
  "Wait for publication or the active follow-up to finish before adding a node": "请等待发布或正在进行的后续任务结束后再添加节点。",
  "A feedback edge requires a target node": "反馈边需要选择目标节点。",
  "Completed results changed or require confirmation; review the graph and confirm again": "已完成的结果发生变化或尚未确认，请检查拓扑图并重新确认。",
  "Pause or wait for affected running nodes before adding this node": "请先暂停或等待受影响的运行中节点结束，再添加此节点。",
  "Wait for the Planner to finish before adding a node": "请等待 Planner 完成后再添加节点。",
  "Run changed while adding the node": "当前运行已切换，请重新打开对话后再添加节点。",
  "Only Direct conversations can be branched": "只有 Direct 模式的对话可以创建分支。",
  "There is no completed reply to branch from yet": "还没有可供创建分支的完整回复。",
  "This reply is no longer on the active conversation branch": "这条回复已不在当前对话中，请刷新后重试。",
  "Ambiguous Pi reply checkpoint": "无法唯一确定这条回复的位置，请刷新后重试。",
  "Pi session is busy; try again after setup finishes": "会话正在初始化，请稍后再创建分支。",
  "Incomplete Pi session; try again after the turn finishes": "会话记录正在写入，请在本轮结束后重试。",
};

/** Localize application errors, never conversation content or tool/model output. */
export function localizeError(error: unknown, language: Locale = locale): string {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (
    W303_SENT_REGEX.test(message) ||
    W303_REGEX.test(message) ||
    W301_REGEX.test(message) ||
    W302_REGEX.test(message) ||
    GENERIC_WARNING_CODE_REGEX.test(message)
  ) {
    return localizePlanWarning(message, language);
  }
  if (language === "zh-CN") {
    const prefix = message.startsWith("Error: ") ? "Error: " : "";
    const detail = prefix ? message.slice(prefix.length) : message;
    const branch = /^Source branch changed; restore (.+) before continuing$/.exec(detail);
    if (branch) return prefix + `源项目的分支已变更。请切回 ${branch[1]}，然后点击「继续」。`;
    const publication = /^Source branch changed since the workspace snapshot; restore (.+) and retry publication$/.exec(detail);
    if (publication) return prefix + `源项目的分支已变更。请切回 ${publication[1]}，然后重试回写。`;
    return annotateProviderError(prefix + (APP_ERRORS_ZH[detail] ?? detail), language);
  }
  if (!/\p{Script=Han}/u.test(message)) return annotateProviderError(message, language);
  const prefix = message.startsWith("Error: ") ? "Error: " : "";
  const text = prefix ? message.slice(prefix.length) : message;
  if (en[text]) return annotateProviderError(prefix + en[text], language);
  for (const { regex, indices, english } of getCompiledErrorTemplates()) {
    const match = text.match(regex);
    if (match) {
      const values: string[] = [];
      indices.forEach((index, i) => {
        const part = match[i + 1] ?? "";
        values[index] = part.length < text.length ? localizeError(part, language) : part;
      });
      return annotateProviderError(
        prefix + english.replace(/\{(\d+)\}/g, (placeholder, index: string) =>
          values[Number(index)] ?? placeholder),
        language
      );
    }
  }
  // Backend/native diagnostics may not have a UI translation. Never hide the
  // original failure behind a generic line: the detail is what lets the user act.
  console.warn("Untranslated application error:", message);
  return annotateProviderError(message, language);
}
