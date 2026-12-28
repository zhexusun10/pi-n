// Rust owns the Home role host before any Run exists. It clears
// parent bindings and grants project MCP separately from project extensions.
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { bindBashOutputDirectory } from './bash-output-path.mjs';
import { resolveAgentDir } from './agent-dir.mjs';
import { executionResources, workspacePolicyName, type PreparedExtensions, type ResourcePaths } from './global-extensions.ts';
import { applySourceBinding } from './prepared-host.ts';
import { loadEmbeddedPlanner, parsePiArgs, type ExtensionAPI } from './pi-compat.ts';
import { runPiCli, runPiCommandCli } from './pi-cli-services.ts';
import type { AgentSession } from './pi-compat.ts';
import { decodeMailboxFrame } from './rpc-prompt.ts';
import { overrideMethods } from './contracts/instance-methods.ts';
import { samePath } from './path-identity.mjs';

// Re-scan on an explicit menu refresh, not on each keystroke or model switch.
// Re-reading an unchanged catalog must not restart stateful extensions.
function catalogStamp({ extensions, skills }: ResourcePaths) {
  const fingerprint = (path: string) => {
    const file = isAbsolute(path) ? statSync(path, { throwIfNoEntry: false }) : undefined;
    return [path, file?.mtimeMs, file?.size];
  };
  return JSON.stringify([extensions.map(fingerprint), skills.map(fingerprint)]);
}

export async function runHomeSession(args: string[], prepared?: PreparedExtensions) {
  const cwd = process.cwd();
  const offline = process.env.PI_OFFLINE;
  const role = process.env.PI_N_MODE;
  const planner = role === 'planner';
  const initial = parsePiArgs(args);
  const directory = initial.sessionDir;
  if (!directory || !isAbsolute(directory) || (!planner && role !== 'node') || !initial.sessionId ||
      initial.mode !== 'rpc' || !initial.noSession || initial.projectTrustOverride === undefined ||
      (planner && initial.projectTrustOverride)) {
    throw new Error('Invalid home session');
  }
  if (!planner) process.env.PI_N_AGENT_KIND = 'serial';
  process.env.PI_N_EXECUTION_KIND = 'source';
  process.env.PI_N_ORIGINAL_ROOT = process.env.PI_N_WORKSPACE_ROOT = process.env.PI_N_SOURCE_ALIAS = cwd;
  const resources = await executionResources(args, resolveAgentDir(), role, prepared);
  prepared = undefined;
  const mountPlanner = planner ? deferPlanner(resources, initial) : undefined;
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
      if (mountPlanner) {
        await mountPlanner(task, session);
      } else if (process.env.PI_N_AGENT_KIND !== 'serial' || task.extensions?.length || task.systemPrompt) {
        throw new Error('Only a fresh Direct Run may adopt this session');
      }
      bindBashOutputDirectory(task);
    },
  });
}

type Args = ReturnType<typeof parsePiArgs>;

function deferPlanner(resources: Awaited<ReturnType<typeof executionResources>>, initial: Args) {
  // The Planner's graph path, authenticated RPC and workspace grants don't
  // exist until admission. Defer only Pi^n's own factories, not user plugins.
  let mount: (() => Promise<void>) | undefined;
  let plannerPath: string | undefined;
  const policy = resources.extensionFactories.find(item => item.name === workspacePolicyName);
  if (!policy || typeof policy === 'function') throw new Error('Missing Planner workspace policy');
  const factory: (pi: ExtensionAPI, phase?: 'bound') => void = policy.factory;
  const install = async (pi: ExtensionAPI, phase?: 'bound') => {
    const graph = await loadEmbeddedPlanner(plannerPath!);
    await graph(pi);
    await factory(pi, phase);
  };
  policy.factory = pi => {
    if (plannerPath) return install(pi); // explicit /reload after promotion
    mount = () => install(pi, 'bound');
  };
  return async (task: Args, session: AgentSession) => {
    if (!mount || !task.systemPrompt || task.extensions?.length !== 1 || !task.noContextFiles
        || (initial.excludeTools ?? []).join() !== (task.excludeTools ?? []).join()) {
      throw new Error('Invalid Planner session binding');
    }
    const systemPrompt = readFileSync(task.systemPrompt, 'utf8');
    session.resourceLoader.getSystemPrompt = () => systemPrompt;
    plannerPath = task.extensions[0];
    // Registering the graph tools also rebuilds Pi's prompt from the loader.
    await mount();
  };
}

// A saved session already owns its transcript. Preserve Pi's live extension
// closures while the scheduler prepares the next attempt. Only the authenticated
// host binding may attach the graph factory or replace the node execution ID.
export async function runBetweenAttempts(args: string[]) {
  const cwd = process.cwd();
  const role = process.env.PI_N_MODE;
  const run = process.env.PI_N_ACTIVE_RUN_ID;
  const initial = parsePiArgs(args);
  if (!run || !initial.sessionDir || initial.mode !== 'rpc' ||
      (role !== 'planner' && (role !== 'node' || process.env.PI_N_AGENT_KIND !== 'node'))) {
    throw new Error('Invalid saved session binding');
  }
  let mountPlanner: ReturnType<typeof deferPlanner> | undefined;
  let bound = false;
  await runPiCli(args, {
    initiallyParked: true,
    transport: 'mailbox',
    async discover(context) {
      const resources = await executionResources(args, resolveAgentDir(), role, undefined, context);
      if (role === 'planner') mountPlanner = deferPlanner(resources, initial);
      return resources;
    },
    bindCommands(session) {
      if (bound) return;
      bound = true;
      const { prompt } = session;
      const restore = overrideMethods(session, {
        async prompt(text, options) {
          if (options?.source !== 'rpc') return prompt.call(session, text, options);
          const action = decodeMailboxFrame(text);
          if (action?.kind !== 'promote') return prompt.call(session, text, options);
          if (!action.opening || !session.isIdle) throw new Error('Expected an idle saved session');
          if (role === 'planner') {
            const task = parsePiArgs(applySourceBinding(action.binding, role, cwd));
            if (!mountPlanner || task.sessionId !== session.sessionId || task.sessionDir !== initial.sessionDir ||
                task.projectTrustOverride !== initial.projectTrustOverride || process.env.PI_N_ACTIVE_RUN_ID !== run ||
                task.model !== `${session.model?.provider}/${session.model?.id}`) throw new Error('Planner session changed');
            await mountPlanner(task, session);
            bindBashOutputDirectory(task);
          } else {
            const next = action.binding;
            if (next.run !== run || next.session !== session.sessionId || typeof next.execution !== 'string' ||
                !next.execution || typeof next.feedbackSource !== 'boolean' || typeof next.cwd !== 'string' || !samePath(cwd, next.cwd)) {
              throw new Error('Node session changed');
            }
            process.env.PI_N_NODE_EXECUTION_ID = next.execution;
            process.env.PI_N_FEEDBACK_SOURCE = String(next.feedbackSource);
          }
          restore();
          options.preflightResult?.('handled');
        },
      });
    },
  });
}
