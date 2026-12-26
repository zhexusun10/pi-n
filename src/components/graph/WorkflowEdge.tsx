import React from "react";
import { BaseEdge, getBezierPath, Position, type EdgeProps } from "@xyflow/react";

const CORNER_RADIUS = 14;

// Clearance is a canvas-colored stroke beneath the line. On a shared
// exit, omit the horizontal rail so it can't erase its own branches.
type Geometry = [path: string, labelX: number, labelY: number, branchClearance?: string];

function workflowPath(sx: number, sy: number, tx: number, ty: number, track?: number): Geometry {
  // While the layout animates, a planned track may still be outside the gap.
  const y = track !== undefined && sy + 8 < track && track < ty - 8 ? track : (sy + ty) / 2;
  const lead = Math.min(CORNER_RADIUS, (y - sy) * 0.9, (ty - y) * 0.9);
  const radius = Math.min(lead, Math.abs(tx - sx) / 2);
  const turn = Math.sign(tx - sx) * radius;
  const path = sx === tx ? `M${sx},${sy} V${ty}` :
    `M${sx},${sy} V${y - radius} Q${sx},${y} ${sx + turn},${y}` +
    ` H${tx - turn} Q${tx},${y} ${tx},${y + radius} V${ty}`;
  return [path, (sx + tx) / 2, y, `M${sx},${sy} V${y - lead} M${tx},${y + lead} V${ty}`];
}

function lanePath(sourceX: number, sourceY: number, targetX: number, targetY: number,
  laneX: number, sidePort: boolean, exit?: number, entry?: number): Geometry {
  const direction = laneX < Math.min(sourceX, targetX) ? -1 : 1;
  if (sidePort) {
    const vertical = targetY >= sourceY ? 1 : -1;
    const radius = Math.min(28, Math.abs(laneX - sourceX), Math.abs(laneX - targetX), Math.abs(targetY - sourceY) / 3);
    return [
      `M${sourceX},${sourceY} H${laneX - direction * radius} Q${laneX},${sourceY} ${laneX},${sourceY + vertical * radius}` +
      ` V${targetY - vertical * radius} Q${laneX},${targetY} ${laneX - direction * radius},${targetY} H${targetX}`,
      laneX,
      (sourceY + targetY) / 2,
    ];
  }
  const exitY = Math.max(sourceY + 20, exit ?? 0);
  const enterY = Math.min(targetY - 20, entry ?? Infinity);
  const vertical = enterY >= exitY ? 1 : -1;
  const radius = Math.min(CORNER_RADIUS, Math.abs(enterY - exitY) / 3);
  const start = `M${sourceX},${sourceY} V${exitY - radius}`;
  const bend = ` Q${sourceX},${exitY} ${sourceX + direction * radius},${exitY}` +
    ` H${laneX - direction * radius} Q${laneX},${exitY} ${laneX},${exitY + vertical * radius}`;
  const end = ` V${enterY - vertical * radius} Q${laneX},${enterY} ${laneX - direction * radius},${enterY}` +
    ` H${targetX + direction * radius} Q${targetX},${enterY} ${targetX},${enterY + radius} V${targetY}`;
  return [start + bend + end, laneX, (sourceY + targetY) / 2,
    start + ` M${laneX},${exitY + vertical * radius}` + end];
}

export const SmoothWorkflowEdge = React.memo(({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition = Position.Bottom,
  targetPosition = Position.Top,
  style,
  markerEnd,
  markerStart,
  label,
  labelStyle,
  labelBgStyle,
  labelBgPadding,
  labelBgBorderRadius,
  interactionWidth,
  data,
}: EdgeProps) => {
  const routeX = typeof data?.routeX === "number" ? data.routeX : undefined;
  const portX = targetX + (typeof data?.targetOffset === "number" ? data.targetOffset : 0);
  const approach = typeof data?.approachOffset === "number" ? data.approachOffset : 0;
  const tx = portX + approach;
  const ty = approach ? targetY - 24 : targetY;
  const exitY = typeof data?.exitY === "number" ? data.exitY : undefined;
  const entryY = typeof data?.entryY === "number" ? data.entryY : undefined;
  const [stem, labelX, labelY, branchClearance] = routeX !== undefined
    ? lanePath(sourceX, sourceY, tx, ty, routeX, !!data?.routeSide, exitY, entryY)
    : sourcePosition === Position.Bottom && targetPosition === Position.Top && ty > sourceY
      ? workflowPath(sourceX, sourceY, tx, ty, exitY)
      : getBezierPath({ sourceX, sourceY, sourcePosition, targetX: tx, targetY: ty, targetPosition });

  const tip = approach ? ` C${tx},${ty + 10} ${portX},${ty + 10} ${portX},${ty + 18} V${targetY}` : "";
  const path = stem + tip;
  const clearance = data?.sharedExit && typeof branchClearance === "string" ? branchClearance + tip : path;
  return <>
    <path d={clearance} className="workflow-edge-clearance" fill="none" pointerEvents="none" />
    <BaseEdge
      id={id}
      path={path}
      style={style}
      className={data?.isNew ? "edge-entering" : undefined}
      markerEnd={markerEnd || "url(#workflow-arrow-default)"}
      markerStart={markerStart}
      label={label}
      labelX={labelX}
      labelY={labelY}
      labelStyle={labelStyle}
      labelShowBg={!!label}
      labelBgStyle={labelBgStyle}
      labelBgPadding={labelBgPadding}
      labelBgBorderRadius={labelBgBorderRadius}
      interactionWidth={interactionWidth ?? 24}
    />
  </>;
});

SmoothWorkflowEdge.displayName = "SmoothWorkflowEdge";
