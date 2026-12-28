import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { t } from "../i18n";
import { availableCatalogModels, defaultRoleThinkingLevel, resolveModelThinkingLevel, roleModelConfig, updateRoleModelConfig } from "../modelConfig";
import type { PlanMode, ThinkingLevel } from "../types";
import { providerAuth } from "../services/providerAuth";
import { piExtensions } from "../services/piExtensions";
import { ambientApi } from "../services/backend/ambient";
import { conversationApi } from "../services/backend/conversation";
import type { HookDestination } from "../services/ambientHook";
import { copyTextToClipboard } from "../services/externalLink";
import { createUuid } from "../lib/uuid";
import { commandSubtitle, defaultAction, isSpeedAction, registration, taskCandidate, unavailableCommand } from "../services/extensionActions";
import { blockedCommands, canExpandWithoutCatalog, ComposerModels, extensionNotice, interactionKind, localAlias, mergeCommands, parseSlashCommand, slashQuery,
  type CommandInvocation, type ComposerModelPatch, type ExtensionAnswer, type ExtensionUIRequest, type PiCommandCatalog, type PluginTextSource } from "../services/composerCommands";
import type { ComposerDrafts, QueueOwner } from "../services/composerDrafts";
import type { CommandOpening } from "../services/apiContract.generated";
import { startVisibilityPolling } from "../services/visibilityPolling";
import { ApiRequestError, DesktopBackendError, isTransientReadError } from "../services/apiErrors";
import { subscribeCommandOpenings, subscribeRuntimeEventsStatus, isRuntimeEventsConnected } from "../services/runtimeEvents";
import { useStableCallback } from "./useStableCallback";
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

type CommandTarget = QueueOwner | { repository?: string; sessionRunId?: string; sessionId?: string };
type CommandAddress = CommandTarget & CommandInvocation;
type CommandSession = { address: CommandAddress; requests: ExtensionUIRequest[] };
type CommandCatalog = { catalog: PiCommandCatalog; target: CommandTarget; draftId?: string };
class CommandCatalogError extends Error {}

// Background reads may fail with arbitrary plugin or transport text. Only
// client-owned messages and typed, actionable failures belong in the composer.
function commandReadProblem(error: unknown): string | undefined {
  if (error instanceof CommandCatalogError) return error.message;
  if (error instanceof DesktopBackendError && error.kind === "closed") {
    return t("桌面后端已停止运行，请重启应用。");
  }
  if (!(error instanceof ApiRequestError)) return;
  switch (error.code) {
    case "PROTOCOL_MISMATCH": return t("应用与后端的接口版本不匹配，请重启后端并重新加载应用。");
    case "RUN_NOT_FOUND":
    case "PLANNER_INACTIVE": return t("会话已切换，请重试。");
    case "CAPACITY_EXCEEDED": return t("后端正在处理过多操作，请稍后重试。");
    case "RUN_LOOKUP_BUSY": return t("会话暂时繁忙，请稍后重试。");
  }
}
function catalogErrorMessage(error: unknown) {
  return commandReadProblem(error) ?? t("扩展指令加载失败，请重试。");
}
type CommandCatalogState = { key: string; result?: CommandCatalog; loading: boolean; error: string };
type StartCommandTurn = (opening: CommandOpening) => Promise<boolean>;
function validOpening(turn: CommandOpening) {
  return typeof turn?.instance === "string" && !!turn.instance && typeof turn.ticket === "string" &&
    !!turn.ticket && typeof turn.goal === "string" &&
    (turn.images === undefined || (Array.isArray(turn.images) && turn.images.every(image =>
      image?.type === "image" && typeof image.mimeType === "string" && typeof image.data === "string"))) &&
    (!!turn.goal.trim() || !!turn.images?.length);
}
const isCommandCatalog = (value: PiCommandCatalog | null | undefined): value is PiCommandCatalog =>
  typeof value?.instance === 'string' && !!value.instance.trim() && Array.isArray(value.commands) && value.commands.every(command =>
    typeof command?.name === 'string' && !!command.name && (command.source === undefined || typeof command.source === 'string')
    && (command.description === undefined || typeof command.description === 'string'));
const AUTO_DISMISS_NOTICE_MS = 4000;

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
  await Promise.all(requests.filter(request => interactionKind(request.method) === "dialog").map(request =>
    answerDialog(address, request.id, { cancelled: true }).catch(() => {})));
}

export function useComposerCommands({ text, repository, runId, node, nodeSessionId, isMerger, liveOwner, planMode, conversationModel, drafts, draftKey, setText, idle, receive }: {
  text: string; repository?: string; runId?: string; node?: string; nodeSessionId?: string; isMerger: boolean; planMode?: PlanMode; conversationModel?: boolean;
  liveOwner?: QueueOwner | null;
  drafts: ComposerDrafts; draftKey: string; idle: boolean;
  receive?: StartCommandTurn;
  setText: (text: string, caret?: number) => void;
}) {
  const context = useContext(ComposerModels);
  const commandMode = planMode ?? context?.snapshot.planType;
  const role = isMerger || node || commandMode === "serial" ? "nodeAgent" : "planner";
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
  const settings = effectiveConfig ? roleModelConfig(effectiveConfig, isMerger ? "merger" : role, context?.envOverrides)
    : { model: "", thinkingLevel: defaultRoleThinkingLevel(role) };
  const home = liveOwner === undefined && !runId && !node ? drafts.home(draftKey) : undefined;
  const direct = useMemo(() => liveOwner === undefined && runId && !runId.startsWith("pending-") &&
    commandMode === "serial" && nodeSessionId && !modelNode && !isMerger
    ? { sessionRunId: runId, sessionId: nodeSessionId } : undefined,
    [liveOwner, runId, nodeSessionId, commandMode, modelNode, isMerger]);
  const [openingHome, setOpeningHome] = useState<{ key: string; id: string }>();
  const idleOwner = useMemo(() => direct ?? (liveOwner === undefined && runId && !runId.startsWith("pending-") &&
    !isMerger && commandMode === "graph" && (modelNode ? !!nodeSessionId : !node && !nodeSessionId)
    ? { sessionRunId: runId, sessionId: nodeSessionId } : undefined),
    [direct, liveOwner, runId, node, nodeSessionId, modelNode, commandMode, isMerger]);
  const [refreshRevision, setRefreshRevision] = useState(0);
  const catalogKey = JSON.stringify([scopeKey, selectionRevision, settings.model, settings.thinkingLevel, refreshRevision]);
  const catalogIdentity = useRef(catalogKey);
  catalogIdentity.current = catalogKey;
  const [commandCatalog, setCommandCatalog] = useState<CommandCatalogState>({ key: catalogKey, loading: false, error: '' });
  const [speedRevision, setSpeedRevision] = useState(0);
  const catalogRequest = useRef<{ key: string; task: Promise<CommandCatalog | null> } | null>(null);
  const commands = commandCatalog.key === catalogKey ? commandCatalog.result?.catalog : undefined;
  const [ui, setUI] = useState<ExtensionUIRequest>();
  const [noticeState, setNoticeState] = useState<{
    text: PluginTextSource; severity?: ExtensionUIRequest["notifyType"]; autoDismissMs?: number; id: number;
  }>({ text: "", id: 0 });
  const notice = noticeState.text;
  const showNotice = useCallback((text: PluginTextSource, autoDismissMs?: number, severity?: ExtensionUIRequest["notifyType"]) => {
    setNoticeState(previous => ({ text, autoDismissMs, severity, id: previous.id + 1 }));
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
  const search = registration(commands, "search");
  const argumentInput = text.match(/^\/(\S+)[ \t]+([^\n]*)$/);
  const loginQuery = argumentInput && (argumentInput[1] === search?.name || defaultAction(argumentInput[1]) === "search")
    ? argumentInput[2].trim() : undefined;
  const completeAmbientHook = /^\/ambient[ \t]+(?:h|ho|hoo|hook)?$/.test(text)
    && !commands?.commands.some(c => c.name === "ambient");
  const completeWebSearchLogin = Boolean(search && argumentInput?.[1] === search.name && loginQuery !== undefined
    && loginQuery !== "login" && "login".startsWith(loginQuery.toLowerCase()));

  useEffect(() => {
    if (!noticeState.text || !noticeState.autoDismissMs) return;
    const timer = setTimeout(() => {
      setNoticeState(previous => (previous.id === noticeState.id ? { text: "", id: previous.id + 1 } : previous));
    }, noticeState.autoDismissMs);
    return () => clearTimeout(timer);
  }, [noticeState]);

  // Extension selection invalidates the loaded resources. Switching roles
  // only selects another runtime within the same project session.
  useLayoutEffect(() => {
    if (!home) return;
    if (home.revision !== undefined && home.revision !== selectionRevision && !home.used) {
      const instance = home.id;
      if (instance) void conversationApi.extensionCommand({ operation: 'release', repository: commandRepository, instance }).catch(() => {});
      home.reset();
    }
    home.revision = selectionRevision;
  }, [home, selectionRevision, commandRepository]);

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
        const catalog = await conversationApi.composerCommand({ ...target, operation: "catalog" });
        if (!isCommandCatalog(catalog) || "draftId" in catalog) throw new CommandCatalogError(t("扩展指令加载失败，请重试。"));
        return { catalog, target };
      }
      const read = (draftId?: string) => {
        const openingId = home && !draftId ? createUuid() : undefined;
        if (openingId) setOpeningHome({ key: catalogKey, id: "home:" + openingId });
        return conversationApi.extensionCommand({
          repository: commandRepository, model: settings.model, operation: 'catalog', nodeScope: !!modelNode, mode: commandMode,
          ...idleOwner,
          ...(idleOwner && modelNode ? { sessionNode: modelNode } : {}),
          ...(home ? { home: true, draftId, openingId, thinkingLevel: settings.thinkingLevel, refresh } : {}),
        });
      };
      const resolve = async () => {
        const owns = () => !home || (drafts.homeSessions.get(draftKey) === home && home.revision === selectionRevision);
        if (!owns()) return null;
        let draftId = home?.id;
        let catalog = await read(draftId);
        if (catalog?.draftExpired && home && draftId && owns()) {
          const used = home.used;
          home.reset();
          if (used) throw new CommandCatalogError(t('扩展会话已失效，请重新执行扩展指令。'));
          draftId = undefined;
          catalog = await read();
        }
        if (catalog?.draftExpired || !isCommandCatalog(catalog)) throw new CommandCatalogError(t("扩展指令加载失败，请重试。"));
        if (home && (!owns() || (draftId && draftId !== catalog.draftId) ||
            (catalog.draftId && catalog.draftId !== catalog.instance))) {
          if (!draftId && catalog.draftId === catalog.instance) {
            void conversationApi.extensionCommand({ operation: 'release', repository: commandRepository, instance: catalog.instance }).catch(() => {});
          }
          throw new CommandCatalogError(t("会话已切换，请重试。"));
        }
        if (home && catalog.draftId) {
          home.id = catalog.draftId;
          home.selected = commandMode;
        }
        const resident = catalog.instance.startsWith("resident:") ? idleOwner : undefined;
        return { catalog, target: { repository: commandRepository, ...resident }, draftId: catalog.draftId };
      };
      return home ? home.select(resolve) : resolve();
    })().then(result => {
      if (!current() || !result) return null;
      setCommandCatalog({ key: catalogKey, result, loading: false, error: '' });
      return result;
    }, error => {
      if (!current()) return null;
      setCommandCatalog({ key: catalogKey, loading: false, error: catalogErrorMessage(error) });
      throw error;
    }).finally(() => { if (catalogRequest.current?.task === task) catalogRequest.current = null; });
    catalogRequest.current = { key: catalogKey, task };
    return task;
  }, [catalogKey, runId, node, modelNode, commandRepository, settings.model, settings.thinkingLevel,
    draftKey, drafts, home, commandMode, selectionRevision, idleOwner]);
  const prepareHome = home && context?.ready && idle;
  useEffect(() => {
    if (prepareHome) void loadCommandCatalog().catch(() => {});
  }, [prepareHome, loadCommandCatalog]);

  // Pi can request input from session_start or a timer without ever running
  // a slash command. Observing a ticket does not consume it.
  const residentInstance = idleOwner && commands?.instance.startsWith("resident:") ? commands.instance : undefined;
  // The session owns the pending input. The editor can independently hold a draft.
  const listener = prepareHome && receive && commandRepository && !home.opening && home.selected === commandMode
    ? home.id : idle && receive && commandRepository ? idleOwner : undefined;
  const receiveTurn = useStableCallback((turn: CommandOpening, owner: string) =>
    owner === catalogKey && listener ? receive?.(turn) : undefined);
  // Don't repeatedly start plugins if a replacement dies before its first read.
  const recoveringHome = useRef<typeof home>(undefined);
  // A successful catalog read (including reopening /) restarts a stopped listener.
  useEffect(() => {
    if (!listener || !commandMode) return;
    let retired = false;
    let failures = 0;
    const current = () => !retired && catalogIdentity.current === catalogKey &&
      (!home || (drafts.homeSessions.get(draftKey) === home && home.id === listener &&
        home.selected === commandMode && !home.opening));
    const stop = startVisibilityPolling(async () => {
      if (!current()) return null;
      let turn: CommandOpening | null;
      try {
        turn = await conversationApi.extensionCommand(typeof listener === "string"
          ? { operation: "pending_opening", instance: listener, repository: commandRepository, mode: commandMode }
          : { operation: "pending_opening", ...listener, repository: commandRepository!, mode: commandMode });
      } catch (error) {
        if (!current()) return null;
        // Retry only observation, never a command, admission or cancellation.
        if (isTransientReadError(error)) return Math.min(1000 * 2 ** failures++, 10000);
        if (!(error instanceof ApiRequestError)) throw error;
        if (error.code === "RUN_NOT_FOUND") return null;
        if (!home || error.code !== "NOT_FOUND") throw error;
        if (active.current || catalogRequest.current || document.hidden) return 1000;

        // Don't drop used plugin state silently. Keep its id for explicit
        // revalidation, but don't let the next send skip that check.
        if (home.used || recoveringHome.current === home) {
          home.selected = undefined;
          setCommandCatalog({ key: catalogKey, loading: false, error: t("扩展会话已失效，请重新执行扩展指令。") });
        } else {
          recoveringHome.current = home;
          home.reset();
          setCommandCatalog({ key: catalogKey, loading: false, error: "" });
          void loadCommandCatalog().catch(() => {});
        }
        return null;
      }
      if (!current()) return null;
      failures = 0;
      if (home) recoveringHome.current = undefined;
      if (!turn || active.current || document.hidden) return isRuntimeEventsConnected() ? 10000 : 1500;
      if (!validOpening(turn) || (home && turn.instance !== listener)) {
        throw new CommandCatalogError(t("扩展返回的消息无效，未发送。"));
      }
      const dispatch = receiveTurn(turn, catalogKey);
      if (!dispatch) return null;
      if (home) home.opening = turn.ticket;
      let accepted = false;
      try {
        accepted = await dispatch;
      }
      finally {
        if (!accepted && home?.opening === turn.ticket) {
          home.reset();
          await conversationApi.extensionCommand({ operation: "release", repository: commandRepository, instance: turn.instance });
        } else if (!accepted && idleOwner) {
          await conversationApi.extensionCommand({ ...idleOwner, operation: "cancel", commandId: turn.ticket,
            repository: commandRepository, instance: turn.instance });
        }
      }
      return null;
    }, 0, document, Infinity, error => {
      if (!current()) return;
      const message = commandReadProblem(error) ?? t("无法检查扩展消息，请打开 / 菜单重试。");
      showNotice(message, undefined, "warning");
    });
    const offOpening = subscribeCommandOpenings(stop.wake);
    const offTransport = subscribeRuntimeEventsStatus(stop.wake);
    return () => { retired = true; offOpening(); offTransport(); stop(); };
  }, [home, idleOwner, listener, commandRepository, commandMode, drafts, draftKey, catalogKey, commands,
    loadCommandCatalog, receiveTurn, showNotice]);

  const sessionForSend = async () => {
    if (!home) return;
    if (!prepareHome && !home.id && !catalogRequest.current) return;
    if (home.id && home.selected === commandMode && !catalogRequest.current) return home.id;
    const resolved = await loadCommandCatalog();
    if (!resolved || drafts.homeSessions.get(draftKey) !== home) throw new CommandCatalogError(t("会话已切换，请重试。"));
    return resolved.draftId;
  };
  const query = slashQuery(text, commands);
  const menu = argument ? "models" : query !== undefined || loginQuery !== undefined ? "commands" : null;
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
        const model = catalog?.models.find(item => `${item.provider}/${item.id}` === settings.model);
        const current = resolveModelThinkingLevel(role, settings.thinkingLevel, model);
        const ranked = (model?.thinkingLevels ?? [])
          .map(level => ({ level, score: scoreMatch(level, query) }))
          .filter(item => item.score > 0);
        if (query) ranked.sort((a, b) => b.score - a.score || a.level.length - b.level.length);
        return ranked.map(({ level, score }) => ({
          title: level, subtitle: current === level ? t("当前") : settings.model,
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
    const loginName = `${search?.name} login`;
    const loginSuggestion = (score: number) => ({
      title: `/${loginName}`, subtitle: t("配置网页搜索 API 密钥"), value: `/${loginName}`, score,
    });
    if (completeWebSearchLogin) return [loginSuggestion(1)];
    if (completeAmbientHook && canAuthorHook) return [{ title: "/ambient hook", subtitle: t("编写项目事件 Hook"), value: "/ambient hook ", score: 1 }];

    if (query === undefined) return [];
    const matched = mergeCommands(commands?.commands ?? [])
      .filter(command => (!modelNode || (command.name !== "name" && command.action !== "task" && command.action !== "jobs"))
        && (!isMerger || !["model", "thinking"].includes(command.name)) && (canAuthorHook || command.name !== "ambienthook" || command.source === "extension"))
      .map(command => ({
        title: `/${command.name}`, subtitle: commandSubtitle(command),
        value: `/${command.name} `, score: scoreMatch(command.name, query),
      }));
    if (search) matched.push(loginSuggestion(scoreMatch(loginName, query)));
    if (query) matched.sort((a, b) => b.score - a.score || a.title.length - b.title.length);
    return matched.filter(item => item.score > 0);
  }, [text, query, catalog, commands, role, settings.model, settings.thinkingLevel, modelNode, isMerger, search, completeWebSearchLogin, completeAmbientHook, canAuthorHook]);

  const respond = async (id: string, response: ExtensionAnswer) => {
    const session = active.current;
    // Dialog IDs need not be unique across invocations.
    if (!session || ui?.id !== id || session.requests[0] !== ui) return;
    await answerDialog(session.address, id, response);
    session.requests.shift();
    if (active.current === session) setUI(session.requests[0]);
  };

  // Keep skills, templates, paths, and unrecognized slash text on the normal, durable prompt-submission path.
  const execute = async (text: string, options?: {
    hasAttachment?: boolean; busy?: boolean; isDraftCurrent?: () => boolean; fromFastToggle?: boolean; pasted?: boolean;
    startTurn?: StartCommandTurn;
  }): Promise<"prompt" | "literal" | "handled" | "submitted" | "menu"> => {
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
    const toggle = options?.fromFastToggle ? await waitInView(loadCommandCatalog()) : undefined;
    if (options?.fromFastToggle) {
      if (!toggle || !isCatalogCurrent()) return "menu";
      const speed = registration(toggle.catalog, "speed");
      if (!speed) throw new Error(unavailableCommand("speed", false));
      text = `/${speed.name} ${text}`;
    }
    const parsed = parseSlashCommand(text);
    const alias = parsed && localAlias(parsed);
    const lookup = alias ? await waitInView(loadCommandCatalog()) : toggle;
    if (alias && (!lookup || !isCatalogCurrent())) return "menu";
    const local = alias && !lookup?.catalog.commands.some(item => item.name === parsed?.name);
    if (local && commands?.commands.some(item => item.name === parsed?.name)) {
      throw new CommandCatalogError(t("会话已切换，请重试。"));
    }
    const command = local ? alias : parsed;
    if (!command || command.name.startsWith("skill:")) return "prompt";
    const needsMatch = !canExpandWithoutCatalog(command.name);
    // A quick submit may overtake the catalog requested by typing '/'. Join
    // that lookup, but never run an unregistered path as a Pi command.
    if (needsMatch && view.extension !== command.name && catalogRequest.current?.key !== catalogKey &&
        !commands?.commands.some(item => item.name === command.name)) return "literal";
    // A draft may be editable before the writer is addressable. Never fall
    // through to a standalone command, or rename/change models on a preview.
    if (liveOwner === null) throw new CommandCatalogError(t("会话已切换，请重试。"));
    const ensureNoAttachment = () => {
      if (options?.hasAttachment) throw new Error(t("Pi 指令不能携带附件，请先移除附件。"));
    };
    if (blockedCommands.has(command.name.toLowerCase())) {
      if (command.args) return "prompt";
      throw new Error(t("此指令由 Pi^n 管理，不支持在输入框中执行。"));
    }
    if (local && command.name === "ambienthook") {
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
      // A separate writer may already own the view. Both local spellings
      // consume the submitted draft, unlike a same-named Pi command.
      return "submitted";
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
      let patch: ComposerModelPatch;
      if (command.name === "model") {
        const matches = availableCatalogModels(fresh).filter(model => `${model.provider}/${model.id}` === command.args || model.id === command.args);
        if (matches.length !== 1) throw new Error(t("请选择唯一且可用的 provider/model。"));
        const selected = matches[0];
        const modelKey = `${selected.provider}/${selected.id}`;
        patch = context.envOverrides[`${role}Thinking`] ? { model: modelKey } : {
          model: modelKey,
          thinkingLevel: resolveRememberedThinkingLevel(selected)
            ?? resolveModelThinkingLevel(role, settings.thinkingLevel, selected),
        };
      } else {
        const supported = fresh.models.find(model => `${model.provider}/${model.id}` === settings.model)?.thinkingLevels;
        if (!supported?.length) throw new Error(t("无法读取当前模型的思考等级，请刷新 Provider 配置。"));
        if (!supported.includes(command.args as ThinkingLevel)) throw new Error(t("当前模型不支持此思考等级。"));
        patch = { thinkingLevel: command.args as ThinkingLevel };
      }
      await context.save({ runId, node: modelNode, role }, patch);
      if (command.name === "thinking" && settings.model && patch.thinkingLevel) {
        rememberModelThinkingLevel(settings.model, patch.thinkingLevel);
      }
      if (isCurrent()) showNotice(t("已更新当前会话配置；正在执行的调用保持不变，后续调用使用新配置。"), AUTO_DISMISS_NOTICE_MS);
      return isDraftCurrent() ? "handled" : "menu";
    }
    const requiresHistory = command.name === "compact"
      || (!command.args && ["session", "stats", "copy"].includes(command.name));
    const findCommand = (items: PiCommandCatalog['commands']) => items.find(item => item.name === command.name);
    const defaultHint = defaultAction(command.name);
    const cachedMatch = commands && findCommand(commands.commands);
    // Repeated submits of a recognized command must not leak its arguments
    // into a prompt when a refresh drops that command from the menu.
    if (cachedMatch && cachedMatch.source !== "prompt") view.extension = command.name;
    const knownExtensionCommand = view.extension === command.name;
    const requiresCommand = requiresHistory || !!defaultHint || !!lookup || knownExtensionCommand;
    if (liveOwner === undefined && commands && !commandCatalog.loading && !requiresCommand) return "prompt";
    const hadDraft = home?.used;
    let resolved: CommandCatalog | null;
    try {
      resolved = lookup ?? await waitInView(loadCommandCatalog());
    } catch (error) {
      if (!isCatalogCurrent()) return 'menu';
      if (error instanceof CommandCatalogError) throw error;
      if (liveOwner !== undefined || idleOwner || requiresCommand || hadDraft || needsMatch) {
        throw new Error(catalogErrorMessage(error));
      }
      return "prompt";
    }
    if (!resolved || !isCatalogCurrent()) return 'menu';
    const available = resolved.catalog;
    const registeredItem = findCommand(available.commands);
    const registered = registeredItem && registeredItem.source !== "prompt";
    const action = registeredItem?.source === "extension" ? registeredItem.action : undefined;
    if (cachedMatch && registered && cachedMatch.action !== action) {
      throw new Error(t("会话已切换，请重试。"));
    }
    if (options?.pasted && action !== "task") return "literal";
    if (!registeredItem) {
      if (defaultHint && registration(available, defaultHint)) {
        throw new Error(t("Pi 已分配其他调用名，请从 / 菜单选择指令。"));
      }
      const diagnostic = unavailableCommand(defaultHint, !!modelNode);
      if (diagnostic) throw new Error(diagnostic);
    }
    if (action === "task") {
      if (modelNode) throw new Error(unavailableCommand(action, true));
      ensureNoAttachment();
      if (!command.args) { setText(`/${command.name} `); return "menu"; }
      if (options?.busy) throw new Error(t("请等待当前任务结束后再使用 /{0}。", command.name));
      return "prompt";
    }
    if (action === "jobs") {
      if (modelNode) throw new Error(unavailableCommand(action, true));
      if (runId && liveOwner === undefined && !available.instance.startsWith("resident:") &&
          (options?.busy || /^stop(?:\s|$)/i.test(command.args))) {
        throw new Error(t("扩展指令加载失败，请重试。"));
      }
    }
    const speedCommand = isSpeedAction(action);
    const timeoutCommand = action === "timeout";
    const live = "runId" in resolved.target;
    if (((live || residentInstance) && commands && commands.instance !== available.instance) || (knownExtensionCommand && !registered)) {
      throw new Error(t("会话已切换，请重试。"));
    }
    if (!registered && !requiresHistory) return needsMatch && !registeredItem ? "literal" : "prompt";
    if (registered) view.extension = command.name;
    const commandText = text;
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
        const kind = interactionKind(event.method);
        if (kind === "dialog") session.requests.push(event);
        else if (kind === "write") {
          if (!options?.fromFastToggle && isDraftCurrent()) { editorChanged = true; setText(event.text ?? "", event.caret); }
        } else if (kind === "notice" || event.type === "extension_error") {
          const { severity, autoDismissMs } = extensionNotice(event);
          // The bolt confirms success itself. Warnings and errors still need a receipt.
          if (!options?.fromFastToggle || severity !== "info") {
            showNotice(event.message ?? event.error ?? "", autoDismissMs, severity);
          }
        } else if (!live && !resolved.draftId && !("sessionRunId" in address)) {
          // A one-shot, idle command worker has no surviving session view.
          if (event.method === "setStatus" && event.statusText) showNotice(event.statusText);
          else if (event.method === "setWidget" && event.widgetLines?.length) showNotice(event.widgetLines);
        }
      }
      if (session.requests.length) setUI(session.requests[0]);
    };
    try {
      if ("runId" in address) {
        // An abandoned invocation keeps draining only its own dialogs. Join an
        // in-flight poll before the final drain of events preceding the ack.
        const events = conversationApi.composerEvents(address,
          batch => isActive() ? applyEvents(batch) : cancelDialogs(address, batch));
        const timer = setInterval(() => {
          void events.poll().catch(() => { if (!isActive()) clearInterval(timer); });
        }, 200);
        const result = await waitInView(conversationApi.composerCommand({ ...address, operation: "execute", text: commandText })
          .finally(() => clearInterval(timer)).then(async result => {
            await events.finish().catch(error => {
              if (isActive()) showNotice(String(error));
            });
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
          home.used = true;
        }
        await conversationApi.extensionCommand({ ...address, operation: 'execute', model: settings.model, home: !!home, nodeScope: !!modelNode, mode: commandMode,
          // The Planner may be idle while the rest of the graph is running.
          ...(speedCommand && runId && !runId.startsWith('pending-') && !modelNode
            ? { fastRunId: runId } : {}),
          ...(timeoutCommand && runId
            ? { timeoutRunId: runId, timeoutNodeSessionId: modelNode ? nodeSessionId : undefined } : {}),
          draftId: resolved.draftId, text: commandText });
        while (isActive()) {
          const state = await conversationApi.extensionCommand({ ...address, operation: 'poll' });
          if (!isActive()) return "menu";
          applyEvents(state.events);
          if (state.status === 'failed') throw new Error(state.error);
          if (state.status === 'cancelled') return editorChanged || !isDraftCurrent() ? "menu" : "handled";
          if (state.opening) {
            const turn = state.opening;
            const owns = home ? home.id && drafts.homeSessions.get(draftKey) === home &&
              home.selected === commandMode && home.id === resolved.draftId : "sessionRunId" in address;
            if (!owns || !options?.startTurn || state.status !== "complete" ||
                !isCatalogCurrent() || editorChanged || !validOpening(turn) || turn.instance !== address.instance) {
              throw new CommandCatalogError(t("会话已切换，请重试。"));
            }
            // The first real Pi input takes over this invocation. Navigation
            // during Run admission must not cancel it as an abandoned dialog.
            active.current = null;
            setUI(undefined);
            if (home) home.opening = turn.ticket;
            let accepted = false;
            try {
              accepted = await options.startTurn(turn);
              return accepted ? "handled" : "menu";
            } finally {
              if (!accepted) {
                if (home?.opening === turn.ticket) home.reset();
                await cancelDialogs(home ? address : { ...address, commandId: turn.ticket }, []);
              }
            }
          }
          if (state.status !== 'pending') break;
          await new Promise(resolve => setTimeout(resolve, 200));
        }
      }
      if (!isActive()) return "menu";
      if (speedCommand) setSpeedRevision(value => value + 1);
      if (action === "refresh") setRefreshRevision(value => value + 1);
      return editorChanged || !isDraftCurrent() ? "menu" : "handled";
    } catch (error) {
      if (!isActive()) return "menu";
      throw error;
    } finally {
      if (active.current === session) closeSession();
    }
  };
  return { suggestions, query, argumentMode: !!argument || completeWebSearchLogin || completeAmbientHook, execute, ui, respond, notice,
    noticeSeverity: noticeState.severity,
    sessionForSend, homeId: home?.selected === commandMode ? home?.id : undefined,
    displayHome: home?.id ?? (openingHome?.key === catalogKey && commandCatalog.loading ? openingHome.id : undefined),
    commandRepository, commandMode,
    fastRevision: selectionRevision + speedRevision,
    taskCandidate: (name: string) => taskCandidate(commands, name),
    fastAvailable: !commands || !!registration(commands, 'speed'),
    commandsLoading: commandCatalog.key === catalogKey && commandCatalog.loading,
    commandsError: commandCatalog.key === catalogKey ? commandCatalog.error : '',
    refreshCommands: () => { void loadCommandCatalog(true).catch(() => {}); },
    clearNotice, scopedModelsOpen, openScopedModels: () => setScopedModelsOpen(true), closeScopedModels: () => setScopedModelsOpen(false) };
}
