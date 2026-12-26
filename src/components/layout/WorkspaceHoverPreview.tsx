import { t } from "../../i18n";
import { useWorkspacePreview, type WorkspaceBranchState } from "../../hooks/useWorkspaceBranchStatus";
import { SidebarPreview, type PreviewAnchor } from "./SidebarPreview";

export function WorkspaceHoverPreview({ repository, activeBranch, ...anchor }: PreviewAnchor & {
  repository: string;
  activeBranch: WorkspaceBranchState | null;
}) {
  const { status, fetching, count, failed } = useWorkspacePreview(repository, activeBranch);
  if (status === null && count === null) return null;
  const pending = count === undefined && !failed;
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
