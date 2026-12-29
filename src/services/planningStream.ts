import { t } from "../i18n";
import { throwIfAborted } from "./requestTimeout";
import { admitPlanner, type PlannerAdmission } from "../lib/plannerAdmission";
import type { ApiRequest } from "./apiTypes";
import type { PlanStreamEvent, PlanningSummary, Snapshot, WireSnapshot } from "../types";
import type { postPlanningStream } from "./planningTransport";
import { CompletedWithoutResultError, RunNotFoundError } from "./apiErrors";
import { PlanningRequestError } from "./planningErrors";
import { checkSnapshotOrder, decodeGraphPreview, validateRunSnapshot, wireId } from "./snapshotDelta";

type Failure = { runId?: string; planningId?: string; summary?: PlanningSummary; error?: string; errorInfo?: { message?: string } };

export type PlanGoalStream = ReturnType<typeof createPlanningStream>;

export function createPlanningStream(
  post: typeof postPlanningStream,
  settle: () => void,
  snapshotForRun: (runId: string, signal?: AbortSignal) => Promise<Snapshot>,
) {
  return async function planGoalStream(
    request: ApiRequest<"plan_goal_stream">, onEvent: (event: PlanStreamEvent) => void, signal?: AbortSignal, detached?: AbortSignal,
    onAdmission?: () => void,
  ): Promise<WireSnapshot> {
    const { revisionRunId, mode } = request;
    let owner: PlannerAdmission = { runId: revisionRunId };
    if (mode !== undefined && mode !== "graph") throw new Error("Expected Compile opening");
    let following = false;
    // A checked receipt settles ownership before a cancellable projection
    // read. It grants neither Pi delivery nor a live queue.
    const accepted = () => {
      const notify = onAdmission;
      onAdmission = undefined;
      notify?.();
    };
    const start = (runId?: string, planningId?: string) => {
      if (!wireId(runId) || (planningId != null && !wireId(planningId))) throw new Error("Invalid planning receipt Run or attempt");
      const previous = owner.started;
      owner = admitPlanner(owner, "run_started", { runId, planningId });
      if (owner.started === previous) return;
      accepted();
      onEvent({ type: "run_started", runId, ...(planningId && { planningId }) });
    };
    const follow = (runId?: string, planningId?: string) => {
      throwIfAborted(signal);
      if (runId != null || planningId != null) start(runId, planningId);
      throwIfAborted(signal);
      // A silent pending receipt can still follow an exact start seen on SSE.
      if (following || !owner.runId || !owner.planningId) return;
      following = true;
      onEvent({ type: "planning_recovery", runId: owner.runId, planningId: owner.planningId });
    };
    const transport = post(request, signal, follow, detached);
    const { requestId, events } = transport;

    const fail = (body: Failure, status?: number, replayed = true): never => {
      settle();
      const failed = admitPlanner(owner, "error", body);
      const admitted = !!owner.started || (replayed && !!failed.runId && (!revisionRunId || !!failed.planningId));
      if (admitted) accepted();
      const error = new PlanningRequestError(body, status, requestId, transport.operationId, admitted);
      if (!replayed) throw error; // An HTTP rejection before the stream is not admission.
      // A failed receipt can be the first evidence of an admitted turn.
      if ((status || owner.started !== "attempt") && failed.runId && failed.planningId) follow(failed.runId, failed.planningId);
      throwIfAborted(signal);
      const details = { planningId: failed.planningId ?? body.planningId, summary: body.summary };
      onEvent({ type: "error", error: body.error, ...details });
      throw Object.assign(error, details);
    };

    for await (const frame of events) {
      throwIfAborted(signal);
      if ("event" in frame && frame.event !== "complete") {
        let data;
        try { data = JSON.parse(frame.data); }
        catch (error) {
          if (frame.event === "error" || frame.event === "run_started") throw error;
          continue;
        }
        switch (frame.event) {
          case "run_started":
            start(data?.runId, data?.planningId);
            if (owner.started === "attempt") transport.admitted();
            break;
          case "route_decision":
            if (data?.planType !== "graph") throw new Error("Invalid Planner route");
            onEvent({ type: "route_decision", planType: "graph" });
            break;
          case "graph_preview": onEvent(decodeGraphPreview(data)); break;
          case "planner": onEvent({ type: "planner", raw: data.raw, event: data.event }); break;
          case "error": fail(data ?? {}); break;
        }
        continue;
      }
      if ("body" in frame && !frame.ok) fail(frame.body ?? {}, frame.status, frame.replayed);

      // A successful terminal operation is confirmed even if its result is
      // unusable. Validate its evidence before a read can project a later turn.
      let completed: PlannerAdmission | undefined;
      let snapshot: WireSnapshot;
      try {
        let original: WireSnapshot | undefined;
        if ("outcome" in frame) {
          if (frame.outcome.projection !== "planner" || !wireId(frame.outcome.runId) ||
              (frame.outcome.planningId != null && !wireId(frame.outcome.planningId))) throw new Error("Invalid planning receipt projection");
          completed = admitPlanner(owner, "complete", frame.outcome);
        } else {
          const live = "event" in frame;
          if (!live && (frame.status !== 200 || !frame.body || typeof frame.body !== "object" ||
              !Object.hasOwn(frame.body, "result") || Object.keys(frame.body).length !== 1)) {
            throw new Error("Invalid Planner Run response envelope");
          }
          const result: unknown = live ? JSON.parse(frame.data) : frame.body.result;
          if (!result || typeof result !== "object" || !("snapshot" in result) || Object.keys(result).length !== 1) {
            throw new Error("Invalid Planner Run result");
          }
          original = validateRunSnapshot(result.snapshot);
          if (original.planType !== "graph") throw new Error("Invalid Planner receipt");
          const admission = admitPlanner(owner, "complete", original);
          if (admission.planningId !== undefined && !wireId(admission.planningId)) throw new Error("Invalid planning receipt attempt");
          completed = admission;
        }
        accepted();
        if ("event" in frame && original) snapshot = original;
        else {
          // A later revision may have a different attempt, never an earlier cursor.
          if (!completed.runId) throw new Error("Missing Planner receipt Run");
          snapshot = validateRunSnapshot(await snapshotForRun(completed.runId, signal), completed.runId);
          if (snapshot.planType !== "graph") throw new Error("Invalid Planner receipt");
          if (original) checkSnapshotOrder(original, snapshot);
        }
      } catch (error) {
        throwIfAborted(signal);
        if (error instanceof RunNotFoundError) throw error;
        if (completed) follow(completed.runId, completed.planningId);
        throw Object.assign(new CompletedWithoutResultError(error), { requestId, operationId: transport.operationId, outcomeUnknown: false });
      } finally {
        settle();
      }
      throwIfAborted(signal);
      onEvent({ type: "complete", snapshot, completedPlanningId: completed.planningId });
      return snapshot;
    }
    throw new Error(t("规划连接已结束，但未收到完成结果。请刷新检查规划记录后重试。"));
  };
}
