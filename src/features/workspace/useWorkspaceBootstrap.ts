import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
import { t } from "../../i18n";
import { plannerRunning, runHasActiveExecutions } from "../../lib/runPhase";
import { applyModelConfig } from "../../modelConfig";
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
import { emptySnapshot, type HostPreflight } from "../../types";
import type { RunForeground } from "../../hooks/useRunForeground";
import type { RunContext } from "../conversation/application/runPublication";
import type { PlannerSession } from "../planner/usePlannerSession";
import type { ConversationWorkbench } from "../conversation/useConversationWorkbench";
import type { Settings } from "../settings/useSettings";
import type { WorkspaceStore } from "./workspaceStore";

function bootstrapError(error: unknown): string {
  return error instanceof DesktopBackendError ? error.message : String(error);
}

type BootstrapInputs = Pick<RunContext, "snapshots" | "index"> & Pick<RunForeground, "retire" | "setError"> & {
  workbench: Pick<ConversationWorkbench, "setRouteType" | "setGoal" | "setSelected">;
};

export function useWorkspaceBootstrap(workspace: WorkspaceStore, settings: Settings, inputs: BootstrapInputs,
  planningRecovery: PlannerSession["planningRecovery"], resetSessionMessages: () => void, setIsInitialViewReady: (ready: boolean) => void) {
  const { snapshots, index, setError, retire } = inputs;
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
  const load = useStableCallback(async (signal: AbortSignal) => {
    setIsInitialViewReady(false);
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
    const { accepted, next } = settings.restore(data, activeRepo, repoInfo, acceptedAtStart);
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
    if (targetRepo && isActivelyRunning && data.snapshot.planType === "graph") {
      void planningRecovery.restore(planningRecovery.begin(targetRepo), data.snapshot);
    }
    setIsInitialViewReady(true);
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
