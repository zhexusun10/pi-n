import { t } from "../../i18n";
import React, { useState, useRef, useLayoutEffect, useEffect, useId, useCallback, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { motion, AnimatePresence, useIsPresent, useReducedMotion } from "motion/react";
import {
  ArrowUp,
  Paperclip,
  RefreshCw,
  LoaderCircle,
  Square,
  Maximize2,
  Minimize2,
  Play,
} from "lucide-react";
import { isMacosPlatform, isWindowsPlatform, isWindowsTauriDesktop } from "../../services/desktopPlatform";
import { attachmentApi } from "../../services/backend/attachments";
import { liveQueue } from "../../features/conversation/domain/composerTarget";
import { ComposerDrafts } from "../../services/composerDrafts";
import { useStreamingBehavior } from "../../services/displayPreferences";
import { useComposerCommands } from "../../hooks/useComposerCommands";
import { WorkbenchSessionContext } from "../../hooks/useWorkbenchSession";
import { useSessionOpenings } from "../../hooks/useSessionOpenings";
import type { CommandOpening, WorkbenchSessionRef } from "../../services/apiContract.generated";
import { ComposerModels, parseSlashCommand } from "../../services/composerCommands";
import { ExtensionCommandUI } from "./ExtensionCommandUI";
import { ComposerNotice } from "./ComposerNotice";
import { SessionDisplay, SessionPanel, SessionStatus } from "./SessionDisplay";
import { ComposerModelSelector } from "./ComposerModelSelector";
import { ComposerTools } from "./prompt-input/ComposerTools";
import { LazyImagePreviewModal, LazyScopedModelsModal } from "../modals/lazyDialogs";
import { ImageContextMenu } from "./ImageContextMenu";
import type { ContextMenuAnchor } from "./context-menu";
import { prepareSubmission } from "./prompt-input/prepareSubmission";
import { beginSubmission, commandSubmission } from "../../features/conversation/application/submission";
import type { ImageAttachment } from "../../types";
import {
  ModeSelectorSlot,
  MODE_OPTIONS,
  PROMPT_BOX_RESIZE_DURATION,
  PromptModeOption,
  SEND_GRACE_FALLBACK_MS,
  SEND_GRACE_MS,
  SubmissionErrorContext,
  SubmissionViewContext,
  WorkspaceBannerContext,
  type PromptBoxProps,
} from "./prompt-input/shared";
import { usePromptLayoutMotion } from "./prompt-input/usePromptLayoutMotion";
import { usePromptSuggestions } from "./prompt-input/usePromptSuggestions";
import { usePiEditor } from "./prompt-input/usePiEditor";
import { usePromptAttachments } from "./prompt-input/usePromptAttachments";
import { PromptAttachmentsPreview } from "./prompt-input/PromptAttachmentsPreview";

export { PROMPT_BOX_RESIZE_DURATION };

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function composerShortcutKey(event: KeyboardEvent) {
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) return;
  // Both WebKit and WebView2 can report an IME key (229) after commit.
  // On Windows only accept it for an unambiguous physical interrupt chord.
  if (event.keyCode === 229 && !isMacosPlatform() && !(isWindowsPlatform() && event.code === "KeyS")) return;
  if (event.code && event.code !== "Unidentified") return event.code;
  if (event.key === "œ" || event.key === "Œ") return "KeyQ";
  if (event.key === "ß") return "KeyS";
  return `Key${event.key.toUpperCase()}`;
}

export const PromptBox = React.forwardRef<HTMLTextAreaElement, PromptBoxProps>(
  (
    {
      value,
      onChange,
      onSubmit,
      placeholder: customPlaceholder,
      disabled = false,
      isBusy: busyProp = false,
      compact = false,
      isWorking = false,
      onInterrupt,
      onWithdraw,
      onSendQueued,
      destination,
      draftStore,
      draftKey,
      onContinue,
      planMode,
      onPlanModeChange,
      onCancel,
      layoutId,
      defaultValue = "",
      expandDelay = 0,
      onExpandedChange,
      className = "",
      repository,
      runId,
      node,
      nodeSessionId,
      conversationModel,
      isMerger = false,
      ...restProps
    },
    forwardedRef
  ) => {
    const captureView = React.useContext(SubmissionViewContext);
    const reportSubmissionError = React.useContext(SubmissionErrorContext);
    const compileError = React.useContext(ComposerModels)?.compileError;
    const home = React.useContext(WorkbenchSessionContext);
    const bannerHost = React.useContext(WorkspaceBannerContext);
    const localDrafts = useRef<ComposerDrafts>(null);
    localDrafts.current ??= new ComposerDrafts();
    const hasExternalDraftStoreRef = useRef(Boolean(draftStore));
    hasExternalDraftStoreRef.current = Boolean(draftStore);
    const drafts = draftStore ?? localDrafts.current;
    const key = draftKey ?? JSON.stringify([repository, runId, node]);
    const recall = useSyncExternalStore(drafts.subscribe, () => drafts.recall(key), () => drafts.recall(key));
    const slot = useSyncExternalStore(drafts.subscribe, () => drafts.attachmentSlot(key), () => drafts.attachmentSlot(key));
    const draftAttachments = slot.items;
    const restoredImages = recall.images;
    const setRestoredImages = (update: ImageAttachment[] | ((images: ImageAttachment[]) => ImageAttachment[])) => {
      drafts.setImages(key, typeof update === "function" ? update(drafts.recall(key).images) : update);
    };
    const isBusy = busyProp || recall.pending;
    const reduceMotion = useReducedMotion();
    const streamingBehavior = useStreamingBehavior();
    const liveOwner = liveQueue(destination);
    const liveMode = isWorking ? streamingBehavior : undefined;
    const placeholder = customPlaceholder ?? (!liveMode ? t("Type...")
      : liveMode === "followUp" ? t("Queue...") : t("Steer..."));
    const isPresent = useIsPresent();
    const containerRef = useRef<HTMLDivElement | null>(null);
    const flowRef = useRef<HTMLDivElement | null>(null);
    const textareaRowRef = useRef<HTMLDivElement | null>(null);
    const modeSelectorRef = useRef<HTMLDivElement | null>(null);
    const sendButtonRef = useRef<HTMLButtonElement | null>(null);
    const resizeFromRef = useRef<number | null>(null);
    const resizeAnimationRef = useRef<Animation | null>(null);
    const handoffAnimationRef = useRef<Animation | null>(null);
    const sendButtonAnimationRef = useRef<Animation | null>(null);
    const hasMeasuredHeightRef = useRef(false);
    const selectorMode = onPlanModeChange ? planMode : undefined;
    const reduceMotionRef = useRef(reduceMotion);
    reduceMotionRef.current = reduceMotion;
    const resizeTextareaRef = useRef<() => void>(() => {});
    const internalTextareaRef = useRef<HTMLTextAreaElement | null>(null);
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const followInputEndRef = useRef(false);
    const revealInputEnd = useCallback(() => {
      const textarea = internalTextareaRef.current;
      if (followInputEndRef.current && textarea && document.activeElement === textarea &&
          textarea.selectionStart === textarea.value.length && textarea.selectionEnd === textarea.value.length) {
        textarea.scrollTop = textarea.scrollHeight;
      }
    }, []);

    const [internalValue, setInternalValue] = useState(() => String(defaultValue));
    const [isExpanded, setIsExpanded] = useState(false);
    const isExpandedRef = useRef(isExpanded);
    isExpandedRef.current = isExpanded;
    const [canExpand, setCanExpand] = useState(false);
    const changeExpanded = (expanded: boolean) => {
      if (expanded === isExpandedRef.current) return;
      isExpandedRef.current = expanded;
      resizeFromRef.current = containerRef.current?.getBoundingClientRect().height ?? null;
      setIsExpanded(expanded);
      onExpandedChange?.(expanded);
    };
    const textareaId = useId();
    const [previewIndex, setPreviewIndex] = useState<number | null>(null);
    const [imageMenu, setImageMenu] = useState<{ anchor: ContextMenuAnchor; index: number } | null>(null);
    const hasAttachment = draftAttachments.length > 0 || restoredImages.length > 0;
    const [isWithdrawing, setIsWithdrawing] = useState(false);
    const withdrawFocusKey = useRef<string | null>(null);
    const submitFocusKey = useRef<string | null>(null);
    const attachmentGenerationRef = useRef(0);
    const [isPreparing, setIsPreparing] = useState(false);
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [isTogglingFast, setIsTogglingFast] = useState(false);
    const [isVerifyingModel, setIsVerifyingModel] = useState(false);
    const [isContinuing, setIsContinuing] = useState(false);
    const [isAwaitingAcceptance, setIsAwaitingAcceptance] = useState(false);
    const [sendGrace, setSendGrace] = useState<"send" | "continue" | null>(null);
    const sendGraceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const sendPointerInsideRef = useRef(false);
    const submittingRef = useRef(false);
    const endSendGrace = () => {
      if (sendGraceTimerRef.current !== null) {
        clearTimeout(sendGraceTimerRef.current);
        sendGraceTimerRef.current = null;
      }
      setSendGrace(null);
    };
    const scheduleSendGrace = (action: "send" | "continue", delay = SEND_GRACE_MS) => {
      if (sendGraceTimerRef.current !== null) clearTimeout(sendGraceTimerRef.current);
      setSendGrace(action);
      sendGraceTimerRef.current = setTimeout(() => {
        sendGraceTimerRef.current = null;
        setSendGrace(null);
      }, delay);
    };
    const pillLayoutId = useId();
    const animateSendArrowRef = useRef(false);
    const submittedWithTextRef = useRef(false);
    const composingRef = useRef(false);
    const [composing, setComposing] = useState(false);
    const compositionEndedAtRef = useRef(0);
    const mountedRef = useRef(true);
    const [attachmentError, setAttachmentError] = useState("");
    const [commandError, setCommandError] = useState("");
    const [dismissedTrigger, setDismissedTrigger] = useState<{ mode: "@" | "/" | "plugin"; start: number; query?: string } | null>(null);
    useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
        if (!hasExternalDraftStoreRef.current) {
          localDrafts.current?.clearAllAttachments();
        }
      };
    }, []);

    // Invalidate preparation at view hand-off, before a pending read can
    // resume. A new attempt in the same composer does not change this scope.
    useLayoutEffect(() => {
      submittingRef.current = false;
      setPreviewIndex(null);
      setIsWithdrawing(false);
      setAttachmentError("");
      setCommandError("");
      setDismissedTrigger(null);
      setIsPreparing(false);
      setIsSubmitting(false);
      setIsTogglingFast(false);
      setIsContinuing(false);
      setIsAwaitingAcceptance(false);
      endSendGrace();
      return () => {
        attachmentGenerationRef.current += 1;
        if (sendGraceTimerRef.current !== null) {
          clearTimeout(sendGraceTimerRef.current);
          sendGraceTimerRef.current = null;
        }
      };
    }, [repository, runId, node, key, drafts, planMode, busyProp, home?.scope.owner]);

    // A recall may finish after its original composer unmounts. The Run-owned
    // draft (including images) updates whichever instance now owns this view.
    useLayoutEffect(() => {
      if (!recall.revision) return;
      const text = drafts.get(key) ?? "";
      setInternalValue(text);
      onChange?.({ target: { value: text } } as React.ChangeEvent<HTMLTextAreaElement>);
      setCursorPos(text.length);
      const textarea = internalTextareaRef.current;
      if (textarea && document.activeElement === textarea) textarea.setSelectionRange(text.length, text.length);
    }, [drafts, key, recall.revision]);

    const [cursorPos, setCursorPos] = useState<number>(0);

    // A remounted textarea can start at offset zero even with a restored
    // draft. Position it before autofocus, never on subsequent edits.
    useLayoutEffect(() => {
      const textarea = internalTextareaRef.current;
      if (textarea?.value && textarea.selectionEnd === 0) {
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);
      }
    }, []);

    // 同步外部 value 变化（如编辑消息回填或清除）
    useEffect(() => {
      if (value === undefined) return;
      setInternalValue(value);
      // A user's own edit already has focus. Refocusing on every controlled
      // value update can disturb the browser's caret scroll after a paste.
      if (!value || document.activeElement === internalTextareaRef.current) return;
      const timer = setTimeout(() => internalTextareaRef.current?.focus({ preventScroll: true }), 40);
      return () => clearTimeout(timer);
    }, [value]);

    // Clear the visible input as soon as submission begins, without discarding
    // its rollback draft (or notifying the draft owner of acceptance) early.
    // Rejection reveals the exact draft again; identity changes invalidate it.
    const draftText = value !== undefined && onChange ? value : internalValue;
    const currentText = isAwaitingAcceptance ? "" : draftText;
    const hasText = currentText.trim().length > 0;
    const hasDraft = hasText || hasAttachment;
    const actionPending = isSubmitting || isPreparing || recall.pending;
    const [tuiFocused, setTuiFocused] = useState(false);
    const inputLocked = disabled || busyProp || actionPending || tuiFocused;
    const piEditor = usePiEditor(currentText, cursorPos, inputLocked || isTogglingFast || composing,
      internalTextareaRef, setCommandError);
    const setCommandText = (text: string, caret = text.length) => {
      piEditor.setSelectionEnd(null);
      setInternalValue(text);
      onChange?.({ target: { value: text } } as React.ChangeEvent<HTMLTextAreaElement>);
      setCursorPos(caret);
      setDismissedTrigger(null);
      requestAnimationFrame(() => {
        const el = internalTextareaRef.current;
        if (!el || el.value !== text) return;
        el.focus();
        el.setSelectionRange(caret, caret);
      });
    };
    const sessionScope = JSON.stringify([key, planMode]);
    const textRef = useRef(currentText);
    textRef.current = currentText;
    // Only typed slashes open suggestions. The catalog decides whether a
    // complete task can also be invoked after paste, undo or remounting.
    const [typedSlashKey, setTypedSlashKey] = useState<string | null>(null);
    const typedSlash = typedSlashKey === (draftKey ?? "");
    const commandText = typedSlash ? currentText : "";
    useLayoutEffect(() => {
      if (!draftText.startsWith("/")) setTypedSlashKey(null);
    }, [draftText]);
    const commands = useComposerCommands({ text: commandText, repository, runId, node, nodeSessionId, isMerger, planMode, liveOwner,
      conversationModel, draftKey: key, setText: setCommandText });
    const canReceive = !isSubmitting && !isBusy && !disabled && !isTogglingFast && liveOwner === undefined && !!onSubmit;
    const receiveOpening = async (opening: CommandOpening, ref?: WorkbenchSessionRef) => {
      if (!canReceive || !onSubmit || submittingRef.current || !mountedRef.current) return false;
      const generation = attachmentGenerationRef.current;
      const current = () => mountedRef.current && generation === attachmentGenerationRef.current;
      submittingRef.current = true;
      setIsSubmitting(true);
      try {
        return await beginSubmission("send", {}, current, captureView).dispatch(request =>
          onSubmit(opening.goal, commandSubmission(request, opening, runId, ref)));
      } catch (error) {
        if (current()) reportSubmissionError(errorMessage(error));
        return false;
      } finally {
        if (current()) { submittingRef.current = false; setIsSubmitting(false); }
      }
    };
    const sessionRepository = home?.scope.repository ?? commands.commandRepository;
    const sessionMode = home?.scope.mode ?? commands.commandMode;
    useSessionOpenings(home, commands.idleOwner, sessionRepository, sessionMode,
      canReceive, commands.openingReadKey, receiveOpening, message => commands.showNotice(message, undefined, "warning"));

    const {
      triggerMode,
      triggerQuery,
      triggerStart,
      isDismissed,
      showSuggestions,
      dismissSuggestions,
      suggestions,
      activeIndex,
      setActiveIndex,
      activeItemRef,
      suggestionsListRef,
      keyboardNavRef,
      applySuggestion,
      forceCompletion,
    } = usePromptSuggestions({
      piEditor, typedSlash, composing,
      repository,
      draftText,
      currentText,
      cursorPos,
      disabled,
      isBusy,
      commandError,
      commands,
      dismissedTrigger,
      setDismissedTrigger,
      setInternalValue,
      setCursorPos,
      onChange,
      internalTextareaRef,
      animateSendArrowRef,
    });

    const { modeExit, finishModeExit } = usePromptLayoutMotion({
      compact,
      isExpanded,
      isAwaitingAcceptance,
      currentText,
      reduceMotion,
      expandDelay,
      layoutId,
      selectorMode,
      reduceMotionRef,
      containerRef,
      flowRef,
      textareaRowRef,
      modeSelectorRef,
      sendButtonRef,
      internalTextareaRef,
      resizeFromRef,
      resizeAnimationRef,
      handoffAnimationRef,
      sendButtonAnimationRef,
      hasMeasuredHeightRef,
      resizeTextareaRef,
      followInputEndRef,
      revealInputEnd,
      setCanExpand,
    });

    const handleTextChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      const nextVal = e.target.value;
      setCommandError("");
      commands.clearNotice();
      const nextPos = e.target.selectionStart ?? nextVal.length;
      piEditor.setSelectionEnd(null);
      const input = e.nativeEvent as InputEvent;
      if (!nextVal.startsWith("/")) setTypedSlashKey(null);
      else if (input.inputType === "insertText" && input.data?.startsWith("/") && nextPos === input.data.length) {
        setTypedSlashKey(draftKey ?? "");
      } else if (!currentText.startsWith("/") || input.inputType === "insertFromDrop" || input.inputType === "historyUndo" || input.inputType === "historyRedo") {
        setTypedSlashKey(null);
      }
      followInputEndRef.current = nextPos === nextVal.length && e.target.selectionEnd === nextVal.length;
      animateSendArrowRef.current = true;
      setInternalValue(nextVal);
      setCursorPos(nextPos);
      if (onChange) {
        onChange(e);
      }
    };

    const {
      visionDraftAttachments,
      fileDraftAttachments,
      composerPreviewImages,
      previewIndexByAttachmentId,
      restoredImageStartIndex,
      isDraggingOver,
      handleFileChange,
      handlePaste,
      handleDragEnter,
      handleDragOver,
      handleDragLeave,
      handleDrop,
      handleRemoveAttachment,
    } = usePromptAttachments({
      repository,
      containerRef,
      attachmentGenerationRef,
      setIsPreparing: preparing => {
        if (preparing && document.activeElement === internalTextareaRef.current) submitFocusKey.current = key;
        setIsPreparing(preparing);
      },
      appendMentions: mentions => {
        const text = internalTextareaRef.current?.value ?? currentText;
        setCommandText(text + (text && !/\s$/.test(text) ? " " : "") + mentions.join(" ") + " ");
      },
      runId,
      drafts,
      draftKey: key,
      draftAttachments,
      restoredImages,
      disabled,
      isBusy,
      isPreparing,
      isSubmitting,
      submittingRef,
      mountedRef,
      fileInputRef,
      setPreviewIndex,
      setAttachmentError,
      onPasteProp: event => {
        restProps.onPaste?.(event);
        if (!event.defaultPrevented && event.currentTarget.selectionStart === 0) setTypedSlashKey(null);
      },
    });

    // Share the send lock so the next message can't overtake a draft speed change.
    // The toggle never submits (or clears) the user's text and attachments.
    const handleToggleFast = async (enabled: boolean) => {
      if (disabled || isBusy || isPreparing || isVerifyingModel || submittingRef.current) return;
      const generation = attachmentGenerationRef.current;
      const isCurrent = () => mountedRef.current && generation === attachmentGenerationRef.current;
      submittingRef.current = true;
      setIsTogglingFast(true);
      setCommandError("");
      commands.clearNotice();
      try {
        await commands.execute(enabled ? "on" : "off", { fromFastToggle: true });
      } catch (error) {
        if (isCurrent()) setCommandError(errorMessage(error));
      } finally {
        if (isCurrent()) {
          submittingRef.current = false;
          setIsTogglingFast(false);
        }
      }
    };

    const handleSubmitAction = async (fromPointer = false, interrupt = false) => {
      const trimmed = currentText.trim();
      if (disabled || tuiFocused || isBusy || isPreparing || isVerifyingModel || submittingRef.current) return;
      // A refused plugin call is still suspended. Enter must not rerun its
      // slash handler or send an unrelated draft into the same slot.
      if (home?.refused || home?.problem) return;
      submittedWithTextRef.current = !!trimmed;
      if (!trimmed && !hasAttachment) {
        if (interrupt) {
          if (!onSendQueued) return;
          const generation = attachmentGenerationRef.current;
          if (document.activeElement === internalTextareaRef.current) submitFocusKey.current = key;
          setCommandError("");
          try {
            // The queue action owns the pending lock; do not create a second prompt.
            await onSendQueued();
          } catch (error) {
            if (mountedRef.current && generation === attachmentGenerationRef.current) {
              reportSubmissionError(errorMessage(error));
            }
          }
          return;
        }
        if (isWorking || !onContinue) return;
        // Hold the same synchronous lock as a send: repeated Enter/clicks
        // must not queue a second continuation while acceptance is pending.
        const generation = attachmentGenerationRef.current;
        const isCurrent = () => mountedRef.current && generation === attachmentGenerationRef.current;
        submittingRef.current = true;
        setIsSubmitting(true);
        setIsContinuing(true);
        endSendGrace();
        let accepted = false;
        try {
          accepted = (await onContinue()) !== false;
        } catch (error) {
          if (isCurrent()) reportSubmissionError(errorMessage(error));
        } finally {
          if (isCurrent()) {
            submittingRef.current = false;
            setIsSubmitting(false);
            setIsContinuing(false);
            // A resumed process may make this same button Stop. Protect it
            // under the pointer exactly as for a normal pointer send.
            if (accepted && fromPointer && sendPointerInsideRef.current) scheduleSendGrace("continue");
            else endSendGrace();
          }
        }
        return;
      }
      submittingRef.current = true;
      setIsSubmitting(true);
      // Only pointer sends can leave a click over the future Stop control.
      // Keyboard sends must expose Stop as soon as the submission settles.
      if (fromPointer) scheduleSendGrace("send", SEND_GRACE_FALLBACK_MS);
      else endSendGrace();
      setAttachmentError("");
      setCommandError("");

      const generation = attachmentGenerationRef.current;
      const isCurrent = () => mountedRef.current && generation === attachmentGenerationRef.current;
      const submittedAttachments = [...draftAttachments];
      const submitDrafts = drafts;
      const submitKey = key;
      // Capture the rendered attempt and draft before any command, upload or
      // image conversion can yield to another turn in the very same Run.
      const submission = beginSubmission("send", {
        interrupt: interrupt && !!liveOwner,
        mode: liveOwner ? (interrupt ? "steer" as const : streamingBehavior) : undefined,
      }, isCurrent, captureView);
      const clearSubmitted = submitDrafts.captureSubmission(submitKey);
      const parsed = parseSlashCommand(currentText);
      const slash = typedSlash || (parsed?.args && commands.taskCandidate(parsed.name)) ? parsed : null;
      let literal = !slash;
      if (slash && !slash.name.startsWith("skill:")) {
        commands.clearNotice();
        let promptCommand = false;
        try {
          const isDraftCurrent = () => isCurrent() && textRef.current === currentText;
          const result = await commands.execute(trimmed, { hasAttachment, busy: isWorking, isDraftCurrent, pasted: !typedSlash,
            async startTurn(opening, ref) {
              if (!isDraftCurrent() || !onSubmit || destination === null ||
                  ((runId || node) && destination?.kind !== "intervene" && destination?.kind !== "revision")) return false;
              setIsAwaitingAcceptance(true);
              try {
                return await submission.dispatch(request => {
                  const options = commandSubmission(request, opening, runId, ref);
                  // Pi already ran this slash handler. Retire only its still-current
                  // invocation; a refusal retries the held call, never its arguments.
                  if (ref) setCommandText("");
                  return onSubmit(opening.goal, options);
                });
              } finally {
                if (isCurrent()) setIsAwaitingAcceptance(false);
              }
            },
          });
          literal = result === "literal";
          promptCommand = result === "prompt" || literal;
          if (result === "handled" || result === "submitted") {
            if (isDraftCurrent()) setCommandText("");
            else if (result === "submitted" && !isCurrent() && runId) clearSubmitted();
          }
        } catch (error) {
          if (isCurrent()) setCommandError(errorMessage(error));
        } finally {
          if (!promptCommand && isCurrent()) { submittingRef.current = false; setIsSubmitting(false); endSendGrace(); }
        }
        if (!promptCommand || !isCurrent()) return;
      }
      // Reject before uploading attachments, while keeping local commands available.
      const blocked = planMode === "graph" && compileError;
      if (blocked || destination === null) {
        reportSubmissionError(blocked || (node ? t("执行记录与请求不匹配") : t("Planner 正在启动，请稍候再追加消息。")));
        submittingRef.current = false;
        setIsSubmitting(false);
        endSendGrace();
        return;
      }
      let combinedPrompt = trimmed;
      let structuredImages = restoredImages;
      let externalFiles: File[] = [];
      let fileMentions: string[] = [];

      if (liveOwner !== null && submittedAttachments.length > 0) {
        setIsPreparing(true);
        try {
          const prepared = await prepareSubmission({ attachments: submittedAttachments, restoredImages,
            repository, runId, node, drafts: submitDrafts, key: submitKey, isCurrent,
            upload: attachmentApi.writeWorkspaceFile });
          if (!prepared || !isCurrent()) return;
          ({ structuredImages, externalFiles, fileMentions } = prepared);
        } catch (err) {
          if (isCurrent()) {
            submittingRef.current = false;
            reportSubmissionError(`${t("无法读取附件，请重新选择文件后重试。")} ${errorMessage(err)}`);
            setIsSubmitting(false);
            endSendGrace();
          }
          return;
        } finally {
          if (isCurrent()) setIsPreparing(false);
        }
      }

      if (fileMentions.length > 0) {
        const prefix = fileMentions.join(" ");
        combinedPrompt = trimmed ? `${prefix} ${trimmed}` : prefix;
      }
      const displayText = combinedPrompt;
      const combinedImages = structuredImages.length ? structuredImages : undefined;

      const wasExpandedBeforeSubmit = isExpandedRef.current;
      try {
        if (!isCurrent()) return;
        if (onSubmit) {
          setIsAwaitingAcceptance(true);
          if (wasExpandedBeforeSubmit) changeExpanded(false);
          const accepted = await submission.dispatch(request => onSubmit(combinedPrompt, {
            ...request,
            files: externalFiles,
            images: combinedImages,
            rawText: trimmed,
            literalSlash: literal && combinedPrompt.startsWith("/") ? true : undefined,
            displayText,
          }));
          if (accepted === false) {
            if (wasExpandedBeforeSubmit && isCurrent()) changeExpanded(true);
            return;
          }
        }
        submitDrafts.acceptAttachments(submitKey, slot);
        // Run drafts outlive this composer. Only acceptance can retire
        // the submitted copy; a recall or newer edit owns the next one.
        if (runId && onSubmit && !clearSubmitted()) return;
        if (!isCurrent()) return;

        animateSendArrowRef.current = false;
        setTypedSlashKey(null);
        setInternalValue("");
        changeExpanded(false);
        onChange?.({ target: { value: "" } } as React.ChangeEvent<HTMLTextAreaElement>);
        setCursorPos(0);
        setDismissedTrigger(null);
        setRestoredImages([]);
      } catch (error) {
        if (isCurrent()) {
          if (wasExpandedBeforeSubmit) changeExpanded(true);
          reportSubmissionError(errorMessage(error));
        }
      } finally {
        if (isCurrent()) {
          if (!fromPointer) submitFocusKey.current = key;
          submittingRef.current = false;
          setIsSubmitting(false);
          setIsAwaitingAcceptance(false);
          // Do not restart the grace if the pointer left while the request was
          // in flight; the future Stop control is no longer under the cursor.
          if (fromPointer && sendPointerInsideRef.current) scheduleSendGrace("send");
          else endSendGrace();
        }
      }
    };

    // Focus only after React commits the enabled textarea. A single animation
    // frame can run before that commit under load, losing keyboard focus.
    useLayoutEffect(() => {
      if (tuiFocused) submitFocusKey.current = key;
      if (inputLocked) return;
      if (withdrawFocusKey.current === key) {
        withdrawFocusKey.current = null;
        submitFocusKey.current = null;
        internalTextareaRef.current?.focus({ preventScroll: true });
        return;
      }
      if (submitFocusKey.current === key) {
        submitFocusKey.current = null;
        const active = document.activeElement;
        if (!active || active === document.body || active === document.documentElement) {
          internalTextareaRef.current?.focus({ preventScroll: true });
        }
      }
    }, [key, inputLocked, isWithdrawing, tuiFocused]);

    const handleWithdraw = async () => {
      if (!onWithdraw || disabled || isBusy || isPreparing || submittingRef.current) return;
      const generation = attachmentGenerationRef.current;
      const isCurrent = () => mountedRef.current && generation === attachmentGenerationRef.current;
      submittingRef.current = true;
      setIsSubmitting(true);
      setIsWithdrawing(true);
      setCommandError("");
      try {
        drafts.set(key, currentText);
        await onWithdraw();
      } catch (error) {
        if (isCurrent()) setCommandError(errorMessage(error));
      } finally {
        if (isCurrent()) {
          withdrawFocusKey.current = key;
          submittingRef.current = false;
          setIsSubmitting(false);
          setIsWithdrawing(false);
        }
      }
    };

    // On macOS and Windows, send after focus moves to the transcript or body
    // only for a live draft or a queued message in this conversation.
    const canInterruptFromWindow = (hasDraft ? !!liveOwner && !!onSubmit : !!onSendQueued) &&
      (isMacosPlatform() || isWindowsPlatform());
    const altDownTarget = useRef<EventTarget | null>(null);
    useEffect(() => {
      if (!isPresent || (!onWithdraw && !canInterruptFromWindow)) {
        altDownTarget.current = null;
        return;
      }
      const windowsDesktop = isWindowsTauriDesktop();
      const handleWindowShortcut = (event: KeyboardEvent, releaseFallback = false) => {
        if (event.defaultPrevented || event.repeat || composingRef.current) return;
        const key = composerShortcutKey(event);
        const withdraw = key === "KeyQ" && !!onWithdraw;
        const interrupt = key === "KeyS" && canInterruptFromWindow;
        if (!withdraw && !interrupt) return;
        const textarea = internalTextareaRef.current;
        // Normal textarea keydowns belong to handleKeyDown below.
        if (!(releaseFallback && event.target === textarea) && event.target instanceof Element && event.target.closest(
          'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="menu"]',
        )) return;
        if (!textarea || !textarea.isConnected || textarea.closest("[inert]")) return;
        if (interrupt && textarea.disabled) return;
        if (document.querySelector('dialog[open], [role="dialog"], [role="alertdialog"]')) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (withdraw) void handleWithdraw();
        else void handleSubmitAction(false, true);
      };
      const disarm = () => { altDownTarget.current = null; };
      const handleWindowKeyDown = (event: KeyboardEvent) => {
        // Some WebView2 accelerators swallow S-down but deliver S-up. Arm only
        // on a fresh Alt press; *any* subsequent keydown (including the desktop
        // shell's forwarded S) disarms, so a release never repeats a submission.
        altDownTarget.current = windowsDesktop && canInterruptFromWindow && event.key === "Alt" &&
          !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.repeat && !event.defaultPrevented &&
          !event.isComposing && !composingRef.current ? event.target : null;
        handleWindowShortcut(event);
      };
      const handleWindowKeyUp = (event: KeyboardEvent) => {
        const armed = altDownTarget.current !== null && altDownTarget.current === event.target;
        disarm();
        if (armed && composerShortcutKey(event) === "KeyS") handleWindowShortcut(event, true);
      };
      window.addEventListener("keydown", handleWindowKeyDown, true);
      if (windowsDesktop) {
        window.addEventListener("keyup", handleWindowKeyUp, true);
        window.addEventListener("blur", disarm, true);
        window.addEventListener("compositionstart", disarm, true);
      }
      return () => {
        window.removeEventListener("keydown", handleWindowKeyDown, true);
        window.removeEventListener("keyup", handleWindowKeyUp, true);
        window.removeEventListener("blur", disarm, true);
        window.removeEventListener("compositionstart", disarm, true);
      };
    }, [canInterruptFromWindow, handleSubmitAction, handleWithdraw, isPresent, onWithdraw]);

    const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"].includes(e.key)) {
        followInputEndRef.current = false;
      }
      restProps.onKeyDown?.(e);
      if (e.defaultPrevented || composingRef.current) return;
      if (!(e.key === "Enter" && Date.now() - compositionEndedAtRef.current < 50) && piEditor.handle(e)) return;
      const shortcut = composerShortcutKey(e.nativeEvent);
      if ((shortcut === "KeyQ" && onWithdraw) || shortcut === "KeyS") {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) {
          if (shortcut === "KeyQ") void handleWithdraw();
          else void handleSubmitAction(false, true);
        }
        return;
      }
      // Candidate navigation belongs to the IME, even while a completion menu
      // is open. Its final Enter may arrive just after compositionend.
      if (e.nativeEvent.isComposing || e.keyCode === 229 ||
          (e.key === "Enter" && Date.now() - compositionEndedAtRef.current < 50)) return;
      if (e.key === "Enter" && e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        if (!e.repeat && hasDraft) void handleSubmitAction(false, true);
        return;
      }
      if (forceCompletion && e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        forceCompletion();
        return;
      }
      if (showSuggestions) {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          dismissSuggestions();
          return;
        }
        if (suggestions.length > 0) {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            keyboardNavRef.current = true;
            setActiveIndex((prev) => (prev + 1) % suggestions.length);
            return;
          }
          if (e.key === "ArrowUp") {
            e.preventDefault();
            keyboardNavRef.current = true;
            setActiveIndex((prev) => (prev - 1 + suggestions.length) % suggestions.length);
            return;
          }
          if (e.key === "Enter" || e.key === "Tab") {
            e.preventDefault();
            if (suggestions[activeIndex]) {
              applySuggestion(suggestions[activeIndex]);
            }
            return;
          }
        }
      }

      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        handleSubmitAction();
      } else if (e.key === "Escape") {
        if (isExpanded) {
          e.preventDefault();
          e.stopPropagation();
          changeExpanded(false);
        } else {
          onCancel?.();
        }
      }
    };

    const withdrawing = isWithdrawing || recall.pendingAction === "withdraw";
    const resuming = isContinuing || (sendGrace === "continue" && !hasDraft && !isWorking && !onContinue);
    const showSpinner = withdrawing || resuming || (isVerifyingModel && !actionPending);
    const showContinue = !actionPending && !hasDraft && !isWorking && !!onContinue;
    const canSubmit = (hasDraft || showContinue) && !inputLocked && !isVerifyingModel && !isTogglingFast
      && !home?.problem && !home?.refused;
    const workingEmpty = isWorking && !hasDraft;
    // A pointer send keeps its arrow. Continue has no draft to send: show
    // Stop as soon as work starts, but guard it against the second click.
    const showWorkingStop = workingEmpty && sendGrace !== "send" && !actionPending;
    // Clearing the visible draft must not turn the arrow while waiting for a
    // receipt or for the pointer guard to release Stop.
    const arrowHasText = isAwaitingAcceptance || (workingEmpty && sendGrace === "send") ? submittedWithTextRef.current : hasText;
    // The foreground lock prevents a second send, but isn't a disabled visual
    // state. Keep the accent through submission and the pointer grace before Stop.
    const sendButtonClass = showWorkingStop ? "working active" : canSubmit || actionPending || resuming || workingEmpty ? "active" : "";
    const sendButtonVisualKey = `${sendButtonClass}:${actionPending}`;
    const prevSendButtonVisualKeyRef = useRef(sendButtonVisualKey);
    useLayoutEffect(() => {
      if (prevSendButtonVisualKeyRef.current !== sendButtonVisualKey) {
        prevSendButtonVisualKeyRef.current = sendButtonVisualKey;
        sendButtonAnimationRef.current?.cancel();
        sendButtonAnimationRef.current = null;
      }
    }, [sendButtonVisualKey]);

    const prompt = (
      <SessionDisplay workbenchSessionId={home?.id} repository={sessionRepository} mode={sessionMode}
        onBinding={piEditor.onBinding} onCapture={setTuiFocused}
        editor={{ text: currentText, locked: inputLocked || isTogglingFast || composing, revision: piEditor.revision, write: setCommandText }}
        runId={runId} node={node} sessionId={nodeSessionId} busy={isSubmitting || isTogglingFast}>
      {isPresent && bannerHost && home && home.problem !== "expired" && (home.problem || (home.refused && home.ref)) && createPortal(
        <div role="alert" className="workbench-module-status landing-delivery-warning">
          <span>{home.problem?.message ?? t("扩展消息尚未接收。")}</span>
          {home.problem
            ? home.problem.retryable && <button type="button" disabled={!canReceive} onClick={home.scope.retry}>{t("重试")}</button>
            : <button type="button" disabled={!canReceive || home.refused?.sessionBinding !== home.ref?.sessionBinding}
                onClick={() => void receiveOpening(home.refused!, home.ref)}>{t("重试")}</button>}
          <button type="button" disabled={!canReceive} onClick={home.scope.restart}>{t("新建会话")}</button>
        </div>, bannerHost)}
      <div
        ref={containerRef}
        className={`prompt-box-container ${compact ? "compact" : "landing"} ${isExpanded ? "expanded" : ""} ${disabled && !actionPending ? "disabled" : ""} ${isDraggingOver ? "dragging-over" : ""} ${className}`}
        data-pending={actionPending || busyProp || runId?.startsWith("pending-") || undefined}
        onClick={() => {
          if (!disabled && !isBusy) {
            internalTextareaRef.current?.focus();
          }
        }}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {/* Drag Overlay visual indicator */}
        <AnimatePresence>
          {isDraggingOver && (
            <motion.div
              key="prompt-box-drag-overlay"
              className="prompt-box-drag-overlay"
              initial={{ opacity: 0, scale: 0.98 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.98 }}
              transition={{ duration: 0.15 }}
            >
              <Paperclip size={20} className="prompt-box-drag-icon" />
              <span className="prompt-box-drag-text">{t("释放以添加图片、文件或目录引用")}</span>
            </motion.div>
          )}
        </AnimatePresence>
        <AnimatePresence>
          {commands.scopedModelsOpen && (
            <LazyScopedModelsModal key="scoped-models-modal" onClose={commands.closeScopedModels} />
          )}
        </AnimatePresence>
        {/* Hidden File Input: allows text, code (ipynb, py, etc.), images, any single file */}
        <input
          type="file"
          multiple
          ref={fileInputRef}
          onChange={handleFileChange}
          style={{ display: "none" }}
        />

        <PromptAttachmentsPreview
          attachmentGeneration={slot.generation}
          isAwaitingAcceptance={isAwaitingAcceptance}
          draftAttachments={draftAttachments}
          visionDraftAttachments={visionDraftAttachments}
          fileDraftAttachments={fileDraftAttachments}
          restoredImages={restoredImages}
          previewIndexByAttachmentId={previewIndexByAttachmentId}
          restoredImageStartIndex={restoredImageStartIndex}
          drafts={drafts}
          draftKey={key}
          isSubmitting={isSubmitting}
          attachmentError={attachmentError}
          setPreviewIndex={setPreviewIndex}
          setImageMenu={setImageMenu}
          setAttachmentError={setAttachmentError}
          handleRemoveAttachment={handleRemoveAttachment}
          setRestoredImages={setRestoredImages}
        />
        <SessionPanel
          suggestions={showSuggestions ? {
            triggerMode, triggerStart, suggestions, activeIndex, setActiveIndex, activeItemRef, suggestionsListRef,
            commandsLoading: commands.commandsLoading, commandsError: commands.commandsError,
            refreshCommands: commands.refreshCommands, dismissSuggestions, applySuggestion,
          } : undefined}
          notice={(commandError || commands.notice) && <ComposerNotice text={commandError || commands.notice}
            severity={commandError ? "error" : commands.noticeSeverity}
            onClose={() => { setCommandError(""); commands.clearNotice(); }} />}
          dialog={commands.ui && <ExtensionCommandUI key={commands.ui.id} request={commands.ui} respond={commands.respond} />}
        />
        {/* Textarea Input */}
        <div ref={textareaRowRef} className="prompt-box-textarea-row">
          <textarea
            {...restProps}
            ref={(el) => {
              internalTextareaRef.current = el;
              if (typeof forwardedRef === "function") forwardedRef(el);
              else if (forwardedRef) forwardedRef.current = el;
            }}
            id={restProps.id ?? textareaId}
            name="message"
            rows={1}
            value={currentText}
            onChange={handleTextChange}
            onClick={(e) => {
              setCursorPos(e.currentTarget.selectionStart || 0);
              restProps.onClick?.(e);
            }}
            onKeyUp={(e) => {
              setCursorPos(e.currentTarget.selectionStart || 0);
              restProps.onKeyUp?.(e);
            }}
            onSelect={(e) => {
              piEditor.setSelectionEnd(e.currentTarget.selectionEnd === e.currentTarget.selectionStart ? null : e.currentTarget.selectionEnd);
              if (e.currentTarget.selectionStart !== e.currentTarget.value.length ||
                  e.currentTarget.selectionEnd !== e.currentTarget.value.length) followInputEndRef.current = false;
              setCursorPos(e.currentTarget.selectionStart || 0);
              restProps.onSelect?.(e);
            }}
            onFocus={(e) => {
              setCursorPos(e.currentTarget.selectionStart || 0);
              restProps.onFocus?.(e);
            }}
            onPointerDown={(e) => {
              followInputEndRef.current = false;
              restProps.onPointerDown?.(e);
            }}
            onWheel={(e) => {
              followInputEndRef.current = false;
              restProps.onWheel?.(e);
            }}
            onTouchMove={(e) => {
              followInputEndRef.current = false;
              restProps.onTouchMove?.(e);
            }}
            onBlur={(e) => {
              followInputEndRef.current = false;
              if (triggerMode !== null && !isDismissed) {
                setDismissedTrigger({ mode: triggerMode, start: triggerStart, query: triggerQuery });
              }
              restProps.onBlur?.(e);
            }}
            onCompositionStart={() => { composingRef.current = true; setComposing(true); }}
            onCompositionEnd={() => { composingRef.current = false; setComposing(false); compositionEndedAtRef.current = Date.now(); }}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            placeholder={placeholder}
            aria-label={placeholder || t("消息输入框")}
            aria-keyshortcuts={onWithdraw ? "Alt+Q Alt+S Control+Enter" : "Alt+S Control+Enter"}
            disabled={inputLocked}
            className="prompt-box-textarea"
          />
          {(canExpand || isExpanded) && (
            <button
              type="button"
              className="prompt-box-icon-btn prompt-box-expand-btn"
              aria-label={isExpanded ? t("收起输入框") : t("放大输入框")}
              title={isExpanded ? t("收起输入框") : t("放大输入框")}
              aria-expanded={isExpanded}
              aria-controls={restProps.id ?? textareaId}
              disabled={inputLocked}
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                event.stopPropagation();
                changeExpanded(!isExpanded);
                internalTextareaRef.current?.focus({ preventScroll: true });
              }}
            >
              {isExpanded ? <Minimize2 size={compact ? 14 : 16} /> : <Maximize2 size={compact ? 14 : 16} />}
            </button>
          )}
        </div>


        {/* The shared bottom anchor owns navigation motion. Controls stay in
            normal flow: nested projections would add independent transforms
            that also compete with the buttons' CSS hover transitions. */}
        <div className="prompt-box-actions-row">
          <ComposerTools key={key} repository={repository} runId={runId} compact={compact}
            allowHook={destination !== null && !!(!node || conversationModel)} direct={!!runId && planMode === "serial"}
            disabled={inputLocked} verifying={isVerifyingModel}
            fileInputRef={fileInputRef} />

          {/* Right Action Button: Model Selector + Mode Selector + Send/Interrupt Button */}
          <div className="prompt-box-right-actions">
            <SessionStatus />
            <ComposerModelSelector
              runId={runId}
              node={node}
              nodeSessionId={conversationModel ? undefined : nodeSessionId}
              sessionScope={sessionScope}
              workbench={home?.ref}
              workbenchSessionId={home?.id}
              fastRevision={commands.fastRevision}
              onToggleFast={commands.fastAvailable ? handleToggleFast : undefined}
              isWorking={isWorking}
              planMode={planMode}
              conversationModel={conversationModel}
              isMerger={isMerger}
              compact={compact}
              disabled={inputLocked || destination === null || isTogglingFast}
              onOpenScopedModels={commands.openScopedModels}
              onPendingVerificationChange={setIsVerifyingModel}
              onError={setCommandError}
              onNoticeClear={() => {
                setCommandError("");
                commands.clearNotice();
              }}
            />
            <AnimatePresence initial={false}>
              {(selectorMode || modeExit) && (
                <ModeSelectorSlot key="mode" reduceMotion={reduceMotion}
                  handoffOpacity={modeExit?.opacity} onHandoffEnd={modeExit ? finishModeExit : undefined}>
                  <div ref={modeSelectorRef} className="prompt-box-mode-selector" role="group" aria-label={t("执行规划模式")}>
                    {MODE_OPTIONS.map(item => (
                      <PromptModeOption
                        key={item.id}
                        item={item}
                        selected={(selectorMode ?? modeExit?.mode) === item.id}
                        onSelect={onPlanModeChange}
                        pillLayoutId={pillLayoutId}
                        reduceMotion={reduceMotion}
                      />
                    ))}
                  </div>
                </ModeSelectorSlot>
              )}
            </AnimatePresence>

            {isWorking && hasDraft && onInterrupt && (
              <button
                type="button"
                className="prompt-box-icon-btn prompt-box-interrupt-btn"
                onClick={(event) => {
                  event.stopPropagation();
                  onInterrupt();
                }}
                disabled={actionPending}
                aria-label={t("点击打断执行")}
              >
                <Square size={compact ? 9 : 11} className="prompt-box-stop-icon" />
              </button>
            )}

            {/* A lost Home needs an explicit restart, never an automatic replay. */}
            {home?.problem === "expired" ? (
              <button
                ref={sendButtonRef}
                type="button"
                className="prompt-box-send-btn active"
                disabled={!canReceive}
                onClick={home.scope.restart}
                title={t("重新开始会话，保留草稿")}
                aria-label={t("重新开始会话，保留草稿")}
              >
                <RefreshCw size={compact ? 14 : 16} />
              </button>
            ) : <button
              ref={sendButtonRef}
              type="submit"
              onClick={(e) => {
                e.stopPropagation();
                // The grace protects the empty send button from turning into
                // Stop under the pointer. A new or restored draft is a real
                // send, even if it arrives before that grace expires.
                if (sendGrace && !hasDraft) return;
                if (showWorkingStop) {
                  onInterrupt?.();
                } else {
                  const fromPointer = e.detail > 0;
                  if (fromPointer) sendPointerInsideRef.current = true;
                  handleSubmitAction(fromPointer);
                }
              }}
              onPointerEnter={() => { sendPointerInsideRef.current = true; }}
              onPointerLeave={() => { sendPointerInsideRef.current = false; endSendGrace(); }}
              disabled={isSubmitting || (showWorkingStop ? !!sendGrace || !onInterrupt : !canSubmit)}
              className={`prompt-box-send-btn ${sendButtonClass}`}
              aria-busy={actionPending || resuming || isVerifyingModel || undefined}
              title={isVerifyingModel ? t("正在确认模型选择…") : showContinue ? t("继续当前 Agent（不会追加消息）") : undefined}
              aria-label={
                withdrawing
                  ? t("正在撤回…")
                  : resuming
                  ? t("正在继续")
                  : actionPending
                    ? t("正在发送…")
                  : showWorkingStop
                    ? t("点击打断执行")
                    : isVerifyingModel
                      ? t("正在确认模型选择…")
                      : showContinue
                        ? t("继续当前 Agent（不会追加消息）")
                        : liveMode && hasDraft
                          ? (liveMode === "followUp" ? t("排队到最终回复后发送 (Queue)") : t("发送以实时调整方向 (Steer)"))
                          : t("发送消息")
              }
            >
              {showWorkingStop ? (
                <Square size={compact ? 8 : 11} className="prompt-box-stop-icon" />
              ) : showSpinner ? (
                <LoaderCircle size={compact ? 14 : 16} className="prompt-box-spin" />
              ) : showContinue ? (
                <Play size={compact ? 14 : 16} fill="currentColor" />
              ) : (
                <span
                  style={{
                    display: "inline-flex", alignItems: "center", justifyContent: "center",
                    transform: `rotate(${arrowHasText ? -90 : 0}deg)`,
                    transition: animateSendArrowRef.current && !actionPending && isPresent && !reduceMotion
                      ? "transform 0.22s cubic-bezier(0.16, 1, 0.3, 1)" : "none",
                  }}
                >
                  <ArrowUp size={compact ? 15 : 18} />
                </span>
              )}
            </button>}
          </div>
        </div>
        {imageMenu && composerPreviewImages[imageMenu.index] && (
          <ImageContextMenu
            anchor={imageMenu.anchor}
            target={composerPreviewImages[imageMenu.index]}
            onPreview={() => setPreviewIndex(imageMenu.index)}
            onClose={() => setImageMenu(null)}
          />
        )}
        <LazyImagePreviewModal
          images={composerPreviewImages}
          index={previewIndex}
          onChangeIndex={setPreviewIndex}
          onClose={() => setPreviewIndex(null)}
        />
      </div>
      </SessionDisplay>
    );

    if (!layoutId) return prompt;
    return (
      <div ref={flowRef} className={`prompt-box-flow ${compact ? "compact" : ""}`}>
        <div className="prompt-box-anchor">
          {prompt}
        </div>
      </div>
    );
  }
);

PromptBox.displayName = "PromptBox";
