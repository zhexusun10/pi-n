import { useEffect, useMemo, useState } from "react";
import { t } from "../../../i18n";
import type { Config, Execution } from "../../../types";
import { graphCardIds, selectedMergerNode } from "../../../lib/graphNodeIdentity";
import { hasPendingNodeInput, isNodeWorking, nodeDependenciesCompleted } from "../../../lib/nodeWorking";
import { getMergerSystemPrompt } from "../../../services/mergerPrompt";
import { runtimeService } from "../../../services/runtime";
import { nodeConversationExecutions, type ConversationTurnShape } from "../../../services/conversationBranch";
import { projectNodeMessages, projectTurns, type ProjectionInput } from "../../../features/workbench/selectors/conversationProjection";
import { resolveExecutionModelAndThinking, resolveRetryModelAndThinking } from "../../../modelConfig";
import { useExecutionSession } from "./useExecutionSession";

export type NodeTurn = ConversationTurnShape;

interface UseSelectedNodeStateParams extends ProjectionInput {
  config: Config;
  envOverrides: Record<string, string>;
  selected: string;
  selectedMergerId: string;
  attemptId: string;
  pendingRequest: boolean;
  compactingAttempts: Record<string, boolean>;
}

function useMergerPrompt(runId: string, mergerId: string | undefined, fallback: string) {
  const [prompts, setPrompts] = useState<Record<string, string>>({});
  const key = JSON.stringify([runId, mergerId]);
  const prompt = prompts[key];
  useEffect(() => {
    if (!mergerId || !runId || prompt) return;
    let cancelled = false;
    runtimeService.getMergerPrompt(runId, mergerId).then(value => {
      if (!cancelled && value) setPrompts(prev => ({ ...prev, [key]: value }));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [runId, mergerId, key, prompt]);
  return prompt || fallback;
}

export function useSelectedNodeState(options: UseSelectedNodeStateParams) {
  const { state, index, config, envOverrides, selected, selectedMergerId, attemptId, effectiveMessages,
    pendingRequest, compactingAttempts } = options;
  const cardIds = useMemo(() => graphCardIds(state.graph), [state.graph.nodes]);
  const mergerNode = selectedMergerNode(state.graph, state.mergers, selected, selectedMergerId, cardIds);
  const publicationMergerSelected = mergerNode === "merger";
  const isNodeMergerSelected = mergerNode?.startsWith("merge:") ?? false;
  const nodeMergerTarget = isNodeMergerSelected ? mergerNode!.slice(6) : "";
  const isMerger = publicationMergerSelected || isNodeMergerSelected;
  const mergerAttempts = useMemo(() => mergerNode ? (state.mergers ?? []).filter(item => item.node === mergerNode) : [],
    [mergerNode, state.mergers]);
  const requested = mergerAttempts.find(item => item.id === selectedMergerId);
  const selectedMerger = requested?.status === "running" ? requested :
    mergerAttempts.find(item => item.status === "running") ?? requested ?? mergerAttempts.at(-1);
  const selectedMergerRunning = selectedMerger?.status === "running";
  const completedMergerReadOnly = selectedMerger?.status === "completed";
  const selectedMergerContinuable = selectedMerger?.status === "failed";
  // Publication can be an intermediate handoff. Wait for its recorded prompt
  // instead of guessing it from the user's goal.
  const fallback = useMemo(() => isNodeMergerSelected
    ? getMergerSystemPrompt(state.graph.nodes.find(item => item.id === nodeMergerTarget)?.task || "") : "",
    [isNodeMergerSelected, nodeMergerTarget, state.graph.nodes]);
  const task = useMergerPrompt(state.runId, selectedMerger?.id, fallback);
  const selectedNode = isNodeMergerSelected ? { id: selected, task } :
    state.graph.nodes.find(item => item.id === selected) ??
    (publicationMergerSelected && selectedMerger ? { id: cardIds.publication, task } : undefined);
  const selectedState = selectedNode && !isMerger ? state.nodes[selectedNode.id] : undefined;
  const conversationNode = mergerNode ?? selectedNode?.id ?? "";
  const selectedNodeLabel = publicationMergerSelected ? t("publication merger") :
    isNodeMergerSelected ? t("merger · {0}", nodeMergerTarget) : conversationNode;
  // Output byte counts and metrics change execution objects without changing
  // which durable messages belong to this conversation. Keep the full attempts
  // live below, but invalidate message matching only when membership changes.
  const executions = isMerger ? mergerAttempts : state.executions;
  const membership = useMemo(() => selectedNode ? JSON.stringify(executions
    .filter(item => item.node === conversationNode).map(item => item.id)) : "",
    [executions, conversationNode, selectedNode?.id]);
  const nodeMessages = useMemo(() => selectedNode ? projectNodeMessages(options, conversationNode, isMerger) : [],
    [selectedNode?.id, conversationNode, isMerger, effectiveMessages, state.runId, index, membership,
      state.supersededExecutionIds, state.graph.nodes, state.nodes[conversationNode]?.pendingMessages]);
  const attempts = useMemo(() => {
    if (!selectedNode) return [];
    const list = isMerger ? [...mergerAttempts] : nodeConversationExecutions(state, selectedNode.id);
    return list.sort((a, b) => a.startedAt - b.startedAt);
  }, [selectedNode?.id, isMerger, mergerAttempts, state.executions, state.supersededExecutionIds, state.events]);
  const execution: Execution | undefined = selectedMerger ?? attempts.find(item => item.id === attemptId) ?? attempts.at(-1);
  const allExecutions = useMemo(() => [...state.executions, ...(state.mergers ?? [])], [state.executions, state.mergers]);
  const { session: executionSession, usage: executionUsage, context: executionContext, showTokens: showExecutionTokenUsage } =
    useExecutionSession(allExecutions, execution, state.runMetrics,
      execution === attempts.at(-1) ? selectedState?.editExecutionId : undefined);
  // Superseded attempts count too: an edited node is not a never-run node.
  const isUnrunNode = !!selectedNode && !isMerger && !state.executions.some(item => item.node === selectedNode.id);
  const snapshotModelInfo = useMemo(() => execution ? resolveExecutionModelAndThinking(
    execution, isMerger, state.config || config, envOverrides, state.nodes[execution.node]?.modelConfig,
  ) : null, [execution, isMerger, state.nodes, state.config, config, envOverrides]);
  const retryModelInfo = !isMerger
    ? resolveRetryModelAndThinking(execution, attempts.at(-1)?.id, selectedState, state.config || config, envOverrides)
    : null;
  const nodeTurns = useMemo(() => selectedNode ? projectTurns<NodeTurn>(
    { id: `turn-0-${selectedNode.id}`, isInitial: true, executions: [] }, nodeMessages, attempts,
    (message, executions) => ({ id: message.id, isInitial: false, userMessage: message, executions }), isMerger,
  ) : [], [selectedNode?.id, isMerger, attempts, nodeMessages]);
  // A Merger has its own process, independent of the node's preparation cycle.
  const readyForDispatch = state.approved && !!selectedNode &&
    nodeDependenciesCompleted(state.graph, state.nodes, selectedNode.id);
  const latest = nodeTurns.at(-1);
  const unassigned = !!latest && !latest.executions.length && !latest.userMessage?.executionId;
  const isSelectedNodeWorking = selectedMerger
    ? selectedMergerRunning || (pendingRequest && !completedMergerReadOnly && !selectedMergerContinuable)
    : isNodeWorking(selectedState?.status, execution, pendingRequest, unassigned ? latest.userMessage : undefined,
      state.paused, readyForDispatch, hasPendingNodeInput(selectedState));
  const isSelectedNodeCompacting = isSelectedNodeWorking && !!execution?.id && !!compactingAttempts[execution.id];
  const waitingForNodeExecution = unassigned && latest.userMessage?.delivery !== "steered" &&
    (isSelectedNodeWorking || (pendingRequest && !latest.userMessage?.delivery));
  return {
    cardIds, publicationMergerSelected, isNodeMergerSelected, nodeMergerTarget, selectedMerger, selectedMergerRunning,
    completedMergerReadOnly, selectedNode, selectedState, conversationNode, selectedNodeLabel, selectedMergerContinuable,
    attempts, allExecutions, execution, executionSession, executionUsage, executionContext, showExecutionTokenUsage,
    isMerger, isUnrunNode, snapshotModelInfo, retryModelInfo, nodeTaskText: selectedNode?.task ?? "", nodeTurns,
    isSelectedNodeWorking, isSelectedNodeCompacting, waitingForNodeExecution,
  };
}
