import { t } from "../i18n";
import { admitPlanner, plannerIdentity, type PlannerAdmission } from "../lib/plannerAdmission";
import type { Config, ImageAttachment, PlanMode, PlanStreamEvent, PlanningSummary, Snapshot } from "../types";
import type { postPlanningStream } from "./planningTransport";
import { CompletedWithoutResultError, RunNotFoundError } from "./apiErrors";
import { PlanningRequestError } from "./planningErrors";
import { validateSnapshot } from "./snapshotDelta";

type Failure = { runId?: string; planningId?: string; summary?: PlanningSummary; error?: string; errorInfo?: { message?: string } };

export type PlanGoalStream = ReturnType<typeof createPlanningStream>;

export function createPlanningStream(
  post: typeof postPlanningStream,
  settle: () => void,
  snapshotForRun: (runId: string, signal?: AbortSignal) => Promise<Snapshot>,
) {
  return async function planGoalStream(
    goal: string, config: Config, onEvent: (event: PlanStreamEvent) => void,
    mode?: PlanMode, signal?: AbortSignal, images?: ImageAttachment[], revisionRunId?: string,
    continuePlanningId?: string, extensionDraftId?: string, literalSlash?: boolean, editSequence?: number,
  ): Promise<Snapshot> {
    let owner: PlannerAdmission = { runId: revisionRunId };
    const direct = mode === "serial";
    let following = false;
    const start = (runId?: string, planningId?: string) => {
      const previous = owner.started;
      owner = admitPlanner(owner, "run_started", { runId, planningId });
      if (owner.started === previous || (direct && previous)) return;
      onEvent({ type: "run_started", runId: owner.runId!, ...(!direct && planningId && { planningId }) });
    };
    const follow = (runId?: string, planningId?: string) => {
      signal?.throwIfAborted();
      if (runId != null || planningId != null) start(runId, planningId);
      signal?.throwIfAborted();
      // A silent pending receipt can still follow an exact start seen on SSE.
      if (following || direct || !owner.runId || !owner.planningId) return;
      following = true;
      onEvent({ type: "planning_recovery", runId: owner.runId, planningId: owner.planningId });
    };
    const { requestId, operationId, events } = post({
      goal, config, mode, revisionRunId, continuePlanningId, extensionDraftId, literalSlash,
      ...(editSequence === undefined ? { images } : { editSequence }),
    }, signal, follow);

    const fail = (body: Failure, status?: number, replayed = true): never => {
      settle();
      const failed = admitPlanner(owner, "error", body);
      const admitted = !!owner.started || (replayed && !!failed.runId && (!revisionRunId || !!failed.planningId));
      const error = new PlanningRequestError(body, status, requestId, operationId, admitted);
      if (!replayed) throw error; // An HTTP rejection before the stream is not admission.
      // A failed receipt can be the first evidence of an admitted turn.
      if ((status || owner.started !== "attempt") && failed.runId && failed.planningId) follow(failed.runId, failed.planningId);
      signal?.throwIfAborted();
      const details = { planningId: direct ? undefined : failed.planningId ?? body.planningId, summary: body.summary };
      onEvent({ type: "error", error: body.error, ...details });
      throw Object.assign(error, details);
    };

    for await (const frame of events) {
      signal?.throwIfAborted();
      if ("event" in frame && frame.event !== "complete") {
        let data;
        try { data = JSON.parse(frame.data); }
        catch (error) {
          if (frame.event === "error" || frame.event === "run_started") throw error;
          continue;
        }
        switch (frame.event) {
          case "run_started": start(data?.runId, data?.planningId); break;
          case "route_decision": onEvent({ type: "route_decision", planType: data.planType }); break;
          case "graph_preview": onEvent({ type: "graph_preview", graph: data.graph }); break;
          case "planner": onEvent({ type: "planner", raw: data.raw, event: data.event }); break;
          case "error": fail(data ?? {}); break;
        }
        continue;
      }
      if ("body" in frame && !frame.ok) fail(frame.body ?? {}, frame.status, frame.replayed);

      // A successful terminal operation is confirmed even if its result is
      // unusable. Validate its evidence before a read can project a later turn.
      let completed: PlannerAdmission | undefined;
      let snapshot: Snapshot;
      try {
        let liveSnapshot: Snapshot | undefined;
        if ("outcome" in frame) {
          if (frame.outcome.projection !== "planner") throw new Error("Invalid planning receipt projection");
          completed = admitPlanner(owner, "complete", frame.outcome);
        } else {
          const live = "event" in frame;
          const result = live ? JSON.parse(frame.data) : frame.body?.result;
          const original = validateSnapshot(result?.snapshot ?? (live ? result : undefined));
          completed = admitPlanner(owner, "complete", original, result, live ? undefined : frame.body);
          if (live) liveSnapshot = original;
        }
        snapshot = liveSnapshot ?? await snapshotForRun(completed.runId!, signal);
        if (!liveSnapshot) plannerIdentity(snapshot); // A later revision must agree with itself, not the original attempt.
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof RunNotFoundError) throw error;
        if (completed) follow(completed.runId, completed.planningId);
        throw Object.assign(new CompletedWithoutResultError(error), { requestId, operationId, outcomeUnknown: false });
      } finally {
        settle();
      }
      signal?.throwIfAborted();
      onEvent({ type: "complete", snapshot, completedPlanningId: direct ? undefined : completed.planningId });
      return snapshot;
    }
    throw new Error(t("规划连接已结束，但未收到完成结果。请刷新检查规划记录后重试。"));
  };
}
