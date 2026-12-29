import { useEffect, useState, useSyncExternalStore } from "react";
import { SlidersHorizontal } from "lucide-react";
import { useBackendLifetime } from "../hooks/useBackendLifetime";
import { SettingsRefreshButton } from "./ui/SettingsRefreshButton";
import { SettingsSelect } from "./ui/SettingsSelect";
import { localizeError, t } from "../i18n";
import {
  catalogCodeMode, MCP_AUTO_CODEMODE_ID, OPENAI_CODEMODE_ONLY_ID, piExtensions, type CodeMode, type ProjectMcpCatalog,
} from "../services/piExtensions";

// Settings unmounts on close. Keep only the last successful preview for
// layout continuity; every opening still reads the project's current config.
type McpPreview = { repository: string; backend: AbortSignal; list: ProjectMcpCatalog };
let lastPreview: McpPreview | undefined;

function ProjectMcpServers({ repository, preference }: { repository: string; preference: CodeMode }) {
  const backend = useBackendLifetime();
  const [preview, setPreview] = useState(lastPreview);
  const list = preview?.repository === repository && preview.backend === backend ? preview.list : null;
  const [error, setError] = useState("");
  const [refreshing, setRefreshing] = useState(true);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!repository) return;
    setRefreshing(true);
    const controller = new AbortController();
    piExtensions.projectMcpCatalog(repository, controller.signal).then(
      result => {
        if (controller.signal.aborted || backend.aborted) return;
        lastPreview = { repository, backend, list: result };
        setPreview(lastPreview);
        setError("");
      },
      reason => { if (!controller.signal.aborted) setError(String(reason)); },
    ).finally(() => { if (!controller.signal.aborted) setRefreshing(false); });
    return () => controller.abort();
  }, [repository, backend, revision]);
  const scopes = { global: t("全局 Pi"), dedicated: t("Pi-n 专用"), project: t("当前项目") };
  const modes = {
    codemode: preference === "off" ? t("工具搜索") : "Code Mode",
    deferred: t("工具搜索"), direct: t("直接调用"), hidden: t("已隐藏"),
  };
  return <div className="project-mcp-settings">
    <div className="settings-card-title">
      <h5>{t("当前项目的 MCP 服务")}</h5>
      {repository && <SettingsRefreshButton label={t("刷新 MCP 服务清单")} busy={refreshing}
        onRefresh={() => setRevision(current => current + 1)} />}
    </div>
    {!repository && <p className="section-desc">{t("请选择项目以查看 MCP 服务。")}</p>}
    {error && <p role="alert" className="settings-language-error">{localizeError(error)}</p>}
    {list && <>
        {list.errorCount > 0 && <p role="alert" className="settings-language-error">{t("发现 {0} 个 MCP 配置问题，请检查 mcp.json。", String(list.errorCount))}</p>}
        {preference === "auto" && list.policySource && <p className="section-desc">
          {list.autoEnableCodemode
            ? t("{0} 的 mcp.json 指定自动启用 Code Mode。", scopes[list.policySource])
            : t("{0} 的 mcp.json 指定不自动启用 Code Mode。", scopes[list.policySource])}
        </p>}
        {preference === "auto" && list.needsManualDiscovery && <p role="alert" className="settings-language-error">
          {t("部分工具需要 Code Mode。请手动启用 Code Mode，或在 mcp.json 中将这些工具的 exposure 或 toolExposure 设为 deferred，以便通过工具搜索调用。")}
        </p>}
        {list.servers.length > 0 && <ul className="project-mcp-servers settings-group-surface">
          {list.servers.map(server => <li key={server.name}>
            <span>
              <strong>{server.name}</strong>
              <small>{server.sources.map(source => scopes[source]).join(" → ")} · {modes[server.exposure]}
                {server.hasToolOverrides && <> · {t("工具有单独配置")}</>}
              </small>
            </span>
            <span>{server.enabled ? t("已启用") : t("已停用")}</span>
          </li>)}
        </ul>}
      </>}
    {repository && !list?.servers.length && (list || !error) &&
      <p className="section-desc">{t("此项目没有可列出的 MCP 服务。")}</p>}
  </div>;
}

export function HarnessSettings({ disabled, repository }: { disabled: boolean; repository: string }) {
  const { catalog, changes } = useSyncExternalStore(piExtensions.subscribeSettings, piExtensions.getSettingsSnapshot, piExtensions.getSettingsSnapshot);
  const [loadError, setLoadError] = useState("");
  useEffect(() => {
    let active = true;
    void piExtensions.catalog().catch(error => { if (active) setLoadError(String(error)); });
    return () => { active = false; };
  }, []);
  const value = catalog && catalogCodeMode(catalog);
  const change = changes.get(MCP_AUTO_CODEMODE_ID);
  const requested = change?.codeMode;
  const saving = !!change && !change.error;
  const mode = (saving && requested) || value || "auto";
  const openaiChange = changes.get(OPENAI_CODEMODE_ONLY_ID);
  const savingOpenai = !!openaiChange && !openaiChange.error;
  const openaiOnly = savingOpenai ? openaiChange.enabled : catalog?.openaiCodeModeOnly ?? true;
  const openaiLabel = t("为OpenAI模型开启仅Code Mode");
  const descriptions: Partial<Record<CodeMode, string>> = {
    off: t("禁用脚本调用，默认通过搜索查找 MCP 工具。"),
    auto: t("默认在启用至少一个 MCP 服务时开启。"),
    on: t("可直接调用工具，也可用 JavaScript 组合调用。"),
  };
  const update = (codeMode: CodeMode) => {
    void piExtensions.setEnabled(MCP_AUTO_CODEMODE_ID, codeMode !== "off", { codeMode }).catch(() => {});
  };
  const updateOpenai = (enabled: boolean) => {
    void piExtensions.setEnabled(OPENAI_CODEMODE_ONLY_ID, enabled).catch(() => {});
  };
  return <section className="settings-card" aria-labelledby="harness-settings-title">
    <div className="settings-card-title">
      <SlidersHorizontal size={16} /><h4 id="harness-settings-title">{t("Harness 设置")}</h4>
    </div>
    <p className="section-desc">{t("以下默认设置适用于 Direct 和 Compile 的新会话。")}</p>
    <div className="settings-group-surface" aria-busy={saving || savingOpenai}>
      <div className="settings-toggle-row settings-select-row">
        <span><strong>Code Mode</strong>
          {descriptions[mode] && <small>{descriptions[mode]}</small>}
        </span>
        <SettingsSelect<CodeMode> label="Code Mode" value={mode} disabled={disabled || saving || !value}
          options={[
            { value: "off", label: t("关闭") },
            { value: "auto", label: t("自动") },
            { value: "on", label: t("始终开启") },
            { value: "only", label: t("仅 Code Mode") },
          ]}
          onChange={update} />
      </div>
      {change?.error && <p role="alert" className="settings-language-error">{localizeError(change.error)}{" "}
        {change.retryable && requested && <button type="button" className="secondary" disabled={disabled}
          onClick={() => update(requested)}>{t("重试")}</button>}
      </p>}
      <label className="settings-toggle-row">
        <span><strong>{openaiLabel}</strong></span>
        <input type="checkbox" aria-label={openaiLabel} checked={openaiOnly} disabled={disabled || savingOpenai || !value}
          onChange={event => updateOpenai(event.target.checked)} />
      </label>
      {openaiChange?.error && <p role="alert" className="settings-language-error">{localizeError(openaiChange.error)}{" "}
        {openaiChange.retryable && <button type="button" className="secondary" disabled={disabled}
          onClick={() => updateOpenai(openaiChange.enabled)}>{t("重试")}</button>}
      </p>}
    </div>
    {!catalog && loadError && <p role="alert" className="settings-language-error">{localizeError(loadError)}{" "}
      <button type="button" className="secondary" disabled={disabled}
        onClick={() => void piExtensions.catalog(true).catch(error => setLoadError(String(error)))}>{t("重试")}</button>
    </p>}
    <ProjectMcpServers key={repository} repository={repository} preference={value ?? "auto"} />
  </section>;
}
