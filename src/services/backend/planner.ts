import type { Snapshot } from "../../types";
import type { PlannerRequest } from "../apiContract.generated";
import { createPlanningStream, type PlanGoalStream } from "../planningStream";
import { postPlanningStream } from "../planningTransport";
import { beginSnapshotWrite, request } from "./request";
import { runQueries } from "./runs";

export const plannerApi = {
  planGoal: (input: Pick<PlannerRequest, "goal" | "config" | "mode" | "images" | "literalSlash">) =>
    request<Snapshot>("plan_goal", input),
  async planGoalStream(...args: Parameters<PlanGoalStream>) {
    const settle = beginSnapshotWrite();
    try {
      const send = createPlanningStream(postPlanningStream, settle, runQueries.snapshotForRun);
      return await send(...args);
    } finally {
      settle();
    }
  },
};
