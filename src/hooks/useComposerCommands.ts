import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { t } from "../i18n";
import { availableCatalogModels, roleModelConfig, normalizeModelThinkingLevels, updateRoleModelConfig } from "../modelConfig";
import type { ThinkingLevel } from "../types";
import { providerAuth } from "../services/providerAuth";
import { piExtensions } from "../services/piExtensions";
import { ambientApi } from "../services/backend/ambient";
import { conversationApi } from "../services/backend/conversation";
import type { HookDestination } from "../services/ambientHook";
import { copyTextToClipboard } from "../services/externalLink";
import { createUuid } from "../lib/uuid";
import { blockedCommands, ComposerModels, mergeCommands, parseSlashCommand, slashQuery,
  type CommandInvocation, type ExtensionAnswer, type ExtensionUIRequest, type PiCommandCatalog } from "../services/composerCommands";
import type { QueueOwner } from "../services/composerDrafts";
import { rememberModelThinkingLevel, resolveRememberedThinkingLevel } from "../services/modelThinkingMemory";

function scoreMatch(candidate: string, query: string): number {
  if (!query) return 1;
  const lower = candidate.toLowerCase();
  if (lower === query) return 100;
  if (lower.startsWith(query)) return 80;
  if (lower.split(/[-_:.\s/]/).some(part => part.startsWith(query))) return 60;
  if (lower.includes(query)) return 40;
  return 0;
}

type CommandTarget = QueueOwner | { repository?: string };
type CommandAddress = CommandTarget & CommandInvocation;
type CommandSession = { address: CommandAddress; requests: ExtensionUIRequest[] };
type StandaloneCommandState = { status: 'pending' | 'complete' | 'cancelled' | 'failed'; events: ExtensionUIRequest[]; error?: string };
type CommandCatalog = { catalog: PiCommandCatalog; target: CommandTarget; draftId?: string };
class CommandCatalogError extends Error {}
type CommandCatalogState = { key: string; result?: CommandCatalog; loading: boolean; error: string };
const isCommandCatalog = (value: PiCommandCatalog | null | undefined): value is PiCommandCatalog =>
  typeof value?.instance === 'string' && !!value.instance.trim() && Array.isArray(value.commands) && value.commands.every(command =>
    typeof command?.name === 'string' && !!command.name && (command.source === undefined || typeof command.source === 'string')
    && (command.description === undefined || typeof command.description === 'string'));
const isDialog = (request: ExtensionUIRequest) => ["select", "confirm", "input", "editor"].includes(request.method ?? "");
const AUTO_DISMISS_NOTICE_MS = 4000;
const WEB_SEARCH_COMMAND = "pi-better-web-search";

function answerDialog(address: CommandAddress, id: string, answer: ExtensionAnswer) {
  const response = { ...answer, type: "extension_ui_response" as const, id };
  return "runId" in address
    ? conversationApi.composerCommand({ ...address, operation: "respond", response })
    : conversationApi.extensionCommand({ ...address, operation: "respond", response });
}

async function cancelDialogs(address: CommandAddress, requests: ExtensionUIRequest[]) {
  if (!("runId" in address)) {
    await conversationApi.extensionCommand({ ...address, operation: "cancel" }).catch(() => {});
    return;
  }
  await Promise.all(requests.filter(isDialog).map(request =>
    answerDialog(address, request.id, { cancelled: true }).catch(() => {})));
}

export function useComposerCommands({ text, repository, runId, node, nodeSessionId, isMerger, liveOwner, planMode, conversationModel, extensionDraftIds, draftKey, setText }: {
  text: string; repository?: string; runId?: string; node?: string; nodeSessionId?: string; isMerger: boolean; planMode?: string; conversationModel?: boolean;
  liveOwner?: QueueOwner | null;
  extensionDraftIds: Map<string, string>; draftKey: string;
  setText: (text: string) => void;
}) {
  const context = useContext(ComposerModels);
  const commandMode = planMode ?? context?.snapshot.planType;
  const role = node || commandMode === "serial" ? "nodeAgent" : "planner";
  const modelNode = conversationModel ? undefined : node;
  const commandRepository = repository || context?.config.repository;
  // A retry can keep both the Run and the Pi session. Key the viewed attempt by
  // value (not object identity), keeping unresolved live views distinct from idle.
  const scopeKey = JSON.stringify([commandRepository, runId, node, nodeSessionId, role, isMerger, conversationModel, draftKey,
    liveOwner === undefined ? "idle" : liveOwner]);
  const scope = useRef<{ detach?: () => void; extension?: string }>({});
  const authorHook = context?.supportsAmbientHooks && !modelNode ? context.authorHook : undefined;
  const canAuthorHook = !!authorHook;
  const hookRetry = useRef<{ text: string; draft: HookDestination } | null>(null);
  const catalog = useSyncExternalStore(providerAuth.subscribeCatalog, providerAuth.getCachedCatalog, () => null);
  const selectionRevision = useSyncExternalStore(piExtensions.subscribeSelection, piExtensions.getSelectionRevision, () => 0);
  const effectiveConfig = context && !isMerger && modelNode && context.snapshot.nodes[modelNode]?.modelOverride && context.snapshot.nodes[modelNode]?.modelConfig
    ? updateRoleModelConfig(context.config, role, context.snapshot.nodes[modelNode].modelConfig!) : context?.config;
  const settings = effectiveConfig ? roleModelConfig(effectiveConfig, role, context?.envOverrides)
    : { model: "", thinkingLevel: "low" as ThinkingLevel };
  const home = liveOwner === undefined && !runId && !node && Boolean(commandRepository);
  const plannerWriteTools = context?.config.plannerWriteTools !== false;
  const [refreshRevision, setRefreshRevision] = useState(0);
  const catalogKey = JSON.stringify([scopeKey, selectionRevision, settings.model, settings.thinkingLevel, plannerWriteTools, refreshRevision]);
  const catalogIdentity = useRef(catalogKey);
  catalogIdentity.current = catalogKey;
  const [commandCatalog, setCommandCatalog] = useState<CommandCatalogState>({ key: catalogKey, loading: false, error: '' });
  const [speedRevision, setSpeedRevision] = useState(0);
  const catalogRequest = useRef<{ key: string; task: Promise<CommandCatalog | null> } | null>(null);
  // Browsing '/' is not a commitment to use a process for the next send.
  // Only an actual extension invocation promotes this handle into the draft.
  const menuDraft = useRef<string | undefined>(undefined);
  const commands = commandCatalog.key === catalogKey ? commandCatalog.result?.catalog : undefined;
  const [ui, setUI] = useState<ExtensionUIRequest>();
  const [noticeState, setNoticeState] = useState<{ text: string; autoDismissMs?: number; id: number }>({ text: "", id: 0 });
  const notice = noticeState.text;
  const showNotice = useCallback((text: string, autoDismissMs?: number) => {
    setNoticeState(previous => ({ text, autoDismissMs, id: previous.id + 1 }));
  }, []);
  const clearNotice = useCallback(() => {
    setNoticeState(previous => (previous.text ? { text: "", id: previous.id + 1 } : previous));
  }, []);
  const [scopedModelsOpen, setScopedModelsOpen] = useState(false);
  const active = useRef<CommandSession | null>(null);
  const closeSession = useCallback(() => {
    const session = active.current;
    if (!session) return;
    active.current = null;
    setUI(undefined);
    void cancelDialogs(session.address, session.requests.splice(0));
  }, []);
  const settingsKey = JSON.stringify([settings.model, settings.thinkingLevel,
    context?.envOverrides[role], context?.envOverrides[`${role}Thinking`]]);
  const settingsIdentity = useRef(settingsKey);
  settingsIdentity.current = settingsKey;
  const argument = !isMerger && text.match(/^\/(model|thinking)[ \t]+([^\n]*)$/);
  const loginQuery = text.match(/^\/pi-better-web-search[^\S\n]+([^\n]*)$/)?.[1].trim();
  const hasWebSearch = commands?.commands.some(command => command.name === WEB_SEARCH_COMMAND && command.source === "extension");
  const completeAmbientHook = /^\/ambient[ \t]+(?:h|ho|hoo|hook)?$/.test(text);
  const completeWebSearchLogin = Boolean(hasWebSearch && loginQuery !== undefined
    && loginQuery !== "login" && "login".startsWith(loginQuery.toLowerCase()));
  const model = catalog?.models.find(item => `${item.provider}/${item.id}` === settings.model);
  const levels = model?.thinkingLevels ?? [];

  useEffect(() => {
    if (!noticeState.text || !noticeState.autoDismissMs) return;
    const timer = setTimeout(() => {
      setNoticeState(previous => (previous.id === noticeState.id ? { text: "", id: previous.id + 1 } : previous));
    }, noticeState.autoDismissMs);
    return () => clearTimeout(timer);
  }, [noticeState]);

  // A menu-only worker has the old tool and command selection baked in.
  // Committed drafts have already moved to extensionDraftIds and keep their session.
  useEffect(() => () => {
    const instance = menuDraft.current;
    menuDraft.current = undefined;
    if (instance) void conversationApi.extensionCommand({ operation: 'release', repository: commandRepository, instance }).catch(() => {});
  }, [scopeKey, commandRepository, selectionRevision]);

  useLayoutEffect(() => {
    clearNotice(); setScopedModelsOpen(false);
    return () => {
      scope.current.detach?.();
      scope.current = {};
      hookRetry.current = null;
      catalogRequest.current = null;
      closeSession();
    };
  }, [scopeKey, clearNotice, closeSession]);
  const loadCommandCatalog = useCallback((refresh = false): Promise<CommandCatalog | null> => {
    if (catalogIdentity.current !== catalogKey) return Promise.resolve(null);
    if (catalogRequest.current?.key === catalogKey) return catalogRequest.current.task;
    setCommandCatalog(previous => ({ key: catalogKey,
      result: previous.key === catalogKey ? previous.result : undefined, loading: true, error: '' }));
    const current = () => catalogIdentity.current === catalogKey && catalogRequest.current?.task === task;
    const task: Promise<CommandCatalog | null> = (async () => {
      // Only an idle view can start a command worker. A missing or stale live
      // catalog is not evidence that the viewed attempt has become idle.
      if (liveOwner !== undefined) {
        if (!liveOwner || !runId || liveOwner.runId !== runId || liveOwner.node !== node ||
            !(liveOwner.executionId ?? liveOwner.planningId)) throw new CommandCatalogError(t("会话已切换，请重试。"));
        const target = { ...liveOwner };
        const catalog = await conversationApi.composerCommand<PiCommandCatalog>({ ...target, operation: "catalog" });
        if (!isCommandCatalog(catalog) || "draftId" in catalog) throw new CommandCatalogError(t("扩展指令加载失败，请重试。"));
        return { catalog, target };
      }
      const activeDraftId = home ? extensionDraftIds.get(draftKey) : undefined;
      const sameDraft = () => current() && extensionDraftIds.get(draftKey) === activeDraftId;
      const read = (draftId?: string) => conversationApi.extensionCommand<PiCommandCatalog & { draftExpired?: boolean; draftId?: string }>({
        repository: commandRepository, model: settings.model, operation: 'catalog', nodeScope: !!modelNode, mode: commandMode,
        ...(home ? { home, draftId, plannerWriteTools, thinkingLevel: settings.thinkingLevel, refresh } : {}),
      });
      let draftId = home ? activeDraftId ?? menuDraft.current : undefined;
      let catalog = await read(draftId);
      if (catalog?.draftExpired && draftId && sameDraft()) {
        if (activeDraftId) {
          extensionDraftIds.delete(draftKey);
          throw new CommandCatalogError(t('扩展会话已失效，请重新执行扩展指令。'));
        }
        // An unused menu has no command state to lose on eviction.
        menuDraft.current = undefined;
        draftId = undefined;
        catalog = await read();
      }
      if (!isCommandCatalog(catalog)) throw new CommandCatalogError(t("扩展指令加载失败，请重试。"));
      if (home && (!sameDraft() || (draftId && draftId !== catalog.draftId) ||
          (catalog.draftId && catalog.draftId !== catalog.instance))) {
        if (!draftId && catalog.draftId === catalog.instance) {
          void conversationApi.extensionCommand({ operation: 'release', repository: commandRepository, instance: catalog.instance }).catch(() => {});
        }
        throw new CommandCatalogError(t("会话已切换，请重试。"));
      }
      if (home && catalog.draftId && !activeDraftId) menuDraft.current = catalog.draftId;
      return { catalog, target: { repository: commandRepository }, draftId: catalog.draftId };
    })().then(result => {
      if (!current()) return null;
      setCommandCatalog({ key: catalogKey, result, loading: false, error: '' });
      return result;
    }, error => {
      if (!current()) return null;
      setCommandCatalog({ key: catalogKey, loading: false,
        error: error instanceof CommandCatalogError ? error.message : t('扩展指令加载失败，请重试。') });
      throw error;
    }).finally(() => { if (catalogRequest.current?.task === task) catalogRequest.current = null; });
    catalogRequest.current = { key: catalogKey, task };
    return task;
  }, [catalogKey, runId, node, modelNode, commandRepository, settings.model, settings.thinkingLevel,
    draftKey, extensionDraftIds, home, commandMode, plannerWriteTools]);
  const menu = argument ? "models" : slashQuery(text) !== undefined || loginQuery !== undefined ? "commands" : null;
  // An old slash left on screen during hand-off is not a new menu request.
  const submitting = !!scope.current.detach;
  useEffect(() => {
    if (!menu || submitting) return;
    void providerAuth.catalog().catch(() => {});
    if (menu === "commands") void loadCommandCatalog().catch(() => {});
  }, [menu, loadCommandCatalog]);

  const suggestions = useMemo(() => {
    if (argument) {
      const query = argument[2].trim().toLowerCase();
      if (argument[1] === "thinking") {
        const ranked = levels
          .map(level => ({ level, score: scoreMatch(level, query) }))
          .filter(item => item.score > 0);
        if (query) ranked.sort((a, b) => b.score - a.score || a.level.length - b.level.length);
        return ranked.map(({ level, score }) => ({
          title: level, subtitle: settings.thinkingLevel === level ? t("当前") : settings.model,
          value: `/thinking ${level}`, score,
        }));
      }
      const models = availableCatalogModels(catalog);
      if (!query) {
        return models.map(model => ({ title: `${model.provider}/${model.id}`, subtitle: model.name, value: `/model ${model.provider}/${model.id}`, score: 1 }));
      }
      const rankedModels = models
        .map(model => {
          const full = `${model.provider}/${model.id}`;
          const score = Math.max(
            scoreMatch(model.id, query),
            scoreMatch(full, query),
            scoreMatch(model.name, query),
            `${full} ${model.name}`.toLowerCase().includes(query) ? 40 : 0,
          );
          return { model, full, score };
        })
        .filter(item => item.score > 0);
      rankedModels.sort((a, b) => b.score - a.score);
      return rankedModels.map(({ model, full, score }) => ({ title: full, subtitle: model.name, value: `/model ${full}`, score }));
    }
    const loginName = `${WEB_SEARCH_COMMAND} login`;
    const loginSuggestion = (score: number) => ({
      title: `/${loginName}`, subtitle: t("配置网页搜索 API 密钥"), value: `/${loginName}`, score,
    });
    if (completeWebSearchLogin) return [loginSuggestion(1)];
    if (completeAmbientHook && canAuthorHook) return [{ title: "/ambient hook", subtitle: t("编写项目事件 Hook"), value: "/ambient hook ", score: 1 }];

    const query = slashQuery(text);
    if (query === undefined) return [];
    const matched = mergeCommands(commands?.commands ?? [])
      .filter(command => (!modelNode || !['name', 'goal', 'bg'].includes(command.name))
        && (!isMerger || !["model", "thinking"].includes(command.name)) && (canAuthorHook || command.name !== "ambienthook"))
      .map(command => ({
        title: `/${command.name}`, subtitle: command.name === "goal" ? t("执行任务并在结束前复查：/goal <任务>") : t(command.description ?? "Pi command"),
        value: `/${command.name} `, score: scoreMatch(command.name, query),
      }));
    if (hasWebSearch) matched.push(loginSuggestion(scoreMatch(loginName, query)));
    if (query) matched.sort((a, b) => b.score - a.score || a.title.length - b.title.length);
    return matched.filter(item => item.score > 0);
  }, [text, catalog, commands, settings.model, settings.thinkingLevel, modelNode, isMerger, hasWebSearch, completeWebSearchLogin, completeAmbientHook, canAuthorHook]);

  const respond = async (id: string, response: ExtensionAnswer) => {
    const session = active.current;
    // Dialog IDs need not be unique across invocations.
    if (!session || ui?.id !== id || session.requests[0] !== ui) return;
    await answerDialog(session.address, id, response);
    session.requests.shift();
    if (active.current === session) setUI(session.requests[0]);
  };

  // Keep skills, templates, paths, and unrecognized slash text on the normal, durable prompt-submission path.
  const execute = async (text: string, options?: { hasAttachment?: boolean; busy?: boolean; isDraftCurrent?: () => boolean; fromFastToggle?: boolean }): Promise<"prompt" | "handled" | "menu"> => {
    const view = scope.current;
    const isCurrent = () => scope.current === view;
    const isDraftCurrent = () => isCurrent() && options?.isDraftCurrent?.() !== false;
    const isCatalogCurrent = () => isDraftCurrent() && catalogIdentity.current === catalogKey;
    // The submit lock belongs to the view. Navigation releases it immediately
    // without aborting the old invocation's dialog drain.
    const waitInView = async <T>(work: Promise<T>) => {
      const left = new Promise<null>(resolve => { view.detach = () => resolve(null); });
      try { return await Promise.race([work, left]); }
      finally { view.detach = undefined; }
    };
    const command = parseSlashCommand(text);
    if (!command || command.name.startsWith("skill:")) return "prompt";
    const ensureNoAttachment = () => {
      if (options?.hasAttachment) throw new Error(t("Pi 指令不能携带附件，请先移除附件。"));
    };
    if (blockedCommands.has(command.name.toLowerCase())) {
      if (command.args) return "prompt";
      throw new Error(t("此指令由 Pi^n 管理，不支持在输入框中执行。"));
    }
    if (command.name === 'bg' && modelNode) throw new Error(t('只有 Direct 和 Planner 支持后台任务。'));
    if (command.name === "goal") {
      // Goal starts inference. Submit through the Run, not a command-only worker
      // (which cannot send a user message or persist a conversation).
      if (modelNode) throw new Error(t("Compile 模式下请在 Planner 主对话中使用 /goal。"));
      ensureNoAttachment();
      if (!command.args) { setText("/goal "); return "menu"; }
      if (options?.busy) throw new Error(t("请等待当前任务结束后再使用 /goal。"));
      const resolved = await waitInView(loadCommandCatalog());
      if (!resolved || !isCatalogCurrent()) return "menu";
      if (!resolved.catalog.commands.some(item => item.name === "goal" && item.source === "extension")) {
        throw new Error(t("当前会话未挂载 pi-goal-rail。请在设置 → Pi 全局扩展中添加该扩展。"));
      }
      return "prompt";
    }
    if (command.name === "ambienthook") {
      ensureNoAttachment();
      if (!commandRepository) throw new Error(t("请先在左侧工作区选择工作文件夹"));
      if (!authorHook) throw new Error(t("请在首页或主对话中创建 Ambient Hook。"));
      if (runId?.startsWith("pending-")) throw new Error(t("Direct 会话正在启动，请稍后再提交 Hook。"));
      if (!command.args) { setText(`${text} `); return "menu"; }
      // Only a submitted description allocates a Hook. Keep the command prefix
      // in the editable draft, never in the request sent to the writer.
      const draft = hookRetry.current?.text === text ? hookRetry.current.draft
        : await ambientApi.ambientHookDraft(commandRepository, runId);
      const { ambientHookPrompt } = await import("../services/ambientHook");
      if (!isDraftCurrent()) return "menu";
      if ((draft.currentRunId ?? "") !== (runId ?? "")) throw new Error(t("会话已切换，请重试。"));
      hookRetry.current = { text, draft };
      const accepted = await authorHook(ambientHookPrompt(draft, { description: command.args }), runId,
        { separateWriter: false, preserveLandingDraft: !!runId });
      if (!accepted) throw new Error(t("未能创建 Hook，请检查项目和模型设置。"));
      if (isCurrent()) hookRetry.current = null;
      return "handled";
    }
    if (command.name === "scoped-models") {
      ensureNoAttachment();
      if (command.args) throw new Error(t("使用 /scoped-models 打开全局模型可见性管理。"));
      setScopedModelsOpen(true);
      return "handled";
    }
    if (command.name === "name") {
      ensureNoAttachment();
      if (modelNode) throw new Error(t("节点对话框不支持 /name，请在主对话中使用 /name 重命名会话。"));
      if (!runId || runId.startsWith("pending-")) throw new Error(t("请先开始或打开一个对话，再使用 /name 重命名。"));
      const title = command.args.trim();
      if (!title) throw new Error(t("请输入对话名称，例如：/name 新名称"));
      if (context?.rename) {
        await context.rename(runId, title);
      } else {
        await conversationApi.composerRename({ runId, title });
      }
      if (!isDraftCurrent()) return "menu";
      showNotice(t("已重命名对话：{0}", title), AUTO_DISMISS_NOTICE_MS);
      return "handled";
    }
    if (command.name === "model" || command.name === "thinking") {
      // Like the model picker, never patch a literal node on behalf of a Merger.
      if (isMerger) throw new Error(t("此指令由 Pi^n 管理，不支持在输入框中执行。"));
      ensureNoAttachment();
      if (!context) throw new Error(t("模型配置尚未就绪。"));
      if (!command.args) { setText(`/${command.name} `); return "menu"; }
      const envKey = command.name === "model" ? role : `${role}Thinking`;
      if (context.envOverrides[envKey]) throw new Error(t("此配置由环境变量覆盖，请先移除环境变量。"));
      const fresh = await providerAuth.catalog();
      // Settings can change while this catalog read is pending without changing
      // the conversation scope. Never save a patch built from the old selection
      // over that newer edit; leave the command as a draft for an explicit retry.
      if (!isDraftCurrent() || settingsIdentity.current !== settingsKey) return "menu";
      let patch;
      if (command.name === "model") {
        const matches = availableCatalogModels(fresh).filter(model => `${model.provider}/${model.id}` === command.args || model.id === command.args);
        if (matches.length !== 1) throw new Error(t("请选择唯一且可用的 provider/model。"));
        const selected = matches[0];
        const modelKey = `${selected.provider}/${selected.id}`;
        const remembered = !context.envOverrides[`${role}Thinking`]
          ? resolveRememberedThinkingLevel(selected)
          : null;
        const next = normalizeModelThinkingLevels(updateRoleModelConfig(context.config, role, {
          ...settings,
          model: modelKey,
          ...(remembered ? { thinkingLevel: remembered } : {}),
        }), fresh);
        patch = roleModelConfig(next, role);
      } else {
        const supported = fresh.models.find(model => `${model.provider}/${model.id}` === settings.model)?.thinkingLevels;
        if (!supported?.length) throw new Error(t("无法读取当前模型的思考等级，请刷新 Provider 配置。"));
        if (!supported.includes(command.args as ThinkingLevel)) throw new Error(t("当前模型不支持此思考等级。"));
        patch = { ...settings, thinkingLevel: command.args as ThinkingLevel };
      }
      await context.save({ runId, node: modelNode, role }, patch);
      if (command.name === "thinking" && settings.model && patch.thinkingLevel) {
        rememberModelThinkingLevel(settings.model, patch.thinkingLevel);
      }
      if (isCurrent()) showNotice(t("已更新当前会话配置；正在执行的调用保持不变，后续调用使用新配置。"), AUTO_DISMISS_NOTICE_MS);
      return isDraftCurrent() ? "handled" : "menu";
    }
    // A running background job keeps its original RPC owner. A failed catalog read
    // must not redirect /bg to a fresh process with an empty registry.
    const backgroundCommand = command.name === 'bg';
    if (backgroundCommand && runId && liveOwner === undefined && (options?.busy || /^stop(?:\s|$)/i.test(command.args))) {
      throw new Error(t('扩展指令加载失败，请重试。'));
    }
    const requiresHistory = command.name === "compact"
      || (!command.args && ["session", "stats", "copy"].includes(command.name));
    const speedCommand = command.name === 'fast' || command.name === 'ultra';
    const timeoutCommand = command.name === 'timeout';
    const timeoutPluginCommand = backgroundCommand || timeoutCommand;
    // Prefer a real /codex command. Accept the spaced spelling only when the
    // corresponding speed extension is registered, never as a built-in toggle.
    const findCommand = (items: PiCommandCatalog['commands']) => items.find(item => item.name === command.name)
      ?? (command.name === 'codex' && /^(fast|ultrafast)$/.test(command.args)
        ? items.find(item => item.source === 'extension' && item.name === `codex-${command.args}`) : undefined);
    const cachedMatch = commands && findCommand(commands.commands);
    // Repeated submits of a recognized command must not leak its arguments
    // into a prompt when a refresh drops that command from the menu.
    if (cachedMatch && cachedMatch.source !== "prompt") view.extension = command.name;
    const knownExtensionCommand = view.extension === command.name;
    const requiresCommand = requiresHistory || speedCommand || timeoutPluginCommand || knownExtensionCommand;
    if (liveOwner === undefined && commands && !commandCatalog.loading && !requiresCommand) return "prompt";
    const hadDraft = home && extensionDraftIds.has(draftKey);
    let resolved: CommandCatalog | null;
    try {
      resolved = await waitInView(loadCommandCatalog());
    } catch (error) {
      if (!isCatalogCurrent()) return 'menu';
      if (error instanceof CommandCatalogError) throw error;
      if (liveOwner !== undefined || requiresCommand || hadDraft) {
        throw new Error(t('扩展指令加载失败，请重试。'));
      }
      return "prompt";
    }
    if (!resolved || !isCatalogCurrent()) return 'menu';
    const available = resolved.catalog;
    const registeredItem = findCommand(available.commands);
    const registered = registeredItem && registeredItem.source !== "prompt";
    if (speedCommand && !registered) {
      throw new Error(t('当前会话未挂载 pi-n-fast。请先在设置 → Pi 全局扩展中添加该扩展。'));
    }
    if (timeoutPluginCommand && !registered) {
      if (backgroundCommand) throw new Error(t('当前会话无法使用 /bg。Direct 和 Planner 可用它管理 Code Mode 后台脚本或 pi-simple-timeout 的后台 Bash 任务。'));
      throw new Error(t('当前会话无法使用 /timeout。请启用 pi-simple-timeout。'));
    }
    const live = "runId" in resolved.target;
    if ((live && commands && commands.instance !== available.instance) || (knownExtensionCommand && !registered)) {
      throw new Error(t("会话已切换，请重试。"));
    }
    if (!registered && !requiresHistory) return "prompt";
    if (registered) view.extension = command.name;
    const commandText = registeredItem && registeredItem.name !== command.name ? `/${registeredItem.name}` : text;
    ensureNoAttachment();
    // The main Direct composer also has a node, but shares its Run preference
    // with Planner. Only a Compile node needs a separate saved Pi session ID.
    const missingTimeoutTarget = timeoutCommand && (runId?.startsWith("pending-") || (modelNode && (!runId || !nodeSessionId)));
    if (!live && (requiresHistory || missingTimeoutTarget)) {
      throw new Error(t('此 Pi 指令需要活动会话，请先开始对话。'));
    }
    closeSession();
    const address = { ...resolved.target, instance: available.instance, commandId: createUuid() };
    const session: CommandSession = { address, requests: [] };
    active.current = session;
    const isActive = () => active.current === session && isCurrent();
    let editorChanged = false;
    const applyEvents = (events: ExtensionUIRequest[]) => {
      for (const event of events) {
        if (isDialog(event)) session.requests.push(event);
        else if (event.method === "set_editor_text") {
          if (!options?.fromFastToggle && isDraftCurrent()) { editorChanged = true; setText(event.text ?? ""); }
        } else if (event.method === "notify" || event.type === "extension_error") {
          // The bolt already confirms the toggle. Keep warnings and errors visible.
          if (!options?.fromFastToggle || event.notifyType !== "info") showNotice(event.message ?? event.error ?? "");
        } else if (event.method === "setStatus" && event.statusText) showNotice(event.statusText);
        else if (event.method === "setWidget" && event.widgetLines?.length) showNotice(event.widgetLines.join("\n"));
      }
      if (session.requests.length) setUI(session.requests[0]);
    };
    try {
      if ("runId" in address) {
        // An abandoned invocation keeps draining only its own dialogs. Join an
        // in-flight poll before the final drain of events preceding the ack.
        let polling: Promise<void> | null = null;
        const poll = () => polling ??= conversationApi.composerCommand<ExtensionUIRequest[]>({ ...address, operation: "poll" })
          .then(events => isActive() ? applyEvents(events) : cancelDialogs(address, events))
          .catch(() => { if (!isActive()) clearInterval(timer); }).finally(() => { polling = null; });
        const timer = setInterval(poll, 200);
        const result = await waitInView(conversationApi.composerCommand({ ...address, operation: "execute", text: commandText })
          .finally(() => clearInterval(timer)).then(async result => {
            await polling;
            await poll();
            return result;
          }));
        if (!isActive()) return "menu";
        if (["stats", "session"].includes(command.name)) showNotice(JSON.stringify(result, null, 2));
        if (command.name === "copy") {
          const value = (result as { text?: string | null })?.text;
          if (!value) throw new Error(t("当前会话还没有可复制的回复。"));
          const copied = await copyTextToClipboard(value);
          if (!copied) throw new Error(t("复制提示词失败，请检查剪贴板权限。"));
          if (isActive()) showNotice(t("已复制"), AUTO_DISMISS_NOTICE_MS);
        }
      } else {
        if (home && resolved.draftId) {
          menuDraft.current = undefined;
          extensionDraftIds.set(draftKey, resolved.draftId);
        }
        await conversationApi.extensionCommand({ ...address, operation: 'execute', model: settings.model, home, nodeScope: !!modelNode, mode: commandMode,
          // The Planner may be idle while the rest of the graph is running.
          ...(speedCommand && runId && !runId.startsWith('pending-') && !modelNode
            ? { fastRunId: runId } : {}),
          ...(timeoutCommand && runId
            ? { timeoutRunId: runId, timeoutNodeSessionId: modelNode ? nodeSessionId : undefined } : {}),
          draftId: resolved.draftId, text: commandText });
        while (isActive()) {
          const state = await conversationApi.extensionCommand<StandaloneCommandState>({ ...address, operation: 'poll' });
          if (!isActive()) return "menu";
          applyEvents(state.events);
          if (state.status === 'failed') throw new Error(state.error);
          if (state.status === 'cancelled') return editorChanged || !isDraftCurrent() ? "menu" : "handled";
          if (state.status !== 'pending') break;
          await new Promise(resolve => setTimeout(resolve, 200));
        }
      }
      if (!isActive()) return "menu";
      if (speedCommand) setSpeedRevision(value => value + 1);
      if (command.name === "reload") setRefreshRevision(value => value + 1);
      return editorChanged || !isDraftCurrent() ? "menu" : "handled";
    } catch (error) {
      if (!isActive()) return "menu";
      throw error;
    } finally {
      if (active.current === session) closeSession();
    }
  };
  return { suggestions, argumentMode: !!argument || completeWebSearchLogin || completeAmbientHook, execute, ui, respond, notice,
    fastRevision: selectionRevision + speedRevision,
    fastAvailable: !commands || commands.commands.some(item => item.name === 'fast' && item.source === 'extension'),
    commandsLoading: commandCatalog.key === catalogKey && commandCatalog.loading,
    commandsError: commandCatalog.key === catalogKey ? commandCatalog.error : '',
    refreshCommands: () => { void loadCommandCatalog(true).catch(() => {}); },
    clearNotice, scopedModelsOpen, openScopedModels: () => setScopedModelsOpen(true), closeScopedModels: () => setScopedModelsOpen(false) };
}
