import { t, localizePlanWarning } from "../../i18n";
import { runPermissions, capabilityReason } from "../../lib/runCapabilities";
import React, { useId } from "react";
import { createPortal } from "react-dom";
import { motion, useReducedMotion } from "motion/react";
import { Folder, FolderPen, Layers, Network, Play, Gauge, X } from "lucide-react";
import { Snapshot, Config, normalizeMaxFeedback, normalizeMaxParallel } from "../../types";
import { useDialogFocus } from "../../hooks/useDialogFocus";

interface ApprovalModalProps {
  isOpen: boolean;
  onClose: () => void;
  state: Snapshot;
  config: Config;
  busy: boolean;
  onAdjustPlan: () => void;
  onApprove: () => void;
}

export const ApprovalModal: React.FC<ApprovalModalProps> = React.memo(({
  isOpen,
  onClose,
  state,
  config,
  busy,
  onAdjustPlan,
  onApprove,
}) => {
  const reduceMotion = useReducedMotion();
  const titleId = useId();
  const dialogRef = useDialogFocus<HTMLElement>({ open: isOpen, onClose: busy ? null : onClose });
  if (!isOpen || state.planType === "serial") return null;

  const permissions = runPermissions(state);
  const run = state.config && "maxParallel" in state.config ? state.config : config;
  const maxParallel = normalizeMaxParallel(run.maxParallel);
  const count = state.graph.nodes.length;
  const privateNodes = state.graph.nodes.filter(node => node.isolatedWorkspace);
  const sharedNodes = state.graph.nodes.filter(node => !node.isolatedWorkspace);
  const feedbackActive = state.graph.edges.some(edge => edge.feedback);

  const content = (
    <motion.div
      className="modal-backdrop"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: reduceMotion ? 0 : 0.16, ease: "easeOut" }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <motion.section
        className="modal"
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={busy}
        initial={{ opacity: 0, scale: reduceMotion ? 1 : 0.98, y: reduceMotion ? 0 : 8 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: reduceMotion ? 1 : 0.98, y: reduceMotion ? 0 : 6 }}
        transition={{ duration: reduceMotion ? 0 : 0.18, ease: [0.16, 1, 0.3, 1] }}
      >
        <header>
          <h2 id={titleId}>{t("审批执行计划")}</h2>
          <button type="button" className="icon-button" aria-label={t("关闭弹窗")} disabled={busy} onClick={onClose}>
            <X size={18} />
          </button>
        </header>

        <div className="approval-summary">
          <div className="approval-project"><Folder size={16} aria-hidden="true" />{run.repository || config.repository}</div>
          <div className="approval-stats">
            <span><Network size={14} aria-hidden="true" />{t("节点")} <strong>{count}</strong></span>
            {state.plan && <span><Layers size={14} aria-hidden="true" />{t("执行层")} <strong>{state.plan.executionBatches.length}</strong></span>}
            <span><Gauge size={14} aria-hidden="true" />{t("并发上限")} <strong>{maxParallel}</strong></span>
          </div>
          <div className="approval-policy">
            {sharedNodes.length > 0 && <div>
              <h3><FolderPen size={16} aria-hidden="true" />{t("共享源项目")}
                <small title={sharedNodes.map(node => node.id).join(", ")}>{t("节点数：{0}", sharedNodes.length)}</small>
              </h3>
              <p>{t("节点直接修改项目文件，执行失败时不会自动回滚。")}</p>
            </div>}
            {privateNodes.length > 0 && <div>
              <h3><Layers size={16} aria-hidden="true" />{t("独立工作区")}
                <small title={privateNodes.map(node => node.id).join(", ")}>{t("节点数：{0}", privateNodes.length)}</small>
              </h3>
              <p>{t("节点基于私有源快照工作。共享节点需要上游成果时按需写回，执行结束时写回成功分支的其余成果。")}</p>
              <p>{t("写回跳过 Git 和 Pi^n 内部文件，不创建提交，不改变分支或暂存区。")}</p>
            </div>}
          </div>
          {feedbackActive && <p>{t("每条反馈边最多触发 {0} 次自动返工。", normalizeMaxFeedback(run.maxFeedback))}</p>}
          <p>{t("批准后，节点可以执行 Shell 命令并调用模型。")}<br />
            {t("调整或拒绝计划不会撤销 Planner 对源项目的修改。")}</p>
          {state.plan?.warnings.map((warning) => (
            <p className="warning" key={warning}>{localizePlanWarning(warning)}</p>
          ))}
        </div>
        <footer>
          <button
            type="button"
            className="secondary"
            disabled={busy || !permissions.editGraph.allowed}
            title={capabilityReason(permissions.editGraph)}
            onClick={onAdjustPlan}
          >
            {t("调整计划")}</button>
          <button
            type="button"
            className="primary"
            disabled={busy || !permissions.approve.allowed}
            title={capabilityReason(permissions.approve)}
            onClick={onApprove}
          >
            <Play size={14} aria-hidden="true" />{t("批准并启动")}</button>
        </footer>
      </motion.section>
    </motion.div>
  );
  return typeof document !== "undefined" ? createPortal(content, document.body) : content;
});

ApprovalModal.displayName = "ApprovalModal";

export default ApprovalModal;
