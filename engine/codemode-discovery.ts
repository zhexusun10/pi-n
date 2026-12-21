// Keep the session's tool policy separate from Pi's native discovery and execution.
import { syncScriptJobCommand, withBackgroundCodemode } from './codemode-background.ts';
import { applyMcpExposure, loadPiNMcpConfig } from './mcp-config.ts';
import { bindDiscoveryLoadout, codeModeEntry, restoreCodeMode, scriptToolOwner } from './tool-registry.ts';
import {
  createCodemodeExtension, createMcpExtension, MCP_SERVERS_SECTION, mcpNamespace, renderServersSection,
  type ExtensionAPI, type ExtensionContext, type LoadoutOptions, type McpServerEntry,
} from './pi-compat.ts';
import type { BashTimeoutBridge } from './bash-timeout.ts';

export type CodeMode = 'off' | 'auto' | 'on' | 'only';
type SearchFallback = 'auto' | 'handoff' | 'disabled';
type ScriptProjection = { mode: 'on' | 'only'; listed: boolean };
type ProjectMcp = (options: LoadoutOptions, scripts: ScriptProjection | undefined, fallback: SearchFallback) => void;

interface ScriptLoadout {
  select(names: string[]): string[];
  live(names: string[]): string[];
  projected(): boolean | undefined;
  render(options: LoadoutOptions, replaced: boolean): ScriptProjection | undefined;
}

// Pi passes plain strings through before_agent_start, then copies the final
// sections onto each continuation. Resolve ownership once per run, before
// the first projection: additions around the intact preview belong to the
// extension, while the slot between them always comes from the live loadout.
// Never rediscover that slot from a previous request (it can be empty).
function discoverySection(name: string) {
  let preview: string | undefined;
  let frame: { prefix: string; suffix: string } | 'override' | undefined;
  return {
    capture({ sections }: LoadoutOptions) {
      preview = sections[name];
      frame = undefined;
    },
    publish({ sections }: LoadoutOptions, generated: string | undefined): boolean {
      if (!frame) {
        const current = sections[name];
        if (current === preview) frame = { prefix: '', suffix: '' };
        else {
          // A deletion, rewrite or ambiguous copy is an explicit override.
          // Match only our exact contribution, never parse Pi's prose.
          const parts = preview ? current?.split(preview) : undefined;
          frame = parts?.length === 2 ? { prefix: parts[0], suffix: parts[1] } : 'override';
        }
      }
      if (frame === 'override') return false;
      const content = frame.prefix + (generated ?? '') + frame.suffix;
      if (content) sections[name] = content;
      else delete sections[name];
      return !!generated;
    },
  };
}

export function discoveryExtensions(preference: CodeMode, directory: string, globalAgentDir: () => string,
  bridge: BashTimeoutBridge, shared: boolean, openaiCodeModeOnly = true) {
  let mode = preference;
  let syncCommand: ((ctx: ExtensionContext, active?: boolean) => void) | undefined;
  let canSwitchOff = false;
  let syncDraftMcp: (() => void) | undefined;
  let automaticSearch = false;
  let projectMcp: ProjectMcp | undefined;
  let unbind: (() => void) | undefined;
  // Rebinding the same session keeps its pending edits and search decision.
  let fallback: SearchFallback = 'auto';
  const previouslyActive = new Set<string>();

  // Pi can replace either extension independently. Share one final loadout
  // boundary, even when only MCP was mounted or the script executor changed.
  function bind(pi: ExtensionAPI, ctx: ExtensionContext, scripts?: ScriptLoadout) {
    unbind?.();
    const select = (names: string[], replaced: boolean) => {
      // Include every live setActiveTools edit, even those after replacement.
      if (projectMcp) {
        for (const name of pi.getActiveTools()) previouslyActive.add(name);
      }
      return scripts && !replaced ? scripts.select(names) : names;
    };
    unbind = bindDiscoveryLoadout(ctx, select, names => scripts?.live(names) ?? names,
      () => scripts?.projected(), (options, replaced) => {
        const projection = scripts?.render(options, replaced);
        // A final selectedTools edit wins. Ignore temporary removals that
        // were undone, and keep the decision on an unchanged continuation.
        for (const name of options.selectedTools) previouslyActive.delete(name);
        if (projection || options.selectedTools.includes('tool_search')) fallback = 'auto';
        else if (previouslyActive.size) {
          fallback = previouslyActive.size === 1 && previouslyActive.has('codemode') ? 'handoff' : 'disabled';
        }
        previouslyActive.clear();
        projectMcp?.(options, projection, fallback);
      }, () => {
        // If an extension deactivates search, its next activation is its own.
        if (automaticSearch && !pi.getActiveTools().includes('tool_search')) automaticSearch = false;
        syncCommand?.(ctx);
      });
  }

  function releaseLoadout() {
    unbind?.();
    unbind = undefined;
    fallback = 'auto';
    previouslyActive.clear();
  }

  const codemode = (pi: ExtensionAPI) => {
    let saved = false;
    let addedToAuto = false;
    let hidden = false;
    let refresh: ((options: LoadoutOptions) => string | undefined) | undefined;
    const listing = discoverySection('codemode');
    const withScripts = (names: string[], enabled?: boolean) => {
      if (enabled === undefined || names.includes('codemode') === enabled) return names;
      return enabled ? [...names, 'codemode'] : names.filter(name => name !== 'codemode');
    };
    // Pi snapshots executable tools before agent_start but projects hidden
    // declarations afterwards. Defer a switch only across that gap, not for
    // the session. Other tool edits and Pi's allowlists remain authoritative.
    let projecting: boolean | undefined;
    let deferred: boolean | undefined;
    const select = (names: string[]) => {
      if (mode !== 'auto') return withScripts(names, mode !== 'off');
      if (projecting === undefined) return names;
      deferred = names.includes('codemode');
      return withScripts(names, projecting);
    };
    const live = (names: string[]) => withScripts(names, deferred);
    const release = (ctx: ExtensionContext) => {
      const next = deferred;
      projecting = deferred = undefined;
      if (next === undefined || scriptToolOwner(ctx.sessionManager) === 'extension') return;
      const active = pi.getActiveTools();
      const selected = withScripts(active, next);
      if (selected !== active) pi.setActiveTools(selected);
    };
    const effectiveMode = (names: string[]) => {
      if (!names.includes('codemode')) return 'off';
      return mode === 'only' || (mode === 'auto' && pi.getSettings().codemode?.mode === 'only') ? 'only' : 'on';
    };
    const initialMode = (provider?: string): CodeMode =>
      openaiCodeModeOnly && (provider === 'openai' || provider === 'openai-codex') ? 'only' : preference;
    const activate = (ctx: ExtensionContext, next: CodeMode) => {
      mode = next;
      hidden = mode === 'off';
      if (scriptToolOwner(ctx.sessionManager) === 'extension') {
        syncCommand?.(ctx, false);
        return;
      }
      const active = pi.getActiveTools();
      // A draft can change providers before its first send. Undo only our
      // own preview activation, not one from Pi's Auto loadout.
      const selected = mode === 'auto' && addedToAuto ? withScripts(active, false) : select(active);
      addedToAuto = !saved && preference === 'auto' && mode === 'only' && (addedToAuto || !active.includes('codemode'));
      if (selected !== active) pi.setActiveTools(selected);
    };
    pi.on('session_start', (_, ctx) => {
      const restored = restoreCodeMode(ctx.sessionManager);
      saved = !!restored;
      canSwitchOff = !saved && openaiCodeModeOnly && preference === 'off';
      if (!shared && bridge.allowBackground) {
        syncCommand = (ctx, active) => syncScriptJobCommand(pi, bridge, ctx, active ?? projecting);
      }
      activate(ctx, restored ?? initialMode(ctx.model?.provider));
      bind(pi, ctx, {
        select, live, projected: () => projecting,
        render(options, replaced) {
          if (replaced) {
            // Only withdraw our listing, never the new owner's instructions.
            if (refresh) listing.publish(options, undefined);
            bridge.setCodeMode?.(false);
            syncCommand?.(ctx, false);
            return;
          }
          const active = effectiveMode(options.selectedTools);
          const listed = refresh ? listing.publish(options, refresh(options)) : false;
          syncCommand?.(ctx, active !== 'off');
          if (mode === 'auto') projecting = active !== 'off';
          return active === 'off' ? undefined : { mode: active, listed };
        },
      });
    });
    pi.on('model_select', ({ model }, ctx) => {
      if (saved || !unbind) return;
      const next = initialMode(model.provider);
      if (next === mode) return;
      activate(ctx, next);
      syncDraftMcp?.();
      const active = scriptToolOwner(ctx.sessionManager) === 'workspace' && pi.getActiveTools().includes('codemode');
      bridge.setCodeMode?.(active);
      syncCommand?.(ctx, active);
    });
    pi.on('message_start', ({ message }, ctx) => { if (message.role === 'assistant') release(ctx); });
    pi.on('session_shutdown', () => {
      releaseLoadout();
      canSwitchOff = false;
      addedToAuto = false;
      projecting = deferred = undefined;
      syncCommand = undefined;
      refresh = undefined;
    });
    pi.on('agent_settled', (_, ctx) => { release(ctx); refresh = undefined; });
    pi.on('agent_start', () => {
      if (saved) return;
      // Pin the opening model's Harness choice, not one request's activation.
      // Later provider switches must not change the session's tool prefix.
      pi.appendEntry(codeModeEntry, mode);
      saved = true;
    });
    const install = createCodemodeExtension({
      get mode() { return mode === 'auto' || mode === 'off' ? undefined : mode; },
    });
    let rendering: string[] | undefined;
    const api: ExtensionAPI = {
      ...pi,
      getActiveTools: () => rendering ?? withScripts(pi.getActiveTools(), projecting),
      registerTool(tool) {
        // Pi resolves replacements and restores the branch's tool selection
        // before session_start. Keep the definition available for both steps,
        // then hide only our own script tool when the bound session is Off.
        pi.registerTool({ ...tool, get exposure() { return hidden ? 'hidden' : tool.exposure; } });
      },
    };
    return install({
      ...withBackgroundCodemode(api, bridge, shared),
      on: new Proxy(pi.on, {
        apply(register, _, [name, handler]) {
          if (name !== 'before_agent_start') return Reflect.apply(register, pi, [name, handler]);
          return pi.on('before_agent_start', (event, ctx) => {
            if (scriptToolOwner(ctx.sessionManager) === 'extension') return;
            // Render before MCP so it can skip duplicate namespaces. At the
            // actual request boundary Pi has resolved explicit selectedTools
            // vs live activation, and direct servers may have registered.
            const render = (systemPromptOptions: LoadoutOptions, names: string[]) => {
              bridge.setCodeMode?.(names.includes('codemode'));
              rendering = names;
              try {
                return handler(systemPromptOptions === event.systemPromptOptions ? event : { ...event, systemPromptOptions }, ctx);
              } finally { rendering = undefined; }
            };
            refresh = options => {
              // Pi returns live schema, guideline and namespace references. Even
              // a re-registration can edit them in place. Render the final
              // registry instead of trying to infer changes from object identity.
              // Keep Pi's generated listing separate from extension edits.
              const draft: LoadoutOptions = { ...options, sections: {} };
              const result = render(draft, options.selectedTools);
              if (result?.then) throw new Error('Unsupported asynchronous Pi Code Mode discovery');
              return draft.sections.codemode;
            };
            const result = render(event.systemPromptOptions, pi.getActiveTools());
            listing.capture(event.systemPromptOptions);
            return result;
          });
        },
      }),
    });
  };
  const mcp = async (pi: ExtensionAPI) => {
    const listing = discoverySection(MCP_SERVERS_SECTION);
    let autoEnableCodemode: boolean | undefined;
    let files: McpServerEntry[] = [];
    const registered = new Map<string, McpServerEntry>();
    const activeServers = () => {
      // File definitions take precedence over extension registrations, even
      // when the names only coincide after Pi normalizes their namespaces.
      const servers = new Map(registered);
      for (const entry of files) servers.set(mcpNamespace(entry.name), entry);
      return servers;
    };
    // Pi registers both indirect exposures as deferred tools. Only the discovery
    // route changes. Keep server configs stable so registry updates don't reconnect.
    // Track actual additions from either Pi's deferred servers or our Off
    // preview. A server change can transfer the need for search between them.
    const setMcpTools = (names: string[]) => {
      const addingSearch = names.includes('tool_search') && !pi.getActiveTools().includes('tool_search');
      pi.setActiveTools(names);
      if (addingSearch) automaticSearch = pi.getActiveTools().includes('tool_search');
    };
    const syncSearch = () => {
      const active = pi.getActiveTools();
      const exposures = new Set([...activeServers().values()].flatMap(({ config }) =>
        config.enabled === false ? [] : [config.exposure ?? 'codemode', ...Object.values(config.toolExposure ?? {})]));
      if (exposures.has('deferred')) return;
      if (mode === 'off' && exposures.has('codemode')) {
        if (active.includes('tool_search') || !pi.getAllTools().some(tool =>
          tool.name === 'tool_search' && tool.reachesTools && tool.exposure !== 'hidden')) return;
        setMcpTools([...active, 'tool_search']);
      } else if (automaticSearch) {
        automaticSearch = false;
        pi.setActiveTools(active.filter(name => name !== 'tool_search'));
        // Reverting a preview isn't an extension narrowing its selection.
        // Keep the normal fallback if the CLI excluded the script tool.
        previouslyActive.delete('tool_search');
      }
    };
    // Both indirect exposures are searchable. Project the route for this
    // request without rewriting live configs or reconnecting any servers.
    const project = (options: LoadoutOptions, projection: ScriptProjection | undefined, fallback: SearchFallback) => {
      if (!files.length && !registered.size) return;
      const servers = activeServers();
      const tools = pi.getAllTools();
      // A name alone is not a discovery route. A replacement can explicitly
      // opt in via Pi's reachesTools, but it owns its own prompt section.
      const reaches = (name: string) => tools.some(tool => tool.name === name && tool.reachesTools && tool.exposure !== 'hidden');
      const scripts = options.selectedTools.includes('codemode') && reaches('codemode');
      if (!scripts) {
        const search = reaches('tool_search');
        const canActivate = fallback === 'handoff' || (fallback === 'auto' && autoEnableCodemode !== false);
        if (search && canActivate && !options.selectedTools.includes('tool_search')) {
          const needsSearch = [...servers.values()].some(({ config }) => {
            if (config.enabled === false) return false;
            const exposures = [config.exposure ?? 'codemode', ...Object.values(config.toolExposure ?? {})];
            return exposures.includes('codemode') || (fallback === 'handoff' && exposures.includes('deferred'));
          });
          if (needsSearch) options.selectedTools = [...options.selectedTools, 'tool_search'];
        }
        if (!search || !options.selectedTools.includes('tool_search')) return;
      }
      const listed = new Set<string>();
      // A custom section with the same name does not prove that Pi's
      // namespace listing was actually published.
      if (projection?.listed) {
        const hidden = projection.mode === 'only' ? new Set(options.selectedTools) : undefined;
        for (const { namespace } of pi.getPendingNamespaces()) listed.add(namespace.name);
        for (const tool of tools) {
          if (tool.namespace && (tool.exposure === 'codemode' || tool.exposure === 'deferred' ||
              (tool.exposure === 'direct' && hidden?.has(tool.name)))) {
            listed.add(tool.namespace.name);
          }
        }
      }
      const namespaces = new Map(tools.map(tool => [tool.namespace?.name, tool.namespace]));
      return renderServersSection([...servers].flatMap(([name, entry]) => {
        if (listed.has(name)) return [];
        // With auto activation disabled, explicit codemode tools can still
        // be found by an active tool_search. Advertise the available route
        // without changing their configuration or activating either tool.
        const config = scripts ? entry.config : applyMcpExposure(entry.config, 'off', autoEnableCodemode);
        return [{ entry: { ...entry, config }, connection: namespaces.get(name) }];
      }));
    };
    pi.on('before_agent_start', () => syncDraftMcp?.());
    await createMcpExtension({
      loadConfig: ctx => {
        syncDraftMcp = canSwitchOff ? syncSearch : undefined;
        const config = loadPiNMcpConfig({
          codeMode: syncDraftMcp ? 'auto' : mode, globalDir: globalAgentDir(), agentDir: directory,
          cwd: ctx.cwd, projectTrusted: ctx.isProjectTrusted(),
        });
        autoEnableCodemode = config.autoEnableCodemode;
        files = config.servers;
        registered.clear();
        // Both Off and Only set activation explicitly.
        return syncDraftMcp ? { ...config, autoEnableCodemode: false } : config;
      },
    })({
      ...pi,
      setActiveTools: setMcpTools,
      // bindExtensions replays session_start even on a UI/mode rebind.
      // Restarting Pi's MCP client would orphan the previous connections
      // and replace the ready promises already held by running scripts.
      on: new Proxy(pi.on, {
        apply(register, _, [name, handler]) {
          if (name !== 'session_start') return Reflect.apply(register, pi, [name, handler]);
          let owner: ExtensionContext['sessionManager'] | undefined;
          pi.on('session_shutdown', () => {
            owner = undefined;
            projectMcp = undefined;
            syncDraftMcp = undefined;
            automaticSearch = false;
            releaseLoadout();
          });
          return pi.on('session_start', (event, ctx) => {
            if (owner === ctx.sessionManager) return;
            const result = handler(event, ctx);
            // A factory can be loaded and then replaced by Pi. Only the
            // extension that owns the live client may edit its prompt section.
            projectMcp = (options, scripts, fallback) => listing.publish(options, project(options, scripts, fallback));
            if (!unbind) bind(pi, ctx);
            owner = ctx.sessionManager;
            return result;
          });
        },
      }),
      getMcpServers() {
        registered.clear();
        const servers = pi.getMcpServers().map(server => {
          const config = applyMcpExposure(server.config, syncDraftMcp ? 'auto' : mode, autoEnableCodemode);
          registered.set(mcpNamespace(server.name), { name: server.name, config, source: server.extensionPath, scope: 'extension' });
          return { ...server, config };
        });
        syncSearch();
        return servers;
      },
    });
    // This runs after Pi's asynchronous MCP handler and before later extensions.
    pi.on('before_agent_start', event => listing.capture(event.systemPromptOptions));
    // Publish /bg to the command catalog even before the first request.
    pi.on('session_start', (_, ctx) => syncCommand?.(ctx));
    pi.on('mcp_servers_change', (_, ctx) => syncCommand?.(ctx));
  };
  return { codemode, mcp };
}
