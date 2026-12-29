import React, { useId, useLayoutEffect, useRef, useState } from "react";
import { AlertTriangle, ArrowLeft, Check } from "lucide-react";
import { localizeError, t } from "../../i18n";
import type { ManualNodePreview } from "../../services/apiContract.generated";
import type { ManualNodeRequest, Snapshot } from "../../types";
import type { ConfirmModalState } from "../modals/ConfirmModal";
import { edgeScrollbarProps } from "../ui/edgeScrollbar";

type Field = "id" | "task" | "from" | "to";

export function CreateNodeForm({ state, feedbackEnabled = !!state.config && "feedbackEnabled" in state.config && !!state.config.feedbackEnabled, busy, manual, saving = false, onCancel, onPreview, onSave, onRequestConfirmation }: {
  state: Snapshot;
  feedbackEnabled?: boolean;
  busy: boolean;
  manual: { allowed: boolean; reason?: string };
  saving?: boolean;
  onCancel: () => void;
  onPreview: (request: ManualNodeRequest, signal: AbortSignal) => Promise<ManualNodePreview | undefined>;
  onSave: (request: ManualNodeRequest) => Promise<boolean>;
  onRequestConfirmation: (config: ConfirmModalState) => void;
}) {
  const [id, setId] = useState("");
  const [task, setTask] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [feedbackSelected, setFeedback] = useState(false);
  const feedback = feedbackEnabled && feedbackSelected;
  const preview = useRef<AbortController | null>(null);
  const [checking, setChecking] = useState(false);
  const [invalidFeedback, setInvalidFeedback] = useState(false);
  const [previewError, setPreviewError] = useState("");
  // A dismissed form, an edit or a newer observation cannot inherit an older
  // confirmation dialog, even if it belongs to the same Run.
  useLayoutEffect(() => {
    setInvalidFeedback(false);
    setPreviewError("");
    setChecking(false);
    return () => { preview.current?.abort(); preview.current = null; };
  }, [state.runId, state.eventCursor, manual.allowed, id, task, from, to, feedback]);
  const prefix = useId();
  const [touched, setTouched] = useState<Partial<Record<Field, boolean>>>({});
  const cleanId = id.trim();
  const errors: Partial<Record<Field, string>> = {};
  if (!cleanId) errors.id = t("请填写节点 ID。");
  else if (state.graph.nodes.some(node => node.id.toLowerCase() === cleanId.toLowerCase())) {
    errors.id = t("节点 ID 已存在，请使用其他 ID。");
  }
  if (!task.trim()) errors.task = t("请填写节点任务。");
  if (feedback && !to) errors.to = t("反馈边需要选择目标节点。");
  else if (!feedback && from && from === to) errors.to = feedbackEnabled
    ? t("前驱和目标不能是同一个节点；如需让新节点反馈给该节点，请将 feedback 设为 true。")
    : t("前驱和目标不能是同一个节点。");
  else if (invalidFeedback) {
    errors[from ? 'to' : 'from'] = t("反馈目标必须是前驱节点或其依赖祖先。");
  }
  const invalid = (field: Field) => Boolean(touched[field] && errors[field] && !saving);
  const fieldProps = (field: Field) => ({
    name: field, onBlur: () => setTouched(prev => ({ ...prev, [field]: true })),
    'aria-invalid': invalid(field) || undefined,
    'aria-describedby': invalid(field) ? `${prefix}-${field}` : undefined,
  });
  const hint = (field: Field) => invalid(field) &&
    <p id={`${prefix}-${field}`} className="create-node-error" role="alert">{errors[field]}</p>;

  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || saving || checking || !manual.allowed) return;
    const first = Object.keys(errors)[0];
    if (first) {
      setTouched({ id: true, task: true, from: true, to: true });
      (event.currentTarget.elements.namedItem(first) as HTMLElement | null)?.focus();
      return;
    }
    const request: ManualNodeRequest = {
      node: { id: cleanId, task: task.trim() }, from: from || null, to: to || null,
      feedback, confirmedCompleted: [],
    };
    preview.current?.abort();
    preview.current = new AbortController();
    const { signal } = preview.current;
    setChecking(true);
    setPreviewError("");
    let result: ManualNodePreview | undefined;
    try {
      result = await onPreview(request, signal);
    } catch (error) {
      if (!signal.aborted) setPreviewError(localizeError(error));
      return;
    } finally {
      if (!signal.aborted) setChecking(false);
    }
    if (signal.aborted) return;
    if (!result) {
      setPreviewError(t("操作资格已过期，请刷新后重试。"));
      return;
    }
    if (result.invalidFeedback) {
      setInvalidFeedback(true);
      setTouched({ from: true, to: true });
      return;
    }
    const completed = result.completed;
    const save = () => {
      if (!signal.aborted) void onSave({ ...request, confirmedCompleted: completed });
    };
    if (completed.length) {
      onRequestConfirmation({
        title: t("确认影响已完成的节点？"),
        message: feedback
          ? t("如果新节点发送反馈，目标节点及其下游节点可能重新运行。")
          : t("连接到该节点会使其已完成的结果失效，并重新运行目标节点及其下游节点。"),
        detail: t("受影响的已完成节点：{0}", completed.map(node => node.id).join(", ")),
        confirmText: t("确认并保存"),
        danger: true,
        icon: <AlertTriangle size={18} />,
        onConfirm: save,
      });
    } else {
      save();
    }
  };

  return <div className="initial-query-view create-node-view">
    <div className="conversation-heading">
      <div className="heading-title-col"><h2>{t("新建节点")}</h2></div>
      <button type="button" className="back-to-query-btn" aria-label={t("取消新建节点")} disabled={busy} onClick={onCancel}>
        <ArrowLeft size={16} />
      </button>
    </div>
    <form {...edgeScrollbarProps} className="create-node-form" onSubmit={submit} noValidate>
      <p className="create-node-description">{t("添加节点并选择它的前驱和后继；留空表示不连接。")}</p>
      <label className="form-field"><span>{t("标识 (id)")}</span>
        <input {...fieldProps('id')} value={id} onChange={event => setId(event.target.value)} autoFocus required disabled={busy} />
      </label>
      {hint('id')}
      <label className="form-field"><span>{t("任务 (task)")}</span>
        <textarea {...fieldProps('task')} value={task} onChange={event => setTask(event.target.value)} required disabled={busy} rows={6} />
      </label>
      {hint('task')}
      <label className="form-field"><span>{t("前驱 (from)")}</span>
        <select {...fieldProps('from')} value={from} onChange={event => setFrom(event.target.value)} disabled={busy}>
          <option value="">{t("无")}</option>
          {state.graph.nodes.map(node => <option key={node.id} value={node.id}>{node.id}</option>)}
        </select>
      </label>
      {hint('from')}
      <label className="form-field"><span>{t("目标 (to)")}</span>
        <select {...fieldProps('to')} value={to} onChange={event => setTo(event.target.value)} disabled={busy}>
          <option value="">{t("无")}</option>
          {state.graph.nodes.map(node => <option key={node.id} value={node.id}>{node.id}</option>)}
        </select>
      </label>
      {hint('to')}
      {feedbackEnabled && <div className="form-field-group">
        <label className="form-field"><span>feedback</span>
          <select value={String(feedback)} onChange={event => setFeedback(event.target.value === "true")} disabled={busy}>
            <option value="false">false</option><option value="true">true</option>
          </select>
        </label>
        <p className="create-node-hint">{t("from → 新节点为普通依赖；feedback 决定新节点 → to 是否为反馈边。反馈目标必须是新节点的依赖祖先。")}</p>
      </div>}
      {from && to && !feedback && state.graph.edges.some(edge => !edge.feedback && edge.from === from && edge.to === to) &&
        <p className="create-node-hint">{t("保存后，新节点将插入这两个节点之间，替换原有的直接依赖边。")}</p>}
      {previewError && <p className="create-node-error" role="alert">{previewError}</p>}
      <div className="create-node-actions">
        <button type="button" className="create-node-cancel-btn" disabled={busy} onClick={onCancel}>{t("取消")}</button>
        <button type="submit" className="primary save-config-btn" disabled={busy || checking || !manual.allowed} title={manual.reason}><Check size={14} />{t("保存")}</button>
      </div>
    </form>
  </div>;
}
