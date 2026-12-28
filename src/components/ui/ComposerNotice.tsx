import { X } from "lucide-react";
import { usePresence } from "motion/react";
import { useLayoutEffect, useRef } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
import { t } from "../../i18n";
import type { ExtensionUIRequest, PluginTextSource } from "../../services/composerCommands";
import { PluginText } from "./prompt-input/PluginLabel";
import "./composer-commands.css";

export function ComposerNotice({ text, severity = "info", onClose }: {
  text: PluginTextSource; severity?: ExtensionUIRequest["notifyType"]; onClose: () => void;
}) {
  const error = severity === "error";
  const ref = useRef<HTMLDivElement>(null);
  const [present, remove] = usePresence();
  const finish = useStableCallback(() => remove?.());
  useLayoutEffect(() => {
    const row = ref.current;
    if (present || !row) return;
    const group = row.parentElement;
    const panel = row.closest<HTMLElement>(".prompt-session-panel");
    if (!group || !panel || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      queueMicrotask(finish);
      return;
    }
    const alone = group.childElementCount === 1;
    const timing = { duration: 160, easing: "cubic-bezier(0.4, 0, 0.2, 1)", fill: "forwards" } as const;
    // Clip the last receipt against the editor edge. With siblings, take back
    // just this row's space and its gap without shrinking the text.
    const animation = alone
      ? panel.animate([
          { height: `${panel.getBoundingClientRect().height}px`, opacity: getComputedStyle(panel).opacity },
          { height: "0px", opacity: 0 },
        ], timing)
      : row.animate([
          { opacity: 1, marginTop: "0px", clipPath: "inset(0% 0 0)" },
          { opacity: 0, marginTop: `-${row.getBoundingClientRect().height + parseFloat(getComputedStyle(group).rowGap)}px`,
            clipPath: "inset(100% 0 0)" },
        ], timing);
    // Never hide a new question or completions behind an outgoing receipt.
    const observer = new MutationObserver(finish);
    observer.observe(group, { childList: true });
    animation.onfinish = animation.oncancel = finish;
    return () => {
      observer.disconnect();
      animation.onfinish = animation.oncancel = null;
      animation.cancel();
    };
  }, [present, finish]);
  return <div ref={ref} inert={!present} className={`prompt-command-notice${error ? " is-error" : ""}`}
    data-severity={severity} role={present ? (error ? "alert" : "status") : undefined}>
    <pre dir="auto"><PluginText value={text} links /></pre>
    <button type="button" className="prompt-command-notice-close" onClick={onClose} aria-label={t("关闭提示")}><X size={13} /></button>
  </div>;
}
