import { jsonRequest } from './apiClient';
import { createIntegrationSettings } from './integrationSettings';

export interface RadiusView {
  enabled: boolean;
  status: 'off' | 'connecting' | 'online' | 'retrying' | 'login' | 'denied' | 'failed' | 'build';
  url?: string;
}

function read(signal?: AbortSignal) {
  return jsonRequest('provider_auth', { version: 1, operation: 'radius_settings' }, { signal });
}

export const radiusSettings = createIntegrationSettings<RadiusView, Pick<RadiusView, 'enabled'>>({
  read,
  write: ({ enabled }) => jsonRequest('provider_auth', { version: 1, operation: 'configure_radius', enabled }, {
    revalidateReplay: (_, signal) => read(signal),
  }),
  preview: (_, { enabled }) => ({ enabled, status: enabled ? 'connecting' : 'off' }),
  // Configuration acknowledges the switch before the relay handshake finishes.
  pollDelayMs: view => !view.enabled ? null : view.status === 'connecting' ? 350 : 5000,
});
