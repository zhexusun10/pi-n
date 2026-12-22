// Pi CLI admission and host-only module linking. The package manager is
// independent of transcript access; only a CLI launch requires both.
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import {
  CONFIG_DIR_NAME, getAgentDir, SettingsManager, DefaultPackageManager as SdkPackageManager,
  type SettingsManagerCreateOptions,
} from '../pi/packages/coding-agent/src/index.ts';
import { applyAgentDirArg } from '../pi/packages/coding-agent/src/cli/agent-dir-arg.ts';
import { FileSettingsStorage } from '../pi/packages/coding-agent/src/core/settings-manager.ts';
import { migrateKeybindingsConfig } from '../pi/packages/coding-agent/src/core/keybindings.ts';
import { assertCurrentPiSettings, guardPiSettingsStorage, resolveToCwd as resolvePiPath } from './pi-storage-compat.ts';
import { getHostSessionManager, isPiSessionFile } from './pi-history-compat.ts';
import { cliLinks, hostPackages } from './pi-host-urls.ts';
import { resolveAgentDir } from './agent-dir.mjs';

let packages: Promise<typeof SdkPackageManager> | undefined;

export function getHostPackageManager() {
  return packages ??= createHostPackageManager();
}

async function createHostPackageManager() {
  const { DefaultPackageManager }: { DefaultPackageManager: typeof SdkPackageManager } =
    await import(hostPackages);
  if (DefaultPackageManager === SdkPackageManager) throw new Error('Piⁿ requires an isolated Pi package manager');
  // A renamed fallback must fail closed, not silently add an unused method.
  if (typeof DefaultPackageManager.prototype['getLegacyGlobalNpmInstallPath'] !== 'function') {
    throw new Error('Unsupported Pi managed package boundary');
  }
  DefaultPackageManager.prototype['getLegacyGlobalNpmInstallPath'] = () => undefined;
  return DefaultPackageManager;
}

// Catalog and task discovery may read installed resources, never install
// missing packages or take a reference to the host constructor.
export async function resolveInstalledPackages(options: ConstructorParameters<typeof SdkPackageManager>[0]) {
  const DefaultPackageManager = await getHostPackageManager();
  return new DefaultPackageManager(options).resolve(async () => 'skip');
}

// Pi's main() has no service factory option. Link only the CLI and the
// import paths to its manager constructors. Leave SDK, extension, tool and
// provider modules on their ordinary URLs. No hooks remain at execution time.
async function loadHostCli(bindings: string) {
  await Promise.all([getHostSessionManager(), getHostPackageManager()]);
  const { entry, serviceEntry, servicesTarget, commandTargets, commandUrls, scoped } = cliLinks();
  const parents = new Set(scoped.values());
  let linked = false;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const parent = context.parentURL;
      if (!parent || !parents.has(parent) || !specifier.startsWith('.')) return nextResolve(specifier, context);
      const target = new URL(specifier, parent).href;
      if (parent === entry && target === servicesTarget) {
        linked = true;
        return { url: bindings, shortCircuit: true };
      }
      if (commandUrls.has(parent) && commandTargets.has(target)) {
        return { url: bindings, shortCircuit: true };
      }
      const url = scoped.get(target);
      return url ? { url, shortCircuit: true } : nextResolve(specifier, context);
    },
  });
  try {
    // Isolated URLs supply the host managers. The SDK owns both signatures.
    type Sdk = typeof import('../pi/packages/coding-agent/src/index.ts');
    const [cli, services]: [Pick<Sdk, 'main'>, Pick<Sdk, 'createAgentSessionServices'>] = await Promise.all([
      import(entry), import(serviceEntry),
    ]);
    if (!linked) throw new Error('Unsupported Pi CLI session services binding');
    return { main: cli.main, createServices: services.createAgentSessionServices };
  } finally {
    hooks.deregister();
  }
}

// Link only the caller's CLI factory module. Preparation loads code without
// constructing a session, evaluating extensions or selecting a model.
export function linkPiCli(bindings: string) {
  return Promise.all([
    import('../pi/packages/coding-agent/src/cli/setup.ts'),
    loadHostCli(bindings),
  ]);
}

const projectConfigDir = (cwd: string) => join(resolvePiPath(cwd), CONFIG_DIR_NAME);

function checkSettingsFile(path: string) {
  if (!existsSync(path)) return;
  try { assertCurrentPiSettings(JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))); }
  catch (error) {
    // Pi owns syntax and filesystem diagnostics.
    if (!(error instanceof SyntaxError || (error as NodeJS.ErrnoException).code)) throw error;
  }
}

// Package commands and sign-in also use settings without creating a session.
// Put the same guard under every CLI manager's file lock. An approval can
// happen later, after the pre-trust extensions have supplied their decision.
export function createCliSettings(cwd: string, agentDir = getAgentDir(),
  options: SettingsManagerCreateOptions = {}) {
  // Bind the same absolute path as FileSettingsStorage, even if approval is delayed.
  const projectFile = join(projectConfigDir(cwd), 'settings.json');
  if (options.projectTrusted) checkSettingsFile(projectFile);
  const storage = new FileSettingsStorage(cwd, agentDir);
  const settings = SettingsManager.fromStorage(guardPiSettingsStorage(storage, options.projectTrusted === undefined), options);
  const setTrusted = settings.setProjectTrusted.bind(settings);
  settings.setProjectTrusted = trusted => {
    if (trusted && !settings.isProjectTrusted()) checkSettingsFile(projectFile);
    setTrusted(trusted);
  };
  return settings;
}

// Run before Pi's CLI or resource loading. These inputs would otherwise be
// renamed, rewritten or removed by upstream startup migrations.
export function assertCurrentPiDirectories(cwd: string, agentDir: string, projectTrusted = true) {
  agentDir = resolvePiPath(agentDir);
  for (const [directory, readSettings] of [[agentDir, true], [projectConfigDir(cwd), projectTrusted]] as const) {
    // Startup moves commands regardless of project trust. Settings only become
    // input when the SDK is allowed to load their scope.
    if (existsSync(join(directory, 'commands'))) throw new Error('Unsupported Pi commands directory; use prompts/');
    if (readSettings) checkSettingsFile(join(directory, 'settings.json'));
  }
  if (existsSync(agentDir)) for (const name of readdirSync(agentDir).filter(name => name.endsWith('.jsonl'))) {
    if (isPiSessionFile(join(agentDir, name))) {
      throw new Error('Unsupported Pi sessions in agent root; use a new agent directory');
    }
  }
  if (!existsSync(join(agentDir, 'auth.json')) && existsSync(join(agentDir, 'oauth.json'))) {
    throw new Error('Unsupported Pi oauth.json; configure auth.json explicitly');
  }
  if (['fd', 'rg', 'fd.exe', 'rg.exe'].some(name => existsSync(join(agentDir, 'tools', name)))) {
    throw new Error('Unsupported Pi tools directory; configure bin/ explicitly');
  }
  const keybindings = join(agentDir, 'keybindings.json');
  if (existsSync(keybindings)) {
    let config;
    try { config = JSON.parse(readFileSync(keybindings, 'utf8').replace(/^\uFEFF/, '')); }
    catch (error) {
      if (!(error instanceof SyntaxError || (error as NodeJS.ErrnoException).code)) throw error;
    }
    if (config && typeof config === 'object' && !Array.isArray(config) && migrateKeybindingsConfig(config).migrated) {
      throw new Error('Unsupported Pi keybinding names; use current names');
    }
  }
}

// Pi's CLI pre-pass handles repeated overrides, relative paths and the
// separator before parseArgs. Its API sets the environment synchronously;
// only the launcher should keep that binding, never a discovery caller.
export function resolvePiCliInput(args: string[]): { args: string[]; agentDir?: string } {
  if (!args.includes('--agent-dir')) return { args };
  const previous = process.env.PI_CODING_AGENT_DIR;
  try {
    const parsed = applyAgentDirArg(args);
    if (parsed.kind === 'error') throw new Error(parsed.message);
    return { args: parsed.args, agentDir: parsed.agentDir ? resolveAgentDir() : undefined };
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }
}
