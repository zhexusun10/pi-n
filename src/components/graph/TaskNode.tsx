import { t } from "../../i18n";
import React from "react";
import { Copy } from "lucide-react";
import { Handle, Position, type NodeProps, type Node } from "@xyflow/react";
import { ExecutionTimeTookText } from "../ExecutionTimeTook";
import { type Execution, type FeedbackExhaustion, type Status } from "../../types";

export type WorkNode = Node<{
  id: string;
  task: string;
  isolatedWorkspace?: boolean;
  /** Merger cards share task geometry while retaining their execution identity. */
  kind?: "task" | "merger";
  status: Status;
  attempts: number;
  hint: string;
  reviewer: boolean;
  execution?: Pick<Execution, "id" | "startedAt" | "completedAt" | "status">;
  priorDurationSeconds?: number;
  feedbackExhaustion?: FeedbackExhaustion;
  selected: boolean;
  worktree: string;
  hasTop: boolean;
  hasBottom: boolean;
  hasLeftTarget: boolean;
  hasLeftSource: boolean;
  hasRightTarget: boolean;
  hasRightSource: boolean;
}, "work">;

export const TaskNode = React.memo(({ id, data }: NodeProps<WorkNode>) => {
  return (
    <div
      data-node-id={data.kind === "merger" ? undefined : data.id}
      data-card-id={id}
      data-isolated-workspace={data.isolatedWorkspace || undefined}
      data-node-kind={data.kind === "merger" ? "merger" : "task"}
      className={`task-node ${data.kind === "merger" ? "merger" : ""} ${data.selected ? "selected" : ""} ${data.status}`}
    >
      <Handle id="top" type="target" position={Position.Top}
        className={`react-flow__handle ${data.hasTop ? "connected" : ""}`} />
      <div className="node-heading">
        {data.isolatedWorkspace && (
          <span className="node-workspace-icon" role="img" aria-label={t("独立工作区")}
            title={t("独立工作区：节点在源码副本中执行，改动由系统写回项目。")}>
            <Copy size={16} aria-hidden="true" />
          </span>
        )}
        <strong>{data.id}</strong>
        <span className="node-duration" title={t("耗时")}>
          <ExecutionTimeTookText execution={data.execution} priorDurationSeconds={data.priorDurationSeconds} />
        </span>
      </div>
      <p>{data.task}</p>
      <div className="node-footer">
        <span className={`status ${data.status}`}>{data.status.charAt(0).toUpperCase() + data.status.slice(1)}</span>
        <span className="node-attempts-badge">
          {data.attempts > 0 ? t("#{0} 尝试", data.attempts) : t("尚未执行")}
        </span>
      </div>
      {data.feedbackExhaustion && (
        <div className="node-feedback-exhausted" role="note"
          aria-label={t("反馈次数耗尽，本次反馈未应用；未向 {0} 反馈，后续节点继续执行。", data.feedbackExhaustion.to)}>
          {t("反馈预算耗尽 {0}/{1}", data.feedbackExhaustion.count, data.feedbackExhaustion.limit)}
        </div>
      )}
      <Handle id="bottom" type="source" position={Position.Bottom}
        className={`react-flow__handle ${data.hasBottom ? "connected" : ""}`} />
      <Handle id="left-target" type="target" position={Position.Left} style={{ top: "35%" }}
        className={`react-flow__handle ${data.hasLeftTarget ? "connected feedback" : ""}`} />
      <Handle id="left-source" type="source" position={Position.Left} style={{ top: "65%" }}
        className={`react-flow__handle ${data.hasLeftSource ? "connected feedback" : ""}`} />
      <Handle id="right-target" type="target" position={Position.Right} style={{ top: "35%" }}
        className={`react-flow__handle ${data.hasRightTarget ? "connected feedback" : ""}`} />
      <Handle id="right-source" type="source" position={Position.Right} style={{ top: "65%" }}
        className={`react-flow__handle ${data.hasRightSource ? "connected feedback" : ""}`} />
    </div>
  );
});

TaskNode.displayName = "TaskNode";
