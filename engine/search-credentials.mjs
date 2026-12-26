// Read missing search keys from the user's global Pi store. Keep all writes
// in the extension's current agent directory and never copy keys into env vars.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { readExtensionPreferences } from './extension-preferences.mjs';
import { samePath, toHostInput } from './path-identity.mjs';

export const TOP_DEDICATED_SEARCH_PROVIDERS = [
  ['parallel', 'PARALLEL_API_KEY'],
  ['octen', 'OCTEN_API_KEY'],
  ['keenable', 'KEENABLE_API_KEY'],
  ['exa', 'EXA_API_KEY'],
  ['perplexity', 'PERPLEXITY_API_KEY'],
];
const ALL_DEDICATED_PROVIDERS = ['deepseek', 'exa', 'keenable', 'octen', 'parallel', 'perplexity'];

function isValidApiKey(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 8192 && !/[^\x21-\x7e]/.test(value);
}

function readSavedKeyStore(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    if (parsed.version !== 1 || !parsed.keys || typeof parsed.keys !== 'object' || Array.isArray(parsed.keys)) return undefined;
    // Match upstream decodeStore: any invalid provider entry invalidates the store.
    for (const name of ALL_DEDICATED_PROVIDERS) {
      const entry = parsed.keys[name];
      if (entry !== undefined && !isValidApiKey(entry)) return undefined;
    }
    return parsed.keys;
  } catch {
    return undefined;
  }
}

// The pinned reader treats any parse error (including a UTF-8 BOM) as
// "never configured". That is not evidence of consent to public routing.
// Use one decoder for discovery, Settings and execution, and retain the
// extension's atomic writer and key-driven fallback for private providers.
/** @returns {import("../node_modules/pi-better-web-search/lib/preferences.ts").ProviderPreferences} */
export function readSearchPreferences(agentDir) {
  const keyOnly = { version: 1, apis: { keenableKeyRequired: true } };
  try {
    const path = process.env.PI_BETTER_WEB_SEARCH_SETTINGS || join(agentDir, 'better-web-search-settings.json');
    const parsed = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
    if (parsed?.version !== 1) return keyOnly;
    const preferences = { version: 1 };
    for (const phase of ['search', 'fetch']) {
      if (parsed[phase] === undefined) continue;
      if (typeof parsed[phase] !== 'string' || !parsed[phase].trim()) return keyOnly;
      preferences[phase] = parsed[phase];
    }
    if (parsed.apis !== undefined) {
      if (!parsed.apis || typeof parsed.apis !== 'object' || Array.isArray(parsed.apis)) return keyOnly;
      const apis = {};
      for (const name of [...ALL_DEDICATED_PROVIDERS, 'keenableKeyRequired']) {
        if (parsed.apis[name] === undefined) continue;
        if (typeof parsed.apis[name] !== 'boolean') return keyOnly;
        apis[name] = parsed.apis[name];
      }
      if (Object.keys(apis).length) preferences.apis = apis;
    }
    return preferences;
  } catch (error) {
    return error.code === 'ENOENT' ? { version: 1 } : keyOnly;
  }
}

// Apply the default only to an unset preference. Explicit CLI choices take precedence.
export function publicConsent(apis, keenablePublic = true) {
  if (apis?.keenable === false || apis?.keenableKeyRequired === true) return false;
  return apis?.keenable === true || keenablePublic === true;
}

export function publicConsentInDir(agentDir, keenablePublic) {
  return publicConsent(readSearchPreferences(agentDir).apis, keenablePublic);
}

export function readPiNKeenablePublic(agentDir) {
  try {
    const settings = readExtensionPreferences(agentDir);
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return false;
    const search = settings.webSearch;
    if (search === undefined) return undefined;
    if (!search || typeof search !== 'object' || Array.isArray(search)) return false;
    return search.keenablePublic;
  } catch {
    // Unlike a missing file, an unreadable one may contain an opt-out.
    return false;
  }
}

export function hasConfiguredDedicatedSearchApi(credentials, apis) {
  return TOP_DEDICATED_SEARCH_PROVIDERS.some(([provider, env]) =>
    apis?.[provider] !== false && Boolean(credentials.savedApiKey(provider) || process.env[env]?.trim()),
  );
}

export function hasConfiguredDedicatedSearchApiInDir(agentDir, globalDir) {
  const { apis } = readSearchPreferences(agentDir);
  const explicitAuth = process.env.PI_BETTER_WEB_SEARCH_AUTH?.trim();
  const ownAuth = explicitAuth || join(agentDir, 'better-web-search-auth.json');
  const globalAuth = !explicitAuth && process.env.PI_N_ISOLATED_PI_SEARCH !== '1'
    ? resolve(globalDir, 'better-web-search-auth.json')
    : undefined;
  const inheritGlobal = globalAuth && !samePath(globalAuth, ownAuth);
  const ownKeys = readSavedKeyStore(ownAuth);
  const globalKeys = inheritGlobal ? readSavedKeyStore(globalAuth) : undefined;
  return TOP_DEDICATED_SEARCH_PROVIDERS.some(([provider, env]) => {
    if (apis?.[provider] === false) return false;
    if (process.env[env]?.trim()) return true;
    if (ownKeys && isValidApiKey(ownKeys[provider])) return true;
    if (globalKeys && isValidApiKey(globalKeys[provider])) return true;
    return false;
  });
}

export function withInheritedSearchCredentials(upstream) {
  const inheritedApiKey = provider => {
    if (process.env.PI_BETTER_WEB_SEARCH_AUTH?.trim() || process.env.PI_N_ISOLATED_PI_SEARCH === '1') return undefined;
    let directory = toHostInput(process.env.PI_N_GLOBAL_PI_AGENT_DIR || join(homedir(), '.pi', 'agent'));
    if (directory === '~' || /^~[\\/]/.test(directory)) directory = homedir() + directory.slice(1);
    const source = resolve(directory, 'better-web-search-auth.json');
    if (samePath(source, upstream.getCredentialsPath())) return undefined;
    const previous = process.env.PI_BETTER_WEB_SEARCH_AUTH;
    // savedApiKey is synchronous: restore the path before any other IPC job
    // can run. Validation and file parsing stay owned by the pinned extension.
    process.env.PI_BETTER_WEB_SEARCH_AUTH = source;
    try { return upstream.savedApiKey(provider); }
    finally {
      if (previous === undefined) delete process.env.PI_BETTER_WEB_SEARCH_AUTH;
      else process.env.PI_BETTER_WEB_SEARCH_AUTH = previous;
    }
  };
  return {
    ...upstream,
    savedApiKey: provider => upstream.savedApiKey(provider) || inheritedApiKey(provider),
  };
}

// Pi^n's public default yields to a configured top-tier retrieval API.
// Never persist the synthetic flag as an explicit CLI choice.
export function withPiNSearchPreferences(upstream, credentials, getAgentDir) {
  const syntheticApis = new WeakSet();
  return {
    ...upstream,
    readProviderPreferences() {
      const base = upstream.readProviderPreferences();
      // The CLI copies this object, then deletes the chosen provider for
      // Automatic. Keep an own undefined slot even when a key suppresses the
      // public default, so that deletion is distinct from an unrelated edit.
      const apis = { keenable: undefined, ...base.apis };
      if (apis.keenable === undefined && publicConsent(apis, readPiNKeenablePublic(getAgentDir()))
          && !hasConfiguredDedicatedSearchApi(credentials, apis)) {
        apis.keenable = true;
        syntheticApis.add(apis);
      }
      return { ...base, apis };
    },
    writeProviderPreferences(preferences) {
      if (preferences?.apis && !Object.hasOwn(preferences.apis, 'keenable')) {
        // /web-search-api keenable → Automatic means key-only, even after
        // removing a private key. Persist that choice, not a public default.
        return upstream.writeProviderPreferences({
          ...preferences, apis: { ...preferences.apis, keenableKeyRequired: true },
        });
      }
      if (preferences?.apis?.keenable === true && !preferences.apis.keenableKeyRequired) {
        const base = upstream.readProviderPreferences();
        const wasSynthetic = base.apis?.keenable === undefined
          && publicConsent(base.apis, readPiNKeenablePublic(getAgentDir()))
          && !hasConfiguredDedicatedSearchApi(credentials, base.apis);
        if (wasSynthetic) {
          const otherApisChanged = Object.keys({ ...base.apis, ...preferences.apis })
            .some(key => key !== 'keenable' && preferences.apis?.[key] !== base.apis?.[key]);
          if (syntheticApis.has(preferences.apis) || otherApisChanged) {
            const { keenable: _synthetic, ...rest } = preferences.apis;
            return upstream.writeProviderPreferences({
              ...preferences,
              apis: Object.keys(rest).length ? rest : undefined,
            });
          }
        }
      }
      return upstream.writeProviderPreferences(preferences);
    },
  };
}
