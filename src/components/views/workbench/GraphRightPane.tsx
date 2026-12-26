import type { ComponentProps, KeyboardEvent, PointerEvent, RefObject } from "react";
import { Code2, Loader2, Pause, Play, AlertCircle } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { t, localizeError } from "../../../i18n";
import type { Snapshot } from "../../../types";
import { usesDependencyScheduling } from "../../../lib/runPhase";
import { checkoutSpaceErrorText, diskPauseText } from "./workbenchLabels";
import { graphFeedbackEnabled } from "../../../hooks/useGraphElements";
import { lazySurface } from "../../ui/lazySurface";
import { WorkspaceChangesPane } from "../../changes/WorkspaceChangesPanel";
import { LocalChangesPane, type LocalReview } from "../../changes/LocalChangesPane";
import { ChangesOverlayPresence, FooterControlsGroup, FooterProgressLabel, FooterStatusLabel, GraphPanePresence, PaneResizer } from "./PaneMotion";
import { formatCacheHitRate, formatTokenCount, consumedTokenCount } from "../../../utils/tokenUsage";

const GraphCanvas = lazySurface("GraphCanvas",
  async () => ({ default: (await import("../../graph/GraphCanvas")).GraphCanvas }),
  (_, retry) => <div role="alert" className="workbench-module-status is-error">
    {t("无法加载执行拓扑图。")} <button type="button" onClick={retry}>{t("重试")}</button>
  </div>,
);

const phaseText: Record<string, string> = {
  draft: t("草稿"), planning: t("规划中"), awaiting_approval: t("等待审批"), running: t("执行中"),
  paused: t("已暂停"), pausing: t("正在暂停"), completed: t("已完成"), followup: t("正在处理节点追问"),
  publishing: t("正在写回工作文件夹"), merging: t("merger 修复冲突中"), publication_failed: t("回写失败"),
  needs_attention: t("需要介入"), rejected: t("已拒绝"),
};

type FileReviewPane = Omit<ComponentProps<typeof WorkspaceChangesPane>, "hasGraphPane" | "onSelectGraph" | "onClose">;

type GraphRightPaneProps = {
  layout: {
    showRightPane: boolean;
    hasGraphPane: boolean;
    showingChangesPane: boolean;
    isResizing: boolean;
    splitRatio: number;
    reduceMotion: boolean | null;
    graphViewportKey: string;
    changesOverlaySettled: boolean;
  };
  graph: {
    state: Pick<Snapshot, "graph" | "config" | "approved" | "phase" | "runMetrics" | "paused" | "events" | "nodes" | "reviewState">;
    draftFeedbackEnabled: boolean;
    paneRef: RefObject<HTMLDivElement | null>;
    canvasRef: RefObject<HTMLDivElement | null>;
    canvas: Omit<ComponentProps<typeof GraphCanvas>, "runKey">;
    onOpenEditor: () => void;
  };
  changes: {
    review: FileReviewPane;
    local?: LocalReview | null;
    onClose: () => void;
    onEntered: () => void;
  };
  footer: {
    completed: number;
    activityStatus: string | null;
    publicationWorking: boolean;
    publicationMerging: boolean;
    publicationFailedNow: boolean;
    locked: boolean;
    isPlanning: boolean;
    publishing: boolean;
    publicationFailed: boolean;
    publicationErrorText: string;
    publicationTarget?: string;
    graphPhase: string;
    footerStatusKey: string;
    footerControlKey: string;
    resumingPausedWork: boolean;
    hasOtherFailures: boolean;
    canContinue: boolean;
    controlPending: "pause" | "resume" | null;
    onReject: () => void;
    canRetryPublication: boolean;
    onRetryPublication: () => boolean | void | Promise<boolean | void>;
    onOpenApproval: () => void;
    onToggleExecution: () => void;
  };
  setGraphResizerRef: (control: HTMLDivElement | null) => void;
  onStartResize: (event: PointerEvent<HTMLDivElement>) => void;
  onResizeKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  onResetResizer: () => void;
  onExitComplete: () => void;
};

export function GraphRightPane({
  layout,
  graph,
  changes,
  footer,
  setGraphResizerRef,
  onStartResize,
  onResizeKeyDown,
  onResetResizer,
  onExitComplete,
}: GraphRightPaneProps) {
  const { state, draftFeedbackEnabled } = graph;
  const { review, onClose, onEntered } = changes;
  const {
    completed, activityStatus, publicationWorking, publicationMerging,
    publicationFailedNow, locked, isPlanning, publishing, publicationFailed, publicationErrorText, publicationTarget,
    graphPhase, footerStatusKey, footerControlKey, resumingPausedWork, hasOtherFailures, canContinue, controlPending,
    onReject, canRetryPublication, onRetryPublication, onOpenApproval, onToggleExecution,
  } = footer;
  const diskWarning = (state.paused ? diskPauseText(state.events) : undefined)
    ?? (hasOtherFailures && !publicationFailedNow ? checkoutSpaceErrorText(state.nodes) : undefined);
  const {
    showRightPane, hasGraphPane, showingChangesPane, isResizing,
    splitRatio, reduceMotion, graphViewportKey, changesOverlaySettled,
  } = layout;

  const reviewPane = changes.local && !review.preview
    ? <LocalChangesPane review={changes.local} hasGraphPane={hasGraphPane} onClose={onClose} />
    : <WorkspaceChangesPane {...review} hasGraphPane={hasGraphPane} onSelectGraph={onClose} onClose={onClose} />;

  const footerMotion = reduceMotion ? { duration: 0 } : { duration: 0.24, ease: [0.22, 1, 0.36, 1] as const };

  // A newly opened Conversation paints both panes immediately. Only later
  // graph expansion/collapse animates the pane; history fades separately.
  return (
    <AnimatePresence mode="wait" initial={false} onExitComplete={onExitComplete}>
      {showRightPane && (
        <GraphPanePresence key={graphViewportKey}>
          <PaneResizer isResizing={isResizing} reduceMotion={reduceMotion} splitRatio={splitRatio}
            resizerRef={setGraphResizerRef} onStartResize={onStartResize} onResizeKeyDown={onResizeKeyDown}
            onResetResizer={onResetResizer} label={showingChangesPane && review.preview ? t("调整文件预览面板宽度")
              : showingChangesPane && !hasGraphPane ? t("调整文件变更面板宽度") : t("调整执行拓扑图宽度")} />

          <div className="graph-pane-aperture">
            <motion.div
              ref={graph.paneRef}
              className="graph-pane"
              initial={reduceMotion ? false : { opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: reduceMotion ? 0 : 0.45, ease: [0.22, 1, 0.36, 1] }}
            >
              {hasGraphPane ? (
                <>
                  <div
                    className={`graph-view-layer ${showingChangesPane && (reduceMotion || changesOverlaySettled) ? "is-obscured" : ""}`}
                    inert={showingChangesPane || undefined}
                    aria-hidden={showingChangesPane || undefined}
                  >
                    <div className="graph-toolbar">
                      <div className="toolbar-left">
                        <strong>{t("执行拓扑图")}</strong>
                      </div>
                      <div className="toolbar-right">
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={t("编辑 Graph IR")}
                          title={t("编辑 Graph IR")}
                          onClick={graph.onOpenEditor}
                        >
                          <Code2 size={16} />
                        </button>
                      </div>
                    </div>

                    <div className="graph-canvas" ref={graph.canvasRef}>
                      <GraphCanvas runKey={graphViewportKey} {...graph.canvas} />

                      {state.graph.nodes.length > 0 && graphFeedbackEnabled(state, draftFeedbackEnabled) && (
                        <motion.div
                          className="graph-note"
                          initial={reduceMotion ? false : { opacity: 0, y: 4 }}
                          animate={{ opacity: 1, y: 0 }}
                          transition={{ duration: reduceMotion ? 0 : 0.3, ease: [0.22, 1, 0.36, 1] }}
                        >
                          <span className="note-line" />{t("依赖前进")}<span className="note-line feedback" />{t("执行反馈")}
                        </motion.div>
                      )}
                    </div>

                    {state.graph.nodes.length > 0 && (
                      // Fade the footer itself in when the first node opens the pane.
                      // Opacity only: a transform here would move the pinned geometry
                      // the resize and short-window tests measure against the workbench.
                      <motion.div
                        className="graph-bottom"
                        initial={reduceMotion ? false : { opacity: 0 }}
                        animate={{ opacity: 1 }}
                        transition={{ duration: reduceMotion ? 0 : 0.3, ease: [0.22, 1, 0.36, 1] }}
                      >
                        <div className="progress-label">
                          <FooterProgressLabel token={String(completed)} disabled={reduceMotion}>
                            {completed} / {state.graph.nodes.length}{t(" 节点完成")}
                          </FooterProgressLabel>
                        </div>
                        <div className="progress-track" role="progressbar"
                          aria-label={t("节点完成进度")}
                          aria-valuemin={0} aria-valuemax={state.graph.nodes.length} aria-valuenow={completed}>
                          <motion.div
                            initial={false}
                            animate={{ width: `${(completed / Math.max(1, state.graph.nodes.length)) * 100}%` }}
                            transition={{ duration: reduceMotion ? 0 : 0.5, ease: [0.22, 1, 0.36, 1] }}
                          />
                        </div>

                        <div className="approval-row">
                          <FooterStatusLabel
                            token={footerStatusKey}
                            disabled={reduceMotion}
                            title={publicationTarget ? `${t("目标目录：")}${publicationTarget}` : undefined}
                          >
                            {activityStatus ? (
                              <><span className="progress-dot" />{activityStatus}</>
                            ) : publicationFailedNow ? (
                              <><AlertCircle size={12} aria-hidden="true" />{t("回写失败，需要处理")}</>
                            ) : publicationWorking ? (
                              <><Loader2 size={12} className="spin" aria-hidden="true" />{publicationMerging ? t("merger 正在修复冲突") : t("正在写回工作文件夹")}</>
                            ) : state.reviewState?.status === "pending" ? t("已交付，等待验收")
                              : state.reviewState?.status === "running" ? t("正在验收")
                              : state.reviewState?.status === "unverified" ? t("验收未完成")
                              : graphPhase === "planning" ? t("规划中")
                              : graphPhase === "running" ? t("确定性运行时正在推进")
                                : graphPhase === "followup" && !usesDependencyScheduling(state.graph) ? t("源目录直改中（无快照）")
                                  : graphPhase === "needs_attention" ? t("执行已停止，请检查失败或阻塞节点")
                                    : graphPhase === "pausing" ? t("正在停止运行中的节点…")
                                      : graphPhase === "paused" ? (resumingPausedWork
                                        ? (hasOtherFailures ? t("继续将先恢复暂停的任务；其他失败节点可稍后重试。") : t("执行已暂停，点击继续可恢复"))
                                        : t("执行已停止，点击继续恢复失败节点（不会追加消息）"))
                                        : graphPhase === "completed" ? t("运行已完成 - 本次消耗 Token:{0} Cached:{1}",
                                          // Task tokens exclude cache reads but include
                                          // one-time cache writes; reasoning is inside
                                          // output. The percentage is the prompt cache-hit rate.
                                          formatTokenCount(consumedTokenCount(state.runMetrics?.totalUsage)),
                                          formatCacheHitRate(state.runMetrics?.totalUsage))
                                          : phaseText[graphPhase] ?? (state.approved ? graphPhase : "")}
                          </FooterStatusLabel>
                          <FooterControlsGroup token={footerControlKey} disabled={reduceMotion}>
                            {publicationFailedNow ? (
                              <button key="retry-publication-btn" type="button" className="primary" disabled={locked || !canRetryPublication} onClick={onRetryPublication}>
                                {t("重试回写")}
                              </button>
                            ) : graphPhase === "awaiting_approval" ? (
                              <>
                                <button key="reject-btn" type="button" className="text-button" disabled={locked} onClick={onReject}>
                                  {t("拒绝")}
                                </button>
                                <button key="approve-btn" type="button" className="primary" disabled={locked} onClick={onOpenApproval}>
                                  <Play size={13} fill="currentColor" aria-hidden="true" />{t("批准")}
                                </button>
                              </>
                            ) : state.approved && !publicationWorking ? (
                              <button
                                key="execution-control-btn"
                                type="button"
                                className="primary graph-execution-control"
                                // A settled run with nothing running or paused has no
                                // pause/resume semantics: pausing is a no-op and the
                                // following 继续 would just un-pause it without
                                // continuing any node. The backend recovery hint
                                // identifies failed attempts that Continue can retry.
                                // Planner turns use their composer's Stop, not this control.
                                disabled={isPlanning || locked || controlPending !== null || publishing || publicationFailed || (state.phase === "completed" && !canContinue) || graphPhase === "pausing"
                                  || (graphPhase === "needs_attention" && !canContinue)}
                                title={graphPhase === "needs_attention" && !canContinue ? t("执行已停止；请在失败节点的对话中发送介入指令以继续") : undefined}
                                onClick={onToggleExecution}
                              >
                                {controlPending ? <Loader2 size={13} className="spin" /> : canContinue ? <Play size={13} /> : <Pause size={13} />}
                                {controlPending === "pause" || graphPhase === "pausing" ? t("正在暂停")
                                  : controlPending === "resume" ? t("正在继续")
                                    : canContinue && state.reviewState?.status === "unverified" &&
                                      state.reviewState.retry === "resume" ? t("重新验收")
                                    : canContinue ? t("继续") : t("暂停")}
                              </button>
                            ) : null}
                          </FooterControlsGroup>
                        </div>
                        {(diskWarning || publicationErrorText) && (
                          <motion.p
                            className="publication-failure"
                            role="alert"
                            initial={reduceMotion ? false : { opacity: 0, y: -4 }}
                            animate={{ opacity: 1, y: 0 }}
                            transition={footerMotion}
                          >{diskWarning ?? localizeError(publicationErrorText)}</motion.p>
                        )}
                      </motion.div>
                    )}
                  </div>
                  <AnimatePresence initial={false}>
                    {showingChangesPane && (
                      <ChangesOverlayPresence
                        key="changes-overlay"
                        reduceMotion={reduceMotion}
                        onEntered={onEntered}
                      >
                        {reviewPane}
                      </ChangesOverlayPresence>
                    )}
                  </AnimatePresence>
                </>
              ) : reviewPane}
            </motion.div>
          </div>
        </GraphPanePresence>
      )}
    </AnimatePresence>
  );
}
