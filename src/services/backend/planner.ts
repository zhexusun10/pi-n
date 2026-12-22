import type { Config, Snapshot } from "../../types";
import { createPlanningStream, type PlanGoalStream } from "../planningStream";
import { postPlanningStream } from "../planningTransport";
import { beginSnapshotWrite, request } from "./request";
import { runQueries } from "./runs";

export const plannerApi = {
  planGoal: (goal: string, config: Config, mode?: string) => request<Snapshot>("plan_goal", { goal, config, mode }),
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
