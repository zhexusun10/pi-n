import { useEffect, useState } from "react";
import { t } from "../../i18n";
import type { WorkspaceBranchState } from "../../hooks/useWorkspaceBranchStatus";
import { repositoryApi } from "../../services/backend/repositories";
import { cachedLocalChanges, cacheLocalBranch, fetchBranchUpstream, readLocalChangeCount, type LocalCount } from "../../services/localChanges";
import { SidebarPreview, type PreviewAnchor } from "./SidebarPreview";

export function WorkspaceHoverPreview({ repository, activeBranch, ...anchor }: PreviewAnchor & {
  repository: string;
  activeBranch: WorkspaceBranchState | null;
}) {
  const refreshActive = activeBranch?.refreshForPreview;
  const [localStatus, setLocalStatus] = useState(() => cachedLocalChanges(repository)?.branch);
  const [inactiveFetching, setInactiveFetching] = useState(false);
  useEffect(() => {
    // Keep the active card and tooltip on the same serial poll. Other cards
    // read once per preview and show local refs before waiting on the network.
    if (refreshActive) return refreshActive();
    const controller = new AbortController();
    const readLocal = async () => (await repositoryApi.repositoryStatus(repository, controller.signal, true)).branchStatus ?? null;
    readLocal().then(async local => {
      if (controller.signal.aborted) return;
      cacheLocalBranch(repository, local);
      setLocalStatus(local);
      if (!local?.upstream) return;
      const next = await fetchBranchUpstream(repository, local, "if-stale", () => setInactiveFetching(true));
      if (controller.signal.aborted || next === local) return;
      const current = next ?? await readLocal();
      if (controller.signal.aborted) return;
      cacheLocalBranch(repository, current);
      setLocalStatus(current);
    }).catch(() => {
      if (!controller.signal.aborted) setLocalStatus(previous => previous ?? null);
    }).finally(() => {
      if (!controller.signal.aborted) setInactiveFetching(false);
    });
    return () => controller.abort();
  }, [refreshActive, repository]);

  // The count is read fresh for each hover and never painted from the cache.
  const [count, setCount] = useState<LocalCount | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    // The worktree scan is expensive: load it once per hover, never poll it.
    const controller = new AbortController();
    readLocalChangeCount(repository, controller.signal).then(next => {
      if (controller.signal.aborted) return;
      setCount(next);
      setFailed(false);
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [repository]);

  const status = activeBranch ? activeBranch.status : localStatus;
  if (status === null && count === null) return null;
  const pending = count === undefined && !failed;
  const fetching = activeBranch?.fetching ?? inactiveFetching;
  const { branch, commit, upstream, ahead, behind } = status ?? {};
  return (
    <SidebarPreview {...anchor}>
      <div className="workspace-branch-summary" aria-busy={status === undefined || pending || fetching}>
        {status === undefined ? (
          <div className="workspace-branch-skeleton" aria-hidden="true">
            <span className="sidebar-skeleton-line" />
            <span className="sidebar-skeleton-line" />
            <span className="sidebar-skeleton-line" />
            <span className="sidebar-skeleton-line" />
          </div>
        ) : status && <>
          <div className="workspace-branch-title">
            <strong>{branch ?? t("分离的 HEAD")}</strong>
            <code>{commit}</code>
          </div>
          <div className="workspace-branch-status">
            {upstream ? <>
              <span className="workspace-branch-upstream">{upstream}</span>
              {fetching ? <span className="sidebar-skeleton-line" aria-hidden="true" /> : (
                <span aria-label={t("上游 {0} · 领先 {1} · 落后 {2}", upstream, ahead ?? "—", behind ?? "—")}>
                  ↑{ahead ?? "—"} · {behind ?? "—"}↓
                </span>
              )}
            </> : branch && (commit ? t("无上游分支") : t("尚无提交"))}
          </div>
        </>}
        {count !== null && (
          <div className="workspace-branch-changes" aria-busy={pending}>
            {count === undefined
              ? failed ? t("无法加载本地变更。") : <span className="sidebar-skeleton-line" aria-hidden="true" />
              : typeof count === "object" ? t("已暂存 {0} · 未暂存 {1}", count.staged, count.unstaged)
              : count === 1 ? t("1 个文件变更") : t("{0} 个文件变更", count)}
          </div>
        )}
      </div>
    </SidebarPreview>
  );
}
