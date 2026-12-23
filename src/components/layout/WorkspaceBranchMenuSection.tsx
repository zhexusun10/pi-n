import { useRef } from "react";
import { ArrowDownToLine, Loader2, RefreshCw } from "lucide-react";
import { t } from "../../i18n";
import type { BranchSyncOperation, WorkspaceBranchState } from "../../hooks/useWorkspaceBranchStatus";

export function WorkspaceBranchMenuSection({ branch, onSynced }: {
  branch: WorkspaceBranchState;
  /** Called after a successful pull (or when the branch disappeared) so the menu can close. */
  onSynced: (restoreFocus: boolean) => void;
}) {
  const pullButton = useRef<HTMLButtonElement>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const { status, busy, error } = branch;
  const canPull = Boolean(status?.branch && status.upstream && status.behind);
  const run = async (operation: BranchSyncOperation) => {
    if (busy) return;
    const focused = document.activeElement === (operation === "pull" ? pullButton.current : refreshButton.current);
    const result = await branch.sync(operation);
    if (result && (!result.status || operation === "pull")) onSynced(focused);
  };
  return <>
    {error && <div role="alert" className="workspace-branch-error">{error}</div>}
    {canPull && <button ref={pullButton} type="button" role="menuitem" tabIndex={-1} className="context-menu-item" data-keep-menu-open="true"
      aria-disabled={busy !== null} aria-busy={busy === "pull"} onClick={() => void run("pull")}>
      {busy === "pull" ? <Loader2 size={14} className="spin" aria-hidden="true" /> : <ArrowDownToLine size={14} aria-hidden="true" />}
      Pull
    </button>}
    <button ref={refreshButton} type="button" role="menuitem" tabIndex={-1} className="context-menu-item" data-keep-menu-open="true"
      aria-disabled={busy !== null} aria-busy={busy === "refresh"} onClick={() => void run("refresh")}>
      <RefreshCw size={14} aria-hidden="true" className={busy === "refresh" ? "spin" : undefined} />
      {t("刷新Git状态")}
    </button>
  </>;
}
