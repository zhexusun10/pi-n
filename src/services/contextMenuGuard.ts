import { isTauriDesktop } from "./desktopPlatform";

function isEditable(target: EventTarget | null): boolean {
  if (typeof Element === "undefined" || !(target instanceof Element)) return false;
  return Boolean(target.closest("input, textarea, [contenteditable]:not([contenteditable='false'])"));
}

/**
 * The macOS and Windows WebViews would otherwise show browser entries such as
 * Reload or Back on right-click. Suppress them in the desktop client while the
 * app's own menus (which render their own UI) and editable fields (native
 * cut/copy/paste) keep working. Browser mode is left untouched.
 */
export function installDesktopContextMenuGuard(
  target: Pick<Window, "addEventListener" | "removeEventListener"> | null = typeof window !== "undefined" ? window : null,
): () => void {
  if (!target || !isTauriDesktop()) return () => {};
  const onContextMenu = (event: Event) => {
    if (!isEditable(event.target)) event.preventDefault();
  };
  // Capture so a component that stops propagation cannot re-enable the native menu.
  target.addEventListener("contextmenu", onContextMenu, true);
  return () => target.removeEventListener("contextmenu", onContextMenu, true);
}
