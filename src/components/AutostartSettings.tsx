import React, { useId } from "react";
import { AlertTriangle, Info, RefreshCw } from "lucide-react";
import { t } from "../i18n";
import {
  type AutostartController,
  type AutostartDriver,
  type AutostartErrorInfo,
} from "../services/autostart";
import { useAutostart } from "../hooks/useAutostart";
import { isMacosTauriDesktop, isWindowsTauriDesktop } from "../services/desktopPlatform";
import { KeepAwakeSetting } from "./KeepAwakeSetting";

export function localizedAutostartErrorTitle(error: AutostartErrorInfo): string {
  if (error.kind === "unsupported") {
    return t("当前系统不支持登录时自动启动");
  }
  if (error.kind === "permission") {
    return t("没有权限修改系统登录启动项");
  }
  switch (error.phase) {
    case "read":
      return t("无法读取登录时自动启动状态");
    case "enable":
      return t("启用登录时自动启动失败");
    case "disable":
      return t("关闭登录时自动启动失败");
  }
}

export function localizedAutostartErrorBody(error: AutostartErrorInfo): string {
  if (error.kind === "unsupported") {
    return t("当前运行环境未提供可用的自动启动插件或系统接口，未更改系统启动项。");
  }
  if (error.kind === "permission") {
    return t("操作系统拒绝了登录启动项访问；请检查系统登录项权限或安全策略后重试。");
  }
  switch (error.phase) {
    case "read":
      return t("未能从操作系统读取当前登录启动项状态；请重试。");
    case "enable":
      return t("未能向操作系统注册登录启动项，开关已恢复为实际系统状态。");
    case "disable":
      return t("未能从操作系统移除登录启动项，开关已恢复为实际系统状态。");
  }
}

export interface AutostartSettingsProps {
  disabled?: boolean;
  active?: boolean;
  controller?: AutostartController;
  driver?: AutostartDriver;
}

export const AutostartSettings: React.FC<AutostartSettingsProps> = ({
  disabled = false,
  active = true,
  controller,
  driver,
}) => {
  const toggleId = useId();
  const descId = useId();
  const { snapshot, refresh, setEnabled } = useAutostart({
    controller,
    driver,
    active,
  });

  const busy = snapshot.loading || snapshot.updating;
  const checked =
    snapshot.updating && snapshot.pendingTarget !== null
      ? snapshot.pendingTarget
      : snapshot.enabled;
  const toggleDisabled = disabled || !snapshot.loaded;

  return (
    <>
      {!snapshot.supported ? (
        <div className="update-settings-status-row autostart-settings-browser" role="status">
          <Info size={15} aria-hidden="true" />
          <div className="update-settings-status-body">
            <strong>{t("当前为浏览器模式")}</strong>
            <p>
              {t(
                "开机自启动仅在 Pi^n 桌面端（macOS / Windows）中可用。",
              )}
            </p>
          </div>
        </div>
      ) : (
        <>
          <label
            className={`settings-toggle-row${toggleDisabled ? " is-disabled" : ""}`}
            htmlFor={toggleId}
          >
            <span>
              <strong>{t("登录时自动启动")}</strong>
              <small id={descId}>
                {t(
                  "开机登录时自动启动 Pi^n，随时快速进入工作状态。",
                )}
              </small>
            </span>
            <input
              id={toggleId}
              type="checkbox"
              checked={checked}
              disabled={toggleDisabled}
              aria-describedby={descId}
              aria-disabled={busy || undefined}
              aria-busy={busy || undefined}
              data-testid="autostart-toggle"
              onChange={(event) => {
                if (busy) return;
                void setEnabled(event.target.checked);
              }}
            />
          </label>

          {snapshot.error && (
            <div
              className={`update-settings-status-row autostart-settings-alert ${
                snapshot.error.kind === "unsupported" ? "is-warning" : "is-error"
              }`}
              role="alert"
            >
              {snapshot.error.kind === "unsupported" ? (
                <Info size={15} aria-hidden="true" />
              ) : (
                <AlertTriangle size={15} aria-hidden="true" />
              )}
              <div className="update-settings-status-body">
                <strong>{localizedAutostartErrorTitle(snapshot.error)}</strong>
                <p>{localizedAutostartErrorBody(snapshot.error)}</p>
                <p className="update-settings-error-detail">{snapshot.error.rawMessage}</p>
                {snapshot.error.phase === "read" && (
                  <div className="update-settings-actions">
                    <button
                      type="button"
                      className="update-settings-secondary-btn"
                      disabled={disabled || busy}
                      aria-busy={busy}
                      onClick={() => void refresh()}
                    >
                      <RefreshCw size={13} aria-hidden="true" className={busy ? "update-settings-spin" : undefined} />
                      <span>{t("重试")}</span>
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}
          {active && (isMacosTauriDesktop() || isWindowsTauriDesktop()) && (
            <KeepAwakeSetting disabled={disabled} />
          )}
        </>
      )}
    </>
  );
};

AutostartSettings.displayName = "AutostartSettings";
