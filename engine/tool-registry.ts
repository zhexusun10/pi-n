// Adapt only tools the host still owns. Keep live selection separate from
// the declarations captured by a request that is already in flight.
import { bindLoadout, removeCommand, toolDefinition } from './session-owner.ts';
import type { LoadoutOptions, BashToolOptions, ExtensionAPI, ExtensionContext, ToolDefinition } from './pi-compat.ts';
import { normalizePath } from './pi-storage-compat.ts';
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
export function canAdaptBash(pi: ExtensionAPI, registry?: ExtensionContext['modelRegistry']) {
  return pi.getAllTools().some(tool => tool.name === 'bash' && tool.sourceInfo.source === 'builtin') ||
    !!registry && isWorkspaceTool(toolDefinition(registry, 'bash'));
}

// Pi reactivates every declarable --tools match on *each* registration,
// even with defaultActive: false. Correct that once per batch, never replay
// the old selection: new tools and changes of exposure still belong to Pi.
export function registerWorkspaceAdapters<P extends ToolDefinition['parameters'], D>(
  pi: ExtensionAPI, ...tools: ToolDefinition<P, D>[]
) {
  if (!tools.length) return;
  const active = pi.getActiveTools?.();
  const inactive = active && new Set(pi.getAllTools().filter(tool =>
    (tool.exposure === 'direct' || tool.exposure === 'model-only') && !active.includes(tool.name)).map(tool => tool.name));
  try {
    for (const tool of tools) pi.registerTool(markWorkspaceTool({ ...tool, defaultActive: false }));
  } finally {
    if (inactive?.size) {
      const names = pi.getActiveTools();
      if (names.some(name => inactive.has(name))) pi.setActiveTools(names.filter(name => !inactive.has(name)));
    }
  }
}

export type CodeMode = 'off' | 'auto' | 'on' | 'only';
export const codeModeEntry = 'pi-n:code-mode';

// An extension can own the name even after initial registration. Only the
// script executor mounted by this host needs its job and Bash adapters.
export function scriptToolOwner(registry: ExtensionContext['modelRegistry']) {
  const tool = toolDefinition(registry, 'codemode');
  if (!tool) return undefined;
  return isWorkspaceTool(tool) ? 'workspace' : 'extension';
}

export function restoreCodeMode(manager: Pick<ExtensionContext['sessionManager'], 'getBranch'>) {
  const saved = manager.getBranch().find(entry => entry.type === 'custom' && entry.customType === codeModeEntry);
  if (saved?.type === 'custom' && (saved.data === 'auto' || saved.data === 'off' || saved.data === 'on' || saved.data === 'only')) return saved.data;
}

type Route = 'codemode' | 'tool_search';
export interface McpDiscovery {
  readonly routes: { codemode: boolean; deferred: boolean; auto: boolean } | undefined;
  render(options: LoadoutOptions, route: Route | undefined, listed?: 'only' | 'on'): void;
}

interface Discovery {
  readonly mode: CodeMode | undefined;
  readonly mcp: McpDiscovery | undefined;
  command?: (enabled: boolean) => void;
  render(options: LoadoutOptions, managed: boolean): boolean;
}

function withTool(names: string[], name: Route | 'a2a', enabled?: boolean) {
  if (enabled === undefined || names.includes(name) === enabled) return names;
  return enabled ? [...names, name] : names.filter(item => item !== name);
}

// Pi resolves selectedTools after before_agent_start and again on each
// continuation. Apply the Harness preference and discovery routes here.
// Everything else, including new registrations, comes from Pi.
export function bindDiscoveryLoadout(pi: ExtensionAPI, ctx: ExtensionContext, discovery: Discovery) {
  const { runtime, definition, dispose } = bindLoadout(ctx, {
    project,
    applied(base, options) {
      if (released) return;
      // Pi compares before_agent_start edits to the base prompt. Unlike
      // setActiveTools, selectedTools edits only change the executors. Keep
      // the baseline in sync so restoring the original set revokes temporary
      // grants, without re-running prepareLoadout or persisting prompt edits.
      base.selectedTools = [...options.selectedTools];
      base.hiddenTools = [...options.hiddenTools];
    },
  }, () => {
    released = true;
    request = undefined;
    syncActions();
  });
  const { getActiveTools, setActiveTools, refreshTools } = runtime;
  const managed = () => isWorkspaceTool(definition('codemode'));
  const delegation = () => isWorkspaceTool(definition('a2a'));
  const prefer = (names: string[]) => {
    const mode = discovery.mode;
    return !mode || mode === 'auto' || !managed() ? names : withTool(names, 'codemode', mode !== 'off');
  };

  // Record only removals across split extension edits. The final selection
  // can undo them; an unchanged continuation inherits the search decision.
  const removed = new Set<string>();
  let fallback: 'auto' | 'handoff' | 'disabled' = 'auto';
  const noteRemoved = (before: string[], after: string[]) => {
    for (const name of before) if (!after.includes(name)) removed.add(name);
  };
  let scriptOnly = false;
  let previewScript = false;
  let automaticSearch = false;
  let automaticDelegation = false;

  // Pi snapshots executors before agent_start, but reads the live Only
  // declaration mask later, during context projection. Hold just that switch
  // until message_start. Other extensions see their next choice immediately.
  let request: { active: boolean; pinMask: boolean; pending?: boolean } | undefined;
  let released = false;
  const live = () => withTool(getActiveTools(), 'codemode', request?.pending);
  const syncCommand = () => discovery.command?.(request?.active ?? (managed() && live().includes('codemode')));
  function apply(names: string[], automatic = false) {
    // A later extension can wrap these actions and retain our callbacks.
    if (released) return setActiveTools(names);
    const current = getActiveTools();
    const before = withTool(current, 'codemode', request?.pending);
    const selected = prefer(names);
    if (!automatic && discovery.mcp) noteRemoved(before, selected);
    let next = selected;
    if (request?.pinMask && managed()) {
      next = withTool(selected, 'codemode', request.active);
      request.pending = next === selected ? undefined : !request.active;
      syncActions();
    }
    // Forward explicit Pi edits. For our changes, compare membership:
    // Pi keeps the order of existing tools even when a mask moves a name.
    if ((!automatic && next === names) || next.length !== current.length || current.some(name => !next.includes(name))) {
      setActiveTools(next);
    }
    if (!selected.includes('tool_search')) automaticSearch = false;
    else if (automatic && !before.includes('tool_search')) automaticSearch = getActiveTools().includes('tool_search');
    syncCommand();
  }

  function finishRequest() {
    if (!request) return;
    const next = request.pending;
    request = undefined;
    syncActions();
    if (next !== undefined && managed()) apply(withTool(getActiveTools(), 'codemode', next));
  }

  // A draft provider switch can change both routes. Retire only activations
  // that we (or Pi's MCP client) added, never an explicit selection.
  function preview(change: 'model' | 'servers') {
    syncActions();
    const active = pi.getActiveTools();
    let names = active;
    if (change === 'model') {
      names = discovery.mode === 'auto' && previewScript && managed() ? withTool(active, 'codemode', false) : prefer(active);
      previewScript = discovery.mode === 'only' && names !== active;
    }
    const mcp = discovery.mcp?.routes;
    if (!mcp?.deferred) {
      if (discovery.mode === 'off' && mcp?.codemode && reaches('tool_search')) names = withTool(names, 'tool_search', true);
      else if (automaticSearch) names = withTool(names, 'tool_search', false);
    }
    // A host policy switch (e.g. restoring Code Mode Off) can remove
    // the last route before extensions have selected the request tools.
    if (names !== active) apply(withDelegationDefault(names), true);
  }

  function reaches(name: Route) {
    return pi.getAllTools().some(tool => tool.name === name && tool.reachesTools && tool.exposure !== 'hidden');
  }
  function activeRoute(names: string[]): Route | undefined {
    if (names.includes('codemode') && reaches('codemode')) return 'codemode';
    if (names.includes('tool_search') && reaches('tool_search')) return 'tool_search';
  }

  function withDelegationDefault(names: string[]) {
    if (!delegation() || names.includes('a2a') || activeRoute(names)) return names;
    automaticDelegation = true;
    return withTool(names, 'a2a', true);
  }

  function project(options: LoadoutOptions) {
    if (released) return;
    let names = prefer(options.selectedTools);
    const mcp = discovery.mcp?.routes;
    const a2a = delegation();
    let route = mcp || a2a ? activeRoute(names) : undefined;
    if (mcp) {
      noteRemoved(pi.getActiveTools(), names);
      for (const name of names) removed.delete(name);
      if (route || names.includes('tool_search')) fallback = 'auto';
      else if (removed.size) fallback = removed.size === 1 && removed.has('codemode') ? 'handoff' : 'disabled';
      if (!route && reaches('tool_search')) {
        const search = fallback === 'handoff' ? mcp.codemode || mcp.deferred : fallback === 'auto' && mcp.auto && mcp.codemode;
        if (search) {
          names = withTool(names, 'tool_search', true);
          route = 'tool_search';
        }
      }
    }
    removed.clear();
    // Retire only the standalone default when search takes over. Search
    // can subsequently load the tool explicitly. Code Mode always defers it.
    if (a2a && route && (route === 'codemode' || automaticDelegation)) names = withTool(names, 'a2a', false);
    if (!names.includes('a2a')) automaticDelegation = false;
    if (names !== options.selectedTools) options.selectedTools = names;
    const ours = managed();
    const listed = discovery.render(options, ours);
    const pinMask = ours && discovery.mode === 'auto' && pi.getSettings().codemode?.mode === 'only';
    if (ours && (pinMask || discovery.command)) {
      request = { active: names.includes('codemode'), pinMask };
      syncActions();
    }
    if (!names.includes('tool_search')) automaticSearch = false;
    const listing = discovery.mode === 'only' || pinMask ? 'only' : 'on';
    scriptOnly = ours && listing === 'only' && names.includes('codemode');
    discovery.mcp?.render(options, route, listed ? listing : undefined);
    syncCommand();
  }

  const refresh = () => {
    refreshTools();
    if (released) return;
    if (request && !managed()) finishRequest();
    if (request?.pinMask) {
      // A --tools refresh alone can change the mask, without an extension edit.
      const names = getActiveTools();
      if (names.includes('codemode') !== request.active) return apply(names);
    }
    syncCommand();
  };

  // Plain Auto needs no live overrides. Discovery observes split edits, /bg also
  // follows idle replacements. Never overwrite an action installed later.
  function syncActions() {
    const registry = !released && (!!discovery.command || !!request?.pinMask);
    const edits = !released && (registry || !!discovery.mcp?.routes ||
      ((discovery.mode === 'on' || discovery.mode === 'only') && managed()));
    const pending = request?.pending !== undefined;
    if (edits && runtime.setActiveTools === setActiveTools) runtime.setActiveTools = apply;
    if (!edits && runtime.setActiveTools === apply) runtime.setActiveTools = setActiveTools;
    if (registry && runtime.refreshTools === refreshTools) runtime.refreshTools = refresh;
    if (!registry && runtime.refreshTools === refresh) runtime.refreshTools = refreshTools;
    if (pending && runtime.getActiveTools === getActiveTools) runtime.getActiveTools = live;
    if (!pending && runtime.getActiveTools === live) runtime.getActiveTools = getActiveTools;
  }

  // Seed the standalone default before extensions see or narrow the
  // loadout. Never append it to a request after those decisions, even
  // when the only name removed was A2A itself.
  const initial = getActiveTools();
  const defaults = withDelegationDefault(initial);
  if (defaults !== initial) apply(defaults, true);
  return {
    preview, finishRequest,
    get scriptOnly() { return !released && scriptOnly; },
    executing: () => withTool(pi.getActiveTools(), 'codemode', request?.active),
    setMcpTools: (names: string[]) => apply(names, true),
    dispose,
  };
}

// Pi registers commands before the first prompt and has no unregister API.
// If the final selection disables scripts, withdraw only our own /bg entry.
export function removeScriptJobCommand(ctx: ExtensionContext, handler: Parameters<ExtensionAPI['registerCommand']>[1]['handler']) {
  removeCommand(ctx, 'bg', handler);
}
