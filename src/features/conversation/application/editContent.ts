import type { ChatMessage } from "../../../types";
import { editedMessageText } from "../../../utils/attachmentPath";
import { parseMessageAttachmentsAndText } from "../../../utils/messageAttachments";
import type { MessageEdit } from "./submission";

/** The selector always names the stored input. Only a body editor strips
 * attachment syntax, so only its replacement needs that envelope restored. */
export function editContent(message: ChatMessage, replacement: string, edit: MessageEdit) {
  const original = message.text.trim();
  const body = replacement.trim();
  if (edit.kind === "task") return { original, body, instruction: body, images: message.images, files: message.files };
  const { cleanText, attachments } = parseMessageAttachmentsAndText(message.text, message.files, message.images);
  const selected = edit.images === "keep" ? message.images : edit.images;
  return { original, body, instruction: editedMessageText(original, cleanText, body),
    images: selected?.length ? selected : undefined, files: attachments };
}
