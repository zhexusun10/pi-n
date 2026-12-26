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

/** Display projection only. Recognize managed paths anywhere (including
 * batched user messages), but legacy XML only in the attachment envelope.
 * Neither Markdown filenames nor ordinary paths establish attachment identity. */
export function parseMessageAttachmentsAndText(
  rawText: string,
  existingFiles?: FileAttachment[],
  existingImages?: ImageAttachment[]
): ParsedMessageAttachments {
  const prefix = extractLeadingAttachmentPrefix(rawText);
  let cleanText = stripManagedAttachmentMentions(rawText.slice(prefix.length));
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

  let match: RegExpExecArray | null;
  // XML tags: <file name="...">content</file> or <file name="..."></file>
  if (prefix.includes("<file name=")) {
    const fileTagRegex = /<file name="([^"]+)">([\s\S]*?)<\/file>\s*/g;
    while ((match = fileTagRegex.exec(prefix)) !== null) {
      const fullName = match[1].trim();
      const fileName = fullName.split(/[/\\]/).pop() || fullName;
      const content = match[2];
      const isImage = /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(fileName);
      if (!attachments.some((a) => a.name === fileName || a.name === fullName)) {
        attachments.push({
          name: fileName,
          size: content ? new Blob([content]).size : undefined,
          type: isImage ? "image" : "file",
          content,
        });
      }
    }
  }

  // Old clients appended explicit labels to messages carrying metadata.
  // A bracketed filename alone is not evidence of an attachment.
  if (existingFiles?.length || existingImages?.length) {
    const names = new Set([...attachments, ...images].map(item => item.name));
    cleanText = cleanText.replace(/\[(?:附件|图片|Attachment):\s*([^\]]+)\]$/i,
      (label, name: string) => names.has(name.trim()) ? "" : label);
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
