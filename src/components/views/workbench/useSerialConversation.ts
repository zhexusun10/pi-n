import { useMemo } from "react";
import type { PlanRouteType, Config, Execution } from "../../../types";
import { projectSerialTurns, type ProjectionInput } from "../../../features/workbench/selectors/conversationProjection";
import { indexConversationBranch } from "../../../services/conversationBranch";
import { shouldDeferOlderExecutions } from "../../../services/transcriptPaging";
import { resolveExecutionModelAndThinking, resolveRetryModelAndThinking } from "../../../modelConfig";
import { hasPendingNodeInput, isNodeWorking, nodeDependenciesCompleted } from "../../../lib/nodeWorking";
import { useExecutionSession } from "./useExecutionSession";

interface SerialConversationOptions extends ProjectionInput {
  routeType: PlanRouteType;
  cardsCollapsed: boolean;
  allExecutions: Execution[];
  config: Config;
  envOverrides?: Record<string, string>;
  pendingRequest: boolean;
  isPlanning: boolean;
  retryDirectApproval?: () => Promise<boolean>;
}

export function useSerialConversation(options: SerialConversationOptions) {
  const { routeType, state, index, cardsCollapsed, allExecutions, config, envOverrides, effectiveMessages,
    pendingRequest, isPlanning } = options;
  const serialNode = routeType === "serial" ? state.graph.nodes[0] : undefined;
  const serialNodeState = serialNode ? state.nodes[serialNode.id] : undefined;
  // Keep durable append order, including edited prefixes. A clock adjustment
  // must not put an older attempt back in charge of the live controls.
  const branch = useMemo(() => routeType === "serial" ? indexConversationBranch(state, index) : undefined,
    [routeType, index, state.executions, state.mergers, state.supersededExecutionIds, state.executionHistory, state.graph.nodes, state.nodes]);
  const serialExecutions = useMemo(() => serialNode ? branch?.byNode.get(serialNode.id)?.executions.slice() ?? [] : [],
    [serialNode?.id, branch]);
  const serialExecution = serialExecutions.at(-1);
  const deferOlderSerialExecutions = useMemo(() => shouldDeferOlderExecutions(serialExecutions, cardsCollapsed), [serialExecutions, cardsCollapsed]);
  const { session: serialSession, usage: serialUsage, context: serialContext, showTokens: showSerialTokenUsage } =
    useExecutionSession(allExecutions, serialExecution, state.runMetrics, serialNodeState?.editExecutionId);
  const serialModelInfo = useMemo(() => serialExecution ? resolveExecutionModelAndThinking(
    serialExecution, false, state.config || config, envOverrides, serialNodeState?.modelConfig,
  ) : null, [serialExecution, serialNodeState?.modelConfig, state.config, config, envOverrides]);
  const serialRetryModelInfo = resolveRetryModelAndThinking(
    serialExecution, serialExecution?.id, serialNodeState, state.config || config, envOverrides,
  );
  const serialTurns = useMemo(() => routeType === "serial" ? projectSerialTurns(options, serialNode, serialExecutions, branch) : [],
    [routeType, serialNode, effectiveMessages, serialExecutions, state.originalGoal, state.runId, branch]);
  const last = serialTurns.at(-1);
  const waiting = last && !last.executions.length && !last.userMessage.executionId ? last.userMessage : undefined;
  const dependenciesReady = !serialNode || nodeDependenciesCompleted(state.graph, state.nodes, serialNode.id);
  // The foreground lock also covers unrelated operations such as deleting a
  // sidebar entry. Only an unacknowledged local send starts a new Direct turn.
  const submitting = pendingRequest && !!waiting?.steerRequestId &&
    !index.byNode.get(serialNode?.id ?? "")?.some(event => event.request_id === waiting.steerRequestId);
  const isSerialWorking = isNodeWorking(serialNodeState?.status, serialExecution, submitting, waiting,
    state.paused, dependenciesReady, hasPendingNodeInput(serialNodeState));
  // Continue can also be waiting for dispatch, with an older attempt visible.
  const awaitingStart = !state.paused && ((!serialExecution && state.phase === "awaiting_approval" && !options.retryDirectApproval) ||
    (state.approved && state.phase === "running" &&
      (serialNodeState?.status === "waiting" || serialNodeState?.status === "dirty")));
  return {
    serialNode, serialNodeState, serialExecutions, serialExecution, serialTurns, deferOlderSerialExecutions,
    serialSession, serialUsage, serialContext, showSerialTokenUsage, serialModelInfo, serialRetryModelInfo,
    isSerialExecution: !!serialNode, retryDirectApproval: options.retryDirectApproval,
    isMainViewWorking: isPlanning || (routeType === "serial" && (awaitingStart || isSerialWorking)),
  };
}
