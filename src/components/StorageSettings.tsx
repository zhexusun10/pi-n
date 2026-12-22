import { type RefObject, useEffect, useRef, useState } from "react";
import { useInView, useIsPresent } from "motion/react";
import { Check, Copy, HardDrive } from "lucide-react";
import { SettingsRefreshButton } from "./ui/SettingsRefreshButton";
import { t } from "../i18n";
import type { StorageUsage } from "../services/apiContract.generated";
import { copyTextToClipboard } from "../services/externalLink";
import { settingsApi } from "../services/backend/settings";
import { normalizeWorkspacePath } from "../services/workspaceConversations";
import { formatFileSize } from "../utils/attachmentUtils";

function usageLabel(usage: StorageUsage | null | undefined) {
  if (usage === undefined) return "—";
  if (!usage) return t("无法计算存储占用");
  const total = formatFileSize(usage.dataBytes + usage.workspaceBytes + usage.engineBytes);
  return usage.partial ? t("已统计 {0}，部分文件未计入", total) : t("已用约 {0}", total);
}

export function StorageSettings({ dataPath, scrollRoot }: { dataPath: string; scrollRoot: RefObject<HTMLElement | null> }) {
  const section = useRef<HTMLElement>(null);
  // Start just before the last section scrolls into view, not on every Settings open.
  const nearby = useInView(section, { root: scrollRoot, margin: "0px 0px 400px 0px", once: true });
  const present = useIsPresent();
  const [refreshing, setRefreshing] = useState(true);
  const [usage, setUsage] = useState<StorageUsage | null>();
  const [copied, setCopied] = useState(false);
  const path = normalizeWorkspacePath(dataPath);

  useEffect(() => {
    if (!nearby || !present || !refreshing) return;
    const controller = new AbortController();
    void settingsApi.storageUsage(controller.signal).catch(() => null).then(result => {
      if (controller.signal.aborted) return;
      setUsage(result);
      setRefreshing(false);
    });
    return () => controller.abort();
  }, [nearby, present, refreshing]);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);

  return (
    <section ref={section} className="settings-card" aria-labelledby="storage-settings-title">
      <div className="settings-card-title">
        <HardDrive size={16} />
        <h4 id="storage-settings-title">{t("存储")}</h4>
      </div>
      <div className="settings-group-surface">
        <div className="settings-path-box">
          <div className="settings-path-meta" role="status" aria-busy={refreshing}>
            <strong title={usage ? t("按文件大小估算，实际磁盘占用可能有所不同。") : undefined}>{usageLabel(usage)}</strong>
            <span className="settings-path-label">
              {usage ? t("数据目录 {0} · 独立工作区 {1} · 引擎缓存 {2}", formatFileSize(usage.dataBytes),
                formatFileSize(usage.workspaceBytes), formatFileSize(usage.engineBytes)) : "\u00a0"}
            </span>
          </div>
          <SettingsRefreshButton className="settings-path-copy-btn" label={t("刷新存储占用")}
            busy={refreshing} onRefresh={() => setRefreshing(true)} />
        </div>
        <div className="settings-path-box">
          <div className="settings-path-meta">
            <span className="settings-path-label">{t("数据路径")}</span>
            <div className="settings-data-path-row">
              <code>{path || t("本地系统应用目录")}</code>
            </div>
          </div>
          <button type="button" className={`settings-path-copy-btn${copied ? " is-copied" : ""}`} disabled={!path}
            onClick={() => void copyTextToClipboard(path).then(setCopied)} aria-label={t("复制路径")}>
            {copied ? <Check size={13} /> : <Copy size={13} />}
          </button>
        </div>
      </div>
    </section>
  );
}
