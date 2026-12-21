// Adapt only tools the host still owns. Keep live selection separate from
// the declarations captured by a request that is already in flight.
import { sessionFor } from './session-owner.ts';
import {
  interceptLoadout, normalizePath, type LoadoutOptions, type BashToolOptions, type ExtensionAPI,
  type ExtensionContext, type ToolDefinition,
} from './pi-compat.ts';
import { isWorkspaceTool, markWorkspaceTool } from './tool-outcome.ts';

// Pi's settings already reflect project trust. Never reopen settings by cwd.
export function piBashOptions(pi: ExtensionAPI): BashToolOptions {
  const settings = pi.getSettings?.();
  return {
    commandPrefix: settings?.shellCommandPrefix,
    shellPath: settings?.shellPath ? normalizePath(settings.shellPath) : undefined,
  };
}

// Wait for Pi to resolve CLI filters and extension precedence. A rebind may
// replace our own adapter, but never claim another extension's Bash.
export function canAdaptBash(pi: ExtensionAPI, manager?: object) {
  return pi.getAllTools().some(tool => tool.name === 'bash' && tool.sourceInfo.source === 'builtin') ||
    !!manager && isWorkspaceTool(sessionFor(manager)?.getToolDefinition('bash'));
}

// Pi refreshes the whole registry on each registration. An explicit --tools
// allowlist then reactivates every match, even with defaultActive: false.
// Preserve the live selection, including edits made since the last bind.
export function registerWorkspaceAdapter<P extends ToolDefinition['parameters'], D>(
  pi: ExtensionAPI, tool: ToolDefinition<P, D>,
) {
  const selected = pi.getActiveTools?.();
  pi.registerTool(markWorkspaceTool({ ...tool, defaultActive: false }));
  if (!selected) return;
  const active = pi.getActiveTools();
  if (active.length !== selected.length || active.some((name, i) => name !== selected[i])) pi.setActiveTools(selected);
}

export const codeModeEntry = 'pi-n:code-mode';

// An extension can own the name even after initial registration. Only the
// script executor mounted by this host needs its job and Bash adapters.
export function scriptToolOwner(manager: ExtensionContext['sessionManager']) {
  const tool = sessionFor(manager)?.getToolDefinition('codemode');
  if (!tool) return undefined;
  return isWorkspaceTool(tool) ? 'workspace' : 'extension';
}

export function restoreCodeMode(manager: Pick<ExtensionContext['sessionManager'], 'getBranch'>) {
  const saved = manager.getBranch().find(entry => entry.type === 'custom' && entry.customType === codeModeEntry);
  if (saved?.type === 'custom' && (saved.data === 'auto' || saved.data === 'off' || saved.data === 'on' || saved.data === 'only')) return saved.data;
}

// Pi resolves selectedTools *after* all before_agent_start handlers. This
// synchronous boundary is shared by the first request and every continuation.
// Patch only the session that mounted our extension and release it on reload.
export function bindDiscoveryLoadout(ctx: ExtensionContext, select: (names: string[], replaced: boolean) => string[],
  live: (names: string[]) => string[], projected: () => boolean | undefined,
  refresh: (options: LoadoutOptions, replaced: boolean) => void, syncCommand: () => void) {
  const session = sessionFor(ctx.sessionManager);
  if (!session) throw new Error('Code Mode needs a bound Pi session');
  const { runtime } = session.resourceLoader.getExtensions();
  const { getActiveTools, setActiveTools, refreshTools } = runtime;
  const replaced = () => scriptToolOwner(ctx.sessionManager) === 'extension';
  const available = (names: string[]) => {
    if (!names.includes('codemode')) return names;
    const tool = session.getToolDefinition('codemode');
    return tool && tool.exposure !== 'hidden' ? names : names.filter(name => name !== 'codemode');
  };
  // Pi's extension actions present the next selection to other extensions.
  // The session keeps Pi's own executable tools and declaration mask together
  // until the model request has consumed them.
  runtime.getActiveTools = () => {
    const names = getActiveTools();
    if (replaced()) return names;
    const next = live(names);
    return next === names ? names : available(next);
  };
  runtime.setActiveTools = names => {
    setActiveTools(select(names, replaced()));
    syncCommand();
  };
  runtime.refreshTools = () => {
    // A registration may activate a tool matching a CLI allowlist. Keep an
    // unrelated refresh from replacing a pending script activation.
    refreshTools();
    const current = projected();
    if (current !== undefined && !replaced()) {
      const names = getActiveTools();
      if (current !== names.includes('codemode')) setActiveTools(select(names, false));
    }
    syncCommand();
  };
  const release = interceptLoadout(session, options => {
    const external = replaced();
    // Pi ignores excluded and hidden tools even in a forced or restored mode.
    const selected = select(options.selectedTools, external);
    options.selectedTools = external ? selected : available(selected);
    refresh(options, external);
  });
  return () => {
    release();
    Object.assign(runtime, { getActiveTools, setActiveTools, refreshTools });
  };
}

// Pi registers commands before the first prompt and has no unregister API.
// If the final selection disables scripts, withdraw only our own /bg entry.
export function removeScriptJobCommand(ctx: ExtensionContext, handler: Parameters<ExtensionAPI['registerCommand']>[1]['handler']) {
  const session = sessionFor(ctx.sessionManager);
  for (const extension of session?.resourceLoader.getExtensions().extensions ?? []) {
    if (extension.commands.get('bg')?.handler === handler) extension.commands.delete('bg');
  }
}
