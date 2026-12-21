// Use the pinned extension's preference writer, key store and route availability
// for both Settings and the runtime. Only the credential source crosses IPC.
import { fileURLToPath } from 'node:url';
import { setPublicSearchConsent } from './global-extensions.ts';
import { loadBundledSearchModules } from './web-search.ts';
import { publicConsent, readPiNKeenablePublic } from './search-credentials.mjs';
import type * as Dedicated from '../node_modules/pi-better-web-search/lib/dedicated-config.ts';

export async function webSearchSettings(directory: string, change?: Record<string, unknown>) {
  const { local, raw, preferences, searchLoader } = await loadBundledSearchModules();
  const config = await searchLoader().import<typeof Dedicated>(fileURLToPath(
    new URL('../node_modules/pi-better-web-search/lib/dedicated-config.ts', import.meta.url)));
  const base = raw.readProviderPreferences();
  const consent = () => publicConsent(raw.readProviderPreferences().apis, readPiNKeenablePublic(directory));
  const known = (value: unknown): value is Dedicated.DedicatedProvider =>
    config.DEDICATED_PROVIDERS.includes(value as Dedicated.DedicatedProvider);

  if (change !== undefined) {
    const { action, provider, value } = change;
    let ok: boolean;
    if (action === 'public' && typeof value === 'boolean') {
      // Write consent before releasing an existing CLI override. If the second
      // write fails, the override still governs access and retry is idempotent.
      setPublicSearchConsent(directory, value);
      const apis = { ...base.apis };
      if (value || apis.keenable !== false) delete apis.keenable;
      delete apis.keenableKeyRequired;
      const unchanged = apis.keenable === base.apis?.keenable && apis.keenableKeyRequired === base.apis?.keenableKeyRequired;
      ok = unchanged || raw.writeProviderPreferences({ ...base, apis });
    } else if (action === 'save_key' && known(provider) && typeof value === 'string' && local.isValidApiKey(value.trim())) {
      ok = await local.saveApiKey(provider, value);
      if (ok && base.apis?.[provider] === false) {
        // Return to upstream's key-driven default, even for a previously
        // disabled service. Removing a private key must not grant public access.
        const apis = { ...base.apis };
        delete apis[provider];
        if (provider === 'keenable') apis.keenableKeyRequired = true;
        if (!raw.writeProviderPreferences({ ...base, apis })) {
          throw new Error('Key saved, but the provider could not be enabled. Check settings permissions and retry.');
        }
      }
    } else if (action === 'remove_key' && known(provider)) {
      ok = await local.removeApiKey(provider);
    } else if (action === 'preferred_provider') {
      const available = config.configuredDedicatedProviders(preferences.readProviderPreferences().apis);
      if (config.lockedDedicatedProvider(available)) throw new Error('Search routes are locked');
      if (value !== null && (!known(value) || !available.includes(value))) {
        throw new Error('Provider unavailable for this operation');
      }
      // Pi stores two preferences. Write them together so the single UI
      // choice cannot leave a stale fetch override for a search-only API.
      base.search = value ?? undefined;
      base.fetch = value && config.DEDICATED_INFO[value].fetch ? value : undefined;
      ok = raw.writeProviderPreferences(base);
    } else throw new Error('Invalid web search setting');
    if (!ok) throw new Error('Could not save web search settings');
  }

  const effective = preferences.readProviderPreferences();
  const providers = config.DEDICATED_PROVIDERS.map(id => {
    const state = config.dedicatedState(id, effective.apis);
    const source = state.keySource === 'saved' ? (local.savedApiKey(id) ? 'local' : 'global') : state.keySource ?? null;
    return { id, name: local.LOGIN_LABELS[id], fetch: config.DEDICATED_INFO[id].fetch,
      source, enabled: state.enabled, available: state.available, public: state.available && state.keyless };
  });
  const locked = config.lockedDedicatedProvider(providers.filter(p => p.available).map(p => p.id)) ?? null;
  return { providers, locked, publicAllowed: consent(), search: effective.search ?? null, fetch: effective.fetch ?? null };
}
