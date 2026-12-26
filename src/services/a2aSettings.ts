import { jsonRequest } from './apiClient';

export interface A2aView {
  enabled: boolean;
  configFile: string;
  agents: string[] | null;
  serve: string;
  cardUrl: string;
}

export function readA2aSettings(signal?: AbortSignal) {
  return jsonRequest<A2aView>('provider_auth', { version: 1, operation: 'a2a_settings' }, { signal });
}

export function changeA2aAccess(enabled: boolean) {
  return jsonRequest<A2aView>('provider_auth', { version: 1, operation: 'configure_a2a', enabled }, {
    revalidateReplay: (_, signal) => readA2aSettings(signal),
  });
}
