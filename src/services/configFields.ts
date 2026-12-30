import { MODEL_ROLES, THINKING_LEVELS } from "../../engine/contracts/run-vocabulary.generated";
import { defaultConfig, DEFAULT_ROLE_MODELS, DEFAULT_THINKING, type Config, type DirectConfig, type RoleModelConfig, type ThinkingLevel } from "../types";

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const thinkingLevels = new Set<string>(THINKING_LEVELS);
const modelRoles = new Set<string>(MODEL_ROLES);
const isThinkingLevel = (value: unknown): value is ThinkingLevel => typeof value === "string" && thinkingLevels.has(value);

// Empty means inherit. For explicit selections keep the entire suffix,
// since either the provider (including URLs) or model can contain slashes.
export function validModel(value: unknown, providerId?: string): value is string {
  if (typeof value !== "string") return false;
  if (value === "") return true;
  const provider = providerId ?? value.split("/", 1)[0];
  return !!provider.trim() && value.startsWith(`${provider}/`) && !!value.slice(provider.length + 1).trim();
}

/** Opening a Direct conversation never transfers graph preferences or a
 * Planner profile. Keep the saved defaults and optional Node overrides
 * separate, including inherited fields that a later model change may use. */
export function directConfig({ repository, model, thinkingLevel, roleModels }: Config | DirectConfig): DirectConfig {
  const node = roleModels?.nodeAgent;
  return {
    repository, model, thinkingLevel,
    ...(node && { roleModels: { nodeAgent: {
      model: node.model, ...(node.thinkingLevel !== undefined && { thinkingLevel: node.thinkingLevel }),
    } } }),
  };
}

export function validDirectProfile(value: unknown, repository = false) {
  if (!record(value) || !validModelProfile(value) ||
      Object.keys(value).some(key => key !== "model" && key !== "thinkingLevel" && key !== "roleModels" &&
        !(repository && key === "repository"))) return false;
  if (value.roleModels === undefined) return true;
  const roles = value.roleModels;
  if (!record(roles) || Object.keys(roles).some(role => role !== "nodeAgent")) return false;
  const node = roles.nodeAgent;
  return node === undefined || (record(node) && Object.keys(node).every(key => key === "model" || key === "thinkingLevel"));
}

export function validDirectConfig(value: unknown): value is DirectConfig {
  return record(value) && typeof value.repository === "string" && validDirectProfile(value, true);
}

export function settingsFields(value: unknown): Partial<Config> | null {
  if (!record(value)) return null;
  const result: Partial<Config> = {};
  if (typeof value.repository === "string") result.repository = value.repository;
  if (validModel(value.model)) result.model = value.model;
  if (isThinkingLevel(value.thinkingLevel)) result.thinkingLevel = value.thinkingLevel;
  for (const key of ["maxParallel", "maxFeedback"] as const) {
    if (typeof value[key] === "number" && Number.isSafeInteger(value[key]) && value[key] >= 0) result[key] = value[key];
  }
  for (const key of ["autoApprove", "postTaskReview", "isolatedWorkspacesEnabled", "feedbackEnabled"] as const) {
    if (typeof value[key] === "boolean") result[key] = value[key];
  }
  if (record(value.roleModels)) {
    const roles: NonNullable<Config["roleModels"]> = {};
    for (const role of MODEL_ROLES) {
      const model = value.roleModels[role];
      if (!record(model)) continue;
      const settings: RoleModelConfig = { model: validModel(model.model) ? model.model : "" };
      if (isThinkingLevel(model.thinkingLevel)) settings.thinkingLevel = model.thinkingLevel;
      else if ("thinkingLevel" in model) settings.thinkingLevel = DEFAULT_THINKING[role];
      if (settings.model || settings.thinkingLevel) roles[role] = settings;
    }
    if (Object.keys(roles).length) result.roleModels = roles;
  }
  return result;
}

// Only preferences default field by field. A Run's recorded configuration
// must instead pass wire validation unchanged. The opaque execution environment
// is owned by the backend, never restored from localStorage.
export function settingsDefaults(value: unknown): Config {
  const saved = settingsFields(value);
  // A valid shared level without role overrides is an explicit inherited profile.
  const roleModels = saved?.thinkingLevel ? saved.roleModels : {
    planner: { ...DEFAULT_ROLE_MODELS.planner, ...saved?.roleModels?.planner },
    nodeAgent: { ...DEFAULT_ROLE_MODELS.nodeAgent, ...saved?.roleModels?.nodeAgent },
  };
  return { ...defaultConfig, ...saved, roleModels,
    ...(record(value) && record(value.environment) && { environment: value.environment }) };
}

export function validRoleProfile(value: unknown) {
  return record(value) && typeof value.model === "string" &&
    (value.thinkingLevel === undefined || isThinkingLevel(value.thinkingLevel));
}

export function validModelProfile(value: unknown) {
  return record(value) && typeof value.model === "string" && isThinkingLevel(value.thinkingLevel) &&
    (value.roleModels === undefined || (record(value.roleModels) &&
      Object.entries(value.roleModels).every(([role, profile]) =>
        modelRoles.has(role) && validRoleProfile(profile))));
}
