import { memo, useCallback, useEffect, useId, useState } from "react";
import { ChevronDown, ChevronRight, GitBranch, RefreshCw } from "lucide-react";
import { useIsPresent } from "motion/react";
import { localizeError, t } from "../../i18n";
import { fileApi } from "../../services/backend/files";
import { cachedLocalChanges, readLocalChanges } from "../../services/localChanges";
import { LocalChangesLoading } from "./LocalChangesLoading";
import { startVisibilityPolling } from "../../services/visibilityPolling";
import { shareJson } from "../../services/structuralSharing";
import type { FileChangeItem, FileChangeSummary, LocalFileChanges, LocalFileRequest, WorkspaceDirectory } from "../../types";
import { ChangeDiffStats } from "./ChangeDiffStats";
import { ChangesPaneFrame, MAX_RENDERED_FILE_CHANGES, useFileChangeList } from "./WorkspaceChangesPanel";

export interface LocalReview {
  project: WorkspaceDirectory;
  onOpenFile: (request: LocalFileRequest) => void;
  onClose: () => void;
}

function LocalGroup({ summary, staged, review, limit, loadingMore, onLoadMore, refreshVersion }: {
  summary: FileChangeSummary;
  staged: boolean;
  review: LocalReview;
  limit: number;
  loadingMore: boolean;
  onLoadMore: () => void;
  refreshVersion: number;
}) {
  const [expanded, setExpanded] = useState(true);
  const { project: { path: repository }, onOpenFile } = review;
  const scopeKey = JSON.stringify(["local", repository, staged]);
  const request = useCallback(({ path, oldPath }: FileChangeItem) => ({ repository, path, oldPath, staged }), [repository, staged]);
  const loadDiff = useCallback((item: FileChangeItem, signal: AbortSignal) =>
    fileApi.getLocalFileDiff(request(item), signal), [request]);
  const open = useCallback((item: FileChangeItem) => onOpenFile(request(item)), [request, onOpenFile]);
  const list = useFileChangeList({
    viewScopeKey: scopeKey, scopeKey, summary, isLoaded: true, loadDiff, onOpenFile: open,
    refreshVersion, loadingMore, onLoadMore, remoteExhausted: summary.files.length < limit,
  });
  if (!summary.totalFiles) return null;
  return <div className="local-changes-group" data-staged={staged}>
    <button type="button" className="local-changes-heading" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
      {staged ? t("已暂存的变更") : t("未暂存的变更")}
      <span className="local-changes-count">{summary.totalFiles}</span>
      {!summary.incomplete && <ChangeDiffStats additions={summary.totalAdditions} deletions={summary.totalDeletions} hideZero />}
    </button>
    {expanded && list}
  </div>;
}

type Props = {
  review: LocalReview;
  hasGraphPane: boolean;
  onClose: () => void;
};

// Mounted only in the visible review surface; never warm a checkout as part
// of loading the workspace list or computing a conversation's footer count.
export const LocalChangesPane = memo(function LocalChangesPane(props: Props) {
  return <CheckoutChanges key={props.review.project.path} {...props} />;
});

function CheckoutChanges({ review, hasGraphPane, onClose }: Props) {
  const { project } = review;
  const id = useId();
  const present = useIsPresent();
  const [changes, setChanges] = useState<LocalFileChanges | null | undefined>(() => cachedLocalChanges(project.path)?.page);
  const [error, setError] = useState("");
  const [limit, setLimit] = useState(MAX_RENDERED_FILE_CHANGES);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [reading, setReading] = useState(changes === undefined);

  useEffect(() => {
    if (!present) return;
    let stopped = false;
    let initial = true;
    const polling = startVisibilityPolling(async () => {
      try {
        const mode = !initial ? "poll" : refreshVersion > 0 ? "refresh" : "handoff";
        const result = await readLocalChanges(project.path, limit, mode);
        if (stopped) return null;
        setChanges(previous => shareJson(previous, result));
        setError("");
        return result ? 3_000 : Infinity;
      } catch (cause) {
        if (stopped) return null;
        setError(localizeError(cause));
        return 15_000;
      } finally {
        initial = false;
        if (!stopped) setReading(false);
      }
    });
    window.addEventListener("focus", polling.wake);
    return () => {
      window.removeEventListener("focus", polling.wake);
      stopped = true;
      polling();
    };
  }, [project, present, limit, refreshVersion]);

  const refresh = () => {
    setReading(true);
    setRefreshVersion(version => version + 1);
  };
  const onLoadMore = () => {
    setReading(true);
    setLimit(current => current + MAX_RENDERED_FILE_CHANGES);
  };
  const subtoolbar = <>
    <div className="changes-pane-summary" data-testid="workspace-changes-summary">
      <strong className="changes-pane-file-count" title={project.path}>{project.name}</strong>
      {changes?.branch && <>
        <GitBranch size={13} aria-hidden="true" />
        <span className="changes-pane-file-count" title={changes.branch}>{changes.branch}</span>
      </>}
    </div>
    <button type="button" className="icon-button local-changes-refresh" disabled={reading} aria-busy={reading}
      title={t("刷新本地变更")} aria-label={t("刷新本地变更")} onClick={refresh}>
      <RefreshCw size={14} aria-hidden="true" />
    </button>
  </>;
  const group = { review, refreshVersion, limit, loadingMore: reading, onLoadMore };
  return <ChangesPaneFrame id={id} className="local-changes-pane" title={t("本地变更")} hasGraphPane={hasGraphPane}
    onSelectGraph={onClose} onClose={onClose} subtoolbar={subtoolbar}>
    {error && (
      <div className={changes ? "changed-file-diff-message is-error" : "changes-pane-state"} role="alert">
        <span>{error}</span>
        <button type="button" className="changed-file-diff-retry" disabled={reading} onClick={refresh}>{t("重试")}</button>
      </div>
    )}
    {error && !changes ? null : changes === undefined ? (
      <div className="changes-pane-state" role="status" aria-label={t("正在读取文件变更…")}>
        <LocalChangesLoading size={14} />
      </div>
    ) : !changes || (!changes.staged.totalFiles && !changes.unstaged.totalFiles) ? (
      <div className="changes-pane-state changes-panel-empty">
        {changes ? t("没有未提交的变更") : t("此工作区不是 Git 仓库。")}
      </div>
    ) : <>
      <LocalGroup {...group} staged summary={changes.staged} />
      <LocalGroup {...group} staged={false} summary={changes.unstaged} />
    </>}
  </ChangesPaneFrame>;
}
