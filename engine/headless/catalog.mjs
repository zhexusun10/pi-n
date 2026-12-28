import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolveAgentDir } from '../agent-dir.mjs';
import { declarations, extensionRevision } from '../extension-manifest.mjs';
import { enabledFor, readExtensionPreferences } from '../extension-preferences.mjs';
import { loadDisabledProviders } from '../provider-auth-adapter.mjs';
import { readModelVisibility } from '../model-visibility.mjs';
import { acpDiscovery, getModelThinkingCapabilities } from '../pi-provider-compat.ts';

const revision = extensionRevision();
export const commandOwners = new Map(declarations.flatMap(item => item.commands.map(name => [name, item])));
function preferences() {
  if (revision !== extensionRevision()) throw new Error('Pi runtime changed; restart the listener or client');
  return readExtensionPreferences(resolveAgentDir());
}

export function workerSelection() {
  const { overrides, codeMode, webSearch } = preferences();
  return JSON.stringify([overrides, codeMode, webSearch]);
}

export const ref = model => `${model.provider}/${model.id}`;
export const sameModel = (a, b) => a?.provider === b?.provider && a?.id === b?.id;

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
  const models = [];
  for (const model of data.models) {
    if (disabled.has(model.provider) || hidden.has(ref(model))) continue;
    const { thinkingLevels: levels, thinkingLevelFallbacks: fallback } = getModelThinkingCapabilities(model);
    // Keep no auth, endpoint or provider header objects in a dormant session.
    models.push({ provider: model.provider, id: model.id, name: model.name, input: model.input, levels, fallback,
      preferred: data.modelThinkingLevels[ref(model)] });
  }
  if (!models.length) throw Object.assign(new Error('No visible model. Sign in or enable a model in Piⁿ Settings → Providers.'), { authRequired: true });
  const resources = [
    ...data.templates.filter(item => !commandOwners.has(item.name)).map(({ name, description }) => ({ name, description, source: 'prompt' })),
    ...data.skills.map(skill => ({ source: 'skill', name: `skill:${skill.name}`, description: skill.description })),
  ];
  return { models, commands: previewCommands(resources),
    initial: models.find(model => sameModel(model, data.initial.model)) ?? models[0], thinking: data.initial.thinkingLevel };
}
