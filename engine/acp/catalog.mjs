import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { RequestError } from '@agentclientprotocol/sdk/unstable';
import { resolveAgentDir } from '../agent-dir.mjs';
import { declarations, extensionRevision } from '../extension-manifest.mjs';
import { enabledFor, readExtensionPreferences } from '../extension-preferences.mjs';
import { loadDisabledProviders } from '../provider-auth-adapter.mjs';
import { readModelVisibility } from '../model-visibility.mjs';
import { acpDiscovery, getModelThinkingCapabilities } from '../pi-provider-compat.ts';

const revision = extensionRevision();
export const commandOwners = new Map(declarations.flatMap(item => item.commands.map(name => [name, item])));
function preferences() {
  if (revision !== extensionRevision()) throw new Error('Pi runtime changed; restart ACP');
  return readExtensionPreferences(resolveAgentDir());
}

export function workerSelection() {
  const { overrides, codeMode, webSearch } = preferences();
  return JSON.stringify([overrides, codeMode, webSearch]);
}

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
export function previewCommands(resources) {
  const { overrides } = preferences();
  const names = ['compact', 'reload'];
  for (const item of declarations) {
    if (enabledFor(item, overrides, 'direct')) names.push(...item.commands);
  }
  if (overrides['builtin:mcp'] !== false) names.push('mcp');
  return [...names.map(name => ({ name })), ...resources];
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
  const resources = [
    ...data.templates.filter(item => !commandOwners.has(item.name)).map(({ name, description }) => ({ name, description, source: 'prompt' })),
    ...data.skills.map(skill => ({ source: 'skill', name: `skill:${skill.name}`, description: skill.description })),
  ];
  return { models, availableModels, commands: previewCommands(resources),
    initial: models.get(key(data.initial.model)) ?? models.values().next().value, thinking: data.initial.thinkingLevel };
}
