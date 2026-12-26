import React from "react";
import { BaseEdge, getBezierPath, Position, type EdgeProps } from "@xyflow/react";
import type { DependencyBus } from "../../lib/graphLayout";

const CORNER_RADIUS = 20;

// A vertical lead at both ends keeps arrowheads centered. Clamp the corners
// as cards move through each other during a streamed layout change.
function step(x1: number, y1: number, x2: number, y2: number, crossY: number) {
  if (x1 === x2) return ` V${y2}`;
  const verticalRoom = Math.min(crossY - y1, y2 - crossY);
  const radius = Math.min(CORNER_RADIUS, Math.abs(x2 - x1) / 2, verticalRoom * 0.9);
  const turn = Math.sign(x2 - x1) * radius;
  return ` V${crossY - radius} Q${x1},${crossY} ${x1 + turn},${crossY}` +
    ` H${x2 - turn} Q${x2},${crossY} ${x2},${crossY + radius} V${y2}`;
}

function workflowPath(sx: number, sy: number, tx: number, ty: number, bus?: DependencyBus): [string, number, number] {
  const start = `M${sx},${sy}`;
  // The planned track can be outside the gap during animation or when a
  // warning makes a card taller. Fall back to the live midpoint in that case.
  const margin = (bus?.trunk?.halfHeight ?? 0) + 4;
  if (bus && sy + margin < bus.y && bus.y < ty - margin) {
    const { y, trunk } = bus;
    const crossY = y + (trunk?.halfHeight ?? 0);
    const offset = bus.offsetTarget ? Math.min(36, (ty - crossY) / 2) : 0;
    const join = trunk ? step(sx, sy, trunk.x, y, y - trunk.halfHeight) : "";
    const fork = step(trunk?.x ?? sx, trunk ? y : sy, tx + offset, ty - offset, crossY);
    // Return to the port with a vertical tangent for the arrowhead.
    const end = offset ? ` C${tx + offset},${ty} ${tx},${ty - offset} ${tx},${ty}` : "";
    return [start + join + fork + end, trunk?.x ?? (sx + tx) / 2, y];
  }
  const mid = (sy + ty) / 2;
  return [start + step(sx, sy, tx, ty, mid), (sx + tx) / 2, mid];
}

// An individual, rounded lane: leave and enter ONLY at the edge's card ports.
// No artificial branch/junction is created on the canvas.
function lanePath(sourceX: number, sourceY: number, targetX: number, targetY: number,
  laneX: number, sidePort: boolean): [string, number, number] {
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
  // Stay near the ports to clear the shared tracks in the middle of the gap.
  const lead = CORNER_RADIUS + 6;
  const exitY = sourceY + lead;
  const enterY = targetY - lead;
  const vertical = enterY >= exitY ? 1 : -1;
  const radius = Math.min(CORNER_RADIUS, Math.abs(enterY - exitY) / 3);
  return [
    `M${sourceX},${sourceY} V${exitY - radius} Q${sourceX},${exitY} ${sourceX + direction * radius},${exitY}` +
    ` H${laneX - direction * radius} Q${laneX},${exitY} ${laneX},${exitY + vertical * radius}` +
    ` V${enterY - vertical * radius} Q${laneX},${enterY} ${laneX - direction * radius},${enterY}` +
    ` H${targetX + direction * radius} Q${targetX},${enterY} ${targetX},${enterY + radius} V${targetY}`,
    laneX,
    (sourceY + targetY) / 2,
  ];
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
  const [path, labelX, labelY] = routeX !== undefined
    ? lanePath(sourceX, sourceY, targetX, targetY, routeX, !!data?.routeSide)
    : sourcePosition === Position.Bottom && targetPosition === Position.Top && targetY > sourceY
      ? workflowPath(sourceX, sourceY, targetX, targetY, data?.bus as DependencyBus | undefined)
      : getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition });

  return (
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
  );
});

SmoothWorkflowEdge.displayName = "SmoothWorkflowEdge";
