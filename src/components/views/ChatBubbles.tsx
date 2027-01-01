import type { EditSession } from "../../features/conversation/application/editSession";
import { localizeError, t } from "../../i18n";
import React, { useEffect, useLayoutEffect, useRef, useState, useMemo } from "react";
import { ArrowDown, ArrowUp, Check, ChevronDown, ChevronUp, Clock, Copy, Pencil, X } from "lucide-react";
import { isMacosPlatform } from "../../services/desktopPlatform";
import type { QueuedMessageAction } from "../../services/composerDrafts";
import type { ImageAttachment, FileAttachment } from "../../types";
import { MarkdownRenderer } from "../MarkdownRenderer";
import { useConversationFindSource } from "../../hooks/useConversationFindSource";
import { visibleAssistantText } from "../../services/streamingMarkdown";
import { MessageTime } from "../MessageTime";
import { useSmoothStreamText } from "../../hooks/useSmoothStreamText";
import { markTextPaint, type TurnTiming } from "../../services/turnTiming";
import { parseMessageAttachmentsAndText } from "../../utils/messageAttachments";
import { findManagedAttachmentMentions } from "../../utils/attachmentPath";
import { AttachmentCard } from "../../utils/attachmentUtils";
import { LazyImagePreviewModal, type PreviewImageItem } from "../modals/lazyDialogs";
import { ImageContextMenu } from "../ui/ImageContextMenu";
import { useWorkspaceImageRunId } from "../WorkspaceImages";
import type { ContextMenuAnchor } from "../ui/context-menu";
import {
  imageAttachmentFingerprint,
  registerImageBlobUrl,
  resolveOriginalImagePath,
  unregisterImageBlobUrl,
} from "../../services/originalImagePreview";
import { notifyTranscriptContentGrowth, notifyTranscriptFinalOutput } from "../../services/transcriptScroll";
import { copyTextToClipboard } from "../../services/externalLink";
import { ambientHookSummary, HOOK_GUIDE_SEPARATOR, HOOK_MESSAGE_PREFIX } from "../../services/ambientHookMessage";
import { createUuid } from "../../lib/uuid";
import {
  MAX_COMPOSER_ATTACHMENTS,
  SubmissionViewContext,
  MAX_VISION_IMAGE_INPUT_BYTES,
  normalizeIncomingFile,
  visionImageMimeType,
} from "../ui/prompt-input/shared";
import { prepareImages } from "../ui/prompt-input/prepareSubmission";
import { beginSubmission, type BodyEdit, type SubmissionResult } from "../../features/conversation/application/submission";

type EditableImageItem =
  | {
      id: string;
      kind: "existing";
      image: ImageAttachment;
      src: string;
      originalPath?: string;
      sessionOriginalKey?: string;
      alt: string;
      name?: string;
    }
  | {
      id: string;
      kind: "pasted";
      file: File;
      mimeType: string;
      src: string;
      previewIsObjectUrl: boolean;
      alt: string;
      name: string;
    };

function revokeEditableImageUrls(items: readonly EditableImageItem[]): void {
  for (const item of items) {
    if (item.kind === "pasted" && item.previewIsObjectUrl && item.src) {
      unregisterImageBlobUrl(item.src);
      if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(item.src);
      }
    }
  }
}

export const StreamingAssistantBubble: React.FC<{
  content: string; isStreaming: boolean; revealInitial?: boolean; timing?: TurnTiming;
}> = React.memo(
  ({ content, isStreaming, revealInitial = isStreaming, timing }) => {
    const revealed = useSmoothStreamText(content, isStreaming, { revealInitial });
    const stillTyping = isStreaming || revealed.length < content.length;
    const smoothText = visibleAssistantText(revealed, stillTyping);
    const bubbleRef = useRef<HTMLDivElement>(null);
    const previousTextRef = useRef(smoothText);
    // Pin synchronously before paint (after MarkdownRenderer's child layout
    // effect updates the DOM) so line wraps never paint one frame unpinned and
    // pull the footer back up on the next frame.
    useLayoutEffect(() => {
      const textChanged = smoothText !== previousTextRef.current;
      previousTextRef.current = smoothText;
      if (!smoothText && !isStreaming) return;
      if (timing && smoothText && bubbleRef.current) markTextPaint(timing, bubbleRef.current);
      // A mounted bubble can keep revealing queued text after message_end.
      // Treat those actual changes as output, but not the initial mount of an
      // old row when the user scrolls through virtualized history.
      if (isStreaming || textChanged) notifyTranscriptFinalOutput(bubbleRef.current);
      else if (bubbleRef.current?.closest('[data-transcript-following="true"], [data-transcript-preparing="true"]')) {
        // Skip computed-style walks while mounting older rows above a reader.
        notifyTranscriptContentGrowth(bubbleRef.current);
      }
    }, [smoothText, isStreaming, timing]);
    return <div ref={bubbleRef} style={{ display: "contents" }}>
      <MarkdownRenderer content={smoothText} isStreaming={stillTyping} literalHtml />
    </div>;
  }
);
StreamingAssistantBubble.displayName = "StreamingAssistantBubble";

const USER_BUBBLE_COLLAPSE_CHARS = 12_000;
const USER_BUBBLE_COLLAPSE_LINES = 150;
const USER_BUBBLE_PREVIEW_CHARS = 6_000;
const USER_BUBBLE_PREVIEW_LINES = 80;
const USER_BUBBLE_FULL_EXPAND_LIMIT = 120_000;
const USER_BUBBLE_EXPAND_STEP_CHARS = 20_000;

function computeUserBubblePreviewEnd(text: string): number {
  if (text.length <= USER_BUBBLE_COLLAPSE_CHARS) {
    let lines = 0;
    let previewEnd = -1;
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10) {
        lines++;
        if (lines === USER_BUBBLE_PREVIEW_LINES) previewEnd = i;
        if (lines > USER_BUBBLE_COLLAPSE_LINES) {
          return previewEnd > 0 ? Math.min(previewEnd, USER_BUBBLE_PREVIEW_CHARS) : USER_BUBBLE_PREVIEW_CHARS;
        }
      }
    }
    return text.length;
  }
  const limit = Math.min(text.length, USER_BUBBLE_PREVIEW_CHARS);
  let lines = 0;
  for (let i = 0; i < limit; i++) {
    if (text.charCodeAt(i) === 10) {
      lines++;
      if (lines >= USER_BUBBLE_PREVIEW_LINES) return i;
    }
  }
  return limit;
}

// Preserve an open editor and its draft when a poll revokes permission.
// Queue controls and cancellation remain independent of the edit lock.
export const PlannerEditRestriction = React.createContext<string | undefined>(undefined);

export function EditableUserBubble({
  text,
  timestamp,
  images,
  files,
  editing,
  editSession,
  draft,
  onDraftChange,
  onEdit,
  queued,
  deliveryLabel,
  onQueueAction,
  onCancel,
  onSend,
  disabled,
}: {
  text: string;
  timestamp?: number;
  images?: ImageAttachment[];
  files?: FileAttachment[];
  editing: boolean;
  editSession?: EditSession | null;
  draft: string;
  onDraftChange: (value: string) => void;
  onEdit?: () => void;
  queued?: boolean;
  deliveryLabel?: string;
  onQueueAction?: (action: QueuedMessageAction) => Promise<void>;
  onCancel: () => void;
  onSend: (value: string, edit: BodyEdit) => SubmissionResult;
  disabled?: boolean;
}) {
  const captureView = React.useContext(SubmissionViewContext);
  const editRestriction = React.useContext(PlannerEditRestriction);
  const cardRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const copyButtonRef = useRef<HTMLButtonElement>(null);
  const restoreEditFocusRef = useRef(false);
  const wasEditingRef = useRef(editing);
  const composingRef = useRef(false);
  const compositionEndedAtRef = useRef(0);
  const [copied, setCopied] = useState(false);
  // The confirmation outlives its 1.5s timer by one fade: `.copied` is what
  // keeps this hover-only button visible, so dropping the checkmark with it
  // showed the copy icon through the fade and, on a still-revealed card,
  // reverted it a beat before the button went away. `copyHold` keeps the
  // checkmark until the button has really faded out (`onCopyFadeEnd`).
  const [copyHold, setCopyHold] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [queueError, setQueueError] = useState("");
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  const [imageMenu, setImageMenu] = useState<{ anchor: ContextMenuAnchor; index: number } | null>(null);
  const [visibleChars, setVisibleChars] = useState<number | null>(null);
  // null means the draft hasn't taken over yet; [] means all images were removed.
  const [editImages, setEditImages] = useState<EditableImageItem[] | null>(null);
  const [pasteError, setPasteError] = useState("");
  const editImagesRef = useRef<EditableImageItem[]>([]);
  const editingRef = useRef(0);
  const submittingRef = useRef(false);
  const copyTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  const session = editing ? editSession ?? undefined : undefined;
  const original = session?.message;
  const { cleanText: instruction, attachments, images: allImages } = useMemo(() => original
    ? parseMessageAttachmentsAndText(original.text, original.files, original.images)
    : parseMessageAttachmentsAndText(text, files, images), [original, text, files, images]);
  const cleanText = useMemo(() => ambientHookSummary(instruction), [instruction]);

  // A branch receipt can replace this row (and its execution). Preview only
  // in its editor: a poll or a failed resume must never roll back durable turns.
  const previewingEdit = editing && submitting;
  const showEditor = editing && !submitting;
  const preserveFocusForEdit = () => {
    if (cardRef.current?.contains(document.activeElement)) restoreEditFocusRef.current = true;
  };
  const restoreFocusAfterEdit = () => {
    const card = cardRef.current;
    if (!card?.isConnected) return;
    const editButton = editButtonRef.current;
    if (editButton?.isConnected && !editButton.disabled) {
      editButton.focus({ preventScroll: true });
      return;
    }
    const copyButton = copyButtonRef.current;
    if (copyButton?.isConnected) {
      copyButton.focus({ preventScroll: true });
      return;
    }
    card.focus({ preventScroll: true });
  };
  const readText = previewingEdit ? draft.trim() : cleanText;
  const previewEnd = useMemo(() => computeUserBubblePreviewEnd(readText), [readText]);
  const isCollapsible = previewEnd < readText.length;

  useEffect(() => {
    setVisibleChars(null);
  }, [cleanText]);

  const effectiveLimit = !isCollapsible
    ? readText.length
    : (visibleChars ?? previewEnd);
  const isTruncated = effectiveLimit < readText.length;
  useConversationFindSource(cardRef, isTruncated && !showEditor ? {
    kind: "preview", text: readText, expand: () => setVisibleChars(readText.length),
  } : null);
  const displayedText = isTruncated ? readText.slice(0, effectiveLimit) + "…" : readText;
  const editorText = draft.endsWith("\n") ? `${draft} ` : draft;

  const runId = useWorkspaceImageRunId();
  const staticPreviewImages = useMemo(() =>
    allImages.map((img, idx) => ({
      src: img.data.startsWith("data:") ? img.data : `data:${img.mimeType || "image/png"};base64,${img.data}`,
      runId,
      originalPath: resolveOriginalImagePath(img, runId),
      sessionOriginalKey: imageAttachmentFingerprint(img),
      alt: img.name || t("图片 {0}", idx + 1),
      name: img.name,
    })),
    [allImages, runId]
  );

  const previewImages = useMemo<PreviewImageItem[]>(() => {
    // Keep the thumbnails mounted through the first editor layout. Removing them
    // even before paint can clamp scrollTop when the conversation is pinned.
    if (!editing || !editImages) return staticPreviewImages;
    return editImages.map((item) => ({
      src: item.src,
      runId,
      originalPath: item.kind === "existing" ? item.originalPath : undefined,
      sessionOriginalKey: item.kind === "existing" ? item.sessionOriginalKey : undefined,
      alt: item.alt,
      name: item.name,
    }));
  }, [editing, editImages, staticPreviewImages, runId]);

  editImagesRef.current = editImages ?? [];

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimeoutRef.current) {
        clearTimeout(copyTimeoutRef.current);
      }
      revokeEditableImageUrls(editImagesRef.current);
    };
  }, []);

  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    const targetText = cleanText || text;
    if (!targetText) return;
    if (copyTimeoutRef.current) {
      clearTimeout(copyTimeoutRef.current);
    }
    const onSuccess = () => {
      if (!mountedRef.current) return;
      setCopied(true);
      setCopyHold(true);
      copyTimeoutRef.current = setTimeout(() => {
        if (mountedRef.current) setCopied(false);
      }, 1500);
    };

    void copyTextToClipboard(targetText).then((ok) => {
      if (ok) onSuccess();
    }).catch(() => {});
  };

  // Only the fade-out ends the confirmation: the reveal rules (hover, focus
  // within the card) hand the button back at full opacity without a transition,
  // so a visible button never resets its icon. Editing swaps the button out
  // entirely, so it drops the held checkmark instead of restoring it later.
  const onCopyFadeEnd = (event: React.TransitionEvent<HTMLButtonElement>) => {
    if (event.propertyName !== "opacity") return;
    if (Number(getComputedStyle(event.currentTarget).opacity) !== 0) return;
    setCopyHold(false);
  };

  useLayoutEffect(() => {
    editingRef.current++;
    setPasteError("");
    if (editing) {
      setCopied(false);
      setCopyHold(false);
      setEditImages(allImages.map((image, idx) => ({
        ...staticPreviewImages[idx], id: `existing-${idx}`, kind: "existing", image,
      })));
    } else {
      setEditImages((prev) => {
        if (prev) revokeEditableImageUrls(prev);
        return null;
      });
    }
  }, [editing, session]); // eslint-disable-line react-hooks/exhaustive-deps

  const showCopied = copied || copyHold;

  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!showEditor || !textarea) return;
    // The edit button can be visible while the first line is above the viewport.
    textarea.focus({ preventScroll: true });
    const end = textarea.value.length;
    textarea.setSelectionRange(end, end);
  }, [showEditor]);

  // The pending preview unmounts the editor and its buttons before the branch
  // settles. Keep focus on the card instead of dropping it to <body>, then
  // return it to the message actions once editing ends.
  useLayoutEffect(() => {
    const wasEditing = wasEditingRef.current;
    wasEditingRef.current = editing;
    if (editing) {
      if (showEditor) {
        restoreEditFocusRef.current = false;
        return;
      }
      if (submitting && restoreEditFocusRef.current) {
        const card = cardRef.current;
        if (card && !card.contains(document.activeElement)) card.focus({ preventScroll: true });
      }
      return;
    }
    if (!wasEditing || !restoreEditFocusRef.current) return;
    restoreEditFocusRef.current = false;
    // A click elsewhere during the pending edit already moved focus there.
    const active = document.activeElement;
    if (active && active !== document.body && active !== document.documentElement &&
        !cardRef.current?.contains(active)) return;
    restoreFocusAfterEdit();
  }, [editing, showEditor, submitting]);

  // The editor hides managed file references but the replacement keeps them.
  // Display-only badges alone cannot supply a message.
  const hasContent = !!draft.trim() || previewImages.length > 0 ||
    (editing && findManagedAttachmentMentions(original?.text ?? text).length > 0);

  const handlePaste = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    if (disabled || submittingRef.current) return;
    const pastedFiles: File[] = [];
    const items = event.clipboardData?.items;
    if (items) {
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.kind !== "file") continue;
        const file = item.getAsFile();
        if (file && (item.type.startsWith("image/") || visionImageMimeType(file))) {
          pastedFiles.push(file);
        }
      }
    }
    if (pastedFiles.length === 0) {
      const clipboardFiles = event.clipboardData?.files;
      if (clipboardFiles && clipboardFiles.length > 0) {
        for (let i = 0; i < clipboardFiles.length; i++) {
          const file = clipboardFiles[i];
          if (file && (file.type.startsWith("image/") || visionImageMimeType(file))) {
            pastedFiles.push(file);
          }
        }
      }
    }
    if (pastedFiles.length === 0) return;

    event.preventDefault();
    let remainingSlots = Math.max(0, MAX_COMPOSER_ATTACHMENTS - (attachments.length + editImagesRef.current.length));
    const accepted: Array<{ item: EditableImageItem & { kind: "pasted" }; needsDataUrlFallback: boolean }> = [];
    const errors: string[] = [];

    for (const rawFile of pastedFiles) {
      if (remainingSlots <= 0) {
        errors.push(t("单次最多添加 {0} 个附件。", MAX_COMPOSER_ATTACHMENTS));
        break;
      }
      const file = normalizeIncomingFile(rawFile);
      const mimeType = visionImageMimeType(file);
      if (!mimeType) {
        errors.push(t("暂不支持粘贴此格式图片「{0}」。", file.name));
        continue;
      }
      if (file.size > MAX_VISION_IMAGE_INPUT_BYTES) {
        errors.push(t("图片「{0}」体积过大，无法处理。", file.name));
        continue;
      }
      let src = "";
      let previewIsObjectUrl = false;
      let needsDataUrlFallback = false;
      if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
        src = registerImageBlobUrl(URL.createObjectURL(file), file);
        previewIsObjectUrl = true;
      } else {
        needsDataUrlFallback = true;
      }
      accepted.push({
        item: {
          id: `pasted-${createUuid()}`,
          kind: "pasted",
          file,
          mimeType,
          src,
          previewIsObjectUrl,
          alt: file.name || t("上传附件预览"),
          name: file.name,
        },
        needsDataUrlFallback,
      });
      remainingSlots -= 1;
    }

    if (accepted.length > 0) {
      setEditImages((prev) => prev && [...prev, ...accepted.map((entry) => entry.item)]);
      for (const entry of accepted) {
        if (!entry.needsDataUrlFallback) continue;
        const reader = new FileReader();
        reader.onload = () => {
          if (!mountedRef.current) return;
          const dataUrl = typeof reader.result === "string" ? reader.result : "";
          setEditImages((prev) => prev && prev.map((it) => (
            it.id === entry.item.id && it.kind === "pasted"
              ? { ...it, src: dataUrl, previewIsObjectUrl: false }
              : it
          )));
        };
        reader.readAsDataURL(entry.item.file);
      }
    }
    setPasteError(errors.length > 0 ? errors[0] : "");
  };

  const handleRemoveEditImage = (id: string) => {
    if (submittingRef.current) return;
    setPasteError("");
    setEditImages((prev) => {
      if (!prev) return prev;
      const target = prev.find((item) => item.id === id);
      if (target) revokeEditableImageUrls([target]);
      const next = prev.filter((item) => item.id !== id);
      setPreviewIndex((currentIdx) => {
        if (currentIdx === null) return null;
        if (next.length === 0) return null;
        return Math.min(currentIdx, next.length - 1);
      });
      return next;
    });
  };

  const submit = async () => {
    const value = draft.trim();
    const currentEditImages = editImagesRef.current;
    if (!hasContent || disabled || editRestriction || submittingRef.current) return;
    const editor = editingRef.current;
    const isCurrent = () => mountedRef.current && editingRef.current === editor;
    const submission = beginSubmission("edit", { kind: "body" as const, session, isCurrent }, isCurrent, captureView);
    preserveFocusForEdit();
    submittingRef.current = true;
    setSubmitting(true);
    setPasteError("");
    try {
      const nextImages = await prepareImages(currentEditImages, runId, isCurrent);
      if (!nextImages || !isCurrent()) return;
      // Keep the original Hook binding and guide out of the editable text.
      const next = cleanText === instruction ? value
        : HOOK_MESSAGE_PREFIX + value + instruction.slice(instruction.lastIndexOf(HOOK_GUIDE_SEPARATOR));
      await submission.dispatch(request => onSend(next, { ...request, images: nextImages }));
    } catch (error) {
      // The owner reports errors; retain the editable draft for retry.
      console.error("Failed to edit message:", error);
      if (isCurrent() && error instanceof Error && error.message) {
        setPasteError(error.message);
      }
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) setSubmitting(false);
    }
  };

  const beginEdit = () => {
    onDraftChange(cleanText);
    onEdit?.();
  };
  const cancelEdit = () => {
    preserveFocusForEdit();
    onCancel();
  };
  const queueModifier = onQueueAction && (isMacosPlatform() ? "Option" : "Alt");
  const actOnQueue = async (action: QueuedMessageAction) => {
    if (!onQueueAction || disabled || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setQueueError("");
    try {
      await onQueueAction(action);
    } catch (error) {
      if (mountedRef.current) setQueueError(localizeError(error));
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) setSubmitting(false);
    }
  };

  return (
    <div ref={cardRef} tabIndex={-1} className={`chat-user-message-card-wrapper${showEditor ? " inline-editing" : ""}`}>
      <div className="chat-bubble-body">
        <div className="chat-user-bubble-stack">
          {/* 附件卡片（完全复用与输入框一致的预览卡片） */}
          {attachments.length > 0 && (
            <div className="chat-user-attachments-stack">
              {attachments.map((att, idx) => (
                <AttachmentCard key={idx} file={att} />
              ))}
            </div>
          )}

          {/* 图片附件 */}
          {previewImages.length > 0 && (
            <div className="chat-user-images-preview">
              {previewImages.map((img, idx) => (
                <div key={idx} className="chat-user-image-item">
                  <button
                    type="button"
                    className="chat-user-image-thumb"
                    onClick={() => setPreviewIndex(idx)}
                    onContextMenu={showEditor ? undefined : (event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      setImageMenu({
                        anchor: { x: event.clientX, y: event.clientY, trigger: event.currentTarget },
                        index: idx,
                      });
                    }}
                    aria-label={t("预览图片")}
                  >
                    {img.src && <img src={img.src} alt={img.alt} className="chat-user-img" />}
                  </button>
                  {showEditor && (
                    <button
                      type="button"
                      className="chat-user-image-remove-btn"
                      onClick={(event) => {
                        event.stopPropagation();
                        const target = editImages?.[idx];
                        if (target) handleRemoveEditImage(target.id);
                      }}
                      disabled={submitting}
                      aria-label={t("移除图片")}
                    >
                      <X size={10} />
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}

          {/* 用户气泡：有文字内容或正在编辑时呈现 */}
          {(readText || showEditor) ? (
            <div className={`chat-bubble-user${showEditor ? " editing" : ""}`}>
              {/* Keep the text mounted as the editor's sizing mirror. Removing it even
                  briefly lets WebKit clamp a bottom-pinned transcript to the empty bubble. */}
              <div className={showEditor ? "chat-bubble-edit-grid" : undefined}>
                <span className={showEditor ? "chat-bubble-edit-mirror" : undefined} aria-hidden={showEditor || undefined}>
                  {showEditor ? editorText : displayedText}
                </span>
                {showEditor ? (
                  <textarea
                    ref={textareaRef}
                    className="chat-bubble-edit-textarea"
                    aria-label={t("修改消息内容")}
                    disabled={submitting}
                    value={draft}
                    onChange={(event) => onDraftChange(event.target.value)}
                    onPaste={handlePaste}
                    onCompositionStart={() => {
                      composingRef.current = true;
                    }}
                    onCompositionEnd={() => {
                      composingRef.current = false;
                      compositionEndedAtRef.current = Date.now();
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        if (event.nativeEvent.isComposing || composingRef.current || event.keyCode === 229) return;
                        event.stopPropagation();
                        if (!submittingRef.current) cancelEdit();
                      } else if (event.key === "Enter" && !event.shiftKey) {
                        if (
                          event.nativeEvent.isComposing ||
                          composingRef.current ||
                          event.keyCode === 229 ||
                          Date.now() - compositionEndedAtRef.current < 50
                        ) {
                          return;
                        }
                        event.preventDefault();
                        submit();
                      } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                        if (
                          event.nativeEvent.isComposing ||
                          composingRef.current ||
                          event.keyCode === 229 ||
                          Date.now() - compositionEndedAtRef.current < 50
                        ) {
                          return;
                        }
                        event.preventDefault();
                        submit();
                      }
                    }}
                    rows={1}
                  />
                ) : null}
              </div>
              {!editing && isCollapsible ? (
                <div className="chat-bubble-user-expand-bar">
                  {isTruncated ? (
                    <button
                      type="button"
                      className="chat-bubble-user-expand-btn"
                      onClick={() => {
                        if (cleanText.length <= USER_BUBBLE_FULL_EXPAND_LIMIT) {
                          setVisibleChars(cleanText.length);
                        } else {
                          setVisibleChars(Math.min(cleanText.length, effectiveLimit + USER_BUBBLE_EXPAND_STEP_CHARS));
                        }
                      }}
                    >
                      <ChevronDown size={13} aria-hidden="true" />
                      {cleanText.length <= USER_BUBBLE_FULL_EXPAND_LIMIT
                        ? t("展开全部（共 {0} 字符）", cleanText.length.toLocaleString())
                        : t("继续展开（已显示 {0} / {1} 字符）", effectiveLimit.toLocaleString(), cleanText.length.toLocaleString())}
                    </button>
                  ) : null}
                  {effectiveLimit > previewEnd ? (
                    <button
                      type="button"
                      className="chat-bubble-user-expand-btn"
                      onClick={() => setVisibleChars(null)}
                    >
                      <ChevronUp size={13} aria-hidden="true" />
                      {t("收起内容")}
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
      <div className="chat-bubble-tools">
        {previewingEdit ? null : showEditor ? (
          <>
            <button type="button" className="chat-bubble-action-btn" onClick={cancelEdit}
              disabled={submitting} aria-label={t("取消修改")}>
              <X size={14} />
            </button>
            <button type="button" className="chat-bubble-action-btn send" onClick={submit}
              disabled={disabled || !!editRestriction || submitting || !hasContent} title={editRestriction} aria-label={t("回退并重试")}>
              <Check size={14} />
            </button>
          </>
        ) : (
          <>
            <MessageTime timestamp={timestamp} />
            <button
              type="button"
              ref={copyButtonRef}
              className={`chat-message-copy-btn${copied ? " copied" : ""}`}
              onClick={handleCopy}
              onTransitionEnd={onCopyFadeEnd}
              aria-label={showCopied ? t("已复制") : t("复制消息")}
            >
              {showCopied ? <Check size={13} /> : <Copy size={13} />}
            </button>
            {onEdit && (
              <button
                type="button"
                ref={editButtonRef}
                className="chat-message-edit-btn"
                disabled={disabled || !!editRestriction}
                title={editRestriction}
                onClick={beginEdit}
                aria-label={t("修改消息并回退重试")}
              >
                <Pencil size={13} />
              </button>
            )}
            {onQueueAction && (["send", "withdraw"] as const).map(action => {
              const label = action === "send" ? t("打断并发送此消息") : t("撤回此消息到输入框");
              const hint = action === "send" ? t("打断工具并发送（{0} + S）", queueModifier) : t("撤回排队消息（{0} + Q）", queueModifier);
              const Icon = action === "send" ? ArrowUp : ArrowDown;
              return <button key={action} type="button" className="chat-message-queue-btn"
                aria-label={label} title={hint} disabled={disabled || submitting}
                onClick={event => { event.stopPropagation(); void actOnQueue(action); }}>
                <Icon size={14} />
              </button>;
            })}
            {deliveryLabel && <span className="chat-message-queue-status planner-steer-state" role="status" title={deliveryLabel}>
              {deliveryLabel}
            </span>}
            {queued && (
              <span className="chat-message-queue-status" role="status" title={t("等待当前步骤结束")}>
                <Clock size={12} aria-hidden="true" />
                {t("已排队")}
              </span>
            )}
          </>
        )}
      </div>
      {(editing ? pasteError : onQueueAction && queueError) && (
        <div className="chat-bubble-edit-error" role="alert">{editing ? pasteError : queueError}</div>
      )}
      {imageMenu && previewImages[imageMenu.index] && (
        <ImageContextMenu
          anchor={imageMenu.anchor}
          target={previewImages[imageMenu.index]}
          onPreview={() => setPreviewIndex(imageMenu.index)}
          onClose={() => setImageMenu(null)}
        />
      )}
      <LazyImagePreviewModal
        images={previewImages}
        index={previewIndex}
        onChangeIndex={setPreviewIndex}
        onClose={() => setPreviewIndex(null)}
      />
    </div>
  );
}
