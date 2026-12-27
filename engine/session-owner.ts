// Return only runner-scoped queries and actions, never an AgentSession.
import { usesRpc } from './session-transport.ts';
import type { AgentSession, ExtensionAPI, ExtensionContext, ToolDefinition } from './pi-compat.ts';
import type { LoadoutHooks } from './pi-session-compat.ts';
import type { SessionJobs } from './session-jobs.ts';
import { bindCommandActions } from './command-actions.ts';

type Actions = {
  setRpcMode(rpc: boolean): void;
  releaseRetries(): void;
  interceptLoadout(hooks: LoadoutHooks): () => void;
  jobs: Pick<ReturnType<typeof SessionJobs.forSession>, 'bind' | 'stopped'>;
};
type Runtime = ReturnType<AgentSession['resourceLoader']['getExtensions']>['runtime'];
type Command = Parameters<ExtensionAPI['registerCommand']>[1];
type ManagedTool = 'bash' | 'codemode' | 'a2a';

function registration(session: AgentSession, actions: Actions) {
  const definition = (name: ManagedTool): Readonly<ToolDefinition> | undefined => session.getToolDefinition(name);
  let releaseLoadout: (() => void) | undefined;
  return {
    ...actions,
    definition,
    bindLoadout(hooks: LoadoutHooks, reset: () => void) {
      releaseLoadout?.();
      const runtime: Pick<Runtime, 'getActiveTools' | 'setActiveTools' | 'refreshTools'> =
        session.resourceLoader.getExtensions().runtime;
      const restore = actions.interceptLoadout(hooks);
      function dispose() {
        if (releaseLoadout !== dispose) return;
        releaseLoadout = undefined;
        restore();
        reset();
      }
      releaseLoadout = dispose;
      return { runtime, definition, dispose };
    },
    dispose: () => releaseLoadout?.(),
    removeCommand(name: string, handler: Command['handler']) {
      for (const extension of session.resourceLoader.getExtensions().extensions) {
        if (extension.commands.get(name)?.handler === handler) extension.commands.delete(name);
      }
    },
  };
}

type Registry = ExtensionContext['modelRegistry'];
const owners = new WeakMap<Registry, ReturnType<typeof registration>>();

// Pi creates one public registry per runner, including on reload. Index it
// just before session_start, not by the history manager shared by SDK sessions.
export function createSessionOwner(session: AgentSession, actions: Actions) {
  const owner = registration(session, actions);
  let registry: Registry | undefined;
  function dispose() {
    if (registry) owners.delete(registry);
    registry = undefined;
    owner.dispose(); // Direct SDK disposal skips the extension shutdown event.
  }
  function retireReplaced() {
    if (registry && registry !== session.extensionRunner.getModelRegistry()) dispose();
  }
  return {
    bind() {
      retireReplaced();
      if (registry) return;
      bindCommandActions(session.resourceLoader.getExtensions());
      registry = session.extensionRunner.getModelRegistry();
      owners.set(registry, owner);
    },
    retireReplaced,
    dispose,
  };
}

export function syncQueueMode(ctx: ExtensionContext) {
  owners.get(ctx.modelRegistry)?.setRpcMode(usesRpc(ctx));
}

export function releaseRetries(ctx: ExtensionContext) {
  owners.get(ctx.modelRegistry)?.releaseRetries();
}

export function bindRpcJobs(ctx: ExtensionContext, jobs: SessionJobs) {
  owners.get(ctx.modelRegistry)?.jobs.bind(jobs);
}

export function stoppedBackgroundJobs(registry: Registry) {
  return owners.get(registry)?.jobs.stopped;
}

export function toolDefinition(registry: Registry, name: ManagedTool) {
  return owners.get(registry)?.definition(name);
}

export function bindLoadout(ctx: ExtensionContext, hooks: LoadoutHooks, reset: () => void) {
  const owner = owners.get(ctx.modelRegistry);
  if (!owner) throw new Error('Discovery needs a bound Pi session');
  return owner.bindLoadout(hooks, reset);
}

export function removeCommand(ctx: ExtensionContext, name: string, handler: Command['handler']) {
  owners.get(ctx.modelRegistry)?.removeCommand(name, handler);
}
