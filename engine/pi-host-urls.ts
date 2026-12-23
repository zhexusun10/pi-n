// A private ESM identity only for the CLI's path to each host factory. The
// intermediate edges are derived at Pi adoption, never guessed at startup.
import pin from './pi-lock.json' with { type: 'json' };

const piSource = new URL('../pi/packages/coding-agent/src/', import.meta.url);
const piModule = (path: string) => new URL(path, piSource).href;
const hostModule = (path: string) => piModule(path) + '?pi-n';

export const cliSources = {
  main: 'main.ts',
  services: 'core/agent-session-services.ts',
  models: 'core/model-runtime.ts',
  settings: 'core/settings-manager.ts',
  sessions: 'core/session-manager.ts',
  packages: 'core/package-manager.ts',
};

export const hostSessions = hostModule(cliSources.sessions);
export const hostPackages = hostModule(cliSources.packages);

export function cliLinks(bindings: string) {
  const { main, services, models, settings } = cliSources;
  const factories = new Set([services, models, settings]);
  type Link = { url: string; linked: boolean };
  const redirects = new Map<string, Map<string, Link>>();
  for (const [parent, imports] of Object.entries(pin.cliLinks)) {
    const targets = new Map<string, Link>();
    for (const target of imports) {
      targets.set(piModule(target), { url: factories.has(target) ? bindings : hostModule(target), linked: false });
    }
    redirects.set(hostModule(parent), targets);
  }
  const entry = hostModule(main), serviceEntry = hostModule(services);
  if (!redirects.has(entry) || !redirects.has(serviceEntry)) throw new Error('Missing Pi CLI root binding');
  return { entry, serviceEntry, redirects };
}
