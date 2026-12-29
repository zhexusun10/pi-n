import { ambientHookSummary } from "../../../services/ambientHookMessage";
import { formatManagedAttachmentDisplayLabel } from "../../../utils/attachmentPath";

/** An image-only opening can have no title. Keep this fallback out of the
 * cached prompt and use the same label for cards, menus and search. */
export function conversationTitle(id: string, text?: string, mode?: string) {
  if (text) return formatManagedAttachmentDisplayLabel(ambientHookSummary(text, true));
  const kind = mode === "serial" ? "Direct" : "Graph";
  return id.startsWith("pending-") ? kind : `${kind} ${id.slice(0, 8)}`;
}
