// Linked only into Piⁿ's CLI entry. Keep the SDK's public exports intact.
import { createCliSettings } from './pi-compat.ts';
import { createPiNModelRuntime } from './pi-provider-compat.ts';

export { createCliSessionServices as createAgentSessionServices, createCliSession as createAgentSessionFromServices } from './pi-compat.ts';
export const ModelRuntime = { create: createPiNModelRuntime };
export const SettingsManager = { create: createCliSettings };
