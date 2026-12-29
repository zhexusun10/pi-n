import { useContext, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from "motion/react";
import { ArrowRight, Folder, LoaderCircle, Radio, X } from "lucide-react";
import { HookConversationPicker } from "./HookConversationPicker";
import { HookTargetMenu, type HookTarget } from "./HookTargetMenu";
import { useDialogFocus } from "../../hooks/useDialogFocus";
import { LazyConfirmModal } from "../modals/lazyDialogs";
import { t } from "../../i18n";
import type { HookDestination } from "../../services/ambientHook";
import { ComposerModels } from "../../features/conversation/composerModels";
import { ambientApi } from "../../services/backend/ambient";
import { dialogVeilMotion, largeDialogMotion } from "../modals/dialogMotion";
import "./ambient-hook.css";

export function AmbientHookDialog({ repository, runId, direct, onSend, onClose }: {
  repository: string;
  runId?: string;
  direct: boolean;
  onSend: (prompt: string) => boolean | Promise<boolean>;
  onClose: () => void;
}) {
  const present = useIsPresent();
  const reduceMotion = useReducedMotion();
  const titleId = useId();
  const [description, setDescription] = useState("");
  const defaultTarget = runId ? "current" : "auto";
  const [target, setTarget] = useState<HookTarget>(defaultTarget);
  const [existing, setExisting] = useState("");
  const index = useContext(ComposerModels)?.hookIndex;
  const destination = useRef<HookDestination | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const close = () => {
    if (pending.current || !present || confirmDiscard) return;
    if (description.trim() || target !== defaultTarget) setConfirmDiscard(true);
    else onClose();
  };
  const dialogRef = useDialogFocus<HTMLElement>({ open: true, onClose: close, initialFocus: "form" });
  const targets: Record<HookTarget, string> = {
    auto: t("按描述决定"), direct: t("新建 Direct"), compile: t("新建 Compile"),
    current: direct ? t("续接当前 Direct") : t("续接当前 Compile"),
    existing: t("选择已有对话"), local: t("仅运行脚本"),
  };
  const targetText = target === "auto" ? ""
    : target === "existing" ? (existing && t("续接已有对话（ID：{0}）", existing))
    : target === "local" ? t("仅运行脚本，不唤醒 Agent。") : targets[target];
  const form = {
    description: description.trim(), target: targetText, continueCurrent: target === "current",
    separateWriter: true,
  };
  const valid = !!form.description && (target === "auto" || !!form.target);

  const submit = async () => {
    if (pending.current || confirmDiscard || !valid || !present) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      // Reuse the allocated Hook if Direct rejects the request and the user retries.
      const draft = destination.current ?? await ambientApi.ambientHookDraft(repository, runId);
      if ((draft.currentRunId ?? "") !== (runId ?? "")) throw new Error(t("会话已切换，请重试。"));
      destination.current = draft;
      const { ambientHookPrompt } = await import("../../services/ambientHook");
      if (!dialogRef.current || dialogRef.current.inert) return;
      if (await onSend(ambientHookPrompt(draft, form))) onClose();
      else setError(t("未能创建 Hook，请检查项目和模型设置。"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  return createPortal(
    <div className="modal-backdrop subtle-backdrop ambient-hook-backdrop" inert={!present}
      onClick={event => event.stopPropagation()}
      onMouseDown={event => { if (event.target === event.currentTarget) close(); }}>
      <motion.div className="modal-backdrop-tint" aria-hidden="true" {...dialogVeilMotion(reduceMotion)} />
      <motion.section ref={dialogRef} className="modal surface-modal ambient-hook-dialog"
        role="dialog" aria-modal="true" aria-labelledby={titleId} aria-busy={busy} tabIndex={-1} {...largeDialogMotion(reduceMotion)}>
        <header>
          <span className="ambient-hook-mark"><Radio size={19} /></span>
          <div>
            <h2 id={titleId}>{t("新建 Ambient Hook")}</h2>
            <p><Folder size={12} /><span dir="auto">{repository}</span></p>
          </div>
          <button type="button" className="icon-button" aria-label={t("关闭弹窗")} disabled={busy} onClick={close}><X size={18} /></button>
        </header>
        <form tabIndex={-1} onSubmit={event => { event.preventDefault(); event.stopPropagation(); void submit(); }}
          onKeyDown={event => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing && event.keyCode !== 229) {
              event.preventDefault();
              event.stopPropagation();
              void submit();
            }
          }}>
          <fieldset className="ambient-hook-fields" disabled={busy}>
            <label htmlFor={`${titleId}-description`}>{t("你希望 Pi 在什么时候做什么？")}</label>
            <textarea id={`${titleId}-description`} rows={5}
              placeholder={t("例如：有人邀请我审查 PR 时，帮我检查改动。只有发现潜在风险或缺少测试时才通知我。")}
              value={description} onChange={event => setDescription(event.target.value)} />
            <HookTargetMenu value={target} labels={targets} current={!!runId} existing={!!index} onChange={setTarget} />
            {target === "existing" && index && <HookConversationPicker index={index} repository={repository}
              runId={runId} selected={existing} onChange={setExisting} />}
          </fieldset>
          {error && <p role="alert">{error}</p>}
          <footer>
            <p aria-live="polite">{form.continueCurrent ? t("由新 Direct 编写，触发后续接当前对话")
              : t("由新 Direct 对话编写")}</p>
            <button type="submit" className="primary" disabled={busy || !valid}>
              {t("创建 Hook")}{busy ? <LoaderCircle size={14} className="spin" /> : <ArrowRight size={14} />}
            </button>
          </footer>
        </form>
      </motion.section>
      <AnimatePresence>
        {confirmDiscard && <LazyConfirmModal key="discard-hook" config={{
          title: t("放弃新建 Hook？"),
          message: t("关闭后，已填写的描述和触发设置将丢失。"),
          confirmText: t("放弃草稿"),
          danger: true,
          onConfirm: onClose,
        }} onClose={() => setConfirmDiscard(false)} />}
      </AnimatePresence>
    </div>, document.body,
  );
}
