import { useEffect, useState } from "react";
import { FileCode2, FileDiff, Loader2, X } from "lucide-react";
import { localizeError, t } from "../../i18n";
import { isTransientReadError } from "../../services/apiErrors";
import { runtimeService } from "../../services/runtime";
import type { FileDiffLine } from "../../types";
import type { FilePreviewRequest } from "../markdownFileLinks";
import { DiffLinesView } from "./ChangedFileRow";

type Preview = { path: string; lines: FileDiffLine[] | null } | { error: string; retryable: boolean };

export function WorkspaceFilePreview({ id, file, onSelectChanges, onClose }: {
  id: string;
  file: FilePreviewRequest;
  onSelectChanges?: () => void;
  onClose: () => void;
}) {
  const [result, setResult] = useState<Preview | null>(null);
  const [retry, setRetry] = useState(0);
  const [reading, setReading] = useState(true);
  useEffect(() => {
    setReading(true);
    const abort = new AbortController();
    runtimeService.getWorkspaceFilePreview(file.runId, file.path, file.executionId, abort.signal)
      .then(({ path, content }) => {
        if (abort.signal.aborted) return;
        const lines = content === null ? null : content === "" ? [] : content.replace(/\r?\n$/, "").split(/\r?\n/)
          .map((text): FileDiffLine => ({ kind: "context", text }));
        setResult({ path, lines });
      })
      .catch(error => {
        if (!abort.signal.aborted) setResult({ error: localizeError(error), retryable: isTransientReadError(error) });
      })
      .finally(() => { if (!abort.signal.aborted) setReading(false); });
    return () => abort.abort();
  }, [file, retry]);

  const path = result && "path" in result ? result.path : file.path;
  const location = file.line ? `${path}:${file.line}` : path;
  return (
    <div className="changes-pane file-preview-pane" data-testid="workspace-file-preview" id={id} role="region" aria-label={t("文件预览")}>
      <div className="graph-toolbar changes-pane-toolbar">
        <div className="toolbar-left">
          <FileCode2 className="changes-pane-title-icon" size={16} aria-hidden="true" />
          <strong title={location}>{path.split("/").pop()}</strong>
        </div>
        <div className="toolbar-right">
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
      ) : !result.lines?.length ? (
        <div className="changes-pane-state">{result.lines ? t("文件为空") : t("二进制文件")}</div>
      ) : (
        <DiffLinesView path={path} lines={result.lines} preview={file} />
      )}
    </div>
  );
}
