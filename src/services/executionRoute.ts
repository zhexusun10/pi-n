import type { Snapshot, PlanRouteType, PlanMode } from "../types";

export function deduceRouteType(snap: Snapshot): PlanRouteType {
  if (snap.planType === "graph" || snap.planType === "serial") return snap.planType;
  return "undecided";
}

export function resolveRunRouteType({
  runId,
  activeRunId,
  activeRouteType,
  cachedSnapshot,
  runMode,
}: {
  runId: string;
  activeRunId?: string;
  activeRouteType?: PlanRouteType;
  cachedSnapshot?: Snapshot;
  runMode?: PlanMode;
}): PlanRouteType {
  if (runId && runId === activeRunId && activeRouteType && activeRouteType !== "undecided") {
    return activeRouteType;
  }
  if (cachedSnapshot) {
    const deduced = deduceRouteType(cachedSnapshot);
    if (deduced !== "undecided") return deduced;
  }
  if (runMode === "serial" || runMode === "graph") {
    return runMode;
  }
  return "undecided";
}


