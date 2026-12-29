import React, { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { t } from "../../../i18n";
import { attachmentApi } from "../../../services/backend/attachments";
import type { ComposerDraftAttachment, ComposerDrafts } from "../../../services/composerDrafts";
import { useStableCallback } from "../../../hooks/useStableCallback";
import { desktopDropName, readDesktopDrop, subscribeDesktopDrop } from "../../../services/desktopDrop";
import { droppedProjectPath, fileMention, extractDroppedFiles, hasDraggedFiles } from "../../../utils/fileDrop";
import {
  imageAttachmentFingerprint,
  registerImageBlobUrl,
  resolveOriginalImagePath,
} from "../../../services/originalImagePreview";
import { createUuid } from "../../../lib/uuid";
import { composerAttachments } from "./prepareSubmission";
import type { PreviewImageItem } from "../../modals/ImagePreviewModal";
import type { ImageAttachment } from "../../../types";
import {
  MAX_COMPOSER_ATTACHMENTS,
  MAX_EXTERNAL_ATTACHMENT_BYTES,
  MAX_VISION_IMAGE_INPUT_BYTES,
  normalizeIncomingFile,
  visionImageMimeType,
} from "./shared";

interface UsePromptAttachmentsParams {
  repository?: string;
  containerRef: MutableRefObject<HTMLDivElement | null>;
  attachmentGenerationRef: MutableRefObject<number>;
  setIsPreparing: (value: boolean) => void;
  appendMentions: (mentions: string[]) => void;
  runId?: string;
  drafts: ComposerDrafts;
  draftKey: string;
  draftAttachments: readonly ComposerDraftAttachment[];
  restoredImages: ImageAttachment[];
  disabled: boolean;
  isBusy: boolean;
  isPreparing: boolean;
  isSubmitting: boolean;
  submittingRef: MutableRefObject<boolean>;
  mountedRef: MutableRefObject<boolean>;
  fileInputRef: MutableRefObject<HTMLInputElement | null>;
  setPreviewIndex: (index: number | null) => void;
  setAttachmentError: (error: string) => void;
  onPasteProp?: React.ClipboardEventHandler<HTMLTextAreaElement>;
}

export function usePromptAttachments({
  repository,
  containerRef,
  attachmentGenerationRef,
  setIsPreparing,
  appendMentions,
  runId,
  drafts,
  draftKey,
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
  onPasteProp,
}: UsePromptAttachmentsParams) {
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const dragCounterRef = useRef(0);

  const {
    visionDraftAttachments,
    fileDraftAttachments,
    composerPreviewImages,
    previewIndexByAttachmentId,
    restoredImageStartIndex,
  } = useMemo(() => {
    const visionItems: ComposerDraftAttachment[] = [];
    const { files, images } = composerAttachments(draftAttachments, restoredImages);
    const previewItems: PreviewImageItem[] = [];
    const indexById = new Map<string, number>();

    for (const entry of images) {
      if ("item" in entry) {
        const { item } = entry;
        visionItems.push(item);
        if (item.imagePreview) {
          indexById.set(item.attachmentId, previewItems.length);
          previewItems.push({
            src: item.imagePreview,
            alt: item.file.name || t("上传附件预览"),
            name: item.file.name,
          });
        }
        continue;
      }
      const { image } = entry;
      previewItems.push({
        src: `data:${image.mimeType};base64,${image.data}`,
        runId,
        originalPath: resolveOriginalImagePath(image, runId),
        sessionOriginalKey: imageAttachmentFingerprint(image),
        alt: image.name || t("上传附件预览"),
        name: image.name,
      });
    }

    return {
      visionDraftAttachments: visionItems,
      fileDraftAttachments: files,
      composerPreviewImages: previewItems,
      previewIndexByAttachmentId: indexById,
      restoredImageStartIndex: previewItems.length - restoredImages.length,
    };
  }, [draftAttachments, restoredImages, runId]);

  const processIncomingFiles = useCallback((incomingFiles: readonly File[], options?: { skippedDirectories?: number }) => {
    const targetDrafts = drafts;
    const targetKey = draftKey;
    const currentCount = targetDrafts.attachments(targetKey).length + targetDrafts.recall(targetKey).images.length;
    let remainingSlots = Math.max(0, MAX_COMPOSER_ATTACHMENTS - currentCount);

    const accepted: Array<{
      file: File;
      imagePreview: string | null;
      previewIsObjectUrl?: boolean;
      attachmentId: string;
      needsDataUrlFallback: boolean;
    }> = [];
    const errors: string[] = [];

    if (options?.skippedDirectories) {
      errors.push(t("浏览器无法获取文件夹路径，请在桌面端拖入或直接输入目录路径。"));
    }

    for (const rawFile of incomingFiles) {
      if (remainingSlots <= 0) {
        errors.push(t("单次最多添加 {0} 个附件。", MAX_COMPOSER_ATTACHMENTS));
        break;
      }
      const file = normalizeIncomingFile(rawFile);
      const isVisionImage = Boolean(visionImageMimeType(file));
      if (isVisionImage) {
        if (file.size > MAX_VISION_IMAGE_INPUT_BYTES) {
          errors.push(t("图片「{0}」体积过大，无法处理。", file.name));
          continue;
        }
        let imagePreview: string | null = null;
        let previewIsObjectUrl = false;
        let needsDataUrlFallback = false;
        if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
          imagePreview = registerImageBlobUrl(URL.createObjectURL(file), file);
          previewIsObjectUrl = true;
        } else {
          needsDataUrlFallback = true;
        }
        accepted.push({
          file,
          imagePreview,
          previewIsObjectUrl,
          attachmentId: createUuid(),
          needsDataUrlFallback,
        });
        remainingSlots -= 1;
      } else {
        if (file.size > MAX_EXTERNAL_ATTACHMENT_BYTES) {
          errors.push(t("文件「{0}」超过 22 MB 上限。", file.name));
          continue;
        }
        accepted.push({
          file,
          imagePreview: null,
          attachmentId: createUuid(),
          needsDataUrlFallback: false,
        });
        remainingSlots -= 1;
      }
    }

    if (accepted.length > 0) {
      targetDrafts.addAttachments(
        targetKey,
        accepted.map(({ file, imagePreview, previewIsObjectUrl, attachmentId }) => ({
          file,
          imagePreview,
          previewIsObjectUrl,
          attachmentId,
        })),
      );
      for (const item of accepted) {
        if (!item.needsDataUrlFallback) continue;
        const reader = new FileReader();
        reader.onload = () => {
          targetDrafts.updateAttachment(targetKey, item.attachmentId, {
            imagePreview: reader.result as string,
            previewIsObjectUrl: false,
            previewError: false,
          });
        };
        reader.onerror = () => {
          targetDrafts.updateAttachment(targetKey, item.attachmentId, {
            previewError: true,
          });
          if (mountedRef.current) {
            setAttachmentError(t("无法预览图片「{0}」，请重新选择文件后重试。", item.file.name));
          }
        };
        reader.readAsDataURL(item.file);
      }
    }

    setAttachmentError(errors.length > 0 ? errors[0] : "");
  }, [drafts, draftKey, mountedRef, setAttachmentError]);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    if (files.length === 0) return;
    processIncomingFiles(files);
    e.target.value = "";
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    if (disabled || isBusy || isPreparing || isSubmitting) return;
    const pastedImages: File[] = [];
    const items = e.clipboardData?.items;
    if (items) {
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.kind !== "file") continue;
        const file = item.getAsFile();
        if (file && (item.type.startsWith("image/") || visionImageMimeType(file))) {
          pastedImages.push(file);
        }
      }
    }
    if (pastedImages.length === 0) {
      const files = e.clipboardData?.files;
      if (files && files.length > 0) {
        for (let i = 0; i < files.length; i++) {
          const file = files[i];
          if (file && (file.type.startsWith("image/") || visionImageMimeType(file))) {
            pastedImages.push(file);
          }
        }
      }
    }
    if (pastedImages.length > 0) {
      e.preventDefault();
      processIncomingFiles(pastedImages);
      return;
    }
    onPasteProp?.(e);
  };

  const canAcceptFileDrop = !disabled && !isBusy && !isPreparing && !isSubmitting;

  useEffect(() => {
    if (!isDraggingOver) return;
    if (!canAcceptFileDrop) {
      dragCounterRef.current = 0;
      setIsDraggingOver(false);
      return;
    }
    const resetDrag = () => {
      dragCounterRef.current = 0;
      setIsDraggingOver(false);
    };
    window.addEventListener("dragend", resetDrag);
    window.addEventListener("drop", resetDrag);
    window.addEventListener("blur", resetDrag);
    return () => {
      window.removeEventListener("dragend", resetDrag);
      window.removeEventListener("drop", resetDrag);
      window.removeEventListener("blur", resetDrag);
    };
  }, [isDraggingOver, canAcceptFileDrop]);

  const onDesktopDrop = useStableCallback(async (target: Element | null, paths?: string[]) => {
    const over = canAcceptFileDrop && !submittingRef.current && containerRef.current?.contains(target);
    setIsDraggingOver(!!over && !paths);
    if (!over || !paths?.length) return;

    const generation = attachmentGenerationRef.current;
    const isCurrent = () => mountedRef.current && generation === attachmentGenerationRef.current;
    submittingRef.current = true;
    setIsPreparing(true);
    try {
      const files: File[] = [];
      const mentions: string[] = [];
      let error = "";
      for (const path of paths.slice(0, MAX_COMPOSER_ATTACHMENTS)) {
        const relative = droppedProjectPath(path, repository);
        const name = desktopDropName(path);
        const image = visionImageMimeType({ name, type: "" });
        try {
          const limit = image ? MAX_VISION_IMAGE_INPUT_BYTES : MAX_EXTERNAL_ATTACHMENT_BYTES;
          const item = await readDesktopDrop(path, limit, relative !== null && !image, image);
          if (item instanceof File) files.push(item);
          else mentions.push(fileMention(relative ?? path));
        } catch (reason) {
          error ||= reason !== "too-large" ? t("无法读取附件，请重新选择文件后重试。")
            : image ? t("图片「{0}」体积过大，无法处理。", name) : t("文件「{0}」超过 22 MB 上限。", name);
        }
        if (!isCurrent()) return;
      }
      processIncomingFiles(files);
      if (mentions.length) appendMentions(mentions);
      if (error) setAttachmentError(error);
      else if (paths.length > MAX_COMPOSER_ATTACHMENTS) setAttachmentError(t("单次最多添加 {0} 个附件。", MAX_COMPOSER_ATTACHMENTS));
    } finally {
      if (isCurrent()) {
        submittingRef.current = false;
        setIsPreparing(false);
      }
    }
  });
  useEffect(() => subscribeDesktopDrop(onDesktopDrop), [onDesktopDrop]);

  const handleDragEnter = (e: React.DragEvent) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    if (!canAcceptFileDrop) return;
    dragCounterRef.current += 1;
    setIsDraggingOver(true);
  };

  const handleDragOver = (e: React.DragEvent) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = canAcceptFileDrop ? "copy" : "none";
    }
    if (canAcceptFileDrop && !isDraggingOver) {
      dragCounterRef.current = Math.max(1, dragCounterRef.current);
      setIsDraggingOver(true);
    }
  };

  const handleDragLeave = (e: React.DragEvent) => {
    if (!isDraggingOver && dragCounterRef.current === 0) return;
    e.preventDefault();
    e.stopPropagation();
    const related = e.relatedTarget as Node | null;
    if (related && !e.currentTarget.contains(related)) {
      dragCounterRef.current = 0;
      setIsDraggingOver(false);
      return;
    }
    dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
    if (dragCounterRef.current === 0) {
      setIsDraggingOver(false);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    if (!hasDraggedFiles(e.dataTransfer)) {
      dragCounterRef.current = 0;
      setIsDraggingOver(false);
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current = 0;
    setIsDraggingOver(false);
    if (!canAcceptFileDrop) return;
    const { files, skippedDirectories } = extractDroppedFiles(e.dataTransfer);
    if (files.length > 0 || skippedDirectories > 0) {
      processIncomingFiles(files, { skippedDirectories });
    }
  };

  const handleRemoveAttachment = (attachmentId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (submittingRef.current) return;
    setAttachmentError("");
    const removed = drafts.removeAttachment(draftKey, attachmentId);
    setPreviewIndex(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
    // Reclaim external attachment uploaded during an earlier rejected send.
    if (removed?.uploadedPath) {
      void attachmentApi
        .deleteWorkspaceFile(removed.uploadedPath, removed.uploadedContext?.repository, removed.uploadedContext)
        .catch(() => {});
    }
  };

  return {
    visionDraftAttachments,
    fileDraftAttachments,
    composerPreviewImages,
    previewIndexByAttachmentId,
    restoredImageStartIndex,
    isDraggingOver,
    setIsDraggingOver,
    dragCounterRef,
    handleFileChange,
    handlePaste,
    handleDragEnter,
    handleDragOver,
    handleDragLeave,
    handleDrop,
    handleRemoveAttachment,
  };
}
