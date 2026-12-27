import type { FileAttachment, ImageAttachment } from "../types";
import { extractLeadingAttachmentPrefix, findManagedAttachmentMentions, hasManagedAttachmentReference, stripManagedAttachmentMentions } from "./attachmentPath";

const IMAGE_FILE_EXT = /\.(png|jpe?g|gif|webp|bmp|svg|avif|heic|heif)$/i;
const VISION_IMAGE_FILE_EXT = /\.(png|jpe?g|gif|webp)$/i;
const VISION_IMAGE_MIME = /^image\/(png|jpe?g|gif|webp)$/i;

function isDuplicateImageAttachmentFile(file: FileAttachment, images: readonly ImageAttachment[]): boolean {
  if (images.some((img) => img.name && img.name === file.name)) return true;
  if (file.type && VISION_IMAGE_MIME.test(file.type)) return true;
  return VISION_IMAGE_FILE_EXT.test(file.name);
}

export interface ParsedMessageAttachments {
  cleanText: string;
  attachments: FileAttachment[];
  images: ImageAttachment[];
}

/** Only managed paths and explicit attachment metadata identify attachments. */
export function parseMessageAttachmentsAndText(
  rawText: string,
  existingFiles?: FileAttachment[],
  existingImages?: ImageAttachment[]
): ParsedMessageAttachments {
  const prefix = extractLeadingAttachmentPrefix(rawText);
  const cleanText = stripManagedAttachmentMentions(rawText.slice(prefix.length));
  const attachments: FileAttachment[] = existingFiles ? [...existingFiles] : [];
  const images: ImageAttachment[] = existingImages ? [...existingImages] : [];

  // Managed external attachment mentions (`@<data_root>/attachment-inputs/...`)
  if (hasManagedAttachmentReference(rawText)) {
    for (const mention of findManagedAttachmentMentions(rawText)) {
      const fileName = mention.name;
      const isImage = IMAGE_FILE_EXT.test(fileName);
      if (!attachments.some((a) => a.name === fileName || a.name === mention.path)) {
        attachments.push({
          name: fileName,
          type: isImage ? "image" : "file",
        });
      }
    }
  }

  const filteredAttachments = images.length > 0
    ? attachments.filter((att) => !isDuplicateImageAttachmentFile(att, images))
    : attachments;

  return {
    cleanText: cleanText.trim(),
    attachments: filteredAttachments,
    images,
  };
}
