import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, FileDiff, Loader2, X } from "lucide-react";
import { t } from "../../i18n";
import { fileApi } from "../../services/backend/files";
import { imageApi } from "../../services/backend/images";
import { compareFileChanges, FILE_CHANGES_PAGE_SIZE } from "../../services/fileChanges";
import type { FileChangeItem, FileChangeSummary, FileDiffResult } from "../../types";
import { edgeScrollbarProps } from "../ui/edgeScrollbar";
import { ChangeDiffStats } from "./ChangeDiffStats";
import { ChangedFileRow } from "./ChangedFileRow";
import { WorkspaceFilePreview } from "./WorkspaceFilePreview";
import type { FileChangeSelection } from "../../services/referencedFileChange";
import type { FilePreviewRequest } from "../markdownFileLinks";
import "./WorkspaceChanges.css";

interface WorkspaceChangesTriggerProps {
  summary: FileChangeSummary;
  isLoaded: boolean;
  panelId: string;
  isOpen: boolean;
  onToggle: React.MouseEventHandler<HTMLButtonElement>;
}

// Retain the most recent loaded file-change count briefly across conversation
// or view-scope switches so the trigger does not flash to "暂无文件变更" while
// the new scope's `get_file_changes` request is still in flight.
const SWITCH_HOLD_GRACE_MS = 400;
const SWITCH_HANDOFF_WINDOW_MS = 1_000;
let activeTriggerCount = 0;
let lastSettledChanges: { totalFiles: number; unmountedAt: number | null } | null = null;

/** Same trigger treatment as "Workspace and session details"; clicking opens or
 * toggles the right-side Changes panel in the topology area. */
export const WorkspaceChangesTrigger = React.memo(function WorkspaceChangesTrigger({
  summary, isLoaded, panelId, isOpen, onToggle,
}: WorkspaceChangesTriggerProps) {
  const pendingSinceRef = useRef<number | null>(null);
  const heldTotalRef = useRef<number | null>(null);
  const [holdExpired, setHoldExpired] = useState(false);

  if (isLoaded) {
    pendingSinceRef.current = null;
    heldTotalRef.current = null;
  } else if (pendingSinceRef.current === null) {
    const now = performance.now();
    pendingSinceRef.current = now;
    const recent = lastSettledChanges !== null && (
      activeTriggerCount > 0 ||
      (lastSettledChanges.unmountedAt !== null && now - lastSettledChanges.unmountedAt <= SWITCH_HANDOFF_WINDOW_MS)
    );
    heldTotalRef.current = recent ? lastSettledChanges!.totalFiles : null;
  }

  useEffect(() => {
    activeTriggerCount += 1;
    return () => {
      activeTriggerCount = Math.max(0, activeTriggerCount - 1);
      if (activeTriggerCount === 0 && lastSettledChanges) {
        lastSettledChanges = { totalFiles: lastSettledChanges.totalFiles, unmountedAt: performance.now() };
      }
    };
  }, []);

  useEffect(() => {
    if (isLoaded) {
      lastSettledChanges = { totalFiles: summary.totalFiles, unmountedAt: null };
      setHoldExpired(false);
      return;
    }
    if (heldTotalRef.current === null) return;
    setHoldExpired(false);
    const timer = setTimeout(() => setHoldExpired(true), SWITCH_HOLD_GRACE_MS);
    return () => clearTimeout(timer);
  }, [isLoaded, summary.totalFiles]);

  const displayedTotalFiles = isLoaded
    ? summary.totalFiles
    : (!holdExpired && heldTotalRef.current !== null ? heldTotalRef.current : summary.totalFiles);

  const label = displayedTotalFiles > 0
    ? t("{0} 个文件变更", displayedTotalFiles)
    : t("暂无文件变更");
  return <button
    type="button"
    className={`workspace-details-trigger workspace-changes-trigger ${isOpen ? "is-open" : ""}`}
    data-testid="workspace-changes-trigger"
    onClick={onToggle}
    disabled={!isLoaded}
    aria-busy={!isLoaded}
    aria-expanded={isOpen}
    aria-controls={isOpen ? panelId : undefined}
  >
    <span>{label}</span>
    <ChevronRight size={12} className="workspace-details-chevron" aria-hidden="true" />
  </button>;
});

export const MAX_RENDERED_FILE_CHANGES = FILE_CHANGES_PAGE_SIZE;

interface WorkspaceChangesPaneProps {
  id: string;
  runId: string;
  viewScopeKey?: string;
  scopedExecutionIds?: string[];
  summary: FileChangeSummary;
  isLoaded: boolean;
  refreshVersion: number;
  loadingMore?: boolean;
  remoteExhausted?: boolean;
  onLoadMore?: () => void;
  hasGraphPane: boolean;
  onSelectGraph?: () => void;
  preview?: FilePreviewRequest;
  reveal?: FileChangeSelection;
  offPageItem?: FileChangeItem;
  onSelectChanges?: () => void;
  onClose: () => void;
  onOpenFile?: (item: FileChangeItem) => void;
}

/** Right-side Changes panel reusing the topology pane area, modeled after
 * `pi-gpui`'s expandable inline diff view in Pi^n's design system. */
export const WorkspaceChangesPane = React.memo(function WorkspaceChangesPane({
  id,
  runId,
  viewScopeKey,
  scopedExecutionIds,
  summary,
  isLoaded,
  refreshVersion,
  loadingMore = false,
  remoteExhausted = false,
  onLoadMore,
  hasGraphPane,
  onSelectGraph,
  preview,
  reveal,
  offPageItem,
  onSelectChanges,
  onClose,
  onOpenFile,
}: WorkspaceChangesPaneProps) {
  const effectiveViewScopeKey = viewScopeKey ?? runId;
  const scopeKey = useMemo(
    () => JSON.stringify([runId, scopedExecutionIds ?? null]),
    [runId, scopedExecutionIds],
  );
  const loadDiff = useCallback(
    (item: FileChangeItem, signal: AbortSignal): Promise<FileDiffResult> =>
      fileApi.getFileDiff(
        {
          runId,
          path: item.path,
          ...(item.oldPath ? { oldPath: item.oldPath } : {}),
          status: item.status,
          ...(scopedExecutionIds?.length ? { executionIds: scopedExecutionIds } : {}),
          ...(item.nodes?.length ? { nodes: item.nodes } : {}),
        },
        signal,
      ),
    [runId, scopedExecutionIds],
  );
  const loadImage = useCallback(
    (item: FileChangeItem, signal: AbortSignal): Promise<Blob> =>
      imageApi.getWorkspaceImage(runId, item.path, item.executionIds?.at(-1) ?? scopedExecutionIds?.at(-1), signal),
    [runId, scopedExecutionIds],
  );

  const list = useFileChangeList({
    runId, viewScopeKey: effectiveViewScopeKey, scopeKey, summary, isLoaded, loadingMore,
    remoteExhausted, onLoadMore, onOpenFile, loadDiff, loadImage, refreshVersion, reveal, offPageItem,
  });
  if (preview) {
    return <WorkspaceFilePreview key={JSON.stringify(preview)} id={id} file={preview} onClose={onClose} onSelectChanges={onSelectChanges} />;
  }
  const hasChanges = summary.totalFiles > 0;
  const fileCountLabel = hasChanges
    ? (summary.totalFiles === 1 ? t("1 个文件") : t("{0} 个文件", summary.totalFiles))
    : isLoaded
      ? t("暂无文件变更")
      : "";

  const subtoolbar = (
    <div className="changes-pane-summary" data-testid="workspace-changes-summary">
      {fileCountLabel && <span className="changes-pane-file-count">{fileCountLabel}</span>}
      {hasChanges && (
        <ChangeDiffStats
          additions={summary.totalAdditions}
          deletions={summary.totalDeletions}
          hideZero
        />
      )}
    </div>
  );
  return <ChangesPaneFrame id={id} hasGraphPane={hasGraphPane} onSelectGraph={onSelectGraph}
    title={t("文件变更")} subtoolbar={subtoolbar} onClose={onClose}>
    {list}
  </ChangesPaneFrame>;
});

type FrameProps = Pick<WorkspaceChangesPaneProps, "id" | "hasGraphPane" | "onSelectGraph" | "onClose"> & {
  title: string;
  className?: string;
  subtoolbar: React.ReactNode;
  children: React.ReactNode;
};

export function ChangesPaneFrame({ id, title, className, hasGraphPane, onSelectGraph, onClose, subtoolbar, children }: FrameProps) {
  return (
    <div className={className ? `changes-pane ${className}` : "changes-pane"} data-testid="workspace-changes-pane">
      <div className="graph-toolbar changes-pane-toolbar">
        <div className="toolbar-left">
          {hasGraphPane ? (
            <div className="changes-pane-tabs" role="tablist" aria-label={t("右侧面板")}>
              <button
                type="button"
                role="tab"
                aria-selected={false}
                className="changes-pane-tab"
                data-testid="right-pane-tab-graph"
                onClick={onSelectGraph}
              >
                <span>{t("执行拓扑图")}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={true}
                className="changes-pane-tab active"
                data-testid="right-pane-tab-changes"
              >
                <FileDiff size={14} aria-hidden="true" />
                <span>{title}</span>
              </button>
            </div>
          ) : (
            <div className="changes-pane-title">
              <FileDiff size={15} className="changes-pane-title-icon" aria-hidden="true" />
              <strong>{title}</strong>
            </div>
          )}
        </div>
        <div className="toolbar-right">
          <button
            type="button"
            className="icon-button"
            data-testid="workspace-changes-close"
            aria-label={hasGraphPane ? t("返回执行拓扑图") : t("关闭文件变更")}
            title={hasGraphPane ? t("返回执行拓扑图") : t("关闭文件变更")}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>
      </div>

      <div className="changes-pane-subtoolbar">
        {subtoolbar}
      </div>

      <div
        {...edgeScrollbarProps}
        id={id}
        className="changes-pane-body"
        data-testid="workspace-changes-panel"
        role="region"
        aria-label={t("文件变更列表")}
      >
        {children}
      </div>
    </div>
  );
}

type ListProps = Pick<WorkspaceChangesPaneProps,
  "summary" | "isLoaded" | "loadingMore" | "remoteExhausted" | "onLoadMore" | "onOpenFile" | "refreshVersion" | "reveal" | "offPageItem"> & {
  runId?: string;
  viewScopeKey: string;
  scopeKey: string;
  loadDiff: (item: FileChangeItem, signal: AbortSignal) => Promise<FileDiffResult>;
  loadImage?: (item: FileChangeItem, signal: AbortSignal) => Promise<Blob>;
};

// Keep disclosure and paging state in the owner so a temporary preview (or
// folding a Git group) doesn't discard which files the reader expanded.
export function useFileChangeList({ runId, viewScopeKey, scopeKey, summary, isLoaded, loadingMore,
  remoteExhausted, onLoadMore, onOpenFile, loadDiff, loadImage, refreshVersion, reveal, offPageItem }: ListProps) {
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(() => new Set());
  const [visibleLimit, setVisibleLimit] = useState(MAX_RENDERED_FILE_CHANGES);

  useLayoutEffect(() => {
    setExpandedPaths(new Set());
    setVisibleLimit(MAX_RENDERED_FILE_CHANGES);
  }, [viewScopeKey]);

  useLayoutEffect(() => {
    if (!reveal || !isLoaded) return;
    setExpandedPaths(previous => new Set(previous).add(reveal.item.path));
  }, [reveal, isLoaded]);

  const toggleFile = useCallback((path: string) => {
    setExpandedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  const orderedFiles = useMemo(
    () => [...summary.files].sort((a, b) => compareFileChanges(a.path, b.path)),
    [summary.files],
  );
  const visibleFiles = orderedFiles.slice(0, visibleLimit);
  // Pin an off-page request without changing the paging cursor. Prefer
  // displacing a collapsed row over hiding a diff the reader already opened.
  const requested = reveal && (orderedFiles.find(file => file.path === reveal.item.path)
    ?? (orderedFiles.length < summary.totalFiles ? offPageItem : undefined));
  if (requested && !visibleFiles.includes(requested)) {
    if (visibleFiles.length === visibleLimit) {
      let last = visibleLimit - 1;
      while (last > 0 && expandedPaths.has(visibleFiles[last].path)) last--;
      visibleFiles.splice(last, 1);
    }
    visibleFiles.unshift(requested);
  }
  const remainingCount = Math.max(0, summary.totalFiles - visibleFiles.length);
  const canLoadMoreLocal = orderedFiles.length > visibleLimit;
  const canLoadMoreRemote = !canLoadMoreLocal && remainingCount > 0 && !remoteExhausted && Boolean(onLoadMore);
  const handleLoadMore = useCallback(() => {
    if (canLoadMoreLocal) {
      setVisibleLimit((current) => Math.min(orderedFiles.length, current + MAX_RENDERED_FILE_CHANGES));
    } else if (onLoadMore) {
      setVisibleLimit((current) => Math.max(current, orderedFiles.length + MAX_RENDERED_FILE_CHANGES));
      onLoadMore();
    }
  }, [canLoadMoreLocal, onLoadMore, orderedFiles.length]);

  return !isLoaded ? (
    <div className="changes-pane-state" role="status" aria-label={t("正在读取文件变更…")}>
      <Loader2 size={14} className="spin" aria-hidden="true" />
    </div>
  ) : visibleFiles.length === 0 ? (
    <div className="changes-pane-state changes-panel-empty">
      {t("暂无可显示的文件变更")}
    </div>
  ) : (
    <div className="changes-pane-list">
      {visibleFiles.map((item) => (
        <ChangedFileRow
          key={item.path}
          reveal={item === requested ? reveal : undefined}
          runId={runId}
          viewScopeKey={viewScopeKey}
          scopeKey={scopeKey}
          item={item}
          expanded={expandedPaths.has(item.path)}
          onToggle={toggleFile}
          onOpenFile={onOpenFile}
          loadDiff={loadDiff}
          loadImage={loadImage}
          refreshVersion={refreshVersion}
        />
      ))}
      {remainingCount > 0 && (
        <div className="changes-panel-truncated" data-testid="workspace-changes-truncated">
          {(canLoadMoreLocal || canLoadMoreRemote) && (
            <button
              type="button"
              className="changed-file-diff-more-btn"
              data-testid="workspace-changes-load-more"
              disabled={loadingMore}
              aria-busy={loadingMore}
              onClick={handleLoadMore}
            >
              {t("加载更多 {0} 个", Math.min(MAX_RENDERED_FILE_CHANGES, remainingCount))}
            </button>
          )}
          <span className="changes-panel-truncated-hint">
            {t("还有 {0} 个文件变更未显示", remainingCount)}
          </span>
        </div>
      )}
    </div>
  );
}
