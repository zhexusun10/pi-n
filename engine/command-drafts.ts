// A project-bound home composer is an ordinary Pi RPC session. Only its
// persistence and Run-owned capabilities are withheld until the first send.
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { bindBashOutputDirectory } from './bash-output-path.mjs';
import { resolveAgentDir } from './agent-dir.mjs';
import { executionResources, workspacePolicyName, type ResourcePaths } from './global-extensions.ts';
import { applySourceBinding, clearRunBinding } from './prepared-host.ts';
import { loadPlannerFactory, parsePiArgs, type ExtensionAPI } from './pi-compat.ts';
import { runPiCommandCli } from './pi-cli-services.ts';

// Re-scan on an explicit menu refresh, not on each keystroke or model switch.
// Re-reading an unchanged catalog must not restart stateful extensions.
function catalogStamp({ extensions, skills }: ResourcePaths) {
  const fingerprint = (path: string) => {
    const file = isAbsolute(path) ? statSync(path, { throwIfNoEntry: false }) : undefined;
    return [path, file?.mtimeMs, file?.size];
  };
  return JSON.stringify([extensions.map(fingerprint), skills.map(fingerprint)]);
}

export async function runHomeSession(args: string[]) {
  const cwd = process.cwd();
  const offline = process.env.PI_OFFLINE;
  const role = process.env.PI_N_MODE;
  const planner = role === 'planner';
  const initial = parsePiArgs(args);
  const directory = initial.sessionDir;
  if (!directory || !isAbsolute(directory) || (!planner && role !== 'node') || !initial.sessionId ||
      initial.mode !== 'rpc' || !initial.noSession || initial.projectTrustOverride !== (role === 'node')) {
    throw new Error('Invalid home session');
  }
  clearRunBinding();
  if (!planner) process.env.PI_N_AGENT_KIND = 'serial';
  process.env.PI_N_EXECUTION_KIND = 'source';
  process.env.PI_N_ORIGINAL_ROOT = process.env.PI_N_WORKSPACE_ROOT = process.env.PI_N_SOURCE_ALIAS = cwd;
  const resources = await executionResources(args, resolveAgentDir(), role);
  // The Planner's graph path, authenticated RPC and workspace grants don't
  // exist until admission. Defer only Pi^n's own factories, not user plugins.
  let mount: (() => Promise<void>) | undefined;
  let plannerPath: string | undefined;
  if (planner) {
    const policy = resources.extensionFactories.find(item => item.name === workspacePolicyName);
    if (!policy || typeof policy === 'function') throw new Error('Missing Planner workspace policy');
    const factory: (pi: ExtensionAPI, phase?: 'bound') => void = policy.factory;
    const install = async (pi: ExtensionAPI, phase?: 'bound') => {
      const graph = await loadPlannerFactory(plannerPath!);
      await graph(pi);
      await factory(pi, phase);
    };
    policy.factory = pi => {
      if (plannerPath) return install(pi); // explicit /reload after promotion
      mount = () => install(pi, 'bound');
    };
  }
  let stamp = catalogStamp(resources);
  let pending: ResourcePaths | undefined;
  let initialBinding = true;
  await runPiCommandCli(args, async context => {
    if (!initialBinding) return executionResources(args, resolveAgentDir(), role, undefined, context);
    initialBinding = false;
    return {
      ...resources,
      async refreshPaths(live = context) {
        const paths = pending ?? await resources.refreshPaths(live);
        pending = undefined;
        stamp = catalogStamp(paths);
        return paths;
      },
    };
  }, {
    directory,
    async refresh() {
      const next = await resources.refreshPaths();
      if (catalogStamp(next) === stamp) return false;
      pending = next;
      return true;
    },
    async promote(binding, session) {
      const task = parsePiArgs(applySourceBinding(binding, role, cwd));
      // --offline was only for discovery; the Run inherits the original policy.
      if (offline === undefined) delete process.env.PI_OFFLINE;
      else process.env.PI_OFFLINE = offline;
      if (task.sessionId !== session.sessionId || task.sessionDir !== directory
          || task.sessionId !== process.env.PI_N_ACTIVE_RUN_ID || task.noSession
          || task.projectTrustOverride !== initial.projectTrustOverride
          || task.model !== `${session.model?.provider}/${session.model?.id}`) {
        throw new Error('Home session does not match the Run');
      }
      if (planner) {
        if (!mount || !task.systemPrompt || task.extensions?.length !== 1 || !task.noContextFiles
            || (initial.excludeTools ?? []).join() !== (task.excludeTools ?? []).join()) {
          throw new Error('Invalid Planner home binding');
        }
        const systemPrompt = readFileSync(task.systemPrompt, 'utf8');
        session.resourceLoader.getSystemPrompt = () => systemPrompt;
        plannerPath = task.extensions[0];
        // Registering the graph tools also rebuilds Pi's prompt from the loader.
        await mount();
      } else if (process.env.PI_N_AGENT_KIND !== 'serial' || task.extensions?.length || task.systemPrompt) {
        throw new Error('Only a fresh Direct Run may adopt this session');
      }
      bindBashOutputDirectory(task);
    },
  });
}
