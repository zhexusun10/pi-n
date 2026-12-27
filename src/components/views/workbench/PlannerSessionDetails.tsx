import { t } from "../../../i18n";
import { useMemo } from "react";
import { Snapshot, Config, PlanningSummary } from "../../../types";
import { PlannerTimeTookText, formatSessionStartTime } from "../../ExecutionTimeTook";
import { SessionTokenUsage } from "../../SessionTokenUsage";
import { attemptSessionContext, sessionContext, sessionTokenUsage } from "../../../utils/tokenUsage";
import { mergePlannerTurns, plannerResolvedSessionId, plannerSessionTiming, plannerSessionUsageThrough } from "../../../services/sessionMetrics";
import { roleModelConfig } from "../../../modelConfig";

interface PlannerSessionDetailsProps {
  state: Snapshot;
  failedPlanning?: PlanningSummary | null;
  config: Config;
  envOverrides?: Record<string, string>;
  isPlanning: boolean;
  startedAt?: number;
  plannerTurnHistory: ReturnType<typeof mergePlannerTurns>;
}

export function PlannerSessionDetails({ state, failedPlanning, config, envOverrides, isPlanning, startedAt, plannerTurnHistory }: PlannerSessionDetailsProps) {
  // Actual per-turn cwd comes from backend selection, never inferred from the
  // newest node card.
  // Checkpointed snapshots may omit older selection events, so fold in the
  // durable current/failed summaries rather than showing an empty history.
  const plannerWorkspaces = useMemo(() => {
    const turns = state.events.flatMap(event =>
      event.type === "planner_workspace_selected" && event.planning?.worktree ? [event.planning] : []);
    const seen = new Set(turns.map(turn => turn.planningId));
    for (const summary of [failedPlanning, state.planning]) {
      if (summary?.worktree && !seen.has(summary.planningId)) {
        turns.push(summary);
        seen.add(summary.planningId);
      }
    }
    return turns;
  }, [state.events, state.planning, failedPlanning]);
  const plannerWorkspace = state.planning?.worktree
    ?? failedPlanning?.worktree ?? plannerWorkspaces.at(-1)?.worktree;
  const plannerRole = state.planning?.roles?.planner ?? failedPlanning?.roles?.planner;
  const plannerModelInfo = (() => {
    const configured = roleModelConfig(config, "planner", envOverrides);
    return {
      model: plannerRole?.model?.trim() || configured.model || t("未设置模型"),
      thinkingLevel: configured.thinkingLevel || "low",
    };
  })();
  const displayedPlannerTurnId = state.planning?.planningId ?? failedPlanning?.planningId;
  // A freshly started review/follow-up turn initially has no sessionId on its
  // summary; keep looking up the active session's context/usage until it emits
  // `pi_n_process_started` (or if it fails before Pi launches).
  const resolvedPlannerSessionId = useMemo(
    () => plannerRole?.sessionId || plannerResolvedSessionId(plannerTurnHistory, displayedPlannerTurnId),
    [plannerRole?.sessionId, plannerTurnHistory, displayedPlannerTurnId]);
  // Summaries persisted before contexts were recorded still show their turn.
  const plannerContext = sessionContext(state.runMetrics?.sessionContext, resolvedPlannerSessionId)
    ?? attemptSessionContext(plannerRole);
  const plannerSession = useMemo(() => plannerSessionTiming(plannerTurnHistory, {
    // While a turn streams (owned or recovered), its clock is live and every
    // completed turn is prior; after it settles the displayed turn owns its
    // own duration again.
    latestId: isPlanning ? null : displayedPlannerTurnId,
    fallbackStartedAt: startedAt,
  }), [plannerTurnHistory, isPlanning, displayedPlannerTurnId, startedAt]);
  const plannerStartTime = plannerSession.startedAt
    ?? (isPlanning ? startedAt : plannerRole?.sessionStart);
  // The live clock starts with this turn, not with the whole session; a
  // recovered turn has no browser stream start, so fall back to its durable
  // creation time instead of restarting from zero on reload.
  const displayedPlannerTurn = plannerTurnHistory.find(turn => turn.planningId === displayedPlannerTurnId)
    ?? plannerTurnHistory.at(-1);
  const plannerLiveTurnStart = startedAt
    ?? displayedPlannerTurn?.createdAt
    ?? (plannerRole?.sessionStart ? Number(plannerRole.sessionStart) : undefined);
  const plannerUsageThrough = useMemo(
    () => plannerSessionUsageThrough(plannerTurnHistory, displayedPlannerTurnId),
    [plannerTurnHistory, displayedPlannerTurnId]);
  const plannerBackendUsage = plannerUsageThrough.latest
    ? sessionTokenUsage(state.runMetrics?.sessionUsage, resolvedPlannerSessionId)
    : undefined;
  const plannerUsage = plannerUsageThrough.latest
    ? (plannerBackendUsage ?? ((plannerUsageThrough.complete ? plannerUsageThrough.usage : undefined)
        ?? plannerRole?.usage))
    : plannerUsageThrough.usage;
  const displayedPlannerContext = plannerUsageThrough.latest
    ? plannerContext
    : attemptSessionContext(plannerRole);
  const showPlannerTokenUsage = plannerUsageThrough.latest || plannerUsageThrough.complete;

  return <>
    <span>Workspace: {plannerWorkspace || config.repository || "preparing workspace…"}</span>
    <div className="session-details-row">
      <span>Start Time: {formatSessionStartTime(plannerStartTime)}</span>
      <span>Time Took: <PlannerTimeTookText isPlanning={isPlanning} startedAt={plannerLiveTurnStart} durationSeconds={plannerRole?.durationSeconds} priorDurationSeconds={plannerSession.priorDurationSeconds} /></span>
    </div>
    <SessionTokenUsage usage={plannerUsage} context={displayedPlannerContext}
      modelInfo={plannerModelInfo} showTokens={showPlannerTokenUsage} />
  </>;
}
