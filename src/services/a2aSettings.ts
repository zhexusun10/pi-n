import { jsonRequest } from './apiClient';
import { createIntegrationSettings } from './integrationSettings';

export interface A2aView {
  enabled: boolean;
  configFile: string;
  agents: string[] | null;
  serve: string;
  cardUrl: string;
}

function readA2aSettings(signal?: AbortSignal) {
  return jsonRequest<A2aView>('provider_auth', { version: 1, operation: 'a2a_settings' }, { signal });
}

function changeA2aAccess(enabled: boolean) {
  return jsonRequest<A2aView>('provider_auth', { version: 1, operation: 'configure_a2a', enabled }, {
    revalidateReplay: (_, signal) => readA2aSettings(signal),
  });
}

export const a2aSettings = createIntegrationSettings<A2aView, Pick<A2aView, 'enabled'>>({
  read: readA2aSettings,
  write: ({ enabled }) => changeA2aAccess(enabled),
  preview: (view, patch) => ({ ...view, ...patch }),
});
