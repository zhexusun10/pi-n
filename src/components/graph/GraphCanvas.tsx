import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { Background, ControlButton, Controls, Panel, ReactFlow, useNodes, useReactFlow, useStore, useStoreApi, type Node, type Edge, type NodeChange, type NodeTypes, type EdgeTypes } from "@xyflow/react";
import { Maximize } from "lucide-react";
import { t } from "../../i18n";
import { useAnimatedNodes } from "../../hooks/useAnimatedNodes";
import { useGraphViewport } from "../../hooks/useGraphViewport";
import { dependencyChain, filterGraph, type GraphFilter } from "../../lib/graphInspection";
import { GraphStatusFilter } from "./GraphStatusFilter";
import { TaskNode, type WorkNode } from "./TaskNode";
import { SmoothWorkflowEdge } from "./WorkflowEdge";
import { graphFitOptions, overviewViewport, runningViewportForGraph, taskNodeStrokeMetrics } from "../../lib/graphFit";

/** Synchronize the viewport with the committed React Flow positions before paint. */
function RenderedLayout({ onLayout }: { onLayout: () => void }) {
  const nodes = useNodes();
  useLayoutEffect(onLayout, [nodes, onLayout]);
  return null;
}

/** Sync zoom-compensated stroke variables on the React Flow container without re-rendering nodes. */
function ViewportStrokeScale() {
  const store = useStoreApi();
  useLayoutEffect(() => {
    let lastDomNode: HTMLDivElement | null = null;
    let lastZoom = Number.NaN;
    const sync = (domNode: HTMLDivElement | null, zoom: number) => {
      if (!domNode || (domNode === lastDomNode && zoom === lastZoom)) return;
      lastDomNode = domNode;
      lastZoom = zoom;
      const { borderScale, selectedRingWidth } = taskNodeStrokeMetrics(zoom);
      domNode.style.setProperty("--task-node-border-scale", String(borderScale));
      domNode.style.setProperty("--task-node-ring-width", selectedRingWidth);
    };
    const initial = store.getState();
    sync(initial.domNode, initial.transform[2]);
    return store.subscribe(state => {
      sync(state.domNode, state.transform[2]);
    });
  }, [store]);
  return null;
}

/** Read the rendered geometry and latest status at the moment the button is pressed. */
function FitGraphButton({ onFitStart }: { onFitStart: () => void }) {
  const instance = useReactFlow();
  const store = useStoreApi();
  const label = useStore(state => state.ariaLabelConfig["controls.fitView.ariaLabel"]);
  const fit = () => {
    onFitStart();
    const { width, height } = store.getState();
    const viewport = runningViewportForGraph(instance, width, height);
    const nodes = instance.getNodes();
    if (viewport) void instance.setViewport(viewport);
    else if (nodes.length) void instance.setViewport(overviewViewport(instance.getNodesBounds(nodes), width, height));
  };
  return <ControlButton className="react-flow__controls-fitview" title={label} aria-label={label} onClick={fit}>
    <Maximize style={{ fill: "none" }} />
  </ControlButton>;
}

/** Streaming conversation changes do not need to resubscribe/render the graph canvas. */
const defaultNodes = { work: TaskNode };
const defaultEdges = { workflow: SmoothWorkflowEdge };

export const GraphCanvas = memo(function GraphCanvas({ runKey, planning, savingNodeId, canvasRef, nodes, edges, nodeTypes = defaultNodes, edgeTypes = defaultEdges, tokens, onSelect, onPaneContextMenu, onCanvasReady }: {
  runKey: string; planning: boolean; savingNodeId?: string; canvasRef: React.RefObject<HTMLDivElement | null>;
  onCanvasReady?: () => void;
  nodes: WorkNode[]; edges: Edge[]; nodeTypes?: NodeTypes; edgeTypes?: EdgeTypes;
  tokens: { graphEdgeDefault: string; graphEdgeFeedback: string; graphGridDot: string };
  onSelect: (id: string) => void;
  onPaneContextMenu: (event: React.MouseEvent | MouseEvent) => void;
}) {
  const [filter, setFilter] = useState<GraphFilter>("all");
  const [hovered, setHovered] = useState("");
  const visible = useMemo(() => filterGraph(nodes, edges, filter), [nodes, edges, filter]);
  const animated = useAnimatedNodes(visible.nodes, runKey);
  const { ready, initialize, synchronize, manualFit } = useGraphViewport(runKey, true, visible.nodes, visible.edges, planning, canvasRef);
  useLayoutEffect(() => { if (ready) onCanvasReady?.(); }, [ready, onCanvasReady]);
  const selected = visible.nodes.find(node => node.data.selected)?.id;
  const hoveredFocus = hovered !== selected && visible.nodes.some(node => node.id === hovered) ? hovered : "";
  const selectedChain = useMemo(() => selected ? dependencyChain(edges, selected) : null, [edges, selected]);
  const edgeChain = useMemo(() => hoveredFocus ? dependencyChain(edges, hoveredFocus) : selectedChain, [edges, hoveredFocus, selectedChain]);
  const displayedEdges = useMemo(() => !edgeChain ? visible.edges : visible.edges.map(edge => {
    const related = edgeChain.links.has(edge.id);
    return { ...edge,
      zIndex: related ? 1 : 0,
      className: `${edge.className ?? ""} ${related ? "chain-edge" : "chain-muted"}`,
      style: related ? {
        ...edge.style,
        strokeWidth: "max(2.75px, calc(2px * var(--task-node-border-scale, 1)))",
        stroke: edge.data?.isFeedback ? tokens.graphEdgeFeedback : "var(--brand-default)",
      } : edge.style,
    };
  }), [visible.edges, edgeChain, tokens.graphEdgeFeedback]);
  // These are controlled nodes. React Flow reports measured dimensions via
  // onNodesChange; retain them when streamed edits/animation replace a node.
  // Dropping `measured` makes React Flow hide and re-measure the card each frame.
  const [measurements, setMeasurements] = useState({ key: runKey, sizes: new Map<string, { width: number; height: number }>() });
  const nodeIds = JSON.stringify(nodes.map(node => node.id));
  useEffect(() => {
    const ids = new Set<string>(JSON.parse(nodeIds));
    setMeasurements(previous => {
      if (previous.key === runKey && [...previous.sizes.keys()].every(id => ids.has(id))) return previous;
      return { key: runKey, sizes: new Map([...previous.sizes].filter(([id]) => previous.key === runKey && ids.has(id))) };
    });
  }, [runKey, nodeIds]);
  const onNodesChange = useCallback((changes: NodeChange[]) => {
    const dimensions = changes.filter(change => change.type === "dimensions" && change.dimensions);
    if (!dimensions.length) return;
    setMeasurements(previous => {
      const sizes = new Map(previous.key === runKey ? previous.sizes : []);
      let changed = previous.key !== runKey;
      for (const change of dimensions) {
        if (change.type !== "dimensions" || !change.dimensions) continue;
        const before = sizes.get(change.id);
        if (before?.width !== change.dimensions.width || before?.height !== change.dimensions.height) {
          sizes.set(change.id, change.dimensions);
          changed = true;
        }
      }
      return changed ? { key: runKey, sizes } : previous;
    });
  }, [runKey]);
  // Hover previews affect edges only. Keep node styles and geometry stable while
  // the pointer crosses cards so unrelated cards do not flash between opacities.
  const measuredNodes = useMemo(() => animated.map(node => {
    const measured = measurements.key === runKey ? measurements.sizes.get(node.id) : undefined;
    const className = selectedChain ? `${node.className ?? ""} ${selectedChain.nodes.has(node.id) ? "chain-node" : "chain-muted"}` : node.className;
    return measured || selectedChain ? { ...node, measured, className } : node;
  }), [animated, measurements, runKey, selectedChain]);
  const enterNode = useCallback((_: React.MouseEvent, node: Node) => setHovered(node.id), []);
  const leaveNode = useCallback(() => setHovered(""), []);
  const changeFilter = useCallback((value: GraphFilter) => {
    setHovered("");
    setFilter(value);
  }, []);
  const select = useCallback((_: React.MouseEvent, node: Node) => onSelect(node.id), [onSelect]);
  const clear = useCallback(() => onSelect(""), [onSelect]);
  return <>
    <svg style={{ position: "absolute", width: 0, height: 0, pointerEvents: "none" }} aria-hidden="true">
      <defs>
        <marker id="workflow-arrow-default" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="14" markerHeight="14" markerUnits="userSpaceOnUse" orient="auto">
          <path d="M 1.25 1.75 L 9 5 L 1.25 8.25 L 3 5 Z" fill={tokens.graphEdgeDefault} />
        </marker>
        <marker id="workflow-arrow-feedback" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="10" markerHeight="10" markerUnits="userSpaceOnUse" orient="auto">
          <path d="M 1.25 1.75 L 9 5 L 1.25 8.25 L 3 5 Z" fill={tokens.graphEdgeFeedback || "#8B5CF6"} />
        </marker>
      </defs>
    </svg>
    <ReactFlow<Node, Edge> key={runKey} fitView fitViewOptions={graphFitOptions} onInit={instance => initialize(instance, runKey)}
      style={{ opacity: ready ? 1 : 0, pointerEvents: ready ? "auto" : "none" }}
      nodes={measuredNodes} onNodesChange={onNodesChange} edges={displayedEdges} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
      onNodeMouseEnter={enterNode} onNodeMouseLeave={leaveNode}
      onNodeClick={select} onPaneClick={clear} onPaneContextMenu={onPaneContextMenu} minZoom={graphFitOptions.minZoom} maxZoom={graphFitOptions.maxZoom}
      nodesDraggable={false} nodesConnectable={false} elementsSelectable={false} proOptions={{ hideAttribution: true }}>
      <RenderedLayout onLayout={synchronize} />
      {savingNodeId && !nodes.some(node => node.id === savingNodeId) && (
        <Panel position="top-left" className="pending-node-preview" role="status">
          <strong>{savingNodeId}</strong>
        </Panel>
      )}
      {nodes.length > 0 && <Panel position="top-right" className="graph-inspection-controls nodrag nopan nowheel">
        <GraphStatusFilter value={filter} onChange={changeFilter} />
      </Panel>}
      {filter !== "all" && !visible.nodes.length && <div className="graph-filter-empty" role="status">{t("没有匹配状态的节点")}</div>}
      <ViewportStrokeScale />
      <Background color={tokens.graphGridDot} gap={20} size={1} />
      <Controls showInteractive={false} showFitView={false}>
        <FitGraphButton onFitStart={manualFit} />
      </Controls>
    </ReactFlow>
  </>;
});
