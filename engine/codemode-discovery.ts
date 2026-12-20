// Keep the session's tool policy separate from Pi's native discovery and execution.
import { syncScriptJobCommand, withBackgroundCodemode } from './codemode-background.ts';
import { applyMcpExposure, loadPiNMcpConfig } from './mcp-config.ts';
import {
  bindCodeModeLoadout, codeModeEntry, createCodemodeExtension, createMcpExtension, restoreCodeMode,
  MCP_SERVERS_SECTION, mcpNamespace, renderServersSection,
  type BashTimeoutBridge, type ExtensionAPI, type ExtensionContext, type LoadoutOptions, type McpServerEntry,
} from './pi-compat.ts';

export type CodeMode = 'off' | 'auto' | 'on' | 'only';

export function discoveryExtensions(preference: CodeMode, directory: string, globalAgentDir: () => string,
  bridge: BashTimeoutBridge, shared: boolean) {
  let mode = preference;
  let syncCommand: ((ctx: ExtensionContext, active?: boolean) => void) | undefined;
  let projectMcp: ((options: LoadoutOptions, active: Exclude<CodeMode, 'auto'>, wasActive: boolean) => void) | undefined;

  const codemode = (pi: ExtensionAPI) => {
    let saved = false;
    let register: (() => void) | undefined;
    let unbind: (() => void) | undefined;
    let refresh: ((options: LoadoutOptions) => void) | undefined;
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
    const release = () => {
      const next = deferred;
      projecting = deferred = undefined;
      if (next === undefined) return;
      const active = pi.getActiveTools();
      const selected = withScripts(active, next);
      if (selected !== active) pi.setActiveTools(selected);
    };
    const effectiveMode = (names: string[]) => {
      if (!names.includes('codemode')) return 'off';
      return mode === 'only' || (mode === 'auto' && pi.getSettings().codemode?.mode === 'only') ? 'only' : 'on';
    };
    pi.on('session_start', (_, ctx) => {
      unbind?.();
      const restored = restoreCodeMode(ctx.sessionManager);
      mode = restored ?? preference;
      saved = !!restored;
      if (mode !== 'off') register?.();
      const active = pi.getActiveTools();
      const initial = select(active);
      if (initial !== active) pi.setActiveTools(initial);
      unbind = bindCodeModeLoadout(ctx, select, live, options => {
        const active = effectiveMode(options.selectedTools);
        const wasActive = options.sections.codemode !== undefined || pi.getActiveTools().includes('codemode');
        refresh?.(options);
        projectMcp?.(options, active, wasActive);
        syncCommand?.(ctx, active !== 'off');
        if (mode === 'auto') projecting = active !== 'off';
      });
    });
    pi.on('message_start', ({ message }) => { if (message.role === 'assistant') release(); });
    pi.on('session_shutdown', () => {
      unbind?.();
      unbind = undefined;
      projecting = deferred = undefined;
      refresh = undefined;
    });
    pi.on('agent_settled', () => { release(); refresh = undefined; });
    pi.on('agent_start', () => {
      if (saved) return;
      // Save the Harness choice, not one request's activation. Pi restores
      // its own loadout, including CLI modifiers, when Auto sessions reopen.
      pi.appendEntry(codeModeEntry, mode);
      saved = true;
    });
    const install = createCodemodeExtension({
      get mode() { return mode === 'auto' || mode === 'off' ? undefined : mode; },
    });
    if (!shared && bridge.allowBackground) {
      syncCommand = (ctx, active) => syncScriptJobCommand(pi, bridge, ctx, active ?? projecting);
    }
    let rendering: string[] | undefined;
    const api: ExtensionAPI = {
      ...pi,
      getActiveTools: () => rendering ?? withScripts(pi.getActiveTools(), projecting),
      // Codemode builds discovery docs from tool metadata, outside pi-trim's system-message hook.
      getAllTools() {
        const envRule = /^You can inspect PI_\* environment variables for current model and session details\.?$/;
        if (rendering && !rendering.includes('codemode')) return [];
        return pi.getAllTools().map(tool => {
          const rules = tool.promptGuidelines;
          if (!rules?.length) return tool;
          return { ...tool, promptGuidelines: rules.filter(rule => !envRule.test(rule.trim())) };
        });
      },
      registerTool(tool) {
        // Auto registers early for defaultTools and --tools. An explicit
        // default waits for the saved branch, which may have the opposite mode.
        if (preference === 'auto') pi.registerTool(tool);
        else register = () => pi.registerTool(tool);
      },
    };
    return install({
      ...withBackgroundCodemode(api, bridge, shared),
      on: new Proxy(pi.on, {
        apply(register, _, [name, handler]) {
          if (name !== 'before_agent_start') return Reflect.apply(register, pi, [name, handler]);
          return pi.on('before_agent_start', (event, ctx) => {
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
              const result = render(options, options.selectedTools);
              if (result?.then) throw new Error('Unsupported asynchronous Pi Code Mode discovery');
            };
            return render(event.systemPromptOptions, pi.getActiveTools());
          });
        },
      }),
    });
  };
  const mcp = async (pi: ExtensionAPI) => {
    let autoEnableCodemode: boolean | undefined;
    let files: McpServerEntry[] = [];
    const registered = new Map<string, McpServerEntry>();
    // Both indirect exposures are searchable. Project the route for this
    // request without rewriting live configs or reconnecting any servers.
    projectMcp = (options, active, wasActive) => {
      if (!files.length && !registered.size) {
        // A continuation inherits the previous request's sections.
        delete options.sections[MCP_SERVERS_SECTION];
        return;
      }
      // File definitions take precedence over extension registrations, even
      // when the names only coincide after Pi normalizes their namespaces.
      const servers = new Map(registered);
      for (const entry of files) servers.set(mcpNamespace(entry.name), entry);
      const tools = pi.getAllTools();
      const search = tools.some(tool => tool.name === 'tool_search' && tool.reachesTools && tool.exposure !== 'hidden');
      if (active === 'off') {
        if (search && !options.selectedTools.includes('tool_search') && (wasActive || autoEnableCodemode !== false)) {
          const needsSearch = [...servers.values()].some(({ config }) => {
            if (config.enabled === false) return false;
            const exposures = [config.exposure ?? 'codemode', ...Object.values(config.toolExposure ?? {})];
            return exposures.includes('codemode') || (wasActive && exposures.includes('deferred'));
          });
          if (needsSearch) options.selectedTools = [...options.selectedTools, 'tool_search'];
        }
        if (!search || !options.selectedTools.includes('tool_search')) {
          delete options.sections[MCP_SERVERS_SECTION];
          return;
        }
      }
      const listed = new Set<string>();
      if (options.sections.codemode !== undefined) {
        const hidden = active === 'only' ? new Set(options.selectedTools) : undefined;
        for (const { namespace } of pi.getPendingNamespaces()) listed.add(namespace.name);
        for (const tool of tools) {
          if (tool.namespace && (tool.exposure === 'codemode' || tool.exposure === 'deferred' ||
              (tool.exposure === 'direct' && hidden?.has(tool.name)))) {
            listed.add(tool.namespace.name);
          }
        }
      }
      const namespaces = new Map(tools.map(tool => [tool.namespace?.name, tool.namespace]));
      const section = renderServersSection([...servers].flatMap(([name, entry]) => {
        if (listed.has(name)) return [];
        // With auto activation disabled, explicit codemode tools can still
        // be found by an active tool_search. Advertise the available route
        // without changing their configuration or activating either tool.
        const config = active === 'off' ? applyMcpExposure(entry.config, active, autoEnableCodemode) : entry.config;
        return [{ entry: { ...entry, config }, connection: namespaces.get(name) }];
      }));
      if (section) options.sections[MCP_SERVERS_SECTION] = section;
      else delete options.sections[MCP_SERVERS_SECTION];
    };
    await createMcpExtension({
      loadConfig: ctx => {
        const config = loadPiNMcpConfig({
          codeMode: mode, globalDir: globalAgentDir(), agentDir: directory, cwd: ctx.cwd, projectTrusted: ctx.isProjectTrusted(),
        });
        autoEnableCodemode = config.autoEnableCodemode;
        files = config.servers;
        registered.clear();
        return config;
      },
    })({
      ...pi,
      // bindExtensions replays session_start even on a UI/mode rebind.
      // Restarting Pi's MCP client would orphan the previous connections
      // and replace the ready promises already held by running scripts.
      on: new Proxy(pi.on, {
        apply(register, _, [name, handler]) {
          if (name !== 'session_start') return Reflect.apply(register, pi, [name, handler]);
          let owner: ExtensionContext['sessionManager'] | undefined;
          pi.on('session_shutdown', () => { owner = undefined; });
          return pi.on('session_start', (event, ctx) => {
            if (owner === ctx.sessionManager) return;
            const result = handler(event, ctx);
            owner = ctx.sessionManager;
            return result;
          });
        },
      }),
      getMcpServers() {
        registered.clear();
        return pi.getMcpServers().map(server => {
          const config = applyMcpExposure(server.config, mode, autoEnableCodemode);
          registered.set(mcpNamespace(server.name), { name: server.name, config, source: server.extensionPath, scope: 'extension' });
          return { ...server, config };
        });
      },
    });
    // Publish /bg to the command catalog even before the first request.
    pi.on('session_start', (_, ctx) => syncCommand?.(ctx));
    pi.on('mcp_servers_change', (_, ctx) => syncCommand?.(ctx));
  };
  return { codemode, mcp };
}
