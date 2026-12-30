import { t } from "../../../i18n";
import { planningModelRoles, modelRoles, providerIdForModel, roleModelConfig } from "../../../modelConfig";
import type { Config, PlanMode } from "../../../types";
import { validModel } from "../../../services/configFields";
import type { ProviderCatalog } from "../../../services/providerAuth";

/** Validation is synchronous: no draft, navigation or request ownership is
 * claimed until the selected repository and required roles pass together. */
export function openingPreflight(config: Config, mode: PlanMode, env: Record<string, string>,
  status: { repository: string; valid: boolean; error?: string | null } | undefined,
  catalog: ProviderCatalog | null | undefined): { error: string; settings?: boolean } | undefined {
  if (mode === "serial" && config.environment) {
    return { error: t("Direct 仅支持源项目。要使用托管环境，请选择 Compile。") };
  }
  if (!config.repository) return { error: t("请先在左侧工作区选择工作文件夹") };
  if (status?.repository === config.repository && !status.valid) {
    return { error: status.error || t("正在确认项目绑定，请稍后重试。") };
  }
  const required = planningModelRoles(mode).map(role => {
    const model = roleModelConfig(config, role, env).model;
    const label = modelRoles.find(item => item.id === role)!.label;
    return { label, model, providerId: providerIdForModel(model, catalog?.providers ?? []) };
  });
  for (const { label, model, providerId } of required) {
    if (!model) return { settings: true, error: t("请先在设置中配置 {0} 的模型。", label) };
    if (!validModel(model, providerId)) return { settings: true, error: t("{0} 模型标识 \"{1}\" 需使用 provider/model 格式。", label, model) };
  }
  if (!catalog) return;
  for (const { label, providerId } of required) {
    const provider = catalog.providers.find(item => item.id === providerId);
    if (provider && !provider.configured) {
      return { settings: true, error: t("{0} 所选服务商 \"{1}\" 尚未认证，请在设置中配置 API Key 或登录。", label, provider.name || providerId) };
    }
  }
}
