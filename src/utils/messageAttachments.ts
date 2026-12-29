import type { FileAttachment, ImageAttachment } from "../types";
import { extractLeadingAttachmentPrefix, findManagedAttachmentMentions, stripManagedAttachmentMentions } from "./attachmentPath";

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
  const attachments: FileAttachment[] = [];
  const images: ImageAttachment[] = existingImages ? [...existingImages] : [];

  // Paths identify uploads; local metadata can cover each upload only once.
  // Two different files may share a name, and a prompt may repeat a path.
  const seen = new Set<string>();
  const unmatched = [...(existingFiles ?? [])];
  for (const { path, name } of findManagedAttachmentMentions(rawText)) {
    if (seen.has(path)) continue;
    seen.add(path);
    const exact = unmatched.findIndex(file => file.name === path);
    const match = exact >= 0 ? exact : unmatched.findIndex(file => file.name === name);
    attachments.push(match >= 0 ? unmatched.splice(match, 1)[0]
      : { name, type: IMAGE_FILE_EXT.test(name) ? "image" : "file" });
  }

  // Only unmatched metadata can be a duplicate of an inline image. A managed
  // path always names a separate file, regardless of its extension.
  for (const file of unmatched) {
    if (!images.length || !isDuplicateImageAttachmentFile(file, images)) attachments.push(file);
  }

  return {
    cleanText: cleanText.trim(),
    attachments,
    images,
  };
}
