import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { bundled, declarations } from './extension-manifest.mjs';

export const fastId = bundled.fast.id;

// Persisted IDs are independent of package versions, entry paths and order.
// An explicit false must win even when a new release changes the default.
export function enabledFor(item, overrides, role, extensions = true) {
  if (item.required) return true;
  if (!extensions || (role !== undefined && !item.roles.includes(role))) return false;
  return Object.hasOwn(overrides, item.id) ? overrides[item.id] === true : item.defaultEnabled;
}

export function readExtensionPreferences(directory) {
  try {
    const settings = JSON.parse(readFileSync(join(directory, 'extensions.json'), 'utf8').replace(/^\uFEFF/, ''));
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      return { overrides: {}, webSearch: { keenablePublic: false } };
    }
    const raw = settings.overrides;
    const overrides = raw && typeof raw === 'object' && !Array.isArray(raw)
      ? Object.fromEntries(Object.entries(raw).filter(([, value]) => typeof value === 'boolean'))
      : {};
    for (const { required, id } of declarations) {
      if (required) delete overrides[id];
    }
    // Invalid preferences must not grant permission to send searches publicly.
    const consent = settings.webSearch?.keenablePublic;
    const webSearch = settings.webSearch === undefined ? undefined : { keenablePublic: consent === true };
    const fastScope = ['global', 'session'].includes(settings.fastScope) ? settings.fastScope : undefined;
    const codeMode = ['off', 'auto', 'on', 'only'].includes(settings.codeMode) ? settings.codeMode : undefined;
    return { overrides, fastScope, codeMode, webSearch };
  } catch (error) {
    if (error.code === 'ENOENT') return { overrides: {} };
    if (error instanceof SyntaxError) return { overrides: {}, webSearch: { keenablePublic: false } };
    throw error;
  }
}
