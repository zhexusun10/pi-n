import { useEffect, useState } from "react";
import { locale, t } from "../../i18n";
import { historyApi } from "../../services/backend/history";
import { ambientHookSummary } from "../../services/ambientHookMessage";
import { formatManagedAttachmentDisplayLabel } from "../../utils/attachmentPath";
import { SidebarPreview, type PreviewAnchor } from "./SidebarPreview";

const updateTimeFormat = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });

type Preview = { firstPrompt: string; updatedAt: number };

export function RunHoverPreview({ runId, provisionalPrompt, ...anchor }: PreviewAnchor & {
  runId: string;
  provisionalPrompt?: string;
}) {
  const [preview, setPreview] = useState<Preview | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const read = async () => {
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
    };
    void read();
    return () => controller.abort();
  }, [provisionalPrompt, runId]);

  if (!preview) return null;
  const prompt = formatManagedAttachmentDisplayLabel(ambientHookSummary(preview.firstPrompt.trim(), true), 512);
  const updatedAt = new Date(preview.updatedAt);
  return (
    <SidebarPreview {...anchor}>
      <div className="sidebar-run-preview-prompt">{prompt || t("暂无提示词")}</div>
      <div className="sidebar-run-preview-time">
        <span>{t("更新于")}</span>
        <time dateTime={updatedAt.toISOString()}>{updateTimeFormat.format(updatedAt)}</time>
      </div>
    </SidebarPreview>
  );
}
