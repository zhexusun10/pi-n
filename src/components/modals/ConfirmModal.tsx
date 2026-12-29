import { t } from "../../i18n";
import React, { useId } from "react";
import { AlertTriangle, Trash2 } from "lucide-react";
import { ConfirmSurface } from "./ConfirmSurface";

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
