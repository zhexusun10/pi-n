import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { RequestError } from '@agentclientprotocol/sdk/unstable';
import { resolveAgentDir } from '../agent-dir.mjs';
import { fastId, readExtensionPreferences } from '../extension-preferences.mjs';
import { loadDisabledProviders } from '../provider-auth-adapter.mjs';
import { readModelVisibility } from '../model-visibility.mjs';
import { acpDiscovery, getModelThinkingCapabilities } from '../pi-provider-compat.ts';

const ref = model => `${model.provider}/${model.id}`;
export function key(model) {
  if (!model) return undefined;
  const value = ref(model);
  // T3 discards ids longer than 128 characters. Aliases are wire-only.
  if (value.length <= 128 && value === value.trim() && !model.provider.includes('/')) return value;
  return `pi-n-${createHash('sha256').update(JSON.stringify([model.provider, model.id])).digest('base64url')}`;
}

// Advertise safe, known commands before the first prompt. Dynamic commands are
// refreshed from get_commands when the project's extensions actually run.
function commands(skills, templates) {
  const { overrides } = readExtensionPreferences(resolveAgentDir());
  const names = ['compact', 'reload', 'pi-trim'];
  if (overrides['npm:pi-goal-rail'] !== false) names.push('goal');
  if (overrides['npm:pi-simple-timeout'] !== false) names.push('timeout', 'bg');
  if (overrides['npm:pi-continuity'] !== false) names.push('pi-continuity');
  if (overrides['npm:pi-better-web-search'] !== false) names.push('pi-better-web-search', 'web-search-provider', 'web-search-api');
  if (overrides[fastId]) names.push('fast', 'ultra');
  if (overrides['builtin:mcp'] !== false) names.push('mcp');
  return [...names.map(name => ({ name })), ...templates.map(({ name, description }) => ({ name, description, source: 'prompt' })),
    ...skills.map(skill => ({ source: 'skill', name: `skill:${skill.name}`, description: skill.description }))];
}

export async function discover(cwd, trusted) {
  const global = process.env.PI_N_GLOBAL_PI_AGENT_DIR || join(homedir(), '.pi', 'agent');
  const data = await acpDiscovery(cwd, trusted, global);
  const disabled = loadDisabledProviders();
  const hidden = new Set(readModelVisibility().hiddenModels);
  const models = new Map();
  const availableModels = [];
  for (const model of data.models) {
    if (disabled.has(model.provider) || hidden.has(ref(model))) continue;
    const modelId = key(model);
    const { thinkingLevels: levels, thinkingLevelFallbacks: fallback } = getModelThinkingCapabilities(model);
    // Keep no auth, endpoint or provider header objects in a dormant session.
    models.set(modelId, { modelId, provider: model.provider, id: model.id, input: model.input, levels, fallback,
      preferred: data.modelThinkingLevels[ref(model)] });
    const _meta = levels.length > 1 ? { reasoningEfforts: levels.map(value => ({ value })) } : { supportsReasoningEffort: false };
    availableModels.push({ modelId, name: `${model.name || model.id} (${model.provider})`, _meta });
  }
  if (!models.size) throw RequestError.authRequired(undefined,
    'No visible model. Sign in or enable a model in Piⁿ Settings → Providers.');
  return { models, availableModels, commands: commands(data.skills, data.templates),
    initial: models.get(key(data.initial.model)) ?? models.values().next().value, thinking: data.initial.thinkingLevel };
}
