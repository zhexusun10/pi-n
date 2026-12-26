import type { EditSession } from "../../features/conversation/application/editSession";
import React, { useState, useRef, useLayoutEffect } from "react";
import { Check, Copy, Pencil, X } from "lucide-react";
import { localizeError, t } from "../../i18n";
import { MarkdownRenderer } from "../MarkdownRenderer";
import { copyTextToClipboard } from "../../services/externalLink";
import { beginSubmission, type SubmissionResult } from "../../features/conversation/application/submission";
import { SubmissionViewContext } from "../ui/prompt-input/shared";

type TaskSubmission = ReturnType<typeof beginSubmission<{ kind: "task"; session?: EditSession; isCurrent: () => boolean }>>;

export interface NodeTaskCardProps {
  taskText: string;
  badgeText?: string;
  /** Reserve the task's space until history is ready; never hide it again on this mount. */
  historyReady?: boolean;
  editing: boolean;
  editSession?: EditSession | null;
  draft: string;
  onDraftChange: (value: string) => void;
  onEdit?: () => void;
  onCancel: () => void;
  onSave: (value: string, edit: TaskSubmission) => SubmissionResult;
  confirmSave?: (commit: () => void) => void;
  disabled?: boolean;
}

export const NodeTaskCard: React.FC<NodeTaskCardProps> = React.memo(({
  taskText,
  badgeText,
  historyReady = true,
  editing,
  editSession,
  draft,
  onDraftChange,
  onEdit,
  onCancel,
  onSave,
  confirmSave,
  disabled = false,
}) => {
  const captureView = React.useContext(SubmissionViewContext);
  const [copied, setCopied] = useState(false);
  const [saving, setSaving] = useState("");
  const [saveError, setSaveError] = useState("");
  const inFlight = useRef(false);
  const showEditor = editing && !saving;
  const [revealed, setRevealed] = useState(historyReady);
  useLayoutEffect(() => {
    if (historyReady) setRevealed(true);
  }, [historyReady]);
  const copyTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const compositionEndedAtRef = useRef(0);

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimeoutRef.current) {
        clearTimeout(copyTimeoutRef.current);
      }
    };
  }, []);

  useLayoutEffect(() => {
    if (showEditor && textareaRef.current) {
      textareaRef.current.focus();
      const end = textareaRef.current.value.length;
      textareaRef.current.setSelectionRange(end, end);
    }
  }, [showEditor]);

  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!taskText) return;
    if (copyTimeoutRef.current) clearTimeout(copyTimeoutRef.current);

    const onSuccess = () => {
      if (!mountedRef.current) return;
      setCopied(true);
      copyTimeoutRef.current = setTimeout(() => {
        if (mountedRef.current) setCopied(false);
      }, 1500);
    };

    void copyTextToClipboard(taskText).then((ok) => {
      if (ok) onSuccess();
    }).catch(() => {});
  };

  const owner = useRef(0);
  useLayoutEffect(() => {
    owner.current++;
    setSaveError("");
  }, [editing, editSession]);
  const isChanged = draft.trim() !== (editSession?.message.text ?? taskText).trim();
  const handleSave = () => {
    const value = draft.trim();
    if (!value || !isChanged || disabled) return;
    // Confirmation authorizes this edit, including its original branch and
    // pause boundary. Another window may change either while the dialog is open.
    const opened = owner.current;
    const isCurrent = () => mountedRef.current && owner.current === opened;
    const edit = beginSubmission("edit", { kind: "task" as const, session: editSession ?? undefined, isCurrent }, isCurrent, captureView);
    const commit = async () => {
      if (!isCurrent() || inFlight.current) return;
      inFlight.current = true;
      setSaving(value);
      setSaveError("");
      try {
        const accepted = await onSave(value, edit);
        if (accepted !== false && isCurrent()) onCancel();
      } catch (err) {
        if (isCurrent()) setSaveError(localizeError(err));
      } finally {
        inFlight.current = false;
        if (mountedRef.current) setSaving("");
      }
    };
    if (confirmSave) confirmSave(commit);
    else void commit();
  };

  return (
    <div className={`node-task-card${!badgeText ? " inline-tools" : ""}${showEditor ? " editing" : ""}`}
      style={revealed ? undefined : { visibility: "hidden" }}
      aria-hidden={!revealed || undefined}
      inert={!revealed}
    >
      <div className="node-task-card-header">
        {badgeText && <strong className="node-task-title">{badgeText}</strong>}

        <div className="node-task-card-tools">
          {saving ? null : showEditor ? (
            <>
              <button
                type="button"
                className="tool-copy-btn node-task-tool-btn cancel"
                onClick={onCancel}
                aria-label={t("取消修改")}
              >
                <X size={12} />
              </button>
              <button
                type="button"
                className="tool-copy-btn node-task-tool-btn save"
                onClick={handleSave}
                disabled={disabled || !isChanged || !draft.trim()}
                aria-label={t("保存修改")}
              >
                <Check size={12} />
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="tool-copy-btn node-task-tool-btn copy"
                onClick={handleCopy}
                aria-label={copied ? t("已复制") : t("复制任务指令")}
              >
                {copied ? <Check size={12} className="copy-icon-check" /> : <Copy size={12} className="copy-icon-copy" />}
              </button>
              {onEdit && (
                <button
                  type="button"
                  className="tool-copy-btn node-task-tool-btn edit"
                  onClick={onEdit}
                  disabled={disabled}
                  aria-label={t("编辑任务指令")}
                >
                  <Pencil size={12} />
                </button>
              )}
            </>
          )}
        </div>
      </div>

      <div className="node-task-card-body">
        {/* Keep the rendered objective as an inert size reference during editing. */}
        <div className="node-task-content" aria-hidden={showEditor || undefined} inert={showEditor}>
          <MarkdownRenderer content={saving || taskText || t("（未指定节点任务）")} />
        </div>
        {showEditor && (
          <textarea
            ref={textareaRef}
            className="node-task-edit-textarea"
            value={draft}
            onChange={(e) => onDraftChange(e.target.value)}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
              compositionEndedAtRef.current = Date.now();
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                if (e.nativeEvent.isComposing || composingRef.current || e.keyCode === 229) return;
                e.stopPropagation();
                onCancel();
              } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                if (
                  e.nativeEvent.isComposing ||
                  composingRef.current ||
                  e.keyCode === 229 ||
                  Date.now() - compositionEndedAtRef.current < 50
                ) {
                  return;
                }
                e.preventDefault();
                handleSave();
              }
            }}
            aria-label={t("输入节点任务指令...")}
            placeholder={t("输入节点任务指令...")}
          />
        )}
      </div>
      {showEditor && saveError && <p role="alert" className="create-node-error">{saveError}</p>}
    </div>
  );
});

NodeTaskCard.displayName = "NodeTaskCard";
