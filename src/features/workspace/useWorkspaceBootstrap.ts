import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
import { t } from "../../i18n";
import { plannerRunning, runHasActiveExecutions } from "../../lib/runPhase";
import { applyModelConfig } from "../../modelConfig";
import { DesktopBackendError, getDesktopBackendState, resolveBackendBaseUrl, subscribeDesktopBackendState } from "../../services/apiBase";
import { deduceRouteType } from "../../services/executionRoute";
import { getGitBootstrapStatus, retryGitBootstrap, type GitBootstrapStatus } from "../../services/gitBootstrap";
import { providerAuth } from "../../services/providerAuth";
import { runtimeService } from "../../services/runtime";
import { enableRuntimeEvents } from "../../services/runtimeEvents";
import { snapshotBelongsToWorkspace, workspaceKey } from "../../services/workspaceConversations";
import { emptySnapshot, type HostPreflight } from "../../types";
import type { RunOperations } from "../conversation/useRunOperations";
import type { PlannerSession } from "../planner/usePlannerSession";
import type { Settings } from "../settings/useSettings";
import type { WorkspaceStore } from "./workspaceStore";

export function useWorkspaceBootstrap(workspace: WorkspaceStore, settings: Settings, operations: RunOperations,
  planner: PlannerSession, resetSessionMessages: () => void, setIsInitialViewReady: (ready: boolean) => void) {
  const { snapshots, index, setError, runNavigation } = operations;
  const { acceptedSettingsRef, isBootstrapReady, setConfig, snapshotModelConfig } = settings;
  const { planningRecovery, setRouteType, setGoal, setSelected } = planner;
  const setState = snapshots.updateView;
  const [hostPreflight, setHostPreflight] = useState<HostPreflight | null>(null);
  const [recheckingHostPreflight, setRecheckingHostPreflight] = useState(false);
  const [gitBootstrap, setGitBootstrap] = useState<GitBootstrapStatus | null>(null);
  const desktopBackend = useSyncExternalStore(
    subscribeDesktopBackendState,
    getDesktopBackendState,
    getDesktopBackendState,
  );
  const [isSidebarReady, setIsSidebarReady] = useState(false);
  const [supportsAmbientHooks, setSupportsAmbientHooks] = useState(false);

  // Only a newer bootstrap supersedes global initialization. Navigation
  // supersedes the initial foreground restore, not the data path or index.
  const attempt = useRef(0);
  const currentSelection = useStableCallback(() => ({
    repository: settings.config.repository, repoInfo: settings.repoInfo, discover: false,
  }));
  const load = useStableCallback(async (ticket: number) => {
    setIsInitialViewReady(false);
    const scope = planningRecovery.begin();
    const acceptedAtStart = acceptedSettingsRef.current;
    const since = snapshots.capture();
    const data = await runtimeService.bootstrap();
    if (ticket !== attempt.current) return;
    const restoreView = planningRecovery.current(scope);
    setSupportsAmbientHooks(data.supportsAmbientHooks === true);
    if (data.hostPreflight !== undefined) setHostPreflight(data.hostPreflight ?? null);
    const { repository: activeRepo, repoInfo, discover } = restoreView
      ? workspace.restore(data.repositoryInfo, data.config.repository) : currentSelection();
    const { accepted, next } = settings.restore(data, activeRepo, repoInfo, acceptedAtStart);
    // A retry may have overlapped an edit attempt that was rejected only
    // because settings were still loading. Do not leave that stale error up.
    setError(previous => previous === t("正在加载后端设置，请稍后重试；若加载失败，请在侧边栏重试。") ? "" : previous);

    if (discover) {
      void runtimeService.inspectWorkspace().then(detected => {
        if (!detected || ticket !== attempt.current || !planningRecovery.current(scope)) return;
        // Binding the discovered workspace supersedes operations that began
        // without one, but must not write backend defaults itself.
        runNavigation.leave();
        const path = workspace.open(detected);
        settings.bindDiscovered({ ...detected, path }, next);
      }).catch(() => {});
    }

    // Settings installed the data path. Only now may we read scoped hints.
    if (!data.conversations) throw new Error("Conversation index is unavailable");
    index.restore(data.conversations, data.unavailableConversationIds, since);
    if (!restoreView) {
      const selected = snapshotModelConfig(snapshots.getView(), activeRepo);
      if (!accepted && selected) setConfig(prev => applyModelConfig(prev, selected));
      setIsInitialViewReady(true);
      return;
    }
    const { workspaceRuns, archivedRuns } = index.getSnapshot();
    const currentRuns = workspaceRuns[workspaceKey(activeRepo)] ?? [];
    const isActivelyRunning = Boolean(
      data.snapshot.runId &&
      data.snapshot.phase === "running" &&
      runHasActiveExecutions(data.snapshot) &&
      activeRepo &&
      snapshotBelongsToWorkspace(data.snapshot, activeRepo) &&
      currentRuns.includes(data.snapshot.runId) && !archivedRuns.includes(data.snapshot.runId)
    );
    const isActivelyPlanning = Boolean(
      data.snapshot.runId &&
      (data.snapshot.phase === "planning" || plannerRunning(data.snapshot)) &&
      activeRepo &&
      snapshotBelongsToWorkspace(data.snapshot, activeRepo)
    );

    if (isActivelyRunning || isActivelyPlanning) {
      const selected = snapshots.selectRead(data.snapshot, since, s => snapshotBelongsToWorkspace(s, activeRepo));
      if (!selected) { setIsInitialViewReady(true); return; }
      setRouteType(deduceRouteType(selected));
      setGoal(selected.originalGoal);
      setSelected("");
      const conversationConfig = snapshotModelConfig(selected, activeRepo);
      if (!accepted && conversationConfig) {
        setConfig(prev => applyModelConfig(prev, conversationConfig));
      }
    } else {
      if (data.snapshot.runId) snapshots.commit(data.snapshot, { since, view: "background" });
      // Opening the UI must not reset or delete another Run's checkout.
      setState(emptySnapshot);
      setRouteType("undecided");
      setGoal("");
      setSelected("");
      resetSessionMessages();
    }

    const targetRepo = activeRepo || data.config.repository || data.repositoryInfo?.path;
    if (targetRepo && isActivelyRunning) {
      void planningRecovery.restore(planningRecovery.begin(targetRepo), data.snapshot);
    }
    setIsInitialViewReady(true);
  });

  const initialize = useCallback(async () => {
    const ticket = ++attempt.current;
    setError("");
    // Fetch the Provider catalog while startup bootstrap/foreground restore runs,
    // so the first Settings open can render settled provider state instead of
    // changing the configured-credentials section after the modal appears.
    void providerAuth.catalog().catch(() => {});
    try {
      await load(ticket);
    } catch (err) {
      if (ticket === attempt.current) setError(err instanceof DesktopBackendError ? err.message : String(err));
    } finally {
      if (ticket === attempt.current) setIsSidebarReady(true);
    }
  }, [load]);
  useEffect(() => {
    void initialize();
    return () => { attempt.current++; };
  }, [initialize]);

  const retryDesktopBackend = useCallback(async () => {
    setError("");
    if (!isBootstrapReady) {
      // Publish "connecting" immediately so the error banner clears while the
      // shared readiness attempt is in flight for initialize() and catalog().
      void resolveBackendBaseUrl({ forceRefresh: true }).catch(() => {});
      await initialize();
      return;
    }
    try {
      await resolveBackendBaseUrl({ forceRefresh: true });
      enableRuntimeEvents();
    } catch (err) {
      setError(err instanceof DesktopBackendError ? err.message : String(err));
    }
  }, [initialize, isBootstrapReady]);

  const recheckHostPreflight = useCallback(async () => {
    setRecheckingHostPreflight(true);
    try {
      const next = await runtimeService.hostPreflight();
      setHostPreflight(next);
    } catch (err) {
      setError(err instanceof DesktopBackendError ? err.message : String(err));
    } finally {
      setRecheckingHostPreflight(false);
    }
  }, []);

  const handleRetryGitBootstrap = useCallback(async () => {
    const next = await retryGitBootstrap();
    if (next) {
      setGitBootstrap(next);
    }
  }, []);

  useEffect(() => {
    if (!desktopBackend.isDesktop || !hostPreflight || hostPreflight.gitAvailable) {
      setGitBootstrap(null);
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const poll = async () => {
      const status = await getGitBootstrapStatus();
      if (cancelled || !status) return;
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
  }, [desktopBackend.isDesktop, hostPreflight?.gitAvailable, recheckHostPreflight]);

  return {
    isSidebarReady, supportsAmbientHooks, desktopBackend, retryDesktopBackend, hostPreflight, recheckingHostPreflight,
    gitBootstrap, handleRetryGitBootstrap, recheckHostPreflight,
  };
}
