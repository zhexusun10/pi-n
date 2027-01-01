import { useId, useState } from "react";
import { AnimatePresence } from "motion/react";
import { Loader2, Plus } from "lucide-react";
import { t } from "../../i18n";
import { isRemoteWorkbench } from "../../services/desktopPlatform";
import type { WorkspaceDirectory } from "../../types";
import { SIDEBAR_ICON_SIZE } from "./sidebarCardMetrics";
import { ConfirmSurface } from "../modals/ConfirmSurface";
import { lazySurface } from "../ui/lazySurface";
import "../modals/workspace-picker.css";

function pickerStatus({ onClose }: { onClose: () => void }, retry?: () => void) {
  return <>
    <div className="folder-viewport">
      {retry && <p role="alert">{t("无法加载弹窗，请重试。")}</p>}
    </div>
    <div className="confirm-actions">
      {!retry && <Loader2 role="status" aria-label={t("正在加载…")} size={17} className="sidebar-btn-spin" />}
      <button type="button" className="cancel-btn" onClick={onClose}>{t("取消")}</button>
      <button type="button" className="primary-btn" disabled={!retry} onClick={retry}>{retry ? t("重试") : t("添加")}</button>
    </div>
  </>;
}

// Start the entrance on tap, even when Radius still needs to download the folder browser.
const PickerContents = lazySurface("WorkspacePicker", () => import("../modals/WorkspacePicker"), pickerStatus, pickerStatus);

export function AddWorkspaceButton({ busy, onOpen }: {
  busy: boolean;
  onOpen: (directory?: WorkspaceDirectory) => void;
}) {
  const remote = isRemoteWorkbench();
  const [picking, setPicking] = useState(false);
  const titleId = useId();
  const close = () => setPicking(false);
  // A native picker opens on the host, and browsers block prompt() in cross-origin frames.
  return <>
    <button type="button" className="sidebar-add-btn icon-tiny-btn"
      aria-label={remote ? t("添加工作区") : t("添加或打开本地 Git 仓库")}
      onClick={() => remote ? setPicking(true) : onOpen()}
      disabled={busy} aria-busy={busy}>
      {busy ? <Loader2 size={16} className="sidebar-btn-spin" /> : <Plus size={SIDEBAR_ICON_SIZE} />}
    </button>
    <AnimatePresence>
      {picking && <ConfirmSurface role="dialog" titleId={titleId} className="workspace-picker" onClose={close} large>
        <header className="confirm-texts"><h4 id={titleId}>{t("添加工作区")}</h4></header>
        <PickerContents onClose={close} onSelect={directory => { close(); onOpen(directory); }} />
      </ConfirmSurface>}
    </AnimatePresence>
  </>;
}
