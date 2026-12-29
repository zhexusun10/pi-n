import { useState } from "react";
import { AnimatePresence } from "motion/react";
import { Loader2, Plus } from "lucide-react";
import { t } from "../../i18n";
import { isRemoteWorkbench } from "../../services/desktopPlatform";
import type { WorkspaceDirectory } from "../../types";
import { LazyWorkspacePicker } from "../modals/lazyDialogs";

export function AddWorkspaceButton({ busy, onOpen }: {
  busy: boolean;
  onOpen: (directory?: WorkspaceDirectory) => void;
}) {
  const remote = isRemoteWorkbench();
  const [picking, setPicking] = useState(false);
  // A native picker opens on the host, and browsers block prompt() in cross-origin frames.
  return <>
    <button type="button" className="sidebar-add-btn icon-tiny-btn"
      aria-label={remote ? t("添加工作区") : t("添加或打开本地 Git 仓库")}
      onClick={() => remote ? setPicking(true) : onOpen()}
      disabled={busy} aria-busy={busy}>
      {busy ? <Loader2 size={16} className="sidebar-btn-spin" /> : <Plus size={17} />}
    </button>
    <AnimatePresence>
      {picking && <LazyWorkspacePicker onClose={() => setPicking(false)}
        onSelect={directory => { setPicking(false); onOpen(directory); }} />}
    </AnimatePresence>
  </>;
}
