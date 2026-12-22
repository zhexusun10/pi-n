import { t } from "../i18n";
import { useMemo, useRef } from "react";
import { shareById } from "../services/structuralSharing";
import { priorExecutionDurationSeconds } from "../services/sessionMetrics";
import type { Edge } from "@xyflow/react";
import { type FeedbackExhaustion, type Graph, type Plan, type RuntimeActivity, type Snapshot } from "../types";
import { graphCardIds, graphEdgeId } from "../lib/graphNodeIdentity";
import { inactiveConversationExecutions } from "../lib/runPhase";
import { layoutGraphColumns, NODE_WIDTH, PADDING_X, routeGraphEdges, type GraphPosition } from "../lib/graphLayout";
import { tokens } from "../tokens";
import type { WorkNode } from "../components/graph/TaskNode";

// Use the same card dimensions and row spacing for tasks and Merger executions.
const NODE_BASE_HEIGHT = 196;
const NODE_ORIGIN: [number, number] = [0, 0.5];
const ROW_PITCH = 320;
const PADDING_Y = 24;

type GraphEdge = Graph["edges"][number];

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

export function computeExecutionLayers(graph: Graph, plan?: Plan | null): string[][] {
  if (plan?.executionBatches && plan.executionBatches.length > 0) {
    const scheduled = new Set(plan.executionBatches.flat());
    const missing = graph.nodes.map((node) => node.id).filter((name) => !scheduled.has(name));
    return missing.length ? [...plan.executionBatches, missing] : plan.executionBatches;
  }
  const nodeNames = graph.nodes.map((n) => n.id);
  if (nodeNames.length === 0) return [];
  const names = new Set(nodeNames);
  const deps = graph.edges.filter(
    (e) => !e.feedback && names.has(e.from) && names.has(e.to)
  );
  const children = new Map<string, string[]>();
  for (const edge of deps) {
    const targets = children.get(edge.from);
    if (targets) targets.push(edge.to); else children.set(edge.from, [edge.to]);
  }
  const inDegree = new Map<string, number>(nodeNames.map((n) => [n, 0]));
  for (const edge of deps) {
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
  }
  let ready = nodeNames.filter((n) => inDegree.get(n) === 0);
  const visited = new Set<string>();
  const layers: string[][] = [];
  while (ready.length > 0) {
    layers.push(ready);
    const next: string[] = [];
    for (const name of ready) {
      visited.add(name);
      for (const target of children.get(name) ?? []) {
        const deg = (inDegree.get(target) ?? 1) - 1;
        inDegree.set(target, deg);
        if (deg === 0) next.push(target);
      }
    }
    ready = next;
  }
  const remaining = nodeNames.filter((n) => !visited.has(n));
  if (remaining.length > 0) layers.push(remaining);
  return layers.length > 0 ? layers : [nodeNames];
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
export function graphFeedbackEnabled(state: Pick<Snapshot, "graph" | "config">, draftEnabled = false): boolean {
  return state.graph.edges.some(edge => edge.feedback)
    || (state.config ? (state.config.feedbackEnabled ?? false) : draftEnabled);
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
  const cardIds = useMemo(() => graphCardIds(state.graph), [state.graph.nodes]);
  // Current cards follow the conversation branch. Historical publication
  // receipts below still resolve producers from the original executions.
  const inactive = useMemo(() => inactiveConversationExecutions(state), [state.supersededExecutionIds, state.executionHistory]);
  const mergerAttempts = useMemo(() => indexAttempts(state.mergers ?? [], inactive), [state.mergers, inactive]);
  // Saved routes remain executable when the default for future edits changes.
  // Render the authoritative graph, never hide those routes behind Settings.
  const mergeTargets = useMemo(() => {
    const targets = new Map<string, NonNullable<Snapshot["mergers"]>[number]>();
    const names = new Set(state.graph.nodes.map((node) => node.id));
    for (const [name, attempts] of mergerAttempts) {
      const target = name.startsWith("merge:") ? name.slice(6) : "";
      if (target && names.has(target)) targets.set(target, attempts.at(-1)!);
    }
    return targets;
  }, [mergerAttempts, state.graph.nodes]);

  // Bind the card to the publication that launched this execution, not the
  // Run's current publication (which is cleared when the next group starts).
  const publicationAttempts = mergerAttempts.get("merger");
  const publicationMerger = publicationAttempts?.at(-1);
  const publicationContext = useMemo(() => {
    let start = -1;
    for (let index = state.events.length - 1; index >= 0; index--) {
      const event = state.events[index];
      if (event.type === "merger_started" && publicationMerger && event.execution?.id === publicationMerger.id) {
        start = index;
        break;
      }
    }
    if (start < 0) return {
      recorded: false, handoff: !!state.batchHandoff, heads: state.publication?.heads ?? [],
      consumers: state.batchHandoff?.consumers,
    };
    let heads: string[] | undefined;
    for (let index = start - 1; index >= 0; index--) {
      const event = state.events[index];
      if (event.type === "publication_started") heads ??= event.heads;
      if (event.type === "batch_handoff_requested") return {
        recorded: !!heads?.length, handoff: true, heads: heads ?? [], consumers: event.consumers,
      };
      if (["publication_completed", "execution_batch_started", "created"].includes(event.type)) break;
    }
    return { recorded: !!heads?.length, handoff: false, heads: heads ?? [], consumers: undefined };
  }, [state.events, state.batchHandoff, state.publication, publicationMerger?.id]);
  const publicationTargets = useMemo(() => {
    const names = new Set(state.graph.nodes.map((node) => node.id));
    if (publicationContext.recorded || publicationContext.handoff) {
      const heads = new Set(publicationContext.heads);
      const producers = new Set(state.executions.filter(execution => execution.after && heads.has(execution.after))
        .map(execution => execution.node));
      if (producers.size > 0) return new Set(Array.from(names).filter(name => producers.has(name)));
      return new Set(Array.from(names).filter(name => !!state.nodes[name]?.head && heads.has(state.nodes[name].head!)));
    }
    const planned = (state.plan?.terminals ?? []).filter((name) => names.has(name));
    if (planned.length) return new Set(planned);
    const hasDependencyChild = new Set(
      state.graph.edges
        .filter((edge) => !edge.feedback && names.has(edge.from) && names.has(edge.to))
        .map((edge) => edge.from),
    );
    return new Set(Array.from(names).filter((name) => !hasDependencyChild.has(name)));
  }, [state.graph, state.plan, state.nodes, state.executions, publicationContext]);
  const topology = useMemo(() => computeExecutionLayers(state.graph, state.plan), [state.graph, state.plan]);
  const displayLayers = useMemo(() => publicationMerger
    ? alignPublicationReaders(topology, state.graph.edges, publicationTargets, publicationContext.consumers)
    : topology, [topology, state.graph.edges, publicationMerger, publicationTargets, publicationContext.consumers]);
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
    let y = PADDING_Y + NODE_BASE_HEIGHT / 2;
    let renderedLayer = -1;
    const nextRow = () => {
      if (renderedLayer >= 0) y += ROW_PITCH;
      return { y, layer: ++renderedLayer };
    };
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
      if (publicationMerger && publicationContext.handoff && layer === publicationLayer) placePublication();
    });
    if (publicationMerger && !publicationPosition) placePublication();
    return { positions, mergerPlacements, publicationPosition };
  }, [layers, columns, mergeTargets, publicationMerger, publicationContext.handoff, publicationTargets]);
  const publicationPosition = graphLayout.publicationPosition;
  // Only the readers that requested this write-back depend on its Merger.
  // Older handoffs lack reader IDs; private children still use sealed inputs.
  const projectedDependencies = useMemo(() => {
    const consumers = publicationContext.handoff && publicationPosition
      ? new Set(publicationContext.consumers ?? state.graph.nodes.filter(node => !node.isolatedWorkspace).map(node => node.id))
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
      const source = throughPublication ? cardIds.publication : edge.from;
      const target = !edge.feedback && mergeTargets.has(edge.to) ? cardIds.mergers.get(edge.to)! : edge.to;
      const id = throughPublication ? graphEdgeId({ from: source, to: target, feedback: false }) : originalId;
      const existing = projected.get(id);
      if (existing) existing.originalIds.push(originalId);
      else projected.set(id, { id, edge, source, target, throughPublication, originalIds: [originalId] });
    }
    return [...projected.values()];
  }, [state.graph, publicationContext, publicationPosition, publicationTargets, graphLayout, cardIds, mergeTargets]);
  const publicationHasDownstream = projectedDependencies.some(edge => edge.throughPublication);
  const edgeRouting = useMemo(() => {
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
    const routing = routeGraphEdges(links, publicationPosition);
    for (const { id, originalIds } of projectedDependencies) {
      for (const originalId of originalIds) routing.set(originalId, routing.get(id)!);
    }
    return routing;
  }, [projectedDependencies, graphLayout, publicationPosition, publicationTargets]);

  const indexes = useMemo(() => indexGraphInputs(state.graph, state.executions, inactive), [state.graph, state.executions, inactive]);
  const feedbackExhaustion = useMemo(() => indexFeedbackExhaustion(state, indexes.attempts), [state.graph, state.nodes, state.events, indexes]);

  const nodes = useMemo<WorkNode[]>(() => {
    const taskNodes: WorkNode[] = state.graph.nodes.map((node) => {
      const position = graphLayout.positions.get(node.id) ?? { x: PADDING_X, y: PADDING_Y, layer: 0 };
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
        position: { x: position.x, y: position.y },
        // A short-lived entrance class lets newly created cards animate in
        // without re-triggering the animation on later data updates.
        className: recentlyAddedNodeNames.has(node.id) ? "node-entering" : undefined,
        data: {
          id: node.id,
          task: node.task,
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
      const attempts = mergerAttempts.get(merger.node)!;
      return {
        id: cardIds.mergers.get(target)!, type: "work", width: NODE_WIDTH, origin: NODE_ORIGIN,
        position: { x: placement.x, y: placement.y },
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
    if (!publicationAttempts || !publicationMerger || !publicationPosition) return [...taskNodes, ...mergerNodes];
    return [...taskNodes, ...mergerNodes, {
      id: cardIds.publication, type: "work", width: NODE_WIDTH, origin: NODE_ORIGIN,
      position: { x: publicationPosition.x, y: publicationPosition.y },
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
  }, [state.graph, state.nodes, indexes, feedbackExhaustion, mergerAttempts, selected, selectedMergerId, graphLayout, edgeRouting, mergeTargets, publicationMerger, publicationAttempts, publicationPosition, publicationTargets, publicationHasDownstream, recentlyAddedNodeNames, cardIds]);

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
                // As soon as preparation completes (prepared event or output produced),
                // it immediately turns back into a solid line without waiting for node completion!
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
        data: { isNew, isFeedback, routeX: routing?.routeX, routeSide: routing?.routeSide },
        style: {
          stroke: isFeedback ? tokens.graphEdgeFeedback : tokens.graphEdgeDefault,
          strokeWidth: 1.5,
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
            id: `publication:${name}->merger`, source: name, target: cardIds.publication,
            sourceHandle: routing?.sourceHandle ?? "bottom", targetHandle: routing?.targetHandle ?? "top", type: "workflow",
            markerEnd: "workflow-arrow-default",
            animated: isTerminalCompleted && isMergerRunning,
            data: { routeX: routing?.routeX, routeSide: routing?.routeSide },
            style: { stroke: tokens.graphEdgeDefault, strokeWidth: 1.5 },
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
        style: { stroke: tokens.graphEdgeDefault, strokeWidth: 1.5 },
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
