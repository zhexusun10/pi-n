import { useEffect, useState } from "react";
import { graphWorkState } from "../../lib/runPhase";
import { useCompileModeHidden } from "../../services/displayPreferences";
import type { PlanMode, PlanRouteType, Snapshot } from "../../types";
import { createRunStarts } from "./application/runStarts";

/** A visit owns the Home choice, opening claims and pane selection.
 * A durable observation always wins over the provisional route hint. */
export function useConversationWorkbench(state: Snapshot) {
  const [starts] = useState(createRunStarts);
  const [goal, setGoal] = useState("");
  const [routeHint, setRouteType] = useState<PlanRouteType>("undecided");
  const routeType = state.planType ?? routeHint;
  const [selected, setSelected] = useState("");
  const [selectedMergerId, setSelectedMergerId] = useState("");
  useEffect(() => {
    if (!selected) setSelectedMergerId("");
  }, [selected]);

  const [draftMode, setPlanMode] = useState<PlanMode>("serial");
  const hideCompileMode = useCompileModeHidden();
  const planMode = hideCompileMode ? "serial" : draftMode;
  useEffect(() => {
    if (hideCompileMode) setPlanMode("serial");
  }, [hideCompileMode]);

  const { active, backendPlanning } = graphWorkState(state);
  const directStarting = routeType === "serial" && state.runId.startsWith("pending-");
  return {
    goal, setGoal, planMode, setPlanMode, routeType, setRouteType, selected, setSelected,
    selectedMergerId, setSelectedMergerId, starts, active, backendPlanning, directStarting,
  };
}

export type ConversationWorkbench = ReturnType<typeof useConversationWorkbench>;
