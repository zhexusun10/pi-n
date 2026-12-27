import { join } from 'node:path';
import { bundled } from './extension-manifest.mjs';
import { extensionLoaderModules, type ExtensionFactory } from './pi-compat.ts';

const pollWindowMs = 24 * 60 * 60_000;

// pi-continuity has no flag for unguided polling. Override only its policy
// module in a private loader; the package still owns all waits and retries.
export const continuity: ExtensionFactory = async pi => {
  const [{ createJiti }, { VIRTUAL_MODULES }] = await extensionLoaderModules();
  const options = { moduleCache: false, tsconfigPaths: true, virtualModules: VIRTUAL_MODULES };
  const loader = createJiti(import.meta.url, options);
  const policy = await loader.import<typeof import('../node_modules/pi-continuity/lib/continuity.ts')>(
    join(bundled.continuity.directory, 'lib/continuity.ts'));
  // Keep the package's extra grace period after an exhausted window.
  const graceMs = policy.EXTENDED_USAGE_POLL_WINDOW_MS - policy.USAGE_POLL_WINDOW_MS;
  const jiti = createJiti(import.meta.url, {
    ...options,
    virtualModules: { ...VIRTUAL_MODULES, '../lib/continuity.ts': {
      ...policy,
      USAGE_POLL_WINDOW_MS: pollWindowMs,
      EXTENDED_USAGE_POLL_WINDOW_MS: pollWindowMs + graceMs,
    } },
  });
  const factory = await jiti.import<ExtensionFactory>(bundled.continuity.path, { default: true });
  await factory(pi);
};
