// The guide stays in the original instruction for replay and artifact lookup.
// Display, copy and editing use only the request above the generated separator.
export const HOOK_MESSAGE_PREFIX = "Ambient Hook · ";
export const HOOK_GUIDE_SEPARATOR = "\n\n---\n\n";

export function authoredHookId(text: string) {
  if (!text.includes("ambient-hooks")) return;
  // A request can mention another Hook. Prefer the definition in the generated guide.
  const boundary = text.startsWith(HOOK_MESSAGE_PREFIX) ? text.lastIndexOf(HOOK_GUIDE_SEPARATOR) : -1;
  const guide = boundary < 0 ? text : text.slice(boundary + HOOK_GUIDE_SEPARATOR.length);
  return guide.match(/^hook\.json[:：].*[/\\]ambient-hooks[/\\][^/\\\r\n]+[/\\]([\w-]{1,64})[/\\]hook\.json[ \t]*$/m)?.[1];
}

export function ambientHookSummary(text: string, truncatedTitle = false) {
  if (!text.startsWith(HOOK_MESSAGE_PREFIX)) return text;
  const end = text.lastIndexOf(HOOK_GUIDE_SEPARATOR);
  // Sidebar previews stop at 512 characters and trim trailing whitespace
  // before adding an ellipsis, including newlines in a partial separator.
  // Both truncateRunLabel and the backend leave an exact fit unchanged.
  const clipped = truncatedTitle && text.endsWith("…") &&
    Array.from(text.slice(0, 512 * 2)).length >= 512 - HOOK_GUIDE_SEPARATOR.length;
  if (end < 0) return clipped ? text.slice(HOOK_MESSAGE_PREFIX.length).replace(/\n\n-{1,3}…$/, "…") : text;
  if (!clipped && !authoredHookId(text)) return text;
  return text.slice(HOOK_MESSAGE_PREFIX.length, end);
}
