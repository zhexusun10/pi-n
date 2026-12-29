import { t } from "../i18n";
import React, { useState } from "react";
import { AnimatePresence } from "motion/react";
import type { Config, ModelRole } from "../types";
import type { ProviderCatalog } from "../services/providerAuth";
import { availableCatalogModels, modelRoles, normalizeModelThinkingLevels, resolveModelThinkingLevel, roleModelConfig, thinkingLevelLabel, updateRoleModelConfig } from "../modelConfig";
import { LazyScopedModelsModal } from "./modals/lazyDialogs";
import { SettingsSelect } from "./ui/SettingsSelect";

export function roleModelFields(config: Config, catalog?: ProviderCatalog, directConversation = false) {
  const draft = normalizeModelThinkingLevels(config, catalog, directConversation);
  const isHidden = (key: string) => catalog?.hiddenModels?.includes(key) || catalog?.models.some(model => `${model.provider}/${model.id}` === key && model.hidden);
  const available = availableCatalogModels(catalog).map(item => {
    const value = `${item.provider}/${item.id}`;
    return { value, label: item.name || item.id, description: value, valueDetail: item.provider };
  });
  const nodeDefault = available.find(item => item.value === draft.model);
  const roles = directConversation ? modelRoles.filter(role => role.id === "nodeAgent") : modelRoles;
  const fields = roles.map(role => {
    const model = draft.roleModels?.[role.id]?.model || (role.id === "nodeAgent" ? draft.model : "");
    const missing = model && !available.some(item => item.value === model);
    // Capabilities follow the saved/inherited model, not an environment override.
    const settings = roleModelConfig(draft, role.id);
    const levels = catalog?.models.find(item => `${item.provider}/${item.id}` === settings.model)?.thinkingLevels ?? [];
    const level = settings.thinkingLevel;
    return {
      role,
      model: {
        value: model,
        disabled: !available.length,
        options: [
          role.id === "nodeAgent"
            ? { value: "", label: t("请选择可用模型") }
            : { value: "", label: t("使用 Node 默认模型"), valueDetail: nodeDefault?.label, description: nodeDefault?.label },
          ...(missing ? [{ value: model, disabled: true, label: isHidden(model) ? t("当前已选模型已隐藏")
            : `${catalog ? t("已选模型不可用：") : t("当前模型：")}${model}` }] : []),
          ...available,
        ],
      },
      thinking: {
        value: level,
        disabled: levels.length <= 1,
        options: [
          ...(levels.includes(level) ? [] : [{ value: level, label: thinkingLevelLabel(level), disabled: true }]),
          ...levels.map(value => ({ value, label: thinkingLevelLabel(value) })),
        ],
      },
    };
  });
  return { draft, available, fields, isHidden };
}

export function RoleModelSettings({ config, setConfig, catalog, envOverrides = {}, busy, directConversation = false }: {
  config: Config;
  setConfig: React.Dispatch<React.SetStateAction<Config>>;
  catalog?: ProviderCatalog;
  envOverrides?: Record<string, string>;
  directConversation?: boolean;
  busy: boolean;
}) {
  const [scopedModelsOpen, setScopedModelsOpen] = useState(false);
  const { available, fields, isHidden } = React.useMemo(() => roleModelFields(config, catalog, directConversation), [config, catalog, directConversation]);
  const displayOverride = (role: ModelRole, { model, thinkingLevel }: ReturnType<typeof roleModelConfig>) => {
    if (!model) return t("未设置模型");
    const selected = catalog?.models.find(item => `${item.provider}/${item.id}` === model);
    return `${isHidden(model) ? t("当前已选模型已隐藏") : model} · ${resolveModelThinkingLevel(role, thinkingLevel, selected)}`;
  };

  return (
    <div className="role-model-settings settings-group-surface" aria-busy={!catalog && busy}>
      <AnimatePresence>
        {scopedModelsOpen && <LazyScopedModelsModal key="scoped-models-modal" onClose={() => setScopedModelsOpen(false)} />}
      </AnimatePresence>
      {!catalog && !busy && <p className="role-model-note" role="status">{t("模型列表暂不可用，请在上方刷新 Provider 状态。")}</p>}
      {catalog && available.length === 0 && <p className="role-model-note" role="status">{catalog.models.some(model => model.available)
        ? t("所有可用模型均已隐藏，可在管理可见模型中恢复显示。")
        : t("暂无可用模型，请先在上方登录 Provider 或绑定 API Key，然后刷新状态。")}</p>}
      {fields.map(({ role, model, thinking }) => {
        const effective = roleModelConfig(config, role.id, envOverrides);
        const override = envOverrides[role.id] || envOverrides[`${role.id}Thinking`];
        const hidden = isHidden(effective.model);
        const unavailable = !!catalog && !!effective.model && !hidden && !available.some(item => item.value === effective.model);
        return (
          <section className="role-model-group" key={role.id} aria-label={t("{0} 模型配置", role.label)}>
            <div className="role-model-heading">
              <h5>{role.label}</h5>
              <p>{role.description}</p>
            </div>
            <div className="form-grid">
              <label className="form-field">
                <span>{t("模型")}</span>
                <SettingsSelect label={t("模型")} menuClassName="settings-model-menu" {...model} disabled={busy || model.disabled} onChange={value => {
                  setConfig(prev => normalizeModelThinkingLevels(updateRoleModelConfig(prev, role.id, { model: value }), catalog, directConversation));
                }} />
              </label>
              <label className="form-field">
                <span>{t("思维等级")}</span>
                <SettingsSelect label={t("思维等级")} {...thinking} disabled={busy || thinking.disabled} onChange={value => {
                  setConfig(prev => normalizeModelThinkingLevels(updateRoleModelConfig(prev, role.id, { thinkingLevel: value }), catalog, directConversation));
                }} />
              </label>
            </div>
            {(override || !effective.model) && (
              <small className="role-model-warning">
                {override
                  ? `${t("环境变量覆盖：")}${displayOverride(role.id, effective)}`
                  : t("未设置模型")}
              </small>
            )}
            {hidden && <small className="role-model-warning">{t("已选模型被全局隐藏；现有配置保持不变，可在管理可见模型中恢复显示。")}</small>}
            {unavailable && <small className="role-model-warning">{t("当前使用的模型不可用，请先认证对应 Provider 或重新选择可用模型。")}</small>}
            {!directConversation && role.id === "nodeAgent" && (envOverrides.merger || envOverrides.mergerThinking) && (
              <small className="role-model-warning">
                {t("Merger 环境变量覆盖：")}{displayOverride("nodeAgent", roleModelConfig(config, "merger", envOverrides))}
              </small>
            )}
          </section>
        );
      })}
      <div className="role-model-footer">
        {catalog && <span>{t("已显示 {0} 个模型", available.length)}</span>}
        <button type="button" className="secondary scoped-models-button" disabled={busy} onClick={() => setScopedModelsOpen(true)}>
          {t("管理可见模型")}
        </button>
      </div>
    </div>
  );
}
