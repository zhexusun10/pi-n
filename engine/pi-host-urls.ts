// The CLI resolver and the two independent constructor loaders must agree
// on one ESM identity. Never redirect ordinary SDK or extension imports.
const piSource = new URL('../pi/packages/coding-agent/src/', import.meta.url);
const piModule = (path: string) => new URL(path, piSource).href;
const hostModule = (path: string) => piModule(path) + '?pi-n';

const sessions = 'core/session-manager.ts';
const packages = 'core/package-manager.ts';
export const hostSessions = hostModule(sessions);
export const hostPackages = hostModule(packages);

// Only these import chains lead from Pi's main() to host-owned factories.
// Build the map on CLI startup, not for ACP history or standalone exports.
export function cliLinks() {
  const mainPath = 'main.ts';
  const servicesPath = 'core/agent-session-services.ts';
  const entry = hostModule(mainPath);
  const servicesTarget = piModule(servicesPath);
  const commandTargets = new Set(['core/model-runtime.ts', 'core/settings-manager.ts'].map(piModule));
  const commands = [mainPath, 'cli/auth-check.ts', 'package-manager-cli.ts'];
  const commandUrls = new Set(commands.map(hostModule));
  const paths = [
    ...commands, 'core/agent-session-runtime.ts', 'core/export-html/index.ts',
    'modes/index.ts', 'modes/interactive/interactive-mode.ts', sessions,
    servicesPath, 'core/resource-loader.ts', packages,
  ];
  const scoped = new Map(paths.map(path => [piModule(path), hostModule(path)]));
  return { entry, serviceEntry: hostModule(servicesPath), servicesTarget, commandTargets, commandUrls, scoped };
}
