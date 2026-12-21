import { releaseRetries } from './session-owner.ts';
import { sharedStartup } from './session-startup.ts';
import type { SettingsManager, InlineExtension } from './pi-compat.ts';

// SettingsManager rebuilds its effective settings on every save, even in
// the middle of a request. Keep the host budget on this manager's read
// boundary, never on the SettingsManager prototype or in a settings file.
const budget = { enabled: true, maxRetries: 5, baseDelayMs: 2000, maxAgentDelayMs: 2000 };

export const executionRetryPolicy = {
  name: 'pi-n-retry', hidden: true,
  factory(pi) {
    pi.on('session_shutdown', (event, ctx) => {
      if (event.reason !== 'reload') releaseRetries(ctx);
    });
  },
} satisfies InlineExtension;

// File extensions receive session_start before inline extensions. Bind the
// CLI policy before Pi notifies either, leaving independent SDK sessions alone.
export function createExecutionRetries(settings: SettingsManager) {
  let current: { claim: ReturnType<typeof sharedStartup>; restore(): void } | undefined;
  function release() {
    const previous = current;
    current = undefined;
    previous?.restore();
  }
  return {
    bind() {
      if (!current) {
        const restore = install(settings);
        // A rejected bind can finish draining after shutdown and a new bind.
        const claim = sharedStartup(() => { if (current?.restore === restore) release(); });
        current = { claim, restore };
      }
      return current.claim();
    },
    release,
  };
}

function install(settings: SettingsManager) {
  const { getProviderRetrySettings, getSettings } = settings;
  const policy = {
    getRetryEnabled: () => budget.enabled,
    getRetrySettings: () => ({ ...budget }),
    // Keep Pi's provider timeouts. Only the Agent may retry the request.
    getProviderRetrySettings: () => ({ ...getProviderRetrySettings.call(settings), maxRetries: 0 }),
    getSettings: () => {
      const current = getSettings.call(settings);
      current.retry = { ...current.retry, ...budget, provider: { ...current.retry?.provider, maxRetries: 0 } };
      return current;
    },
  };
  const keys = Object.keys(policy) as (keyof typeof policy)[];
  const previous = keys.map(key => [key, Object.getOwnPropertyDescriptor(settings, key)] as const);
  Object.assign(settings, policy);
  return () => {
    for (const [key, descriptor] of previous) {
      if (settings[key] !== policy[key]) continue;
      if (descriptor) Object.defineProperty(settings, key, descriptor);
      else Reflect.deleteProperty(settings, key);
    }
  };
}
