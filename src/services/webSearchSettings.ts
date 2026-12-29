import { jsonRequest } from './apiClient';

export type SearchProviderId = 'parallel' | 'octen' | 'keenable' | 'exa' | 'perplexity' | 'deepseek';
export interface SearchProvider {
  id: SearchProviderId;
  name: string;
  fetch: boolean;
  source: 'local' | 'environment' | 'global' | null;
  enabled: boolean;
  available: boolean;
  selectable: boolean;
  public: boolean;
}
export interface WebSearchSettings {
  providers: SearchProvider[];
  locked: SearchProviderId | null;
  blocked: boolean;
  publicAllowed: boolean;
  search: string | null;
  fetch: string | null;
}
export type SearchChange =
  | { action: 'public'; value: boolean }
  | { action: 'save_key'; provider: SearchProviderId; value: string }
  | { action: 'remove_key'; provider: SearchProviderId }
  | { action: 'preferred_provider'; value: SearchProviderId | null };

export const readSearchSettings = (signal?: AbortSignal) => jsonRequest('pi_extensions',
  { version: 1, operation: 'web_search_settings' }, { signal });

export const configureSearch = (change: SearchChange) => jsonRequest('pi_extensions',
  { version: 1, operation: 'configure_web_search', change }, { revalidateReplay: (_, signal) => readSearchSettings(signal) });
