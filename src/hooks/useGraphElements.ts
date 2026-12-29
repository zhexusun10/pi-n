import { t } from "../i18n";
import { useMemo, useRef } from "react";
import { shareById } from "../services/structuralSharing";
import { priorExecutionDurationSeconds } from "../services/sessionMetrics";
import type { Edge } from "@xyflow/react";
import { type FeedbackExhaustion, type Graph, type RuntimeActivity, type Snapshot } from "../types";
import { graphCardIds, graphEdgeId, workbenchGraph } from "../lib/graphNodeIdentity";
import { inactiveConversationExecutions } from "../lib/runPhase";
import { layoutGraphColumns, NODE_WIDTH, PADDING_X, routeGraphEdges, type GraphPosition } from "../lib/graphLayout";
import { tokens } from "../tokens";
import type { WorkNode } from "../components/graph/TaskNode";

const NODE_ORIGIN: [number, number] = [0, 0.5];

type GraphEdge = Graph["edges"][number];

const edgeWidth = "max(1.5px, calc(1.1px * var(--task-node-border-scale, 1)))";

export function orderGraphLayers(layers: string[][], edges: readonly GraphEdge[]): string[][] {
  return layoutGraphColumns(layers, edges).layers;
}

function add<T>(map: Map<string, T[]>, key: string, value: T) {
  const items = map.get(key);
  if (items) items.push(value); else map.set(key, [value]);
}

function indexAttempts(executions: Snapshot["executions"], inactive?: ReadonlySet<string>) {
  const attempts = new Map<string, Snapshot["executions"]>();
  for (const execution of executions) {
    if (!inactive?.has(execution.id)) add(attempts, execution.node, execution);
  }
  return attempts;
}

export function indexGraphInputs(graph: Graph, executions: Snapshot["executions"], inactive?: ReadonlySet<string>) {
  const incoming = new Map<string, Graph["edges"]>();
  const outgoing = new Map<string, Graph["edges"]>();
  const hints = new Map<string, Graph["edges"]>();
  for (const edge of graph.edges) {
    add(incoming, edge.to, edge);
    add(outgoing, edge.from, edge);
    add(hints, edge.to, edge);
    if (edge.feedback && edge.from !== edge.to) add(hints, edge.from, edge);
  }
  return { incoming, outgoing, hints, attempts: indexAttempts(executions, inactive) };
}

/** Show skipped verdicts only for the current completed execution and route. */
export function indexFeedbackExhaustion(
  state: Pick<Snapshot, "graph" | "nodes" | "executions" | "events" | "supersededExecutionIds" | "executionHistory">,
  attempts = indexAttempts(state.executions, inactiveConversationExecutions(state)),
) {
  const routes = new Set(state.graph.edges.filter(edge => edge.feedback).map(graphEdgeId));
  const exhausted = new Map<string, FeedbackExhaustion>();
  for (const event of state.events) {
    if (event.type !== "feedback_exhausted" || !event.from || !event.to || event.count === undefined || event.limit === undefined) continue;
    const execution = attempts.get(event.from)?.at(-1);
    if (state.nodes[event.from]?.status === "completed" && execution?.status === "completed" && execution.id === event.execution_id &&
        routes.has(graphEdgeId({ from: event.from, to: event.to, feedback: true }))) {
      exhausted.set(event.from, { from: event.from, to: event.to, count: event.count, limit: event.limit });
    }
  }
  return exhausted;
}

/** Local drafts may contain new cards absent from the last execution
 * projection. Keep them visible in a separate, unscheduled display row. */
export function displayRows(graph: Graph, layers: string[][] = []): string[][] {
  const names = new Set(graph.nodes.map(node => node.id));
  const rows = layers.map(layer => layer.filter(id => names.delete(id))).filter(row => row.length);
  if (names.size) rows.push([...names]);
  return rows;
}

function indexMergerAttempts(
  state: Pick<Snapshot, "mergers">, inactive: ReadonlySet<string>, cards: ReturnType<typeof graphCardIds>,
) {
  const attempts = new Map<string, Snapshot["executions"]>();
  for (const row of state.mergers ?? []) {
    const target = row.mergerTarget;
    if (inactive.has(row.id) || !target) continue;
    const card = target.kind === "publication" ? cards.publication : cards.mergers.get(target.value);
    if (card) add(attempts, card, row);
  }
  return attempts;
}

function lastProducerLayer(layers: string[][], producers: Set<string>) {
  return layers.reduce((last, row, layer) => row.some(id => producers.has(id)) ? layer : last, -1);
}

// One receipt can serve readers on different branches. A shallow reader may
// share a topology layer with a deeper producer. Move only its display row and
// affected descendants; never change the plan or impose a scheduling barrier.
function alignPublicationReaders(layers: string[][], edges: readonly GraphEdge[], producers: Set<string>, consumers?: string[]) {
  if (!consumers?.length) return layers;
  const after = lastProducerLayer(layers, producers) + 1;
  const readers = new Set(consumers);
  if (!layers.some((row, i) => i < after && row.some(id => readers.has(id)))) return layers;
  const earliest = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const { from, to, feedback } of edges) {
    if (feedback) continue;
    add(children, from, to);
    if (producers.has(from) && readers.has(to)) earliest.set(to, after);
  }
  // A revision can place an old reader upstream of a producer. Keep those
  // ancestors in place without dropping the handoff on independent branches.
  const upstream = new Set(producers);
  for (let layer = after - 1; layer >= 0; layer--) {
    for (const name of layers[layer]) {
      if (children.get(name)?.some(child => upstream.has(child))) upstream.add(name);
      if (upstream.has(name)) earliest.delete(name);
    }
  }
  const rows: string[][] = [];
  for (const [layer, names] of layers.entries()) {
    for (const name of names) {
      const row = Math.max(layer, earliest.get(name) ?? 0);
      if (row > layer) {
        // Incomplete draft plans can still group unscheduled nodes together.
        if (producers.has(name)) return layers;
        for (const child of children.get(name) ?? []) {
          earliest.set(child, Math.max(row + 1, earliest.get(child) ?? 0));
        }
      }
      (rows[row] ??= []).push(name);
    }
  }
  return rows.filter(Boolean);
}

/** A saved Run owns its display capability; existing feedback edges remain visible. */
export function graphFeedbackEnabled(state: Pick<Snapshot, "graph" | "config" | "planType">, draftEnabled = false): boolean {
  if (state.planType === "serial") return false;
  return state.graph.edges.some(edge => edge.feedback)
    || (state.config ? ("feedbackEnabled" in state.config && state.config.feedbackEnabled === true) : draftEnabled);
}

function cardTiming(attempts: Snapshot["executions"]) {
  const latest = attempts.at(-1);
  if (!latest) return {};
  const { id, startedAt, completedAt, status } = latest;
  return {
    execution: { id, startedAt, completedAt, status },
    priorDurationSeconds: priorExecutionDurationSeconds(attempts, latest),
  };
}

/** Derive topology from the snapshot only when its graph/execution inputs change. */
export function useGraphElements(
  state: Snapshot,
  selected: string,
  recentlyAddedEdgeIds: Set<string>,
  selectedMergerId = "",
  activity: RuntimeActivity[] = [],
  recentlyAddedNodeNames: Set<string> = new Set(),
) {
  const graphView = workbenchGraph(state);
  const cardIds = useMemo(() => graphCardIds(graphView, state.graph), [graphView?.mergerCards, state.graph.nodes]);
  // Current cards follow the conversation branch. Historical publication
  // receipts below still resolve producers from the original executions.
  const inactive = useMemo(() => inactiveConversationExecutions(state), [state.supersededExecutionIds, state.executionHistory]);
  const mergerAttempts = useMemo(() => indexMergerAttempts(state, inactive, cardIds), [state.mergers, inactive, cardIds]);
  const mergeTargets = useMemo(() => {
    const targets = new Map<string, NonNullable<Snapshot["mergers"]>[number]>();
    for (const [name, card] of cardIds.mergers) {
      const latest = mergerAttempts.get(card)?.at(-1);
      if (latest) targets.set(name, latest);
    }
    return targets;
  }, [mergerAttempts, cardIds]);

  const publicationAttempts = cardIds.publication ? mergerAttempts.get(cardIds.publication) : undefined;
  const publicationMerger = publicationAttempts?.at(-1);
  const publicationContext = graphView?.publication;
  const publicationTargets = useMemo(() => {
    const tasks = new Set(state.graph.nodes.map(node => node.id));
    return new Set(publicationContext?.producers.filter(id => tasks.has(id)));
  }, [state.graph.nodes, publicationContext?.producers]);
  const layersForDisplay = graphView?.layers ?? state.plan?.executionBatches;
  const topology = useMemo(() => displayRows(state.graph, layersForDisplay), [state.graph, layersForDisplay]);
  const displayLayers = useMemo(() => publicationMerger
    ? alignPublicationReaders(topology, state.graph.edges, publicationTargets, publicationContext?.consumers)
    : topology, [topology, state.graph.edges, publicationMerger, publicationTargets, publicationContext?.consumers]);
  const { layers, columns } = useMemo(
    () => layoutGraphColumns(displayLayers, state.graph.edges),
    [displayLayers, state.graph.edges],
  );
  // Merger helpers follow the vertical execution flow without widening task
  // rows. Dedicated rows keep publication between its producers and downstream tasks.
  const graphLayout = useMemo(() => {
    const positions = new Map<string, GraphPosition>();
    const mergerPlacements = new Map<string, GraphPosition>();
    let publicationPosition: GraphPosition | undefined;
    // Resolve vertical spacing after the visible dependencies are projected.
    let rowCount = 0;
    const nextRow = () => ({ layer: rowCount++ });
    const placePublication = () => {
      const producers = Array.from(publicationTargets, name => positions.get(name)).filter(position => !!position);
      const xs = producers.map(position => position.x);
      const left = xs.length ? Math.min(...xs) : PADDING_X;
      const right = xs.length ? Math.max(...xs) + NODE_WIDTH : PADDING_X + NODE_WIDTH;
      publicationPosition = { x: (left + right - NODE_WIDTH) / 2, ...nextRow() };
    };
    const publicationLayer = lastProducerLayer(layers, publicationTargets);
    layers.forEach((names, layer) => {
      const mergerRow = names.some(name => mergeTargets.has(name)) ? nextRow() : undefined;
      const row = nextRow();
      for (const name of names) {
        const column = columns.get(name)!;
        if (mergerRow && mergeTargets.has(name)) mergerPlacements.set(name, { ...column, ...mergerRow });
        positions.set(name, { ...column, ...row });
      }
      if (publicationMerger && publicationContext?.handoff && layer === publicationLayer) placePublication();
    });
    if (publicationMerger && !publicationPosition) placePublication();
    return { positions, mergerPlacements, publicationPosition, rowCount };
  }, [layers, columns, mergeTargets, publicationMerger, publicationContext?.handoff, publicationTargets]);
  const publicationPosition = graphLayout.publicationPosition;
  // Only the readers that requested this write-back depend on its Merger.
  const projectedDependencies = useMemo(() => {
    const consumers = publicationContext?.handoff && publicationPosition
      ? new Set(publicationContext?.consumers)
      : null;
    const projected = new Map<string, {
      id: string; edge: GraphEdge; source: string; target: string;
      throughPublication: boolean; originalIds: string[];
    }>();
    for (const edge of state.graph.edges) {
      const originalId = graphEdgeId(edge);
      const throughPublication = !edge.feedback && !!publicationPosition && !!consumers?.has(edge.to) &&
        publicationTargets.has(edge.from) &&
        (graphLayout.positions.get(edge.to)?.layer ?? -1) > publicationPosition.layer;
      const source = throughPublication ? cardIds.publication! : edge.from;
      const target = !edge.feedback && mergeTargets.has(edge.to) ? cardIds.mergers.get(edge.to)! : edge.to;
      const id = throughPublication ? graphEdgeId({ from: source, to: target, feedback: false }) : originalId;
      const existing = projected.get(id);
      if (existing) existing.originalIds.push(originalId);
      else projected.set(id, { id, edge, source, target, throughPublication, originalIds: [originalId] });
    }
    return [...projected.values()];
  }, [state.graph, publicationContext, publicationPosition, publicationTargets, graphLayout, cardIds, mergeTargets]);
  const publicationHasDownstream = projectedDependencies.some(edge => edge.throughPublication);
  const { routing: edgeRouting, rowY } = useMemo(() => {
    const links = projectedDependencies.map(({ id, edge, throughPublication }) => ({
      id, feedback: edge.feedback,
      from: throughPublication ? publicationPosition : graphLayout.positions.get(edge.from),
      to: (!edge.feedback && graphLayout.mergerPlacements.get(edge.to)) || graphLayout.positions.get(edge.to),
    }));
    if (publicationPosition) {
      for (const name of publicationTargets) {
        links.push({ id: `publication:${name}`, feedback: false, from: graphLayout.positions.get(name), to: publicationPosition });
      }
    }
    const { routing, rowY } = routeGraphEdges(links, graphLayout.rowCount, publicationPosition);
    for (const { id, originalIds } of projectedDependencies) {
      for (const originalId of originalIds) routing.set(originalId, routing.get(id)!);
    }
    return { routing, rowY };
  }, [projectedDependencies, graphLayout, publicationPosition, publicationTargets]);

  const indexes = useMemo(() => indexGraphInputs(state.graph, state.executions, inactive), [state.graph, state.executions, inactive]);
  const feedbackExhaustion = useMemo(() => indexFeedbackExhaustion(state, indexes.attempts), [state.graph, state.nodes, state.events, indexes]);

  const nodes = useMemo<WorkNode[]>(() => {
    const taskNodes: WorkNode[] = state.graph.nodes.map((node) => {
      const position = graphLayout.positions.get(node.id) ?? { x: PADDING_X, layer: 0 };
      const nodeAttempts = indexes.attempts.get(node.id) ?? [];
      const incoming = indexes.incoming.get(node.id) ?? [];
      const outgoing = indexes.outgoing.get(node.id) ?? [];
      const route = (edge: Graph["edges"][number]) => edgeRouting.get(graphEdgeId(edge));
      const mergerPlacement = graphLayout.mergerPlacements.get(node.id);
      const rawStatus = state.nodes[node.id]?.status ?? "waiting";
      const status = rawStatus === "running" && mergeTargets.get(node.id)?.status === "running" ? "waiting" : rawStatus;
      return {
        id: node.id,
        type: "work",
        width: NODE_WIDTH,
        origin: NODE_ORIGIN,
        position: { x: position.x, y: rowY[position.layer] },
        // A short-lived entrance class lets newly created cards animate in
        // without re-triggering the animation on later data updates.
        className: recentlyAddedNodeNames.has(node.id) ? "node-entering" : undefined,
        data: {
          id: node.id,
          task: node.task,
          isolatedWorkspace: node.isolatedWorkspace,
          status,
          // Pause/Continue creates another execution record, not another attempt.
          attempts: nodeAttempts.reduce((latest, execution) => Math.max(latest, execution.attempt), 0),
          hint: (indexes.hints.get(node.id) ?? [])
            .map((edge) => `${edge.from} → ${edge.to}${edge.feedback ? " (feedback)" : ""}`)
            .join("\n"),
          reviewer: outgoing.some((edge) => edge.feedback),
          feedbackExhaustion: feedbackExhaustion.get(node.id),
          // A merger conversation is its own selected card; the node card is not
          // highlighted while one of its merger attempts is addressed.
          selected: selected === node.id && !selectedMergerId,
          ...cardTiming(nodeAttempts),
          worktree: nodeAttempts.at(-1)?.worktree ?? "",
          hasTop: !!mergerPlacement || incoming.some((edge) => route(edge)?.targetHandle === "top"),
          hasBottom: outgoing.some((edge) => route(edge)?.sourceHandle === "bottom") ||
            (!!publicationMerger && publicationTargets.has(node.id)),
          hasLeftTarget: incoming.some((edge) => route(edge)?.targetHandle === "left-target"),
          hasLeftSource: outgoing.some((edge) => route(edge)?.sourceHandle === "left-source"),
          hasRightTarget: incoming.some((edge) => route(edge)?.targetHandle === "right-target"),
          hasRightSource: outgoing.some((edge) => route(edge)?.sourceHandle === "right-source"),
        },
      };
    });
    // Graph edits can reallocate a helper's old card ID to another helper.
    // A selected execution identifies exactly one surviving conversation.
    const mergerSelected = (card: string, attempts: Snapshot["executions"]) => !!selected && (selectedMergerId
      ? attempts.some(attempt => attempt.id === selectedMergerId)
      : selected === card);
    // A merger is an execution, not a planner node. Show one card per fan-in
    // target only after a real conflict has launched the resolver.
    const mergerNodes = Array.from(mergeTargets, ([target, merger]): WorkNode => {
      const placement = graphLayout.mergerPlacements.get(target)!;
      const attempts = mergerAttempts.get(cardIds.mergers.get(target)!)!;
      return {
        id: cardIds.mergers.get(target)!, type: "work", width: NODE_WIDTH, origin: NODE_ORIGIN,
        position: { x: placement.x, y: rowY[placement.layer] },
        data: {
          id: "merger", task: t("合并上游分支冲突"), kind: "merger",
          status: merger.status === "completed" ? "completed" : merger.status === "running" ? "running" : "failed",
          attempts: attempts.length, hint: t("合并至 {0}", target), reviewer: false,
          selected: mergerSelected(cardIds.mergers.get(target)!, attempts),
          ...cardTiming(attempts),
          worktree: merger.worktree, hasTop: true, hasBottom: true,
          hasLeftTarget: false, hasLeftSource: false,
          hasRightTarget: false, hasRightSource: false,
        },
      };
    });
    if (!cardIds.publication || !publicationAttempts || !publicationMerger || !publicationPosition) return [...taskNodes, ...mergerNodes];
    return [...taskNodes, ...mergerNodes, {
      id: cardIds.publication, type: "work", width: NODE_WIDTH, origin: NODE_ORIGIN,
      position: { x: publicationPosition.x, y: rowY[publicationPosition.layer] },
      data: {
        id: "merger",
        task: t("合并以及修复已完成的节点的写回冲突，一次合并可能调用多次merger合并多个工作区"), kind: "merger",
        status: publicationMerger.status === "completed" ? "completed" : publicationMerger.status === "running" ? "running" : "failed",
        attempts: publicationAttempts.length, hint: t("合并至源目录"), reviewer: false,
        selected: mergerSelected(cardIds.publication, publicationAttempts),
        ...cardTiming(publicationAttempts),
        worktree: publicationMerger.worktree, hasTop: true, hasBottom: publicationHasDownstream,
        hasLeftTarget: false, hasLeftSource: false, hasRightTarget: false, hasRightSource: false,
      },
    }];
  }, [state.graph, state.nodes, indexes, feedbackExhaustion, mergerAttempts, selected, selectedMergerId, graphLayout, edgeRouting, rowY, mergeTargets, publicationMerger, publicationAttempts, publicationPosition, publicationTargets, publicationHasDownstream, recentlyAddedNodeNames, cardIds]);

  const edges = useMemo<Edge[]>(() => {
    const graphEdges = projectedDependencies.map(({ id, edge, source, target, throughPublication, originalIds }) => {
      const isFeedback = !!edge.feedback;
      const routing = edgeRouting.get(id);
      const isNew = !isFeedback && originalIds.some(edgeId => recentlyAddedEdgeIds.has(edgeId));

      let animated = false;
      if (isFeedback) {
        // Applied senders wait for this target's repair before their recheck is dispatched.
        const continuation = state.nodes[edge.from]?.feedbackContinuation;
        animated = !!continuation?.sender && continuation.target === edge.to && !continuation.dispatched &&
          state.nodes[edge.to]?.status === "running";
      } else {
        const fromCompleted = throughPublication
          ? publicationMerger?.status === "completed"
          : state.nodes[edge.from]?.status === "completed";
        if (fromCompleted) {
          if (mergeTargets.has(edge.to)) {
            const merger = mergeTargets.get(edge.to);
            animated = merger?.status === "running";
          } else {
            const toNode = state.nodes[edge.to];
            const toStatus = toNode?.status;
            const toAttempts = indexes.attempts.get(edge.to) ?? [];
            const latestExec = toAttempts.at(-1);

            const isTerminal = !toNode || toStatus === "completed" || toStatus === "failed" || toStatus === "paused" || toStatus === "blocked";
            if (!isTerminal) {
              const incomingDeps = (indexes.incoming.get(edge.to) ?? []).filter((e) => !e.feedback);
              const allParentsCompleted = incomingDeps.length > 0 && incomingDeps.every((e) => state.nodes[e.from]?.status === "completed");

              if (allParentsCompleted) {
                const isCurrentExecRunning = latestExec != null && (latestExec.status === "running" || toStatus === "running");
                const isPrepared = isCurrentExecRunning && (
                  state.events.some((e) => e.type === "prepared" && e.execution_id === latestExec.id) ||
                  (latestExec.output?.length ?? 0) > 0 ||
                  (latestExec.outputBytes ?? 0) > 0
                );
                const isPreparingActivity = activity.some(
                  (a) => a.kind === "workspace_prepare" && a.nodes.includes(edge.to)
                );

                // Workspace is actively transferring when all upstream parents are completed,
                // and the workspace preparation has not yet completed.
                animated = isPreparingActivity || !isPrepared;
              }
            }
          }
        }
      }

      return {
        id,
        source,
        target,
        type: "workflow",
        sourceHandle: routing?.sourceHandle ?? "bottom",
        targetHandle: routing?.targetHandle ?? "top",
        className: [isNew && "edge-entering", isFeedback && "feedback-edge"].filter(Boolean).join(" ") || undefined,
        animated,
        markerEnd: isFeedback ? "workflow-arrow-feedback" : "workflow-arrow-default",
        data: { isNew, isFeedback, ...routing },
        style: {
          stroke: isFeedback ? tokens.graphEdgeFeedback : tokens.graphEdgeDefault,
          strokeWidth: edgeWidth,
          strokeDasharray: isFeedback ? "5 4" : undefined,
        },
      };
    });
    const publicationEdges: Edge[] = publicationMerger
      ? Array.from(publicationTargets, (name): Edge => {
          const routing = edgeRouting.get(`publication:${name}`);
          const isTerminalCompleted = state.nodes[name]?.status === "completed";
          const isMergerRunning = publicationMerger.status === "running";
          return {
            id: `publication:${name}->merger`, source: name, target: cardIds.publication!,
            sourceHandle: routing?.sourceHandle ?? "bottom", targetHandle: routing?.targetHandle ?? "top", type: "workflow",
            markerEnd: "workflow-arrow-default",
            animated: isTerminalCompleted && isMergerRunning,
            data: routing,
            style: { stroke: tokens.graphEdgeDefault, strokeWidth: edgeWidth },
          };
        })
      : [];
    const mergerEdges: Edge[] = Array.from(mergeTargets.keys(), (target): Edge => {
      const merger = mergeTargets.get(target);
      const isMergerCompleted = merger?.status === "completed";
      const toNode = state.nodes[target];
      const toStatus = toNode?.status;
      const toAttempts = indexes.attempts.get(target) ?? [];
      const latestTargetExec = toAttempts.at(-1);
      const isTargetExecRunning = latestTargetExec != null && (latestTargetExec.status === "running" || toStatus === "running");
      const isTargetPrepared = isTargetExecRunning && (
        state.events.some((e) => e.type === "prepared" && e.execution_id === latestTargetExec.id) ||
        (latestTargetExec.output?.length ?? 0) > 0 ||
        (latestTargetExec.outputBytes ?? 0) > 0
      );
      const isTargetPreparingActivity = activity.some(
        (a) => a.kind === "workspace_prepare" && a.nodes.includes(target)
      );
      const isTargetTerminal = !toNode || toStatus === "completed" || toStatus === "failed" || toStatus === "paused" || toStatus === "blocked";
      const animated = isMergerCompleted && !isTargetTerminal && (isTargetPreparingActivity || !isTargetPrepared);

      return {
        id: `merger:${target}->${target}`, source: cardIds.mergers.get(target)!, target,
        sourceHandle: "bottom",
        targetHandle: "top",
        type: "workflow",
        markerEnd: "workflow-arrow-default",
        animated,
        style: { stroke: tokens.graphEdgeDefault, strokeWidth: edgeWidth },
      };
    });
    return [...graphEdges, ...publicationEdges, ...mergerEdges];
  }, [projectedDependencies, state.nodes, state.events, activity, indexes, recentlyAddedEdgeIds, edgeRouting, mergeTargets, publicationMerger, publicationTargets, cardIds]);

  const previous = useRef({ runId: state.runId, nodes, edges });
  const shared = useMemo(() => {
    if (previous.current.runId !== state.runId) return { runId: state.runId, nodes, edges };
    return { runId: state.runId, nodes: shareById(previous.current.nodes, nodes), edges: shareById(previous.current.edges, edges) };
  }, [state.runId, nodes, edges]);
  previous.current = shared;
  return { nodes: shared.nodes, edges: shared.edges };
}
