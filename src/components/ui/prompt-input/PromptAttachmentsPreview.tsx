import React from "react";
import { motion, AnimatePresence } from "motion/react";
import { X } from "lucide-react";
import { t } from "../../../i18n";
import type { ComposerDraftAttachment, ComposerDrafts } from "../../../services/composerDrafts";
import { formatFileSize, getFileIcon } from "../../../utils/attachmentUtils";
import type { ContextMenuAnchor } from "../context-menu";
import type { ImageAttachment } from "../../../types";

interface PromptAttachmentsPreviewProps {
  attachmentGeneration: number;
  isAwaitingAcceptance: boolean;
  draftAttachments: readonly ComposerDraftAttachment[];
  visionDraftAttachments: readonly ComposerDraftAttachment[];
  fileDraftAttachments: readonly ComposerDraftAttachment[];
  restoredImages: ImageAttachment[];
  previewIndexByAttachmentId: ReadonlyMap<string, number>;
  restoredImageStartIndex: number;
  drafts: ComposerDrafts;
  draftKey: string;
  isSubmitting: boolean;
  attachmentError: string;
  setPreviewIndex: (index: number | null) => void;
  setImageMenu: (menu: { anchor: ContextMenuAnchor; index: number } | null) => void;
  setAttachmentError: (error: string) => void;
  handleRemoveAttachment: (attachmentId: string, e: React.MouseEvent) => void;
  setRestoredImages: (update: ImageAttachment[] | ((images: ImageAttachment[]) => ImageAttachment[])) => void;
}

export const PromptAttachmentsPreview: React.FC<PromptAttachmentsPreviewProps> = ({
  attachmentGeneration,
  isAwaitingAcceptance,
  draftAttachments,
  visionDraftAttachments,
  fileDraftAttachments,
  restoredImages,
  previewIndexByAttachmentId,
  restoredImageStartIndex,
  drafts,
  draftKey,
  isSubmitting,
  attachmentError,
  setPreviewIndex,
  setImageMenu,
  setAttachmentError,
  handleRemoveAttachment,
  setRestoredImages,
}) => (
  <>
    {/* Transfers change the owner key immediately. Only a manual edit keeps
        the same presence boundary long enough to animate the last removal. */}
    {!isAwaitingAcceptance && (
      <AnimatePresence key={JSON.stringify([draftKey, attachmentGeneration])} initial={attachmentGeneration !== 0}>
        {draftAttachments.length > 0 && (
        <motion.div
          key="attachment-preview"
          className="prompt-box-attachment-slot"
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: "auto", opacity: 1 }}
          exit={{ height: 0, opacity: 0 }}
          transition={{ height: { duration: 0.26, ease: [0.16, 1, 0.3, 1] }, opacity: { duration: 0.16 } }}
        >
          {visionDraftAttachments.length > 0 && (
            <div className="prompt-box-image-preview-wrapper">
              {visionDraftAttachments.map((item) => {
                const idx = previewIndexByAttachmentId.get(item.attachmentId);
                return (
                  <div key={item.attachmentId} className="prompt-box-image-thumb">
                    {item.imagePreview && !item.previewError ? (
                      <button
                        type="button"
                        className="prompt-box-image-open-btn"
                        onClick={() => idx !== undefined && setPreviewIndex(idx)}
                        onContextMenu={(event) => {
                          if (idx === undefined) return;
                          event.preventDefault();
                          event.stopPropagation();
                          setImageMenu({
                            anchor: { x: event.clientX, y: event.clientY, trigger: event.currentTarget },
                            index: idx,
                          });
                        }}
                        aria-label={t("预览图片")}
                      >
                        <img
                          src={item.imagePreview}
                          alt={item.file.name || t("上传附件预览")}
                          className="prompt-box-preview-img"
                          onError={() => {
                            drafts.updateAttachment(draftKey, item.attachmentId, { previewError: true });
                            setAttachmentError(t("无法预览图片「{0}」，请重新选择文件后重试。", item.file.name));
                          }}
                        />
                      </button>
                    ) : (
                      <div className="prompt-box-image-fallback" title={item.file.name}>
                        {getFileIcon(item.file.name)}
                      </div>
                    )}
                    <button
                      type="button"
                      onClick={(e) => handleRemoveAttachment(item.attachmentId, e)}
                      className="prompt-box-image-remove-btn"
                      aria-label={t("移除图片")}
                      disabled={isSubmitting}
                    >
                      <X size={12} />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
          {fileDraftAttachments.length > 0 && (
            <div className="prompt-box-file-preview-wrapper">
              {fileDraftAttachments.map((item) => (
                <div key={item.attachmentId} className="prompt-box-file-badge">
                  <span className="prompt-box-file-icon">
                    {getFileIcon(item.file.name)}
                  </span>
                  <div className="prompt-box-file-info">
                    <span className="prompt-box-file-name">
                      {item.file.name}
                    </span>
                    <span className="prompt-box-file-size">
                      {formatFileSize(item.file.size)}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={(e) => handleRemoveAttachment(item.attachmentId, e)}
                    className="prompt-box-file-remove-btn"
                    aria-label={t("移除文件")}
                    disabled={isSubmitting}
                  >
                    <X size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </motion.div>
        )}
      </AnimatePresence>
    )}

    {!isAwaitingAcceptance && restoredImages.length > 0 && (
      <div className="prompt-box-image-preview-wrapper">
        {restoredImages.map((image, index) => (
          <div className="prompt-box-image-thumb" key={index}>
            <button
              type="button"
              className="prompt-box-image-open-btn"
              onClick={() => setPreviewIndex(restoredImageStartIndex + index)}
              onContextMenu={(event) => {
                event.preventDefault();
                event.stopPropagation();
                setImageMenu({
                  anchor: { x: event.clientX, y: event.clientY, trigger: event.currentTarget },
                  index: restoredImageStartIndex + index,
                });
              }}
              aria-label={t("预览图片")}
            >
              <img src={`data:${image.mimeType};base64,${image.data}`} alt={image.name || t("上传附件预览")} className="prompt-box-preview-img" />
            </button>
            <button
              type="button"
              className="prompt-box-image-remove-btn"
              aria-label={t("移除图片")}
              disabled={isSubmitting}
              onClick={(event) => {
                event.stopPropagation();
                setRestoredImages((images) => images.filter((_, i) => i !== index));
              }}
            >
              <X size={12} />
            </button>
          </div>
        ))}
      </div>
    )}
    {attachmentError && <p role="alert" className="prompt-box-attachment-error">{attachmentError}</p>}
  </>
);
