// Keep the session's tool policy separate from Pi's native discovery and execution.
import { captureOutputLimit } from './pi-output-compat.ts';
import { samePath } from './path-identity.mjs';
import { markScriptOnly } from './codemode-request.ts';
import { syncScriptJobCommand, withBackgroundCodemode } from './codemode-background.ts';
import { applyMcpExposure, loadPiNMcpConfig } from './mcp-config.ts';
import { bindDiscoveryLoadout, codeModeEntry, restoreCodeMode, scriptToolOwner, type CodeMode, type McpDiscovery } from './tool-registry.ts';
import {
  createCodemodeExtension, createMcpExtension, MCP_SERVERS_SECTION, mcpNamespace, renderServersSection,
  type ExtensionAPI, type ExtensionContext, type LoadoutOptions, type McpServerEntry,
} from './pi-compat.ts';
import type { SessionJobBridge } from './session-jobs.ts';

export type { CodeMode } from './tool-registry.ts';

const environmentHint = /^You can inspect PI_\* environment variables for current model and session details\.?$/;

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
  bridge: SessionJobBridge, shared: boolean, openaiCodeModeOnly = true, plannerMcpRoot?: string) {
  // Either inline factory may be replaced. Bind once, from a live extension,
  // and retain the request, listing ownership and MCP client on UI rebind.
  let selection: ReturnType<typeof bindDiscoveryLoadout> | undefined;
  let mode: CodeMode | undefined;
  let saved = false;
  let renderScript: ((options: LoadoutOptions, managed: boolean) => boolean) | undefined;
  let client: McpDiscovery | undefined;

  function bind(pi: ExtensionAPI, ctx: ExtensionContext) {
    return selection ??= bindDiscoveryLoadout(pi, ctx, {
      get mode() { return mode; },
      get mcp() { return client; },
      command: !shared && bridge.allowBackground && scriptToolOwner(ctx.modelRegistry) === 'workspace'
        ? enabled => syncScriptJobCommand(pi, bridge, ctx, enabled) : undefined,
      render(options, managed) {
        bridge.setCodeMode?.(managed && options.selectedTools.includes('codemode'));
        return renderScript?.(options, managed) ?? false;
      },
    });
  }
  function release() {
    selection?.dispose();
    selection = undefined;
    client = undefined;
    renderScript = undefined;
    mode = undefined;
    saved = false;
  }

  const codemode = (pi: ExtensionAPI) => {
    const listing = discoverySection('codemode');
    const initialMode = (provider?: string): CodeMode =>
      openaiCodeModeOnly && (provider === 'openai' || provider === 'openai-codex') ? 'only' : preference;
    pi.on('session_start', (_, ctx) => {
      if (mode) return;
      const restored = restoreCodeMode(ctx.sessionManager);
      saved = !!restored;
      mode = restored ?? initialMode(ctx.model?.provider);
      if (scriptToolOwner(ctx.modelRegistry) === 'workspace') bind(pi, ctx).preview('model');
    });
    pi.on('model_select', ({ model }, ctx) => {
      if (saved || !mode) return;
      const next = initialMode(model.provider);
      if (next === mode) return;
      mode = next;
      selection?.preview('model');
      bridge.setCodeMode?.(scriptToolOwner(ctx.modelRegistry) === 'workspace' && pi.getActiveTools().includes('codemode'));
    });
    pi.on('context_with_system', ({ messages }) => {
      if (selection?.scriptOnly) markScriptOnly(messages);
    });
    pi.on('message_start', ({ message }) => { if (message.role === 'assistant') selection?.finishRequest(); });
    pi.on('session_shutdown', release);
    pi.on('agent_settled', () => { selection?.finishRequest(); renderScript = undefined; });
    pi.on('agent_start', () => {
      if (saved || !mode) return;
      // Pin the opening model's Harness choice, not one request's activation.
      pi.appendEntry(codeModeEntry, mode);
      saved = true;
    });
    const install = createCodemodeExtension({
      get mode() { return mode === 'on' || mode === 'only' ? mode : undefined; },
    });
    let rendering: string[] | undefined;
    const api: ExtensionAPI = {
      ...pi,
      getActiveTools: () => rendering ?? selection?.executing() ?? pi.getActiveTools(),
      // pi-trim covers system messages, not api(), describeTool() or ALL_TOOLS.
      // Filter only Code Mode's view; other extensions still see the original guidelines.
      getAllTools() {
        return pi.getAllTools().map(tool => {
          const rules = tool.promptGuidelines;
          if (!rules?.length) return tool;
          const promptGuidelines = rules.filter(rule => !environmentHint.test(rule.trim()));
          return promptGuidelines.length === rules.length ? tool : { ...tool, promptGuidelines };
        });
      },
      registerTool(tool) {
        // Pi resolves replacements and restores the branch's tool selection
        // before session_start. Keep the definition available for both steps,
        // then hide only our own script tool when the bound session is Off.
        pi.registerTool({ ...tool, get exposure() { return mode === 'off' ? 'hidden' : tool.exposure; } });
      },
    };
    return install({
      ...withBackgroundCodemode(api, bridge, shared),
      on: new Proxy(pi.on, {
        apply(register, _, [name, handler]) {
          if (name !== 'before_agent_start') return Reflect.apply(register, pi, [name, handler]);
          return pi.on('before_agent_start', (event, ctx) => {
            if (scriptToolOwner(ctx.modelRegistry) === 'extension') return;
            // Render before MCP so it can skip duplicate namespaces. At the
            // actual request boundary Pi has resolved explicit selectedTools
            // vs live activation, and direct servers may have registered.
            const render = (systemPromptOptions: LoadoutOptions, names: string[]) => {
              rendering = names;
              try {
                return handler(systemPromptOptions === event.systemPromptOptions ? event : { ...event, systemPromptOptions }, ctx);
              } finally { rendering = undefined; }
            };
            renderScript = (options, managed) => {
              // A replacement owns its instructions. Withdraw only our slot.
              if (!managed) return listing.publish(options, undefined);
              // Pi returns live schema, guideline and namespace references. Even
              // a re-registration can edit them in place. Render the final
              // registry instead of trying to infer changes from object identity.
              // Keep Pi's generated listing separate from extension edits.
              const draft: LoadoutOptions = { ...options, sections: {} };
              const result = render(draft, options.selectedTools);
              if (result?.then) throw new Error('Unsupported asynchronous Pi Code Mode discovery');
              return listing.publish(options, draft.sections.codemode);
            };
            const names = pi.getActiveTools();
            bridge.setCodeMode?.(names.includes('codemode'));
            const result = render(event.systemPromptOptions, names);
            listing.capture(event.systemPromptOptions);
            return result;
          });
        },
      }),
    });
  };
  const mcp = async (pi: ExtensionAPI) => {
    const listing = discoverySection(MCP_SERVERS_SECTION);
    let configMode: CodeMode;
    let autoEnableCodemode: boolean | undefined;
    let files: McpServerEntry[] = [];
    const servers = new Map<string, McpServerEntry>();
    const render: McpDiscovery['render'] = (options, route, scripts) => {
      if (!servers.size || !route) return listing.publish(options, undefined);
      const tools = pi.getAllTools();
      const listed = new Set<string>();
      // A custom section with the same name does not prove that Pi's
      // namespace listing was actually published.
      if (scripts) {
        const hidden = scripts === 'only' ? new Set(options.selectedTools) : undefined;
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
        const config = route === 'codemode' ? entry.config : applyMcpExposure(entry.config, 'off', autoEnableCodemode);
        return [{ entry: { ...entry, config }, connection: namespaces.get(name) }];
      }));
      listing.publish(options, section);
    };
    await createMcpExtension({
      loadConfig: ctx => {
        // Both indirect exposures register deferred tools. Keep the config
        // stable across Off/Only draft switches; changing it reconnects Pi.
        const draft = mode && !saved && openaiCodeModeOnly && preference === 'off';
        configMode = draft ? 'auto' : mode ?? preference;
        const config = loadPiNMcpConfig({
          codeMode: configMode, globalDir: globalAgentDir(), agentDir: directory,
          cwd: ctx.cwd, projectTrusted: ctx.isProjectTrusted() || (!!plannerMcpRoot && samePath(plannerMcpRoot, ctx.cwd)),
        });
        autoEnableCodemode = config.autoEnableCodemode;
        files = config.servers;
        return draft ? { ...config, autoEnableCodemode: false } : config;
      },
    })({
      ...pi,
      setActiveTools: names => selection?.setMcpTools(names),
      registerTool(tool) {
        pi.registerTool({ ...tool, execute: (...args) => captureOutputLimit('pi-mcp', () => tool.execute(...args)) });
      },
      on: new Proxy(pi.on, {
        apply(register, _, [name, handler]) {
          if (name !== 'session_start') return Reflect.apply(register, pi, [name, handler]);
          pi.on('session_shutdown', release);
          return pi.on('session_start', (event, ctx) => {
            // Pi replays this event on bindExtensions. Restarting its client
            // would orphan connections and in-flight namespace promises.
            if (client) return;
            bind(pi, ctx);
            client = {
              get routes() {
                if (!servers.size) return;
                const exposures = new Set([...servers.values()].flatMap(({ config }) =>
                  config.enabled === false ? [] : [config.exposure ?? 'codemode', ...Object.values(config.toolExposure ?? {})]));
                return { codemode: exposures.has('codemode'), deferred: exposures.has('deferred'), auto: autoEnableCodemode !== false };
              },
              render,
            };
            return handler(event, ctx);
          });
        },
      }),
      getMcpServers() {
        servers.clear();
        const registered = pi.getMcpServers().map(server => {
          const config = applyMcpExposure(server.config, configMode, autoEnableCodemode);
          servers.set(mcpNamespace(server.name), { name: server.name, config, source: server.extensionPath, scope: 'extension' });
          return { ...server, config };
        });
        // File definitions win, including after namespace normalization.
        for (const entry of files) servers.set(mcpNamespace(entry.name), entry);
        selection?.preview('servers');
        return registered;
      },
    });
    // Run after Pi's asynchronous MCP handler and before later extensions.
    pi.on('before_agent_start', event => listing.capture(event.systemPromptOptions));
  };
  // A2A needs the same request-time declaration pass even if Pi excluded
  // both built-ins. All three extensions share one binding per session.
  function bindDelegation(pi: ExtensionAPI) {
    pi.on('session_start', (_, ctx) => { bind(pi, ctx); });
    pi.on('session_shutdown', release);
  }
  return { codemode, mcp, bindDelegation };
}
