import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Copy, ExternalLink, Loader2 } from "lucide-react";
import { t } from "../../i18n";
import { highlightDiffLines, type SyntaxSpan } from "../../lib/diffSyntax";
import { fileTypeIconHtml, isPreviewableImageFileName } from "../markdownFileIcons";
import type { FileChangeSelection } from "../../services/referencedFileChange";
import { cacheFileDiff, getCachedFileDiff } from "../../services/fileChanges";
import { copyTextToClipboard } from "../../services/externalLink";
import { observeElementResize } from "../../services/sharedResizeObserver";
import type { FileChangeItem, FileChangeStatus, FileDiffLine, FileDiffResult } from "../../types";
import { ChangeDiffStats } from "./ChangeDiffStats";
import { FileImagePreview } from "./FileImagePreview";
import { ContextMenu, contextMenuAnchor, type ContextMenuAnchor } from "../ui/context-menu";

const INITIAL_VISIBLE_DIFF_LINES = 300;
const DIFF_LINE_PAGE_SIZE = 300;

interface ChangedFileRowProps {
  reveal?: FileChangeSelection;
  /** Live workspace rows are never stored in the Run diff cache. */
  runId?: string;
  viewScopeKey: string;
  scopeKey: string;
  item: FileChangeItem;
  expanded: boolean;
  onToggle: (path: string) => void;
  onOpenFile?: (item: FileChangeItem) => void;
  loadDiff: (item: FileChangeItem, signal: AbortSignal) => Promise<FileDiffResult>;
  loadImage?: (item: FileChangeItem, signal: AbortSignal) => Promise<Blob>;
  refreshVersion: number;
}

const STATUS_META: Record<FileChangeStatus, { label: () => string }> = {
  modified: { label: () => t("已修改") },
  added: { label: () => t("新增") },
  deleted: { label: () => t("已删除") },
  renamed: { label: () => t("重命名") },
};

function renderHighlightedText(text: string, spans: SyntaxSpan[]): React.ReactNode {
  if (!text) return " ";
  if (!spans.length) return text;
  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  for (let i = 0; i < spans.length; i++) {
    const span = spans[i];
    if (span.start > cursor) {
      nodes.push(text.slice(cursor, span.start));
    }
    nodes.push(
      <span key={i} className={`diff-tok-${span.kind}`}>
        {text.slice(span.start, span.end)}
      </span>,
    );
    cursor = span.end;
  }
  if (cursor < text.length) {
    nodes.push(text.slice(cursor));
  }
  return nodes;
}

export const DiffLinesView = React.memo(function DiffLinesView({
  path,
  lines,
  truncated,
  hiddenLines,
  preview,
}: {
  path: string;
  lines: FileDiffLine[];
  truncated?: boolean;
  hiddenLines?: number;
  preview?: { line?: number };
}) {
  // Open a bounded window around a deep citation, not every line before it.
  const target = preview?.line && preview.line <= lines.length ? preview.line : undefined;
  const initialStart = Math.max(0, Math.min(lines.length - INITIAL_VISIBLE_DIFF_LINES,
    (target ?? 1) - 1 - INITIAL_VISIBLE_DIFF_LINES / 2));
  const [start, setStart] = useState(initialStart);
  const [end, setEnd] = useState(initialStart + INITIAL_VISIBLE_DIFF_LINES);
  const box = useRef<HTMLDivElement>(null);
  const selected = useRef<HTMLDivElement>(null);
  const heightBeforePrepend = useRef(0);
  // Keep revealed lines during a refresh of the same diff.
  useLayoutEffect(() => {
    setStart(initialStart);
    setEnd(initialStart + INITIAL_VISIBLE_DIFF_LINES);
  }, [path, target, initialStart]);
  // A refreshed file can move the window. Measure the cited line only once
  // React has committed that window, and leave manual paging undisturbed.
  useLayoutEffect(() => {
    if (start !== initialStart || end !== initialStart + INITIAL_VISIBLE_DIFF_LINES) return;
    if (box.current && selected.current) {
      box.current.scrollTop = selected.current.offsetTop - (box.current.clientHeight - selected.current.offsetHeight) / 2;
    }
  }, [path, target, initialStart, start, end]);
  useLayoutEffect(() => {
    if (box.current && heightBeforePrepend.current) {
      box.current.scrollTop += box.current.scrollHeight - heightBeforePrepend.current;
      heightBeforePrepend.current = 0;
    }
  }, [start]);

  const shownLines = useMemo(() => lines.slice(start, end), [lines, start, end]);
  const remainingLocal = Math.max(0, lines.length - end);

  const highlights = useMemo(() => highlightDiffLines(path, shownLines), [path, shownLines]);

  return (
    <div ref={box} className="changed-file-diff-box" data-testid="changed-file-diff">
      {start > 0 && (
        <div className="changed-file-diff-more">
          <button type="button" className="changed-file-diff-more-btn" onClick={() => {
            heightBeforePrepend.current = box.current!.scrollHeight;
            setStart(Math.max(0, start - DIFF_LINE_PAGE_SIZE));
          }}>
            {t("展开前 {0} 行", Math.min(start, DIFF_LINE_PAGE_SIZE))}
          </button>
        </div>
      )}
      <div className="changed-file-diff-lines">
        {shownLines.map((line, index) => {
          const sign =
            line.kind === "added" ? "+"
              : line.kind === "removed" ? "−"
                : line.kind === "context" ? " "
                  : "";
          let text = line.text;
          if (line.kind === "note" && text === "No newline at end of file") text = t("文件末尾没有换行符");
          const number = start + index + 1;
          const active = number === target;
          return (
            <div key={number} ref={active ? selected : undefined} className={`diff-line diff-line-${line.kind}`}
              data-line={preview ? number : undefined} aria-current={active ? "location" : undefined}>
              <span className="diff-line-sign" aria-hidden="true">{preview ? number : sign}</span>
              <span className="diff-line-code">
                {line.kind === "hunk" || line.kind === "note"
                  ? (text || " ")
                  : renderHighlightedText(text, highlights[index])}
              </span>
            </div>
          );
        })}
      </div>
      {remainingLocal > 0 && (
        <div className="changed-file-diff-more">
          <button
            type="button"
            className="changed-file-diff-more-btn"
            onClick={() => setEnd((count) => count + DIFF_LINE_PAGE_SIZE)}
          >
            {t("展开更多 {0} 行", Math.min(DIFF_LINE_PAGE_SIZE, remainingLocal))}
          </button>
          <span className="changed-file-diff-more-hint">
            {t("剩余 {0} 行", remainingLocal)}
          </span>
        </div>
      )}
      {remainingLocal === 0 && truncated && hiddenLines !== undefined && hiddenLines > 0 && (
        <div className="changed-file-diff-truncated">
          {t("还有 {0} 行未显示", hiddenLines)}
        </div>
      )}
    </div>
  );
});

function sameStringList(a?: string[], b?: string[]): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameFileRowProps(prev: ChangedFileRowProps, next: ChangedFileRowProps): boolean {
  if (
    prev.reveal !== next.reveal ||
    prev.runId !== next.runId ||
    prev.viewScopeKey !== next.viewScopeKey ||
    prev.scopeKey !== next.scopeKey ||
    prev.expanded !== next.expanded ||
    prev.refreshVersion !== next.refreshVersion ||
    prev.onToggle !== next.onToggle ||
    prev.onOpenFile !== next.onOpenFile ||
    prev.loadDiff !== next.loadDiff ||
    prev.loadImage !== next.loadImage
  ) {
    return false;
  }
  const a = prev.item;
  const b = next.item;
  return a === b || (
    a.path === b.path &&
    a.oldPath === b.oldPath &&
    a.status === b.status &&
    a.additions === b.additions &&
    a.deletions === b.deletions &&
    Boolean(a.isRunning) === Boolean(b.isRunning) &&
    a.source === b.source &&
    a.contentVersion === b.contentVersion &&
    sameStringList(a.nodes, b.nodes) &&
    sameStringList(a.executionIds, b.executionIds)
  );
}

export const ChangedFileRow = React.memo(function ChangedFileRow({
  reveal,
  runId,
  viewScopeKey,
  scopeKey,
  item,
  expanded,
  onToggle,
  onOpenFile,
  loadDiff,
  loadImage,
  refreshVersion,
}: ChangedFileRowProps) {
  const meta = item.source === "untracked"
    ? { label: () => t("未跟踪") }
    : STATUS_META[item.status] ?? STATUS_META.modified;
  const slash = item.path.lastIndexOf("/");
  const directory = slash >= 0 ? item.path.slice(0, slash + 1) : "";
  const name = slash >= 0 ? item.path.slice(slash + 1) : item.path;
  const canOpen = item.status !== "deleted" && !!onOpenFile;
  const showImagePreview = isPreviewableImageFileName(name) && item.status !== "deleted" && !!loadImage;

  const cacheKey = JSON.stringify([
    scopeKey, item.path, item.oldPath, item.status, item.additions, item.deletions,
    Boolean(item.isRunning), item.source, item.contentVersion, item.nodes ?? [], item.executionIds ?? [], refreshVersion,
  ]);
  const [diffState, setDiffState] = useState<{
    status: "idle" | "loading" | "loaded" | "error" | "retrying";
    viewScopeKey: string;
    data?: FileDiffResult;
    error?: string;
  }>(() => {
    const cached = runId && getCachedFileDiff(cacheKey);
    return cached ? { status: "loaded", viewScopeKey, data: cached } : { status: "idle", viewScopeKey };
  });
  const [retryCount, setRetryCount] = useState(0);
  const retryBypassKeyRef = useRef<string | null>(null);
  const wasRunningRef = useRef(Boolean(item.isRunning));
  const rowRef = useRef<HTMLDivElement>(null);
  const revealed = useRef<FileChangeSelection | undefined>(undefined);
  const diffContentRef = useRef<HTMLDivElement>(null);
  const [diffHeight, setDiffHeight] = useState(0);
  const [renderBody, setRenderBody] = useState(expanded);
  const [contextMenu, setContextMenu] = useState<ContextMenuAnchor | null>(null);

  useLayoutEffect(() => {
    if (expanded) {
      setRenderBody(true);
    } else {
      setDiffHeight(0);
      if (typeof window === "undefined" || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
        setRenderBody(false);
      } else {
        const timer = setTimeout(() => setRenderBody(false), 240);
        return () => clearTimeout(timer);
      }
      return;
    }
    const content = diffContentRef.current;
    if (!content) return;
    const measure = () => {
      const nextHeight = content.getBoundingClientRect().height;
      setDiffHeight(previous => Math.abs(previous - nextHeight) < 0.5 ? previous : nextHeight);
    };
    measure();
    return observeElementResize(content, measure);
  }, [expanded, item.path]);

  useEffect(() => {
    const completed = wasRunningRef.current && !item.isRunning;
    wasRunningRef.current = Boolean(item.isRunning);
    if (!expanded) return;
    const bypassCache = completed || retryBypassKeyRef.current === cacheKey;
    retryBypassKeyRef.current = null;
    if (runId && !bypassCache) {
      const cached = getCachedFileDiff(cacheKey);
      if (cached) {
        setDiffState({ status: "loaded", viewScopeKey, data: cached });
        return;
      }
    }
    const abort = new AbortController();
    setDiffState((prev) => {
      if (prev.viewScopeKey === viewScopeKey && (prev.status === "error" || prev.status === "retrying")) {
        return { ...prev, status: "retrying" };
      }
      const keepPrevData = prev.viewScopeKey === viewScopeKey ? prev.data : undefined;
      return {
        status: keepPrevData ? "loaded" : "loading",
        viewScopeKey,
        data: keepPrevData,
      };
    });
    loadDiff(item, abort.signal)
      .then((result) => {
        if (abort.signal.aborted) return;
        // Avoid pinning an empty diff while a file edit is still in flight.
        if (runId && (!item.isRunning || result.binary || result.lines.length > 0)) {
          cacheFileDiff(cacheKey, runId, result);
        }
        setDiffState({ status: "loaded", viewScopeKey, data: result });
      })
      .catch((err) => {
        if (abort.signal.aborted) return;
        setDiffState({
          status: "error",
          viewScopeKey,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    return () => abort.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expanded, cacheKey, retryCount, loadDiff, runId, viewScopeKey]);

  // At the bottom of the list, scrolling to a collapsed header cannot
  // expose the diff until its measured height (and any transition) settles.
  const revealDiff = useCallback(() => {
    const content = diffContentRef.current;
    if (!expanded || !reveal || revealed.current === reveal || !content) return;
    rowRef.current?.scrollIntoView({ block: "start" });
    if ((diffState.status === "loaded" || diffState.status === "error") &&
        content.offsetHeight === content.parentElement?.clientHeight) {
      revealed.current = reveal;
    }
  }, [expanded, reveal, diffState.status]);
  useLayoutEffect(revealDiff, [revealDiff, diffHeight]);

  const handleToggle = useCallback(() => onToggle(item.path), [onToggle, item.path]);
  const handleContextMenu = useCallback((event: React.MouseEvent<HTMLElement> | React.KeyboardEvent<HTMLElement>) => {
    const anchor = contextMenuAnchor(event);
    if (anchor) setContextMenu(anchor);
  }, []);
  const handleRetry = useCallback(() => {
    retryBypassKeyRef.current = cacheKey;
    setRetryCount((count) => count + 1);
  }, [cacheKey]);
  const loadRowImage = useCallback((signal: AbortSignal) => {
    if (!loadImage) return Promise.reject(new Error(t("无法加载图片")));
    return loadImage(item, signal);
  }, [loadImage, item]);
  const showContent = expanded || renderBody;

  return (
    <div
      className={`changed-file-item ${expanded ? "is-expanded" : ""}`}
      ref={rowRef}
      data-testid="changed-file-item"
      data-file-path={item.path}
      data-status={item.status}
    >
      <div className="changed-file-header">
        <button
          type="button"
          className="changed-file-row"
          aria-expanded={expanded}
          onClick={handleToggle}
          onContextMenu={handleContextMenu}
          onKeyDown={handleContextMenu}
        >
          <span className="changed-file-chevron" aria-hidden="true">
            {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </span>
          <span className="changed-file-icon" role="img" aria-label={meta.label()}>
            {item.isRunning
              ? <Loader2 size={12} className="spin" aria-hidden="true" />
              : <span className="changed-file-type-icon" aria-hidden="true"
                  dangerouslySetInnerHTML={{ __html: fileTypeIconHtml(name) }} />}
          </span>
          <span className="changed-file-path-group">
            <span className="changed-file-name">{name}</span>
            {directory && <span className="changed-file-dir">{directory}</span>}
          </span>
          <ChangeDiffStats additions={item.additions} deletions={item.deletions} hideZero />
        </button>
        {canOpen && (
          <button
            type="button"
            className="changed-file-open-btn"
            onClick={() => onOpenFile?.(item)}
            aria-label={t("用默认应用打开 {0}", item.path)}
          >
            <ExternalLink size={12} aria-hidden="true" />
          </button>
        )}
      </div>

      <div
        className={`changed-file-diff-reveal ${expanded ? "is-expanded" : ""}`}
        style={{ height: expanded ? `${diffHeight}px` : 0 }}
        aria-hidden={!expanded}
        inert={!expanded || undefined}
        onTransitionEnd={(event) => {
          if (event.target !== event.currentTarget || event.propertyName !== "height") return;
          if (expanded) revealDiff();
          else setRenderBody(false);
        }}
      >
        <div ref={diffContentRef} className="changed-file-diff-content">
          {showContent && (
            <div className="changed-file-diff-container">
              {item.oldPath && (
                <div className="changed-file-rename-note">
                  {item.oldPath} → {item.path}
                </div>
              )}
              {(diffState.status === "loading" || diffState.status === "idle" || diffState.viewScopeKey !== viewScopeKey) && (
                <div className="changed-file-diff-message" role="status" aria-label={t("正在加载变更内容…")}>
                  <Loader2 size={12} className="spin" aria-hidden="true" />
                </div>
              )}
              {diffState.viewScopeKey === viewScopeKey && (diffState.status === "error" || diffState.status === "retrying") && (
                <div className="changed-file-diff-message is-error">
                  <span>{t("加载变更内容失败")}</span>
                  <button type="button" className="changed-file-diff-retry" onClick={handleRetry}
                    disabled={diffState.status === "retrying"} aria-busy={diffState.status === "retrying"}>
                    {t("重试")}
                  </button>
                </div>
              )}
              {diffState.viewScopeKey === viewScopeKey && diffState.status === "loaded" && diffState.data?.partial && (
                <div className="changed-file-diff-message">{t("部分历史变更无法预览")}</div>
              )}
              {diffState.viewScopeKey === viewScopeKey && diffState.status === "loaded" && diffState.data && (
                diffState.data.snapshotUnavailable ? (
                  <div className="changed-file-diff-message">{t("历史快照不可用")}</div>
                ) : (
                  <>
                    {showImagePreview && (
                      <FileImagePreview
                        path={item.path}
                        name={name}
                        reloadKey={cacheKey}
                        load={loadRowImage}
                        runId={runId}
                      />
                    )}
                    {diffState.data.binary ? (
                      showImagePreview ? null : <div className="changed-file-diff-message">{t("二进制文件")}</div>
                    ) : diffState.data.lines.length === 0 ? (
                      <div className="changed-file-diff-message">
                        {item.status === "deleted"
                          ? t("文件已删除，无可显示内容")
                          : t("无文本变更")}
                      </div>
                    ) : (
                      <DiffLinesView
                        path={item.path}
                        lines={diffState.data.lines}
                        truncated={diffState.data.truncated}
                        hiddenLines={diffState.data.hiddenLines}
                      />
                    )}
                  </>
                )
              )}
            </div>
          )}
        </div>
      </div>
      {contextMenu && (
        <ContextMenu anchor={contextMenu} label={t("文件操作")} onClose={() => setContextMenu(null)}>
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className="context-menu-item"
            onClick={() => { void copyTextToClipboard(name); }}
          >
            <Copy size={14} />
            <span>{t("复制文件名")}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className="context-menu-item"
            onClick={() => { void copyTextToClipboard(item.path); }}
          >
            <Copy size={14} />
            <span>{t("复制文件路径")}</span>
          </button>
        </ContextMenu>
      )}
    </div>
  );
}, sameFileRowProps);
