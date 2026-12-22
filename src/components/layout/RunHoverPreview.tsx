import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { locale, t } from "../../i18n";
import { historyApi } from "../../services/backend/history";
import { ambientHookSummary } from "../../services/ambientHookMessage";
import { formatManagedAttachmentDisplayLabel } from "../../utils/attachmentPath";

const PREVIEW_DELAY_MS = 350;
const VIEWPORT_GAP = 8;
const updateTimeFormat = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });

type Preview = { firstPrompt: string; updatedAt: number };

export function RunHoverPreview({ id, runId, anchor, provisionalPrompt, onDismiss }: {
  id: string;
  runId: string;
  anchor: HTMLButtonElement;
  provisionalPrompt?: string;
  onDismiss: () => void;
}) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const result = runId.startsWith("pending-")
          ? { firstPrompt: provisionalPrompt ?? "", updatedAt: Number(runId.slice(8)) }
          : await historyApi.conversationPreview(runId, controller.signal);
        if (!controller.signal.aborted && typeof result?.firstPrompt === "string"
          && Number.isFinite(new Date(result.updatedAt).getTime())) {
          setPreview(result);
        }
      } catch {
        // Hovering an unavailable conversation should not interrupt navigation.
      }
    }, PREVIEW_DELAY_MS);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onDismiss();
    };
    const onScroll = (event: Event) => {
      const target = event.target;
      if (target === document || (target instanceof Element && target.contains(anchor))) onDismiss();
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onDismiss);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onDismiss);
    };
  }, [anchor, onDismiss, provisionalPrompt, runId]);

  useLayoutEffect(() => {
    const tooltip = tooltipRef.current;
    if (!tooltip) return;
    const { top, right } = anchor.getBoundingClientRect();
    const left = Math.min(right + VIEWPORT_GAP, window.innerWidth - tooltip.offsetWidth - VIEWPORT_GAP);
    const fittedTop = Math.min(top, window.innerHeight - tooltip.offsetHeight - VIEWPORT_GAP);
    tooltip.style.left = `${Math.max(VIEWPORT_GAP, left)}px`;
    tooltip.style.top = `${Math.max(VIEWPORT_GAP, fittedTop)}px`;
  }, [anchor, preview]);

  if (!preview) return null;
  const prompt = formatManagedAttachmentDisplayLabel(ambientHookSummary(preview.firstPrompt.trim(), true), 512);
  const updatedAt = new Date(preview.updatedAt);
  return createPortal(
    <div ref={tooltipRef} id={id} role="tooltip" className="sidebar-run-preview">
      <div className="sidebar-run-preview-prompt">{prompt || t("暂无提示词")}</div>
      <div className="sidebar-run-preview-time">
        <span>{t("更新于")}</span>
        <time dateTime={updatedAt.toISOString()}>{updateTimeFormat.format(updatedAt)}</time>
      </div>
    </div>,
    document.body,
  );
}
