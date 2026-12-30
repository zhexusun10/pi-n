import { THINKING_LEVELS } from "../engine/contracts/run-vocabulary.generated";
import { t } from "./i18n";
import { defaultConfig, DEFAULT_THINKING, type Config, type ConversationModelConfig, type Execution, type ModelRole, type NodeState, type RoleModelConfig, type ThinkingLevel } from "./types";
import type { ProviderCatalog } from "./services/providerAuth";

// Shared by Settings and /model: no result cap, and newer numeric versions
// precede older ones within alphabetically ordered model families.
// Keep each version together so "6 Astra" and "6.3 Astra" compare by
// version before any suffix, rather than by the space versus the dot.
const modelNameParts = /\d+(?:[._-]\d+)*|\D+/g;
const modelVersionCollator = new Intl.Collator("en", { numeric: true });
const modelTextCollator = new Intl.Collator(undefined, { sensitivity: "base" });

function compareModelNames(left: string, right: string): number {
  const leftParts = left.match(modelNameParts) ?? [];
  const rightParts = right.match(modelNameParts) ?? [];
  for (let i = 0; i < Math.min(leftParts.length, rightParts.length); i++) {
    const a = leftParts[i];
    const b = rightParts[i];
    const comparison = /^\d/.test(a) && /^\d/.test(b)
      ? modelVersionCollator.compare(b.replace(/[_-]/g, "."), a.replace(/[_-]/g, "."))
      : modelTextCollator.compare(a, b);
    if (comparison) return comparison;
  }
  return leftParts.length - rightParts.length;
}

export function availableCatalogModels(catalog: ProviderCatalog | null | undefined, includeHidden = false) {
  const hidden = catalog?.hiddenModels === undefined ? null : new Set(catalog.hiddenModels);
  return catalog?.models.filter(model => model.available && (includeHidden || !(hidden
    ? hidden.has(`${model.provider}/${model.id}`) : model.hidden))).sort((a, b) =>
    compareModelNames(a.name || a.id, b.name || b.id) || modelTextCollator.compare(`${a.provider}/${a.id}`, `${b.provider}/${b.id}`)
  ) ?? [];
}

export const modelRoles: Array<{ id: ModelRole; label: string; description: string }> = [
  { id: "nodeAgent", label: "Node", description: t("执行任务，并为其他角色提供默认模型。") },
  { id: "planner", label: "Planner", description: t("拆解需求、规划步骤，建议使用更强的模型。") },
];

export const THINKING_LEVEL_SCALE: readonly ThinkingLevel[] = THINKING_LEVELS;

export function thinkingLevelLabel(level: ThinkingLevel): string {
  switch (level) {
    case "off": return t("关闭");
    case "minimal": return t("最少 (minimal)");
    case "low": return t("低 (low)");
    case "medium": return t("中 (medium)");
    case "high": return t("高 (high)");
    case "xhigh": return t("极高 (xhigh)");
    case "max": return t("最大 (max)");
  }
}

// Unknown capabilities preserve the requested level. Only Pi's catalog can
// tell us whether a remembered choice has an equivalent on this model.
export function supportedThinkingLevel(
  requested: ThinkingLevel,
  levels?: ThinkingLevel[],
  fallbacks?: Partial<Record<ThinkingLevel, ThinkingLevel>>,
): ThinkingLevel | null {
  if (!levels?.length || levels.includes(requested)) return requested;
  const fallback = fallbacks?.[requested];
  return fallback && levels.includes(fallback) ? fallback : null;
}

export function defaultRoleThinkingLevel(
  role: ModelRole,
  levels?: ThinkingLevel[],
  fallbacks?: Partial<Record<ThinkingLevel, ThinkingLevel>>,
): ThinkingLevel {
  const preferred = DEFAULT_THINKING[role];
  const resolved = supportedThinkingLevel(preferred, levels, fallbacks);
  if (resolved) return resolved;
  const supported = THINKING_LEVEL_SCALE.filter(level => levels?.includes(level));
  return supported.filter(level => THINKING_LEVEL_SCALE.indexOf(level) < THINKING_LEVEL_SCALE.indexOf(preferred)).at(-1)
    ?? supported[0] ?? preferred;
}

type ThinkingCapabilities = Pick<ProviderCatalog["models"][number], "thinkingLevels" | "thinkingLevelFallbacks">;

export function resolveModelThinkingLevel(role: ModelRole, level: ThinkingLevel, model?: ThinkingCapabilities): ThinkingLevel {
  return supportedThinkingLevel(level, model?.thinkingLevels, model?.thinkingLevelFallbacks)
    ?? defaultRoleThinkingLevel(role, model?.thinkingLevels, model?.thinkingLevelFallbacks);
}

/** Project one conversation's saved selection onto the shared settings object. */
export function applyModelConfig(config: Config, settings: ConversationModelConfig | null | undefined): Config {
  return {
    ...config,
    model: settings?.model ?? defaultConfig.model,
    thinkingLevel: settings?.thinkingLevel ?? defaultConfig.thinkingLevel,
    roleModels: settings ? settings.roleModels : defaultConfig.roleModels,
  };
}

/** Resolve the provider id in a `provider/model` key, including provider
 * ids that contain a slash. Unknown providers fall back to the first segment. */
export function providerIdForModel(model: string, providers: ReadonlyArray<{ id: string }>): string {
  return providers
    .map(provider => provider.id)
    // A bare provider still owns the key: preflight must flag the missing model.
    .filter(id => !!id && (model === id || model.startsWith(`${id}/`)))
    .sort((left, right) => right.length - left.length)[0]
    ?? model.split("/")[0]
    ?? "";
}

export function roleModelConfig(config: ConversationModelConfig, role: ModelRole | "merger", envOverrides: Record<string, string> = {}): Required<RoleModelConfig> {
  // Merger inherits the effective Node profile field by field, before Pi
  // applies the selected model's capabilities. It is never a saved role.
  const base = role === "merger" ? "nodeAgent" : role;
  const settings = config.roleModels?.[base];
  const override = (suffix: "" | "Thinking") => envOverrides[role + suffix]?.trim()
    || (role === "merger" ? envOverrides[base + suffix]?.trim() : undefined);
  return {
    model: override("") || settings?.model?.trim() || config.model.trim(),
    thinkingLevel: (override("Thinking") as ThinkingLevel | undefined)
      || settings?.thinkingLevel || config.thinkingLevel || DEFAULT_THINKING[base],
  };
}

export function updateRoleModelConfig(config: Config, role: ModelRole, patch: Partial<RoleModelConfig>): Config {
  // Keep omitted fields inherited. Process overrides and capability fallbacks
  // describe execution, not a new model selection.
  const settings = { model: "", ...config.roleModels?.[role], ...patch };
  return {
    ...config,
    ...(role === "nodeAgent" ? { model: patch.model ?? config.model, thinkingLevel: patch.thinkingLevel ?? config.thinkingLevel } : {}),
    roleModels: { ...config.roleModels, [role]: settings },
  };
}

// Project a settings draft using Pi's own clamping results. Unknown capabilities
// leave saved values untouched, including unavailable or retired models.
export function normalizeModelThinkingLevels(config: Config, catalog?: ProviderCatalog, directConversation = false): Config {
  let normalized = config;
  // Read intent from the original config, not the shared level after Node
  // was clamped. An inheriting Planner may support a different set of levels.
  for (const role of ["nodeAgent", "planner"] as const) {
    if (directConversation && role === "planner") continue;
    const settings = roleModelConfig(config, role);
    const model = catalog?.models.find(item => `${item.provider}/${item.id}` === settings.model);
    const thinkingLevel = resolveModelThinkingLevel(role, settings.thinkingLevel, model);
    if (thinkingLevel !== roleModelConfig(normalized, role).thinkingLevel) {
      normalized = updateRoleModelConfig(normalized, role, { thinkingLevel });
    }
  }
  return normalized;
}

export function planningModelRoles(mode: "serial" | "graph"): ModelRole[] {
  return mode === "serial" ? ["nodeAgent"] : ["planner", "nodeAgent"];
}

// A failed attempt's metrics remain historical evidence. Show its saved retry
// selection separately, and only alongside the latest attempt of this node.
export function resolveRetryModelAndThinking(
  execution: Execution | undefined,
  latestExecutionId: string | undefined,
  node: NodeState | undefined,
  config: ConversationModelConfig,
  envOverrides: Record<string, string> = {}
): { model: string; thinkingLevel: ThinkingLevel } | null {
  if (!execution || execution.id !== latestExecutionId || !node?.modelConfig ||
      !["failed", "paused", "blocked"].includes(node.status) ||
      !["failed", "paused"].includes(execution.status)) return null;
  const next = roleModelConfig({
    ...config,
    roleModels: { ...config.roleModels, nodeAgent: node.modelConfig },
  }, "nodeAgent", envOverrides);
  return execution.metrics?.model === next.model && execution.metrics.thinkingLevel === next.thinkingLevel
    ? null : next;
}

export function resolveExecutionModelAndThinking(
  execution: Execution,
  isMerger: boolean,
  config: ConversationModelConfig,
  envOverrides: Record<string, string> = {},
  nodeModelConfig?: RoleModelConfig
): { model: string; thinkingLevel: string } {
  // Durable execution metrics record what actually ran after transcripts are
  // stripped; never substitute the settings newly saved for a future retry.
  const running = execution.status === "running" ? roleModelConfig(
    !isMerger && nodeModelConfig ? { ...config, roleModels: { ...config.roleModels, nodeAgent: nodeModelConfig } } : config,
    isMerger ? "merger" : "nodeAgent", envOverrides,
  ) : undefined;
  return {
    model: execution.metrics?.model || running?.model || t("未设置模型"),
    thinkingLevel: execution.metrics?.thinkingLevel || running?.thinkingLevel || "",
  };
}

