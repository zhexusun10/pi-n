// Global Pi^n model-picker scope, independent of Run model selections.
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { resolveAgentDir } from './agent-dir.mjs';
import { renameWithRetry } from './path-identity.mjs';

const directory = () => resolveAgentDir();
const validId = id => typeof id === 'string' && id.includes('/') && id.trim() === id && id.length <= 2048;

function cacheModes(entries = [], update = false) {
  if (!Array.isArray(entries) || entries.length > 10000) throw new Error('Invalid prompt cache preferences');
  return entries.map(entry => {
    const { provider, id, mode } = entry ?? {};
    if (![provider, id].every(value => typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 2048) ||
        !(mode === 'enabled' || mode === 'disabled' || (update && mode === 'auto'))) {
      throw new Error('Invalid prompt cache key mode');
    }
    return { provider, id, mode };
  });
}

const modelKey = ({ provider, id }) => JSON.stringify([provider, id]);

// Different providers may both have slashes in their IDs. Never infer an
// identity by splitting a display label, and never modify upstream models.json.
export function promptCachePolicy(dir = directory()) {
  const file = join(dir, 'model-visibility.json');
  let revision;
  let modes = new Map();
  return model => {
    if (!['openai-completions', 'openai-responses'].includes(model.api)) return model;
    // Atomic replacement changes the file identity. A parked agent can pick up
    // an edit on the very next request without rotating any other sessions.
    try {
      const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
      const next = stat && `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.size}`;
      if (next !== revision) {
        const keys = stat ? readModelVisibility(dir).promptCacheKeys : undefined;
        modes = new Map((keys ?? []).map(row => [modelKey(row), row.mode]));
        revision = next;
      }
    } catch {
      // Picker settings are optional at inference time. Keep the last good
      // overrides and retry next request; explicit settings reads stay strict.
    }
    if (!modes.size) return model;
    const mode = modes.get(modelKey(model));
    return mode ? { ...model, compat: { ...model.compat, promptCacheKeyMode: mode } } : model;
  };
}

export function readModelVisibility(dir = directory()) {
  let content;
  try { content = readFileSync(join(dir, 'model-visibility.json'), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return { hiddenModels: [] }; throw error; }
  const value = JSON.parse(content.replace(/^\uFEFF/, ''));
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || !Array.isArray(value.hiddenModels) || !value.hiddenModels.every(validId)) {
    throw new Error('Invalid model visibility settings');
  }
  const keys = cacheModes(value.promptCacheKeys);
  return { hiddenModels: [...new Set(value.hiddenModels)], ...(keys.length ? { promptCacheKeys: keys } : {}) };
}

export function saveModelVisibility(changes, reset = false, dir = directory(), cacheChanges = []) {
  if (!Array.isArray(changes) || changes.length > 10000 || changes.some(change =>
    !change || !validId(change.model) || typeof change.hidden !== 'boolean') || typeof reset !== 'boolean') {
    throw new Error('Invalid model visibility update');
  }
  // The Provider/Auth transport serializes writes. Merge only edited entries
  // with the latest file, so independent tabs don't overwrite unrelated edits.
  const current = readModelVisibility(dir);
  const hidden = new Set(reset ? [] : current.hiddenModels);
  const modes = new Map((current.promptCacheKeys ?? []).map(row => [modelKey(row), row]));
  for (const row of cacheModes(cacheChanges, true)) {
    if (row.mode === 'auto') modes.delete(modelKey(row)); else modes.set(modelKey(row), row);
  }
  if (modes.size > 10000) throw new Error('Too many prompt cache preferences');
  for (const change of changes) {
    if (change.hidden) hidden.add(change.model); else hidden.delete(change.model);
  }
  const result = { hiddenModels: [...hidden].sort(), ...(modes.size ? { promptCacheKeys: [...modes.values()] } : {}) };
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = join(dir, 'model-visibility.json');
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(result, null, 2), { mode: 0o600 });
    renameWithRetry(temporary, target);
  } finally {
    try { rmSync(temporary, { force: true }); } catch {}
  }
  return result;
}
