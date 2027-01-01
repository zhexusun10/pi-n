import { useEffect } from "react";
import { useStableCallback } from "./useStableCallback";

// These commands belong to the conversation even when the composer has
// focus. Handle them before the editor forwards keys to a Pi session.
export function useConversationShortcut(key: "f" | "n", action: () => void | false) {
  const run = useStableCallback(action);
  useEffect(() => {
    function keyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.altKey || event.shiftKey ||
          event.metaKey === event.ctrlKey || event.key.toLowerCase() !== key) return;
      if (document.querySelector('dialog[open], [aria-modal="true"]') ||
          (event.target instanceof Element && event.target.closest(".xterm"))) return;
      if (!event.repeat && run() === false) return;
      event.preventDefault();
      event.stopPropagation();
    }
    window.addEventListener("keydown", keyDown, true);
    return () => window.removeEventListener("keydown", keyDown, true);
  }, [key, run]);
}
