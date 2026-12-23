import { useEffect, useRef, useState } from "react";
import { ArrowDownToLine, Loader2, RefreshCw } from "lucide-react";
import { t } from "../../i18n";
import { cachedLocalChanges, readLocalChangeCount, type LocalCount } from "../../services/localChanges";
import { LocalChangesLoading } from "../changes/LocalChangesLoading";
import { startVisibilityPolling } from "../../services/visibilityPolling";
import { branchAheadBehind, type BranchSyncOperation, type WorkspaceBranchState } from "../../hooks/useWorkspaceBranchStatus";

/** Count the clicked checkout, but only offer remote actions on the active one. */
export function WorkspaceBranchMenuSection({ repository, branch, onSynced }: {
  repository: string;
  branch: WorkspaceBranchState | null;
  /** Called after a successful pull (or when the branch disappeared) so the menu can close. */
  onSynced: (restoreFocus: boolean) => void;
}) {
  const pullButton = useRef<HTMLButtonElement>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const [count, setCount] = useState<LocalCount | undefined>(() => cachedLocalChanges(repository)?.count);
  const [failed, setFailed] = useState(false);
  const refreshCount = useRef<() => void>(undefined);
  useEffect(() => {
    const abort = new AbortController();
    let fresh = false;
    const polling = startVisibilityPolling(async () => {
      try {
        const next = await readLocalChangeCount(repository, abort.signal, fresh);
        if (abort.signal.aborted) return null;
        setCount(next);
        setFailed(false);
        return next === null ? Infinity : 3_000;
      } catch {
        if (abort.signal.aborted) return null;
        setFailed(true);
        return 10_000;
      } finally {
        fresh = true;
      }
    });
    refreshCount.current = polling.wake;
    return () => {
      refreshCount.current = undefined;
      polling();
      abort.abort();
    };
  }, [repository]);

  const pending = count === undefined && !failed;
  const changeStatus = count !== null && (
    <div className="workspace-branch-menu-changes" aria-busy={pending}>
      {count === undefined
        ? failed ? t("无法加载本地变更。") : <LocalChangesLoading size={12} />
        : typeof count === "object" ? t("已暂存 {0} · 未暂存 {1}", count.staged, count.unstaged)
        : count === 1 ? t("1 个文件变更") : t("{0} 个文件变更", count)}
    </div>
  );
  if (!branch?.status) return count === null ? null : <>
    <div className="workspace-branch-menu-summary" role="status">{changeStatus}</div>
    <div className="context-menu-divider workspace-branch-menu-divider" />
  </>;

  const { status, busy, error } = branch;
  const { branch: name, upstream, ahead, behind, commit } = status;
  const canPull = Boolean(name && upstream && behind);
  const title = name ?? t("分离的 HEAD");
  let detail = branchAheadBehind(status);
  if (!detail) {
    if (!name) detail = commit ?? "";
    else if (!commit) detail = t("尚无提交");
    else if (!upstream) detail = t("无上游分支");
    else detail = ahead === 0 && behind === 0 ? t("已同步") : t("上游状态未知");
  }
  const run = async (operation: BranchSyncOperation) => {
    if (busy) return;
    if (operation === "refresh") refreshCount.current?.();
    const focused = document.activeElement === (operation === "pull" ? pullButton.current : refreshButton.current);
    const result = await branch.sync(operation);
    if (result && (!result.status || operation === "pull")) onSynced(focused);
  };
  return <>
    <div className="workspace-branch-menu-summary">
      <div className="workspace-branch-menu-title">
        <strong title={title}>{title}</strong>
        <code>{commit}</code>
      </div>
      <div role="status">
        <div className="workspace-branch-menu-status">
          {upstream ? <>
            <span className="workspace-branch-menu-upstream" title={upstream}>{upstream}</span>
            <span title={t("上游 {0} · 领先 {1} · 落后 {2}", upstream, ahead ?? "—", behind ?? "—")}>
              ↑{ahead ?? "—"} · {behind ?? "—"}↓
            </span>
          </> : detail}
        </div>
        {changeStatus}
      </div>
      {error && <div role="alert" className="workspace-branch-error">{error}</div>}
    </div>
    <div className="context-menu-divider workspace-branch-menu-divider" />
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
