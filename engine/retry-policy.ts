import { sessionFor } from './session-owner.ts';
import { sharedStartup, type Bind } from './session-startup.ts';
import type { AgentSession, InlineExtension } from './pi-compat.ts';

// SettingsManager rebuilds its effective settings on every save, even in
// the middle of a request. Keep the host budget on this manager's read
// boundary, never on the SettingsManager prototype or in a settings file.
const budget = { enabled: true, maxRetries: 5, baseDelayMs: 2000, maxAgentDelayMs: 2000 };

type SessionRetries = { bind: ReturnType<typeof sharedStartup>; release(): void };
const policies = new WeakMap<AgentSession, SessionRetries>();

export const executionRetryPolicy = {
  name: 'pi-n-retry', hidden: true,
  factory(pi) {
    pi.on('session_shutdown', (event, ctx) => {
      // A reload replaces the runner, keeping the session and settings.
      if (event.reason === 'reload') return;
      const session = sessionFor(ctx.sessionManager);
      if (session) releaseExecutionRetries(session);
    });
  },
} satisfies InlineExtension;

// File extensions receive session_start before inline extensions. Bind the
// CLI policy before Pi notifies either, leaving independent SDK sessions alone.
export function bindWithExecutionRetries(session: AgentSession, bind: Bind) {
  return (policies.get(session) ?? install(session)).bind(bind);
}

export function releaseExecutionRetries(session: AgentSession) {
  policies.get(session)?.release();
}

function install(session: AgentSession): SessionRetries {
  const settings = session.settingsManager;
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
  function release() {
    if (policies.get(session) !== binding) return;
    policies.delete(session);
    for (const [key, descriptor] of previous) {
      if (settings[key] !== policy[key]) continue;
      if (descriptor) Object.defineProperty(settings, key, descriptor);
      else Reflect.deleteProperty(settings, key);
    }
  }
  const binding = { bind: sharedStartup(release), release };
  policies.set(session, binding);
  return binding;
}
