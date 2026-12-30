import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { AlertTriangle, LoaderCircle, X } from "lucide-react";
import { motion, AnimatePresence } from "motion/react";
import { t, localizeError } from "./i18n";
import { emptySnapshot, type LocalFileRequest, type OpenWorkspaceFileRequest } from "./types";
import { ModalHost, type WorkbenchModal } from "./app/ModalHost";
import type { ConfirmModalState } from "./components/modals/ConfirmModal";
import { RuntimeController } from "./app/RuntimeController";
import { SidebarContainer } from "./app/SidebarContainer";
import { runHasActiveExecutions } from "./lib/runPhase";
import { conversationApi } from "./services/backend/conversation";
import { runQueries } from "./services/backend/runs";
import { fileApi } from "./services/backend/files";
import { graphApi } from "./services/backend/graph";
import { plannerApi } from "./services/backend/planner";
import { providerAuth } from "./services/providerAuth";
import { ComposerModels } from "./features/conversation/composerModels";
import { useWorkbenchSession, WorkbenchSessionContext } from "./hooks/useWorkbenchSession";
import { landingDraftKey } from "./services/landingDraft";
import { applyAccentColor, useAccentColor, useCompileModeHidden, useCustomAccentHex, useCustomAccentSecondaryHex, useCustomLandingBackground, useLandingBackground } from "./services/displayPreferences";
import { DesktopTitlebar, useDesktopTitlebar } from "./components/layout/DesktopTitlebar";
import { UpdateBanner } from "./components/UpdateBanner";
import { ConversationBranches } from "./components/ConversationBranches";
import { SessionLandingView } from "./components/views/LandingView";
import { SubmissionErrorContext, WorkspaceBannerContext } from "./components/ui/prompt-input/shared";
import { lazySurface } from "./components/ui/lazySurface";
import { FloatingPathsBackground } from "./components/ui/floating-paths";
import { TerminalDockBoundary } from "./components/terminal/TerminalDockBoundary";
import { WorkspaceTerminalContext } from "./hooks/useWorkspaceTerminals";
import { useAppUpdater } from "./hooks/useAppUpdater";
import { useSnapshotState } from "./hooks/useSnapshotState";
import { useConversationWorkbench } from "./features/conversation/useConversationWorkbench";
import { useDirectStart } from "./features/direct/useDirectStart";
import { usePlannerLifecycle } from "./hooks/usePlannerLifecycle";
import { useConversationControls } from "./features/conversation/useConversationControls";
import type { WorkbenchAction } from "./services/runControls";
import { useRunInterrupt } from "./features/conversation/useRunInterrupt";
import { useConversationOpening } from "./hooks/useConversationOpening";
import { useStableCallback } from "./hooks/useStableCallback";
import { useWorkspaceRunIndex } from "./hooks/useWorkspaceRunIndex";
import { useWorkbenchLoading } from "./hooks/useWorkbenchLoading";
import { preloadWorkbench } from "./hooks/workbenchLoader";
import { useAmbientHookAuthor } from "./features/ambientHooks/useAmbientHooks";
import { useConversationActions } from "./features/conversation/useConversationActions";
import { useConversationSession, workbenchKeyFor } from "./features/conversation/useConversationSession";
import { useMessageActions } from "./features/conversation/useMessageActions";
import { useRunReceipts } from "./features/conversation/useRunReceipts";
import { useRunForeground } from "./hooks/useRunForeground";
import { useRepositoryStatus } from "./hooks/useRepositoryStatus";
import { useGraphActions } from "./features/planner/useGraphActions";
import { usePlannerSession } from "./features/planner/usePlannerSession";
import { useSettings, useSettingsActions } from "./features/settings/useSettings";
import { WorkspaceStore } from "./features/workspace/workspaceStore";
import { useWorkspaceActions } from "./features/workspace/useWorkspaceActions";
import { useWorkspaceBootstrap } from "./features/workspace/useWorkspaceBootstrap";

const LandingChangesPane = lazySurface("LandingChangesPane",
  () => import("./components/changes/LandingChangesPane"),
  ({ review }, retry) => <div className="floating-error-banner-container">
    <div role="alert" className="workbench-module-status is-error">
      {t("无法加载本地变更。")}
      <button type="button" onClick={retry}>{t("重试")}</button>
      <button type="button" onClick={review.onClose} aria-label={t("关闭文件变更")}><X size={14} /></button>
    </div>
  </div>,
);

const layoutFocusContainerSelector = ".main, .main-view-stage, .workspace-view-wrapper, .workbench, .initial-query-scroll";

function handleLayoutEnterKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
  if (event.key !== "Enter" || event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  if (!target.matches(layoutFocusContainerSelector)) return;
  // WebView2 can promote a clicked scroll surface to the layout focus host.
  // Enter has no action there, and leaving that focus active paints a frame
  // around the whole workspace in the native client.
  event.preventDefault();
  (document.activeElement instanceof HTMLElement ? document.activeElement : target).blur();
}

export default function App() {
  const landingBackground = useLandingBackground();
  const customLandingBackground = useCustomLandingBackground();
  const accentColor = useAccentColor();
  const customAccentHex = useCustomAccentHex();
  const customAccentSecondaryHex = useCustomAccentSecondaryHex();
  useEffect(() => {
    applyAccentColor(accentColor, customAccentHex, customAccentSecondaryHex);
  }, [accentColor, customAccentHex, customAccentSecondaryHex]);
  useEffect(() => {
    if (typeof document === "undefined") return;
    const syncVisibility = () => {
      document.documentElement.classList.toggle("window-inactive", document.hidden);
    };
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    return () => {
      document.removeEventListener("visibilitychange", syncVisibility);
      document.documentElement.classList.remove("window-inactive");
    };
  }, []);
  const [state, , snapshots] = useSnapshotState(emptySnapshot);
  const updater = useAppUpdater({ scheduleStartupCheck: true });
  const [workspaceStore] = useState(() => new WorkspaceStore());
  const settings = useSettings(workspaceStore, state.runId);
  const { config, dataPath, envOverrides, isBootstrapReady } = settings;
  const index = useWorkspaceRunIndex(snapshots, state);
  const runs = { config, snapshots, index };
  const foreground = useRunForeground(snapshots, runQueries.navigationSnapshot);
  const { error, setError, busy, loadingRunId, foregroundGeneration, retire } = foreground;
  const repository = useRepositoryStatus(config.repository);
  const { repositoryStatus, repositoryBlocked, readLocalStatus } = repository;
  const [modal, setModal] = useState<WorkbenchModal>(null);
  const [confirmModal, setConfirmModal] = useState<ConfirmModalState | null>(null);
  const closeDialogs = () => { setModal(null); setConfirmModal(null); };

  const [isInitialViewReady, setIsInitialViewReady] = useState(false);
  const workbench = useConversationWorkbench(state);
  const { starts, routeType, planMode, backendPlanning, active, directStarting } = workbench;
  const planner = usePlannerSession(state, {
    ...runs, workbench, plannerQueries: runQueries, busy, setError,
  }, isInitialViewReady);
  const { isPlanning, recoveredPlanning, failedPlanning } = planner;
  const isAgentWorking = active || directStarting || isPlanning || backendPlanning;
  const interruptRun = useRunInterrupt(state, workbench, snapshots, conversationApi, foreground,
    routeType === "serial" ? undefined : planner);
  const receipts = useRunReceipts(runs, foreground, conversationApi, starts.hasAttachedRequest);
  const { retryResume, publishRunReceipt } = receipts;
  const session = useConversationSession(state, {
    ...runs, foreground, closeDialogs, workbench,
    fallbackRunId: planner.plannerRunId || recoveredPlanning?.runId || failedPlanning?.runId || state.planning?.runId,
    fallbackGoal: state.planning?.goal || recoveredPlanning?.goal,
    onDetach: planner.detach, onSelect: planner.select,
  }, dataPath);
  const { isSidebarReady, supportsAmbientHooks, desktopBackend, retryDesktopBackend, hostPreflight,
    recheckingHostPreflight, gitBootstrap, handleRetryGitBootstrap, recheckHostPreflight } = useWorkspaceBootstrap(
    workspaceStore, settings, { snapshots, index, setError, retire, workbench }, planner.planningRecovery, session.resetSessionMessages, setIsInitialViewReady,
  );
  const workspace = useWorkspaceActions(workspaceStore, settings, {
    snapshots, index, foreground, repositoryStatus, setConfirmModal,
  }, session, planner.planningRecovery);
  const { workspaceTerminals, localProject, closeLocalChanges } = workspace;
  const stageRef = useRef<HTMLDivElement>(null);
  const [bannerHost, setBannerHost] = useState<HTMLDivElement | null>(null);
  const settingsActions = useSettingsActions(settings, {
    setModal, setError, publishRunReceipt, foregroundGeneration,
    detachForeground: session.detachForeground, navigationPending: loadingRunId !== null,
  });

  // A recovered Planner turn must not lock the composer: the user may still
  // steer the live process or send a follow-up once the turn settles.
  const navigationPending = loadingRunId !== null && loadingRunId !== state.runId;
  // Navigation pending already locks the retained workbench via `inert`, so do
  // not toggle `locked` during a conversation switch (which briefly dims the
  // composer and buttons to their disabled opacity and causes a visible flash).
  const locked = busy || repositoryBlocked;
  const isLandingView = !state.runId && state.graph.nodes.length === 0 &&
    !isPlanning &&
    !recoveredPlanning &&
    !failedPlanning &&
    state.phase !== "planning_failed";
  // The picker already knows the restriction before the first status poll.
  const directOnly = repositoryStatus?.directOnly ?? workspaceStore.findProject(config.repository)?.directOnly;
  const compileError = directOnly ? t("系统桌面仅支持 Direct 模式。要使用 Compile，请选择具体的项目文件夹。") : undefined;
  const home = useWorkbenchSession(session.workbenchRefs, config, envOverrides, planMode,
    isLandingView && isBootstrapReady && !repositoryBlocked);
  const { preflight, openConversation, opening, cancelSelection } = useConversationOpening({
    home, runId: state.runId, workbench, config, foreground, onHomeSelection: preloadWorkbench,
    envOverrides, repositoryStatus, compileError, setModal, getCatalog: providerAuth.getCachedCatalog,
  });
  const launch = { ...runs, session, foreground, preflight, isBootstrapReady, publishRunReceipt };
  const startDirect = useDirectStart({
    ...launch, starts, conversation: conversationApi,
    setGoal: workbench.setGoal, setSelected: workbench.setSelected, setRouteType: workbench.setRouteType,
  });
  const { startPlanGoal, continuePlanner } = usePlannerLifecycle({
    ...launch, state, planner, planning: plannerApi, snapshotForRun: runQueries.snapshotForRun,
  });
  const loading = useWorkbenchLoading(isLandingView && !opening, navigationPending);
  const { Workbench, workbenchLoadFailed, waitingForConversation, showLandingView, showWorkbenchLoadStatus } = loading;
  const conversation = useConversationActions({
    state, snapshots, index, foreground, session, activePreview: isPlanning || !!recoveredPlanning, settings, workspace, workbench: loading,
    setConfirmModal, setModal, publishRunReceipt,
  });
  const inherited = useMemo(() => state.events.find(event => event.type === "conversation_branched"), [state.events]);
  const allowCompileBranch = !useCompileModeHidden() && !directOnly;
  const branches = useMemo(() => state.planType === "serial"
    ? { runId: state.runId, inherited, branch: conversation.branchRun, allowCompile: allowCompileBranch }
    : inherited ? { runId: state.runId, inherited } : null,
    [state.planType, state.runId, inherited, conversation.branchRun, allowCompileBranch]);
  const controls = useConversationControls(state, workbench, session.composerDrafts, {
    config, snapshots, foreground, repository, publishRunReceipt, conversation: conversationApi, interruptRun,
  });
  const graph = useGraphActions(state, workbench, {
    ...runs, setError, setModal, commands: graphApi, ports: controls.ports,
    dialog: modal === "editor" || modal === "approval" ? modal : null,
  });
  const control = (action: WorkbenchAction, extra?: { node?: string }) =>
    action === "resume_node" ? controls.resumeNode(extra?.node) : graph.control(action, extra);
  const messages = useMessageActions(state, {
    ...runs, foreground, repository, receipts, conversation: conversationApi,
  }, planner, session, startPlanGoal, startDirect, isBootstrapReady);
  const { retryPlannerReplacement } = messages;
  const authorHook = useAmbientHookAuthor(state, setError, routeType, startDirect, messages.send);
  const sendOpening = useStableCallback((val: string, options?: Parameters<typeof openConversation>[1]) =>
    openConversation(val, options, {
      serial: startDirect,
      graph: ({ workbench, ...input }, preview) =>
        startPlanGoal({ ...input, target: { kind: "new", mode: "graph", workbench } }, preview),
    }));
  const openEditor = useStableCallback(() => setModal("editor"));
  const { openApproval } = graph;
  const openFile = useStableCallback(async (request: OpenWorkspaceFileRequest | LocalFileRequest) => {
    try {
      await fileApi.openWorkspaceFile(request);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      setError(t("无法打开文件：{0}", localizeError(detail)));
    }
  });
  const localReview = useMemo(() => localProject && ({
    project: localProject, onOpenFile: openFile, onClose: closeLocalChanges,
  }), [localProject, openFile, closeLocalChanges]);
  const openHookManager = useStableCallback(() => setModal("hooks"));
  const handleOpenSearch = useStableCallback(() => {
    setModal("search");
  });

  const approve = () => graph.control("approve");
  const saveGraph = graph.save;
  const saveConfig = useStableCallback(settingsActions.handleSaveConfig);

  const desktopTitlebar = useDesktopTitlebar();
  const isMacosDesktop = desktopTitlebar.platform === "macos";
  const isWindowsDesktop = desktopTitlebar.platform === "windows";

  // Model consumers need the route and node overrides, not live output or sidebar activity.
  const save = useStableCallback(settingsActions.saveComposerModels);
  const rename = useStableCallback(conversation.renameComposerConversation);
  const composerModels = useMemo(() => ({
    config, snapshot: { planType: state.planType, nodes: state.nodes }, envOverrides, ready: isBootstrapReady,
    navigationPending, compileError, save, rename, supportsAmbientHooks, authorHook, hookIndex: index, openHookRun: conversation.handleLoadRun,
  }), [config, state.planType, state.nodes, envOverrides, isBootstrapReady, navigationPending, compileError, save, rename, supportsAmbientHooks, authorHook, index, conversation.handleLoadRun]);

  return (
    <ComposerModels.Provider value={composerModels}>
    <RuntimeController
      snapshots={snapshots}
      index={index}
      enabled={isBootstrapReady}
      viewedRunId={state.runId}
      viewedPhase={state.phase}
      viewedHasActiveExecutions={runHasActiveExecutions(state)}
      livePlannerRunId={isPlanning ? planner.plannerRunId : ""}
      onOpenNotificationRun={conversation.handleOpenNotificationRun}
    />
    <SubmissionErrorContext.Provider value={setError}>
    <WorkspaceTerminalContext.Provider value={workspaceTerminals.control}>
      <div className={`app-background-root${desktopTitlebar.visible ? " has-desktop-titlebar" : ""}`}>
        {desktopTitlebar.visible && desktopTitlebar.platform && (
          <DesktopTitlebar
            platform={desktopTitlebar.platform}
            isMaximized={desktopTitlebar.isMaximized}
            onMinimize={desktopTitlebar.onMinimize}
            onToggleMaximize={desktopTitlebar.onToggleMaximize}
            onClose={desktopTitlebar.onClose}
          />
        )}
        <div className={`app-shell ${showLandingView ? "landing-active" : ""}${isMacosDesktop ? " is-tauri-macos" : ""}${isWindowsDesktop ? " is-tauri-windows" : ""}`}>
          <SidebarContainer
            workspace={workspaceStore}
            index={index}
            snapshots={snapshots}
            ambientHooksReady={isInitialViewReady && supportsAmbientHooks}
            activeRepo={config.repository}
            readLocalStatus={readLocalStatus}
            onSelectProject={workspace.selectProject}
            onOpenProject={workspace.openProject}
            onOpenLocalChanges={workspace.openLocalChanges}
            isOpeningProject={workspace.isOpeningProject}
            onRemoveProject={workspace.removeProject}
            onArchiveProject={workspace.archiveProject}
            onUnarchiveProject={workspace.unarchiveProject}
            onReorderProjects={workspace.reorderProjects}
            openedProjectSeq={workspace.openedProjectSeq}
            isReady={isSidebarReady}
            currentRunId={state.runId}
            loadingRunId={loadingRunId}
            onLoadRun={conversation.handleLoadRun}
            onCopyRunPrompt={conversation.copyRunPrompt}
            onBranchRun={conversation.branchRun}
            allowCompileBranch={allowCompileBranch}
            onCancelPendingPromptCopy={conversation.cancelPromptCopy}
            onPinRun={conversation.pinRun}
            onUnpinRun={conversation.unpinRun}
            onReorderRuns={conversation.reorderRuns}
            onMoveToSection={conversation.moveToSection}
            onDeleteSection={conversation.deleteSection}
            onSetGroupCollapsed={conversation.setGroupCollapsed}
            onArchiveRun={conversation.archiveRun}
            onUnarchiveRun={conversation.unarchiveRun}
            onDeleteRun={conversation.deleteRun}
            onDeleteRuns={conversation.deleteRuns}
            onNewConversation={conversation.newConversation}
            onOpenSearch={handleOpenSearch}
            onManageHooks={openHookManager}
            onOpenSettings={settingsActions.openSettings}
            hasUpdateAvailable={
              updater.snapshot.supported &&
              (updater.snapshot.status === "available" ||
                updater.snapshot.status === "ready-to-restart")
            }
          />

          <FloatingPathsBackground
            position={-1}
            active={showLandingView && !modal && !confirmModal}
            background={landingBackground}
            customBackground={customLandingBackground}
          />
          <main
            className={`main${workspaceTerminals.hasDockedTerminal ? " has-docked-terminal" : ""}`}
            onKeyDown={handleLayoutEnterKeyDown}
          >
            {/* 全局悬浮横幅 (居中于工作区主体，排除侧边栏) */}
            <div className="floating-error-banner-container" ref={setBannerHost}>
              {desktopBackend.isDesktop && modal !== "settings" && desktopBackend.phase === "error" && (
                <div
                  className="workbench-module-status desktop-backend-status is-error"
                  role="alert"
                  data-testid="desktop-backend-status"
                  data-phase={desktopBackend.phase}
                >
                  <span className="desktop-backend-status-text">
                    {localizeError(desktopBackend.error || t("无法连接桌面后端服务，请重试或重启应用。"))}
                  </span>
                  <button
                    type="button"
                    className="desktop-backend-retry"
                    onClick={() => void retryDesktopBackend()}
                  >
                    {t("重试")}
                  </button>
                </div>
              )}
              {hostPreflight && !hostPreflight.gitAvailable && modal !== "settings" && (
                <div
                  className={`workbench-module-status desktop-backend-status${gitBootstrap?.phase === "downloading" ? "" : " is-error"}`}
                  role={gitBootstrap?.phase === "downloading" ? "status" : "alert"}
                  data-testid="host-preflight-status"
                >
                  <span className="desktop-backend-status-text">
                    {gitBootstrap?.phase === "downloading"
                      ? t("正在自动下载并配置 Git 运行时，请稍候…")
                      : gitBootstrap?.phase === "failed"
                        ? t("自动下载 Git 失败：{0}。请检查网络后重试，或手动安装 Git 后重新检查。", gitBootstrap.error || t("未知错误"))
                        : (hostPreflight.gitError || t("未检测到可用的 Git，请先安装 Git 或 Xcode Command Line Tools（macOS：`xcode-select --install`）后重新检查。"))}
                  </span>
                  {gitBootstrap?.phase === "failed" && (
                    <button
                      type="button"
                      className="desktop-backend-retry"
                      onClick={() => void handleRetryGitBootstrap()}
                    >
                      {t("重试下载")}
                    </button>
                  )}
                  {gitBootstrap?.phase !== "downloading" && (
                    <button
                      type="button"
                      className="desktop-backend-retry"
                      disabled={recheckingHostPreflight}
                      aria-busy={recheckingHostPreflight}
                      onClick={() => void recheckHostPreflight()}
                    >
                      {t("重新检查")}
                    </button>
                  )}
                </div>
              )}
              {workspaceTerminals.dockFailed && modal !== "settings" && (
                <div className="workbench-module-status is-error" role="alert">
                  <span className="sr-only">{t("无法加载终端界面。")}</span>
                  <button type="button" className="desktop-backend-retry" onClick={() => workspaceTerminals.createTerminal()}>
                    {t("重试")}
                  </button>
                  <button type="button" className="icon-button" aria-label={t("关闭错误提示")} onClick={workspaceTerminals.dismissDockFailure}>
                    <X size={14} />
                  </button>
                </div>
              )}
              {waitingForConversation && showWorkbenchLoadStatus && modal !== "settings" && (
                workbenchLoadFailed ? (
                  <div className="workbench-module-status is-error" role="alert">
                    <span>{t("无法加载对话界面。刷新页面可重试，但未发送的附件可能丢失；后台任务不受影响。")}</span>
                  </div>
                ) : (
                  <div className="workbench-module-loading" role="status" aria-label={t("正在加载对话界面…")}>
                    <LoaderCircle size={18} className="spin" aria-hidden="true" />
                  </div>
                )
              )}
              <UpdateBanner
                snapshot={updater.snapshot}
                hidden={modal === "settings"}
                onOpenSettings={settingsActions.openUpdateSettings}
                onInstallAndRestart={() => void updater.installAndRestart()}
                onCancelDownload={updater.cancelDownload}
                onRestart={() => void updater.restartApp()}
                onDismiss={updater.dismissBanner}
              />
              <AnimatePresence>
                {/* Settings owns its own save/language/auth errors; unrelated
                    application failures must not float over the modal. */}
                {(error || retryPlannerReplacement) && modal !== "settings" && !(
                  desktopBackend.isDesktop &&
                  desktopBackend.phase === "error" &&
                  desktopBackend.error &&
                  (error === desktopBackend.error || error === `Error: ${desktopBackend.error}` || error === `DesktopBackendError: ${desktopBackend.error}`)
                ) && (
                  <motion.div
                    key="floating-error-banner"
                    className="floating-error-banner"
                    role="alert"
                    initial={{ opacity: 0, y: -20, scale: 0.96 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, y: -16, scale: 0.96 }}
                    transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
                  >
                    <div className="floating-error-icon">
                      <AlertTriangle size={15} />
                    </div>
                    <div className="floating-error-content">
                      <span className="floating-error-text">{error ? localizeError(error) : t("Planner 编辑已保存，等待启动替换回合。")}</span>
                      {retryPlannerReplacement && (
                        <button type="button" className="floating-error-retry" onClick={retryPlannerReplacement}>
                          {t("重试启动替换回合")}
                        </button>
                      )}
                      {retryResume && (
                        <button type="button" className="floating-error-retry" disabled={busy} onClick={retryResume}>
                          {t("重试恢复执行")}
                        </button>
                      )}
                    </div>
                    {error && <button
                      type="button"
                      className="floating-error-close"
                      aria-label={t("关闭错误提示")}
                      onClick={() => setError("")}
                    >
                      <X size={14} />
                    </button>}
                  </motion.div>
                )}
              </AnimatePresence>
            </div>

            {/* Shared inputs must stay opaque; only local content/decorations fade. */}
            <div className="main-view-stage" ref={stageRef}>
              <WorkspaceBannerContext.Provider value={showLandingView && !modal && !confirmModal ? bannerHost : null}>
              <WorkbenchSessionContext.Provider value={home}>
              <AnimatePresence custom={!!opening || isPlanning}>
              {showLandingView && (
                <SessionLandingView
                  key="landing-view"
                  leaving={!!opening || isPlanning}
                  goal={session.landingGoal}
                  setGoal={session.handleLandingGoalChange}
                  onOpenConversation={sendOpening}
                  isBusy={waitingForConversation || busy || isPlanning || backendPlanning || repositoryBlocked}
                  planMode={planMode}
                  onPlanModeChange={workbench.setPlanMode}
                  isWorking={!waitingForConversation && isAgentWorking}
                  onInterrupt={interruptRun}
                  repository={config?.repository}
                  draftStore={session.landingComposerDraftsRef.current}
                  draftKey={landingDraftKey(config?.repository)}
                />
              )}
              </AnimatePresence>
              {!showLandingView && Workbench && (
                <div
                  key="workspace-view"
                  className="workspace-view-wrapper"
                  inert={navigationPending ? true : undefined}
                  aria-busy={navigationPending || undefined}
                >
                  <ConversationBranches.Provider value={branches}>
                  <Workbench
                    key={opening ? workbenchKeyFor(opening.state.runId) : session.workbenchKey}
                    generation={foregroundGeneration.current}
                    plannerBase={isPlanning ? snapshots.latest(state.runId) : undefined}
                    state={opening?.state ?? state}
                    transcriptRunId={opening?.state.runId ?? session.transcriptRunId}
                    composerDrafts={opening ? undefined : session.composerDrafts}
                    snapshots={snapshots}
                    routeType={opening?.state.planType ?? routeType}
                    selected={workbench.selected}
                    setSelected={workbench.setSelected}
                    selectedMergerId={workbench.selectedMergerId}
                    setSelectedMergerId={workbench.setSelectedMergerId}
                    failedPlanning={failedPlanning || (state.planning?.status === "failed" ? state.planning : null)}
                    effectiveMessages={opening?.messages ?? session.effectiveMessages}
                    onEditMessage={opening ? undefined : session.handleStartEditMessage}
                    editingMessage={session.editingMessage}
                    editPrefillText={session.editPrefillText}
                    onEditPrefillTextChange={session.setEditPrefillText}
                    onCancelEditMessage={session.handleCancelEditMessage}
                    onEditMessageSubmit={messages.edit}
                    revertedPlannerSteerIds={planner.revertedPlannerSteers}
                    onWithdrawMessages={messages.withdrawMessages}
                    onInterrupt={opening ? cancelSelection : controls.interrupt}
                    isPlanning={opening ? opening.state.planType === "graph" : routeType !== "serial" && planner.plannerRunning}
                    streamingPlanner={isPlanning}
                    stream={planner.stream}
                    recoveredPlanning={recoveredPlanning}
                    onSendMessage={messages.send}
                    onContinuePlanner={continuePlanner}
                    onNewDirect={conversation.restartDirect}
                    onRequestConfirmation={setConfirmModal}
                    onControl={control}
                    onUpdateUnstartedNodeTask={graph.updateUnstartedNodeTask}
                    onPreviewManualNode={graph.previewManualNode}
                    onAddManualNode={graph.addManualNode}
                    onOpenEditor={openEditor}
                    onOpenApproval={openApproval}
                    onOpenFile={openFile}
                    localReview={localReview}
                    config={config}
                    locked={!!opening || locked}
                    pendingRequest={busy}
                  />
                  </ConversationBranches.Provider>
                </div>
              )}
              </WorkbenchSessionContext.Provider>
              </WorkspaceBannerContext.Provider>
              {showLandingView && <AnimatePresence>
                {localReview && <LandingChangesPane key="local" review={localReview} stageRef={stageRef} />}
              </AnimatePresence>}
            </div>
            {workspaceTerminals.supported && workspaceTerminals.docks.map(dock => (
              <TerminalDockBoundary
                key={dock.key}
                dock={dock}
                onFailure={workspaceTerminals.handleDockFailure}
                onSurfaceFailure={workspaceTerminals.handleSurfaceFailure}
                onCreate={workspaceTerminals.createTerminal}
                onSelect={workspaceTerminals.selectTerminal}
                activeWorkspaceKey={workspaceTerminals.activeWorkspaceKey}
                onMinimize={workspaceTerminals.minimizeTerminal}
                onToggleMaximize={workspaceTerminals.toggleMaximizeTerminal}
                onClose={workspaceTerminals.closeTerminal}
                onFinishClose={workspaceTerminals.finishCloseTerminal}
                onRestart={workspaceTerminals.restartTerminal}
                onSetHeight={workspaceTerminals.setTerminalHeight}
                onWriteInput={workspaceTerminals.writeTerminalInput}
                onResize={workspaceTerminals.resizeTerminal}
                attachOutputListener={workspaceTerminals.attachOutputListener}
              />
            ))}
          </main>

          <ModalHost
            modal={modal} setModal={setModal} confirmModal={confirmModal} setConfirmModal={setConfirmModal}
            index={index} config={config} busy={busy} repositoryBlocked={repositoryBlocked} setError={setError}
            snapshots={snapshots} currentRunId={state.runId} currentRunMode={state.planType} dataPath={dataPath} envOverrides={envOverrides}
            previousDataPath={settings.previousDataPath} onDismissDataNotice={settings.dismissDataNotice}
            focusUpdate={settingsActions.settingsFocus === "updates"} onCloseSettings={settingsActions.closeSettings}
            onSaveConfig={saveConfig} onSaveGraph={saveGraph} onApprove={approve}
            onSelectMatch={conversation.handleSelectSearchMatch}
          />
        </div>
      </div>
    </WorkspaceTerminalContext.Provider>
    </SubmissionErrorContext.Provider>
    </ComposerModels.Provider>
  );
}
