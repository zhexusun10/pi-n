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
  let syncCommand: ((ctx: ExtensionContext) => void) | undefined;
  let projectMcp: ((options: LoadoutOptions, fallback?: 'scripts' | 'auto') => void) | undefined;

  const codemode = (pi: ExtensionAPI) => {
    let pinned = false;
    let register: (() => void) | undefined;
    let unbind: (() => void) | undefined;
    let refresh: ((options: LoadoutOptions) => void) | undefined;
    // Pin only the session's Code Mode bit. Apart from handing indirect
    // MCP tools to search, keep other selectedTools edits and Pi's allowlists.
    const select = (names: string[]) => {
      if (mode === 'auto' || names.includes('codemode') === (mode !== 'off')) return names;
      return mode === 'off' ? names.filter(name => name !== 'codemode') : [...names, 'codemode'];
    };
    const effectiveMode = (names: string[]) => {
      if (!names.includes('codemode')) return 'off';
      return mode === 'only' || (mode === 'auto' && pi.getSettings().codemode?.mode === 'only') ? 'only' : 'on';
    };
    pi.on('session_start', (_, ctx) => {
      unbind?.();
      const saved = restoreCodeMode(ctx.sessionManager);
      mode = saved ?? preference;
      pinned = !!saved;
      if (mode !== 'off') register?.();
      const active = pi.getActiveTools();
      const initial = select(active);
      if (initial !== active) pi.setActiveTools(initial);
      unbind = bindCodeModeLoadout(ctx, select, options => {
        // Pi snapshots executable tools before agent_start, but projects hidden
        // declarations afterwards. Lock the bit before any agent_start handler
        // can switch just one side of that request. Persist only once it starts.
        const previous = mode;
        if (!pinned) mode = effectiveMode(options.selectedTools);
        // Capture the provisional mode before refreshing Bash can rebuild
        // the active tool set. A CLI exclusion can also prevent activation.
        const fallback = previous !== 'off' && mode === 'off'
          ? (options.sections.codemode !== undefined || pi.getActiveTools().includes('codemode') ? 'scripts' : 'auto')
          : undefined;
        refresh?.(options);
        // Pi's earlier MCP pass saw the provisional script section. Reconcile
        // both lists against the same final selection, in either direction.
        projectMcp?.(options, fallback);
      });
    });
    pi.on('session_shutdown', () => {
      unbind?.();
      unbind = undefined;
      refresh = undefined;
    });
    pi.on('agent_settled', () => { refresh = undefined; });
    pi.on('agent_start', () => {
      if (pinned) return;
      if (mode === 'auto') mode = effectiveMode(pi.getActiveTools());
      pi.appendEntry(codeModeEntry, mode);
      pinned = true;
    });
    const install = createCodemodeExtension({
      get mode() { return mode === 'auto' || mode === 'off' ? undefined : mode; },
    });
    if (!shared && bridge.allowBackground) syncCommand = ctx => syncScriptJobCommand(pi, bridge, ctx);
    let rendering: string[] | undefined;
    const api: ExtensionAPI = {
      ...pi,
      getActiveTools: () => rendering ?? pi.getActiveTools(),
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
    let registered = new Map<string, McpServerEntry>();
    // MCP activates discovery at session_start, before other extensions can
    // remove Code Mode from the first request. Redirect its session-local
    // configs as well as this already-rendered prompt. Both indirect exposures
    // register the same deferred tools; do not reconnect or re-register them.
    projectMcp = (options, fallback) => {
      if (!files.length && !registered.size) return;
      // File definitions take precedence over extension registrations, even
      // when the names only coincide after Pi normalizes their namespaces.
      const servers = new Map(registered);
      for (const entry of files) servers.set(mcpNamespace(entry.name), entry);
      const tools = pi.getAllTools();
      const search = tools.some(tool => tool.name === 'tool_search' && tool.reachesTools && tool.exposure !== 'hidden');
      if (fallback && search && (fallback === 'scripts' || autoEnableCodemode !== false)) {
        let needsSearch = false;
        for (const { config } of servers.values()) {
          if (config.enabled === false) continue;
          const exposures = [config.exposure ?? 'codemode', ...Object.values(config.toolExposure ?? {})];
          if (exposures.includes('codemode')) {
            // Only the projected copies that the live extension owns change.
            Object.assign(config, applyMcpExposure(config, 'off', autoEnableCodemode));
            needsSearch = true;
          } else if (fallback === 'scripts' && exposures.includes('deferred')) needsSearch = true;
        }
        if (needsSearch && !options.selectedTools.includes('tool_search')) {
          options.selectedTools = [...options.selectedTools, 'tool_search'];
        }
      }

      // Deferred-only servers need no exposure change, but still need their
      // listing back when the provisional codemode section disappears.
      if (mode === 'off' && (!search || !options.selectedTools.includes('tool_search'))) {
        delete options.sections[MCP_SERVERS_SECTION];
        return;
      }
      const listed = new Set<string>();
      if (options.sections.codemode !== undefined) {
        const hidden = mode === 'only' ? new Set(options.selectedTools) : undefined;
        for (const { namespace } of pi.getPendingNamespaces()) listed.add(namespace.name);
        for (const tool of tools) {
          if (tool.namespace && (tool.exposure === 'codemode' || tool.exposure === 'deferred' ||
              (tool.exposure === 'direct' && hidden?.has(tool.name)))) {
            listed.add(tool.namespace.name);
          }
        }
      }
      const namespaces = new Map(tools.map(tool => [tool.namespace?.name, tool.namespace]));
      const section = renderServersSection([...servers].flatMap(([name, entry]) =>
        listed.has(name) ? [] : [{ entry, connection: namespaces.get(name) }]));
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
        return config;
      },
    })({
      ...pi,
      getMcpServers() {
        const previous = registered;
        registered = new Map();
        return pi.getMcpServers().map(server => {
          // Match Pi's ordered comparison (toolExposure pattern order matters).
          // Unchanged connections keep the original projected config object.
          const key = mcpNamespace(server.name);
          const prior = previous.get(key);
          const projected = applyMcpExposure(server.config, mode, autoEnableCodemode);
          const config = prior && JSON.stringify(prior.config) === JSON.stringify(projected) ? prior.config : { ...projected };
          registered.set(key, { name: server.name, config, source: server.extensionPath, scope: 'extension' });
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
