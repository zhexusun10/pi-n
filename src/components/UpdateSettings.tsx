import React from "react";
import {
  AlertTriangle,
  ArrowUpCircle,
  CheckCircle2,
  Download,
  ExternalLink,
  Info,
  Loader2,
  RotateCw,
  X,
} from "lucide-react";
import { t, locale } from "../i18n";
import {
  formatUpdaterBytes,
  UPDATER_RELEASES_URL,
  type AppUpdaterController,
  type UpdaterErrorInfo,
  type UpdaterProgress,
} from "../services/updater";
import { useAppUpdater } from "../hooks/useAppUpdater";
import { lazySurface } from "./ui/lazySurface";
import { SettingsRefreshButton } from "./ui/SettingsRefreshButton";

function plainReleaseNotes({ content }: { content: string }) {
  return <div className="markdown-content" style={{ whiteSpace: "pre-wrap" }}>{content}</div>;
}

// Keep Settings and install controls usable while Markdown loads or is unavailable.
const ReleaseNotes = lazySurface("MarkdownRenderer", () => import("./MarkdownRenderer"),
  plainReleaseNotes, plainReleaseNotes);

function formatVersion(version: string | null | undefined): string {
  if (!version) return "";
  return version.startsWith("v") ? version : `v${version}`;
}

function formatDate(isoDate: string | null): string | null {
  if (!isoDate) return null;
  const parsed = new Date(isoDate);
  if (Number.isNaN(parsed.getTime())) return isoDate;
  try {
    return new Intl.DateTimeFormat(locale === "zh-CN" ? "zh-CN" : "en-US", {
      year: "numeric",
      month: "short",
      day: "numeric",
    }).format(parsed);
  } catch {
    return isoDate;
  }
}

function formatTimestamp(ms: number | null): string | null {
  if (!ms) return null;
  try {
    return new Intl.DateTimeFormat(locale === "zh-CN" ? "zh-CN" : "en-US", {
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(ms));
  } catch {
    return null;
  }
}

export function localizedUpdaterErrorTitle(error: UpdaterErrorInfo): string {
  switch (error.kind) {
    case "unsigned-unavailable":
      return t("当前平台暂无可安装的签名更新包");
    case "signature":
      return t("更新包签名校验失败");
    case "network":
      return t("无法连接更新服务器");
    case "install":
      return t("安装更新失败");
    case "restart":
      return t("自动重启失败");
    default:
      return error.phase === "download"
        ? t("下载更新失败")
        : t("检查更新失败");
  }
}

export function localizedUpdaterErrorBody(error: UpdaterErrorInfo): string {
  switch (error.kind) {
    case "unsigned-unavailable":
      return t(
        "未签名的 CI 或本地构建不包含可验证的签名更新包，应用启动和正常使用不受影响；您可以前往 GitHub Releases 手动下载安装包。",
      );
    case "signature":
      return t(
        "未能通过内置公钥验证该更新包的签名（或当前构建未配置发布签名公钥），出于安全原因已中止安装。",
      );
    case "network":
      return t("请检查网络连接后重试。");
    case "install":
      return t("未能完成更新包安装，请重试或前往 GitHub Releases 手动更新。");
    case "restart":
      return t("更新已安装，请手动重启 Pi^n 以启用新版本。");
    default:
      return t("请稍后重试，或前往 GitHub Releases 手动下载最新版本。");
  }
}

function DownloadProgress({ progress, cancelling }: { progress: UpdaterProgress; cancelling: boolean }) {
  const { downloadedBytes, totalBytes, percent } = progress;
  return (
    <div className="update-settings-progress-wrap">
      <div className="update-settings-progress-meta">
        <span>
          {cancelling
            ? t("正在取消下载…")
            : percent !== null ? t("正在下载更新… {0}%", percent) : t("正在下载更新…")}
        </span>
        <span className="update-settings-progress-bytes">
          {formatUpdaterBytes(downloadedBytes)}{totalBytes ? ` / ${formatUpdaterBytes(totalBytes)}` : ""}
        </span>
      </div>
      <div
        className="update-settings-progress-track"
        role="progressbar"
        aria-label={t("更新下载进度")}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent ?? undefined}
      >
        <div
          className={`update-settings-progress-fill${percent === null ? " is-indeterminate" : ""}`}
          style={percent !== null ? { width: `${percent}%` } : undefined}
        />
      </div>
    </div>
  );
}

export interface UpdateSettingsProps {
  disabled?: boolean;
  controller?: AppUpdaterController;
}

export const UpdateSettings: React.FC<UpdateSettingsProps> = ({
  disabled = false,
  controller,
}) => {
  const { snapshot, checkForUpdates, installAndRestart, cancelDownload, restartApp } = useAppUpdater({ controller });
  const { status, availableUpdate: update, error, progress } = snapshot;
  const checking = status === "checking";
  const downloading = status === "downloading" || status === "cancelling";
  const installed = status === "ready-to-restart" || status === "restarting";
  const busy = checking || downloading || status === "installing" || installed;
  const versionText = formatVersion(snapshot.currentVersion ?? update?.currentVersion);
  const checkedTime = formatTimestamp(snapshot.lastCheckedAt);
  const formattedDate = formatDate(update?.date ?? null);
  const upToDate = snapshot.lastCheckedAt !== null && !update && !error;

  return (
    <section className="settings-card update-settings" aria-labelledby="update-settings-title">
      <div className="settings-card-title">
        <ArrowUpCircle size={16} aria-hidden="true" />
        <h4 id="update-settings-title">{t("应用更新")}</h4>
        <a className="update-settings-releases" href={UPDATER_RELEASES_URL} target="_blank" rel="noopener noreferrer">
          GitHub Releases <ExternalLink size={12} aria-hidden="true" />
        </a>
      </div>

      <div className="settings-group-surface">
        <div className="settings-path-box">
          <div className="settings-path-meta" role="status" aria-busy={checking}>
            <strong>
              {snapshot.supported ? "Pi^n" : t("当前为浏览器模式")}
              {versionText && <span data-testid="updater-current-version"> {versionText}</span>}
            </strong>
            <span className="settings-path-label update-settings-summary">
              {!snapshot.supported ? (
                t("应用内更新仅在 Pi^n 桌面端中可用，可在 GitHub Releases 下载桌面安装包。")
              ) : (
                <>
                  {upToDate && <span><CheckCircle2 size={13} aria-hidden="true" />{t("当前已是最新版本")}</span>}
                  <span>{t("上次检查：{0}", checkedTime ?? "—")}</span>
                </>
              )}
            </span>
          </div>
          {snapshot.supported && (
            <SettingsRefreshButton
              className="settings-path-copy-btn update-settings-check-btn"
              label={t("检查更新")}
              busy={checking}
              disabled={disabled || busy}
              onRefresh={() => void checkForUpdates({ silent: false })}
            />
          )}
        </div>

        {installed && (
          <div className="settings-path-box">
            <div className="settings-path-meta" role="status">
              {status === "restarting" ? (
                <strong>{snapshot.platform === "windows"
                  ? t("已交由 Windows 安装程序更新并重启 Pi^n…")
                  : t("正在重启 Pi^n…")}</strong>
              ) : (
                <>
                  <strong>{t("更新已安装，等待重启")}</strong>
                  <span className="settings-path-label">
                    {error ? localizedUpdaterErrorBody(error) : t("立即重启 Pi^n 以切换到新版本。")}
                  </span>
                  {error?.rawMessage && <p className="update-settings-error-detail">{error.rawMessage}</p>}
                </>
              )}
            </div>
            {status === "ready-to-restart" && (
              <button type="button" className="primary" disabled={disabled} onClick={() => void restartApp()}>
                <RotateCw size={13} aria-hidden="true" />{t("立即重启")}
              </button>
            )}
          </div>
        )}

        {error && !installed && (
          <div className={`settings-path-box update-settings-alert ${error.kind === "unsigned-unavailable" ? "is-warning" : "is-error"}`} role="alert">
            {error.kind === "unsigned-unavailable" ? <Info size={15} aria-hidden="true" /> : <AlertTriangle size={15} aria-hidden="true" />}
            <div className="update-settings-status-body">
              <strong>{localizedUpdaterErrorTitle(error)}</strong>
              <p>{localizedUpdaterErrorBody(error)}</p>
              {error.kind !== "unsigned-unavailable" && <p className="update-settings-error-detail">{error.rawMessage}</p>}
            </div>
          </div>
        )}

        {update && !installed && (
          <>
            <div className="settings-path-box" data-testid="updater-available-panel">
              <div className="settings-path-meta" role="status">
                <strong>{t("发现新版本 Pi^n {0}", formatVersion(update.version))}</strong>
                {formattedDate && <span className="settings-path-label">{t("发布于 {0}", formattedDate)}</span>}
                {snapshot.downloadCancelled && <span className="settings-path-label">{t("已取消下载。您可以随时重试安装。")}</span>}
                {downloading && progress && <DownloadProgress progress={progress} cancelling={status === "cancelling"} />}
                {status === "installing" && (
                  <span className="settings-path-label">
                    {snapshot.platform === "windows"
                      ? t("正在启动 Windows 安装程序，Pi^n 将自动关闭并重启…")
                      : t("正在安装更新并准备重启，请勿关闭 Pi^n…")}
                  </span>
                )}
              </div>
              {downloading ? (
                <button type="button" className="secondary" disabled={disabled || !snapshot.canCancelDownload}
                  aria-busy={status === "cancelling"} onClick={cancelDownload}>
                  <X size={13} aria-hidden="true" />{t("取消下载")}
                </button>
              ) : (
                <button type="button" className="primary" disabled={disabled || busy} onClick={() => void installAndRestart()}>
                  {status === "installing"
                    ? <Loader2 size={13} className="update-settings-spin" aria-hidden="true" />
                    : <Download size={13} aria-hidden="true" />}
                  {snapshot.downloadCancelled || error ? t("重试安装并重启") : t("安装并重启")}
                </button>
              )}
            </div>
            <div className="update-settings-notes">
              <h5>{t("更新日志")}</h5>
              {update.body ? (
                <ReleaseNotes content={update.body} />
              ) : (
                <p>{t("此版本未附带更新说明，可在 GitHub Releases 中查看完整变更记录。")}</p>
              )}
            </div>
          </>
        )}
      </div>
    </section>
  );
};

UpdateSettings.displayName = "UpdateSettings";
