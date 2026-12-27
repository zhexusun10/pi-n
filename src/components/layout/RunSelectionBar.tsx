import { useEffect, useId, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, Download, FileText, ListTree, Loader2, Terminal, Trash2, X } from "lucide-react";
import { useDialogFocus } from "../../hooks/useDialogFocus";
import { t } from "../../i18n";

import type { ExportFormat } from "../../services/conversationExport";

const formats = [
  { id: "markdown", label: "仅对话文本", hint: "只保留用户消息和助手回复。", ext: "Markdown", Icon: FileText },
  { id: "trace", label: "包含执行轨迹", hint: "附带工具调用和结果，可能含敏感信息。", ext: "JSON", Icon: ListTree },
  { id: "pi-session", label: "Pi session", hint: "可在 Pi 中继续主会话（图对话为 Planner）。包含工具记录，分享前请检查。", ext: "JSONL", Icon: Terminal },
] as const;

interface Props {
  ids: string[];
  total: number;
  moveAction?: ReactNode;
  onToggleAll: () => void;
  onCancel: () => void;
  onDelete: (ids: string[], confirmed: () => void) => void;
}

export function RunSelectionBar({ ids, total, moveAction, onToggleAll, onCancel, onDelete }: Props) {
  const allSelected = total > 0 && ids.length === total;
  const [exportIds, setExportIds] = useState<string[] | null>(null);
  const [format, setFormat] = useState<ExportFormat>("markdown");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const titleId = useId();
  const close = () => { if (!saving) setExportIds(null); };
  const ref = useDialogFocus<HTMLDivElement>({ open: !!exportIds, onClose: close, initialFocus: 'input:checked' });
  useEffect(() => {
    if (!notice) return;
    const timeout = setTimeout(() => setNotice(""), 4500);
    return () => clearTimeout(timeout);
  }, [notice]);
  const exportSelection = async () => {
    if (!exportIds || saving) return;
    setSaving(true);
    setError("");
    let completed = 0;
    try {
      const { exportConversation } = await import("../../services/conversationExport");
      let path: string | undefined;
      for (const id of exportIds) {
        path = await exportConversation(id, format);
        completed++;
      }
      setNotice(path ? (completed === 1 ? t("已保存至 {0}", path) : t("已保存 {0} 个文件到下载目录", completed)) : t("已发起 {0} 个文件的下载", completed));
      setExportIds(null);
    } catch (err) {
      // A retry must not download the already-exported conversations again.
      setExportIds(exportIds.slice(completed));
      const detail = err instanceof Error ? err.message : String(err);
      setError(completed ? t("已处理 {0} 项，剩余项导出失败：{1}", completed, detail) : t("导出失败：{0}", detail));
    } finally { setSaving(false); }
  };
  return <>
    <div className="nav-section runs-label run-selection-bar">
      <span className="selection-count" aria-live="polite">{t("已选 {0} 项", ids.length)}</span>
      <div className="section-actions">
        <button type="button" className="icon-tiny-btn selection-all" disabled={!total} onClick={onToggleAll}>
          {allSelected ? t("取消全选") : t("全选")}</button>
        {moveAction}
        <button type="button" className="icon-tiny-btn" disabled={!ids.length} title={t("导出")} aria-label={t("导出")}
          onClick={() => { setFormat("markdown"); setError(""); setNotice(""); setExportIds(ids); }}><Download size={17} /></button>
        <button type="button" className="icon-tiny-btn selection-delete" disabled={!ids.length} title={t("删除对话")} aria-label={t("删除对话")}
          onClick={() => onDelete(ids, onCancel)}><Trash2 size={16} /></button>
        <span className="selection-divider" aria-hidden="true" />
        <button type="button" className="icon-tiny-btn" title={t("退出多选")} aria-label={t("退出多选")} onClick={onCancel}><X size={17} /></button>
      </div>
    </div>
    {notice && createPortal(<div role="status" className="selection-toast"><Check size={15} />{notice}</div>, document.body)}
    {exportIds && createPortal(<div className="modal-backdrop confirm-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) close(); }}>
      <div ref={ref} className="confirm-dialog export-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}>
        <header className="confirm-texts"><h4 id={titleId}>{t("导出对话")}</h4><small>{t("每个对话单独保存，共 {0} 个文件", exportIds.length)}</small></header>
        <fieldset className="export-options" aria-label={t("导出格式")} disabled={saving}>
          {formats.map(({ id, label, hint, ext, Icon }) => <label className="export-option" key={id}>
            <input type="radio" name={`format-${titleId}`} aria-label={t(label)} checked={format === id} onChange={() => setFormat(id)} />
            <Icon size={19} />
            <span><strong>{t(label)}</strong><small>{t(hint)}</small></span>
            <Check className="export-option-check" size={14} aria-hidden="true" /><code>{ext}</code>
          </label>)}
        </fieldset>
        {error && <small className="export-error" role="alert">{error}</small>}
        <div className="confirm-actions"><button type="button" className="cancel-btn" disabled={saving} onClick={close}>{t("取消")}</button>
          <button type="button" className="primary-btn" disabled={saving} aria-busy={saving} onClick={() => void exportSelection()}>
            {saving ? <Loader2 size={14} className="sidebar-btn-spin" /> : <Download size={14} />}
            {t("确认导出")}</button></div>
      </div>
    </div>, document.body)}
  </>;
}
