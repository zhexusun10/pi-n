import { t } from "../../i18n";
import React, { useId } from "react";
import { createPortal } from "react-dom";
import { motion, useIsPresent, useReducedMotion } from "motion/react";
import { AlertTriangle, Trash2 } from "lucide-react";
import { useDialogFocus } from "../../hooks/useDialogFocus";
import { dialogVeilMotion } from "./dialogMotion";

export interface ConfirmModalState {
  title: string;
  message: string;
  detail?: string;
  confirmText: string;
  danger?: boolean;
  icon?: React.ReactNode;
  onConfirm: () => void;
  onCancel?: () => void;
}

interface ConfirmModalProps {
  config: ConfirmModalState | null;
  onClose: () => void;
}

export function ConfirmSurface({ children, className, titleId, descriptionId, onClose, initialFocus = null }: {
  children: React.ReactNode;
  className?: string;
  titleId: string;
  descriptionId: string;
  onClose: () => void;
  initialFocus?: string | null;
}) {
  const reduceMotion = useReducedMotion();
  const isPresent = useIsPresent();
  const dialogRef = useDialogFocus<HTMLDivElement>({ open: true, onClose, initialFocus });
  const veilMotion = dialogVeilMotion(reduceMotion);

  const content = (
    <div
      className="modal-backdrop subtle-backdrop confirm-backdrop"
      inert={!isPresent || undefined}
      style={!isPresent ? { pointerEvents: "none" } : undefined}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && isPresent) onClose();
      }}
    >
      <motion.div className="modal-backdrop-tint" aria-hidden="true" {...veilMotion} />
      <motion.div
        className={className ? `confirm-dialog ${className}` : "confirm-dialog"}
        ref={dialogRef}
        tabIndex={-1}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        initial={{ opacity: 0, scale: reduceMotion ? 1 : 0.96, y: reduceMotion ? 0 : 8 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: reduceMotion ? 1 : 0.97, y: reduceMotion ? 0 : 6 }}
        transition={{ duration: reduceMotion ? 0 : 0.18, ease: [0.16, 1, 0.3, 1] }}
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </motion.div>
    </div>
  );
  return typeof document !== "undefined" ? createPortal(content, document.body) : content;
}

export const ConfirmModal: React.FC<ConfirmModalProps> = React.memo(({ config, onClose }) => {
  const titleId = useId();
  const messageId = useId();
  const detailId = useId();
  if (!config) return null;
  const cancel = () => {
    config.onCancel?.();
    onClose();
  };
  return (
    <ConfirmSurface titleId={titleId} descriptionId={config.detail ? `${messageId} ${detailId}` : messageId}
      onClose={cancel} initialFocus=".cancel-btn">
      <div className="confirm-header">
        <div className={`confirm-icon-wrap ${config.danger ? "danger" : ""}`}>
          {config.icon ?? (config.danger ? <AlertTriangle size={18} /> : <Trash2 size={18} />)}
        </div>
        <div className="confirm-texts">
          <h4 id={titleId}>{config.title}</h4>
          <p id={messageId}>{config.message}</p>
          {config.detail && (
            <small id={detailId} style={{ whiteSpace: "pre-wrap" }}>{config.detail}</small>
          )}
        </div>
      </div>
      <div className="confirm-actions">
        <button type="button" className="cancel-btn" onClick={cancel}>{t("取消")}</button>
        <button
          type="button"
          className={config.danger ? "danger-btn" : "primary-btn"}
          onClick={() => {
            const action = config.onConfirm;
            onClose();
            action();
          }}
        >
          {config.confirmText}
        </button>
      </div>
    </ConfirmSurface>
  );
});

ConfirmModal.displayName = "ConfirmModal";
