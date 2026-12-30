import { useCallback, useEffect, useMemo, useState, type MouseEvent } from "react";
import { BookOpen, FileCode2, FileDiff, Loader2, X } from "lucide-react";
import { localizeError, t } from "../../i18n";
import { isTransientReadError } from "../../services/apiErrors";
import { fileApi } from "../../services/backend/files";
import { imageApi } from "../../services/backend/images";
import { isMarkdownDocument } from "../../services/markdownFileReferences";
import { MarkdownRenderer } from "../MarkdownRenderer";
import { WorkspaceImageProvider } from "../WorkspaceImages";
import type { FileDiffLine } from "../../types";
import type { FilePreviewRequest } from "../markdownFileLinks";
import { isPreviewableImageFileName } from "../markdownFileIcons";
import { DiffLinesView } from "./ChangedFileRow";
import { FileImagePreview } from "./FileImagePreview";

type Preview = { path: string; content: string | null } | { error: string; retryable: boolean };

// Resolve a table of contents inside this pane without changing the app URL
// or registering document-supplied IDs in the rest of the workbench.
function followHeading(event: MouseEvent<HTMLElement>) {
  if (!(event.target instanceof Element)) return;
  const href = event.target.closest("a")?.getAttribute("href");
  if (!href?.startsWith("#")) return;
  event.preventDefault();
  const reader = event.currentTarget;
  if (href === "#") { reader.scrollTop = 0; return; }
  let target: string;
  try { target = decodeURIComponent(href.slice(1)).toLowerCase(); } catch { return; }
  const used = new Map<string, number>();
  for (const heading of reader.querySelectorAll("h1,h2,h3,h4,h5,h6")) {
    const base = heading.textContent.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}_\s-]/gu, "").replace(/\s/g, "-");
    let slug = base;
    let n = used.get(base) ?? 0;
    while (used.has(slug)) slug = base + "-" + ++n;
    used.set(base, n);
    if (slug !== base) used.set(slug, 0);
    if (slug === target) {
      reader.scrollTop += heading.getBoundingClientRect().top - reader.getBoundingClientRect().top - 16;
      return;
    }
  }
}

function FileSource({ path, content, file }: { path: string; content: string; file: FilePreviewRequest }) {
  const lines = useMemo(() => content.replace(/\r?\n$/, "").split(/\r?\n/)
    .map((text): FileDiffLine => ({ kind: "context", text })), [content]);
  return <DiffLinesView path={path} lines={lines} preview={file} />;
}

export function WorkspaceFilePreview({ id, file, onSelectChanges, onClose }: {
  id: string;
  file: FilePreviewRequest;
  onSelectChanges?: () => void;
  onClose: () => void;
}) {
  const [result, setResult] = useState<Preview | null>(null);
  const [retry, setRetry] = useState(0);
  const [reading, setReading] = useState(true);
  const [source, setSource] = useState(!!file.line);
  useEffect(() => {
    setReading(true);
    const abort = new AbortController();
    fileApi.getWorkspaceFilePreview(file.runId, file.path, file.executionId, abort.signal)
      .then(({ path, content }) => {
        if (abort.signal.aborted) return;
        setSource(!!file.line);
        setResult({ path, content });
      })
      .catch(error => {
        if (!abort.signal.aborted) setResult({ error: localizeError(error), retryable: isTransientReadError(error) });
      })
      .finally(() => { if (!abort.signal.aborted) setReading(false); });
    return () => abort.abort();
  }, [file, retry]);

  const path = result && "path" in result ? result.path : file.path;
  const location = file.line ? `${path}:${file.line}` : path;
  const markdown = result && "content" in result && !!result.content && isMarkdownDocument(path);
  const TitleIcon = markdown && !source ? BookOpen : FileCode2;
  const toggleLabel = source ? t("打开 Markdown 阅读器") : t("查看源码");
  const showImagePreview = result !== null && !("error" in result) && isPreviewableImageFileName(path);
  const loadImage = useCallback(
    (signal: AbortSignal) => imageApi.getWorkspaceImage(file.runId, path, file.executionId, signal),
    [file.runId, path, file.executionId],
  );
  return (
    <div className="changes-pane file-preview-pane" data-testid="workspace-file-preview" id={id} role="region" aria-label={t("文件预览")}>
      <div className="graph-toolbar changes-pane-toolbar">
        <div className="toolbar-left">
          <TitleIcon className="changes-pane-title-icon" size={16} aria-hidden="true" />
          <strong title={location}>{path.split("/").pop()}</strong>
        </div>
        <div className="toolbar-right">
          {markdown && (
            <button type="button" className="icon-button" title={toggleLabel} aria-label={toggleLabel}
              onClick={() => setSource(value => !value)}>
              {source ? <BookOpen size={16} /> : <FileCode2 size={16} />}
            </button>
          )}
          <button type="button" className="icon-button" title={t("文件变更")} aria-label={t("文件变更")} onClick={onSelectChanges}>
            <FileDiff size={16} />
          </button>
          <button type="button" className="icon-button" title={t("关闭文件预览")} aria-label={t("关闭文件预览")} onClick={onClose}>
            <X size={16} />
          </button>
        </div>
      </div>
      <div className="changes-pane-subtoolbar">
        <div className="changes-pane-summary"><span className="changes-pane-file-count" title={location}>{location}</span></div>
      </div>
      {!result ? (
        <div className="changes-pane-state" role="status" aria-label={t("正在读取文件…")}><Loader2 size={14} className="spin" /></div>
      ) : "error" in result ? (
        <div className="changes-pane-state" role="alert">
          <span>{result.error || t("无法预览文件")}</span>
          {result.retryable && <button type="button" className="changed-file-diff-retry" disabled={reading}
            aria-busy={reading} onClick={() => setRetry(count => count + 1)}>{t("重试")}</button>}
        </div>
      ) : (
        <>
          {showImagePreview && (
            <div className="changes-pane-image-preview">
              <FileImagePreview
                key={`${file.runId}:${path}:${retry}`}
                path={path}
                name={path.split("/").pop()}
                reloadKey={`${file.runId}:${path}:${retry}`}
                load={loadImage}
                runId={file.runId}
              />
            </div>
          )}
          {!result.content ? (
            result.content === "" ? <div className="changes-pane-state">{t("文件为空")}</div>
              : showImagePreview ? null : <div className="changes-pane-state">{t("二进制文件")}</div>
          ) : markdown && !source ? (
            <article className="markdown-reader" aria-label={t("Markdown 阅读器")} tabIndex={0} onClick={followHeading}>
              <WorkspaceImageProvider runId={file.runId} executionId={file.executionId}>
                <MarkdownRenderer content={result.content} documentPath={path} />
              </WorkspaceImageProvider>
            </article>
          ) : (
            <FileSource path={path} content={result.content} file={file} />
          )}
        </>
      )}
    </div>
  );
}
