// Keep the session's tool policy separate from Pi's native discovery and execution.
import { syncScriptJobCommand, withBackgroundCodemode } from './codemode-background.ts';
import { applyMcpExposure, loadPiNMcpConfig } from './mcp-config.ts';
import {
  bindCodeModeLoadout, codeModeEntry, createCodemodeExtension, createMcpExtension, restoreCodeMode,
  type BashTimeoutBridge, type ExtensionAPI, type ExtensionContext, type LoadoutOptions,
} from './pi-compat.ts';

export type CodeMode = 'off' | 'auto' | 'on' | 'only';

type Listing = {
  mode: Exclude<CodeMode, 'auto'>;
  names: string[];
  tools: ReturnType<ExtensionAPI['getAllTools']>;
  pending: ReturnType<ExtensionAPI['getPendingNamespaces']>;
};

// Pi returns fresh ToolInfo wrappers but keeps the registered schemas and
// namespace objects. Compare the inputs to the native section, not just the
// active names: any extension can replace a schema or add indirect tools.
function sameListing(a: Listing, b: Listing) {
  if (a.mode !== b.mode) return false;
  if (a.mode === 'off') return true;
  return a.names.length === b.names.length && a.names.every((name, i) => name === b.names[i]) &&
    a.pending.length === b.pending.length && a.pending.every((entry, i) => entry === b.pending[i]) &&
    a.tools.length === b.tools.length && a.tools.every((tool, i) => {
      const next = b.tools[i];
      return tool.name === next.name && tool.exposure === next.exposure && tool.description === next.description &&
        tool.parameters === next.parameters && tool.outputSchema === next.outputSchema &&
        tool.promptGuidelines === next.promptGuidelines && tool.namespace === next.namespace;
    });
}

export function discoveryExtensions(preference: CodeMode, directory: string, globalAgentDir: () => string,
  bridge: BashTimeoutBridge, shared: boolean) {
  let mode = preference;
  let syncCommand: ((ctx: ExtensionContext) => void) | undefined;

  const codemode = (pi: ExtensionAPI) => {
    let pinned = false;
    let register: (() => void) | undefined;
    let unbind: (() => void) | undefined;
    let refresh: ((options: LoadoutOptions) => void) | undefined;
    // Only the Code Mode bit belongs to the session. Preserve all other
    // selectedTools edits and let Pi enforce its registry and allowlists.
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
        if (!pinned) mode = effectiveMode(options.selectedTools);
        refresh?.(options);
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
    // Auto registers early for defaultTools and --tools. An explicit default
    // waits for the saved branch, which may have the opposite preference.
    const snapshot = (names: string[]): Listing => {
      const mode = effectiveMode(names);
      bridge.setCodeMode?.(mode !== 'off');
      return { names, mode, tools: mode === 'off' ? [] : pi.getAllTools(),
        pending: mode === 'off' ? [] : pi.getPendingNamespaces() };
    };
    let rendering: Listing | undefined;
    const api: ExtensionAPI = {
      ...pi,
      getActiveTools: () => rendering?.names ?? pi.getActiveTools(),
      getPendingNamespaces: () => rendering?.pending ?? pi.getPendingNamespaces(),
      // Codemode builds discovery docs from tool metadata, outside pi-trim's system-message hook.
      getAllTools() {
        const envRule = /^You can inspect PI_\* environment variables for current model and session details\.?$/;
        return (rendering?.tools ?? pi.getAllTools()).map(tool => {
          const rules = tool.promptGuidelines;
          if (!rules?.length) return tool;
          return { ...tool, promptGuidelines: rules.filter(rule => !envRule.test(rule.trim())) };
        });
      },
      registerTool(tool) {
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
            let listed = snapshot(pi.getActiveTools());
            const render = (systemPromptOptions: LoadoutOptions) => {
              // The prompt section and the set of hidden declarations must
              // come from the same registry snapshot.
              rendering = listed;
              try {
                return handler(systemPromptOptions === event.systemPromptOptions ? event : { ...event, systemPromptOptions }, ctx);
              } finally { rendering = undefined; }
            };
            refresh = options => {
              const next = snapshot(options.selectedTools);
              if (sameListing(listed, next)) return;
              listed = next;
              const result = render(options);
              if (result?.then) throw new Error('Unsupported asynchronous Pi Code Mode discovery');
            };
            return render(event.systemPromptOptions);
          });
        },
      }),
    });
  };
  const mcp = async (pi: ExtensionAPI) => {
    let autoEnableCodemode: boolean | undefined;
    await createMcpExtension({
      loadConfig: ctx => {
        const config = loadPiNMcpConfig({
          codeMode: mode, globalDir: globalAgentDir(), agentDir: directory, cwd: ctx.cwd, projectTrusted: ctx.isProjectTrusted(),
        });
        autoEnableCodemode = config.autoEnableCodemode;
        return config;
      },
    })({
      ...pi,
      getMcpServers: () => pi.getMcpServers().map(server => ({
        ...server, config: applyMcpExposure(server.config, mode, autoEnableCodemode),
      })),
    });
    // Publish /bg to the command catalog even before the first request.
    pi.on('session_start', (_, ctx) => syncCommand?.(ctx));
    pi.on('mcp_servers_change', (_, ctx) => syncCommand?.(ctx));
  };
  return { codemode, mcp };
}
