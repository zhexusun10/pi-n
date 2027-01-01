import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
import { t } from "../../i18n";
import { plannerRunning, runHasActiveExecutions } from "../../lib/runPhase";
import { applyModelConfig } from "../../modelConfig";
import { readStorageString, runStorageKey, writeStorageString } from "../../services/appStorage";
import { DesktopBackendError } from "../../services/apiErrors";
import { projectionReadStart } from "../../services/observationOrder";
import { deduceRouteType } from "../../services/executionRoute";
import { getGitBootstrapStatus, retryGitBootstrap, type GitBootstrapStatus } from "../../services/gitBootstrap";
import { providerAuth } from "../../services/providerAuth";
import { useBackendLifetime } from "../../hooks/useBackendLifetime";
import { connectionApi } from "../../services/backend/connection";
import { repositoryApi } from "../../services/backend/repositories";
import { settingsApi } from "../../services/backend/settings";
import { isRemoteWorkbench } from "../../services/desktopPlatform";
import { followConversationCatalog } from "./conversationCatalog";
import { snapshotBelongsToWorkspace, workspaceKey } from "../../services/workspaceConversations";
import { emptySnapshot, type HostPreflight, type Snapshot } from "../../types";
import type { RunForeground } from "../../hooks/useRunForeground";
import type { RunContext } from "../conversation/application/runPublication";
import type { PlannerSession } from "../planner/usePlannerSession";
import type { ConversationSession } from "../conversation/useConversationSession";
import type { ConversationWorkbench } from "../conversation/useConversationWorkbench";
import type { Settings } from "../settings/useSettings";
import type { WorkspaceStore } from "./workspaceStore";

function bootstrapError(error: unknown): string {
  return error instanceof DesktopBackendError ? error.message : String(error);
}

type StartupView = "pending" | "home" | "ready";
const lastConversationKey = (dataPath: string) => runStorageKey("pi_n_last_conversation", dataPath);

export function useStartupView(dataPath: string, runId: string) {
  const [view, setView] = useState<StartupView>("pending");
  // Native quit need not fire pagehide. Mirror committed selections, never the
  // temporary landing screen while bootstrap or a restore read is in flight.
  useLayoutEffect(() => {
    if (view !== "pending") writeStorageString(lastConversationKey(dataPath), runId.startsWith("pending-") ? "" : runId);
  }, [view, dataPath, runId]);
  return { ready: view !== "pending", recoverPlanner: view === "ready", setView };
}

type BootstrapInputs = Pick<RunContext, "snapshots" | "index"> & Pick<RunForeground, "retire" | "setError" | "runNavigation"> & {
  beginNavigation: () => void;
  workbench: Pick<ConversationWorkbench, "setRouteType" | "setGoal" | "setSelected">;
};

export function useWorkspaceBootstrap(workspace: WorkspaceStore, settings: Settings, inputs: BootstrapInputs,
  planningRecovery: PlannerSession["planningRecovery"], session: Pick<ConversationSession, "resetSessionMessages" | "forgetRuns">,
  setView: (view: StartupView) => void) {
  const { snapshots, index, setError, retire, runNavigation, beginNavigation } = inputs;
  const { acceptedSettingsRef, isBootstrapReady, setConfig, snapshotModelConfig } = settings;
  const { setRouteType, setGoal, setSelected } = inputs.workbench;
  const setState = snapshots.updateView;
  const [hostPreflight, setHostPreflight] = useState<HostPreflight | null>(null);
  const [recheckingHostPreflight, setRecheckingHostPreflight] = useState(false);
  const [gitBootstrap, setGitBootstrap] = useState<GitBootstrapStatus | null>(null);
  const desktopBackend = useSyncExternalStore(
    connectionApi.subscribeDesktopBackendState,
    connectionApi.getDesktopBackendState,
    connectionApi.getDesktopBackendState,
  );
  const [isSidebarReady, setIsSidebarReady] = useState(false);
  const [supportsAmbientHooks, setSupportsAmbientHooks] = useState(false);

  // Only a newer bootstrap supersedes global initialization. Navigation
  // supersedes the initial foreground restore, not the data path or index.
  const attempt = useRef<AbortController | null>(null);
  const currentSelection = useStableCallback(() => ({
    repository: settings.config.repository, repoInfo: settings.repoInfo, discover: false,
  }));
  // Drafts belong to the data path installed by bootstrap, not the first paint.
  const forgetMissingRun = useStableCallback((id: string) => session.forgetRuns(new Set([id])));
  const load = useStableCallback(async (signal: AbortSignal) => {
    setView("pending");
    const scope = planningRecovery.begin();
    const acceptedAtStart = acceptedSettingsRef.current;
    const started = snapshots.capture();
    const data = await settingsApi.bootstrap(signal);
    if (signal.aborted) return;
    const since = projectionReadStart(data.snapshot) ?? started;
    const restoreView = planningRecovery.current(scope);
    setSupportsAmbientHooks(data.supportsAmbientHooks === true);
    if (data.hostPreflight !== undefined) setHostPreflight(data.hostPreflight ?? null);
    const { repository: activeRepo, repoInfo, discover } = restoreView
      ? workspace.restore(data.repositoryInfo, data.config.repository, isRemoteWorkbench() ? data.conversations : undefined)
      : currentSelection();
    const { accepted, next, dataPath } = settings.restore(data, activeRepo, repoInfo, acceptedAtStart);
    // A retry may have overlapped an edit attempt that was rejected only
    // because settings were still loading. Do not leave that stale error up.
    setError(previous => previous === t("正在加载后端设置，请稍后重试；若加载失败，请在侧边栏重试。") ? "" : previous);

    if (discover) {
      void repositoryApi.inspectWorkspace().then(detected => {
        if (!detected || signal.aborted || !planningRecovery.current(scope)) return;
        // Binding the discovered workspace supersedes operations that began
        // without one, but must not write backend defaults itself.
        retire();
        const path = workspace.open(detected);
        settings.bindDiscovered({ ...detected, path }, next);
      }).catch(() => {});
    }

    // Settings installed the data path. Only now may we read scoped hints.
    if (!data.conversations) throw new Error("Conversation index is unavailable");
    index.restore(data.conversations, data.unavailableConversationIds, since);
    workspace.includeOwners(data.conversations);
    if (!restoreView) {
      const selected = snapshotModelConfig(snapshots.getView(), activeRepo);
      if (!accepted && selected) setConfig(prev => applyModelConfig(prev, selected));
      setView("ready");
      return;
    }
    const { workspaceRuns, archivedRuns } = index.getSnapshot();
    const currentRuns = workspaceRuns[workspaceKey(activeRepo)] ?? [];
    const visible = (id: string) => currentRuns.includes(id) && !archivedRuns.includes(id);
    // An empty hint means Home. Only a first visit without a saved choice
    // lets the backend's active Run or Planner discovery pick the foreground.
    const saved = readStorageString(lastConversationKey(dataPath));
    const resume = saved && visible(saved) && !data.unavailableConversationIds?.includes(saved) ? saved : null;
    const { snapshot } = data;
    const belongs = (candidate: Snapshot) => snapshotBelongsToWorkspace(candidate, activeRepo);
    const running = (candidate: Snapshot) => candidate.phase === "running" && runHasActiveExecutions(candidate);
    const select = (selected: Snapshot) => {
      setRouteType(deduceRouteType(selected));
      setGoal(selected.originalGoal);
      setSelected("");
      const conversationConfig = snapshotModelConfig(selected, activeRepo);
      if (!accepted && conversationConfig) {
        setConfig(prev => applyModelConfig(prev, conversationConfig));
      }
      if (running(selected) && selected.planType === "graph") {
        void planningRecovery.restore(planningRecovery.begin(activeRepo), selected);
      }
    };
    const recoverActive = saved === null && (
      (running(snapshot) && visible(snapshot.runId)) || snapshot.phase === "planning" || plannerRunning(snapshot)
    );
    if (snapshot.runId && belongs(snapshot) && (snapshot.runId === resume || recoverActive)) {
      const selected = snapshots.selectRead(snapshot, since, belongs);
      if (selected) select(selected);
    } else {
      if (snapshot.runId) snapshots.commit(snapshot, { since, view: "background" });
      if (resume) {
        // Let sidebar navigation and New conversation supersede a slow read.
        setIsSidebarReady(true);
        beginNavigation();
        await runNavigation.open(resume, {
          repository: activeRepo,
          stillRelevant: () => !signal.aborted && planningRecovery.current(scope),
          onSelect: select,
          onForeignOwner: index.recordRunToWorkspace,
          onMissing: forgetMissingRun,
          onError: setError,
        });
        if (signal.aborted) return;
      } else {
        // Opening the UI must not reset or delete another Run's checkout.
        setState(emptySnapshot);
        setRouteType("undecided");
        setGoal("");
        setSelected("");
        session.resetSessionMessages();
      }
    }
    setView(saved !== null && !snapshots.getView().runId ? "home" : "ready");
  });

  const initialize = useCallback(async () => {
    // Retire the old HTTP read and its backoff, not the shared sidecar lookup.
    attempt.current?.abort();
    attempt.current = new AbortController();
    const { signal } = attempt.current;
    setError("");
    // Fetch the Provider catalog while startup bootstrap/foreground restore runs,
    // so the first Settings open can render settled provider state instead of
    // changing the configured-credentials section after the modal appears.
    void providerAuth.catalog().catch(() => {});
    try {
      await load(signal);
    } catch (err) {
      if (!signal.aborted) setError(bootstrapError(err));
    } finally {
      if (!signal.aborted) setIsSidebarReady(true);
    }
  }, [load]);
  useEffect(() => {
    void initialize();
    return () => attempt.current?.abort();
  }, [initialize]);

  useEffect(() => {
    if (isSidebarReady && isBootstrapReady) return followConversationCatalog(index, workspace, snapshots);
  }, [isSidebarReady, isBootstrapReady, index, workspace, snapshots]);

  useEffect(() => connectionApi.subscribeProtocolMismatch(() => {
    setError(t("应用与后端的接口版本不匹配，请重启后端并重新加载应用。"));
  }), [setError]);

  const preflightCheck = useRef<AbortController | null>(null);
  useEffect(() => () => preflightCheck.current?.abort(), []);
  const recheckHostPreflight = useCallback(async () => {
    preflightCheck.current?.abort();
    const local = preflightCheck.current = new AbortController();
    const signal = connectionApi.untilBackendChange(local.signal);
    setRecheckingHostPreflight(true);
    try {
      const next = await settingsApi.hostPreflight(signal);
      if (!signal.aborted) setHostPreflight(next);
    } catch (err) {
      if (!signal.aborted) setError(bootstrapError(err));
    } finally {
      if (preflightCheck.current === local) {
        preflightCheck.current = null;
        setRecheckingHostPreflight(false);
      }
      local.abort();
    }
  }, [setError]);

  const retryDesktopBackend = useCallback(async () => {
    setError("");
    // Start synchronously so the banner clears and initialize() and catalog()
    // join this same readiness attempt, outside their HTTP deadlines.
    const retry = connectionApi.retryDesktopBackend();
    providerAuth.resetForBackend();
    if (!isBootstrapReady) {
      void retry.catch(() => {});
      await initialize();
      return;
    }
    const signal = attempt.current?.signal;
    try {
      await retry;
      if (signal?.aborted) return;
      // A replacement may expose different providers or Git. Refresh only
      // host facts, never the user's workspace or draft.
      void providerAuth.catalog().catch(() => {});
      if (hostPreflight) await recheckHostPreflight();
    } catch (err) {
      if (!signal?.aborted) setError(bootstrapError(err));
    }
  }, [initialize, isBootstrapReady, hostPreflight, recheckHostPreflight, setError]);

  const backendLifetime = useBackendLifetime();
  const [gitRetry, setGitRetry] = useState(0);
  const handleRetryGitBootstrap = useCallback(async () => {
    const lifetime = connectionApi.lifetime;
    const next = await retryGitBootstrap();
    if (next && !lifetime.aborted) {
      setGitBootstrap(next);
      // A failed download had already stopped its poll timer.
      setGitRetry(previous => previous + 1);
    }
  }, []);

  useEffect(() => {
    if (desktopBackend.phase !== "ready" || !hostPreflight || hostPreflight.gitAvailable) {
      setGitBootstrap(null);
      return;
    }
    const lifetime = backendLifetime;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const poll = async () => {
      if (cancelled || lifetime.aborted) return;
      const status = await getGitBootstrapStatus();
      if (cancelled || lifetime.aborted || !status) return;
      setGitBootstrap(status);
      if (status.phase === "ready") {
        await recheckHostPreflight();
        return;
      }
      if (status.phase === "downloading") {
        timer = setTimeout(() => {
          void poll();
        }, 1500);
      }
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [backendLifetime, desktopBackend.phase, hostPreflight?.gitAvailable, gitRetry, recheckHostPreflight]);

  return {
    isSidebarReady, supportsAmbientHooks, desktopBackend, retryDesktopBackend, hostPreflight, recheckingHostPreflight,
    gitBootstrap, handleRetryGitBootstrap, recheckHostPreflight,
  };
}
