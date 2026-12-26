// A Direct RPC process owns exactly one cwd, extension registry and session.
// ACP itself lives in the parent: Pi output and extension logs never share its stdout.
import type { McpServer } from '@agentclientprotocol/sdk';
import { resolveAgentDir } from '../agent-dir.mjs';
import { executionResourcePlan } from '../global-extensions.ts';
import { controlLine } from '../prepared-host.ts';
import { createBashTimeoutBridge } from '../bash-timeout.ts';
import { toolObservation } from '../tool-scope.ts';
import { isWorkspaceTool } from '../tool-outcome.ts';
import { toolDefinition } from '../session-owner.ts';
import { runPiCli, runPiCommandCli } from '../pi-cli-services.ts';
import { validateMcpServerConfig, writeRawStdout, type ExtensionAPI, type ExtensionContext, type InlineExtension } from '../pi-compat.ts';

function literalValues(entries: { name: string; value: string }[]) {
  // Pi's mcp.json syntax can execute !commands or expand ${VAR}. ACP sends literals.
  return Object.fromEntries(entries.map(({ name, value }) => [name,
    value.replaceAll('$', () => '$$').replace(/^!/, () => '$!')]));
}

function clientServer(server: McpServer) {
  const raw = 'command' in server
    ? { command: server.command, args: server.args, env: literalValues(server.env) }
    : server.type === 'http' ? { url: server.url, headers: literalValues(server.headers) } : null;
  if (!raw) throw new Error('Unsupported ACP MCP transport');
  const config = validateMcpServerConfig(server.name, { ...raw, exposure: 'direct' });
  if (typeof config === 'string') throw new Error(`Invalid ACP MCP server: ${server.name}`);
  return { name: server.name, config };
}

// Match Pi's declared tools plus tools reached through Code Mode / tool
// search. Never export schemas, instructions, server addresses or credentials.
async function publishTools(pi: ExtensionAPI, ctx: ExtensionContext) {
  // A short turn can finish before indirect MCP tools have registered.
  // Don't make a stuck server hold the catalog or a turn indefinitely.
  const pending = pi.getPendingNamespaces().map(({ ready }) => ready);
  if (pending.length) {
    let deadline: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.allSettled(pending), new Promise(resolve => { deadline = setTimeout(resolve, 3000); })]);
    clearTimeout(deadline);
  }
  const active = new Set(pi.getActiveTools());
  const tools = pi.getAllTools();
  const indirect = tools.some(tool => (tool.name === 'codemode' || tool.name === 'tool_search') &&
    tool.reachesTools && tool.exposure !== 'hidden' && active.has(tool.name));
  // The host declares its own A2A tool at request time if neither route exists.
  const names = tools.filter(({ name, exposure }) =>
    exposure !== 'hidden' && (active.has(name) || (indirect && (exposure === 'codemode' || exposure === 'deferred')) ||
      (name === 'a2a' && isWorkspaceTool(toolDefinition(ctx.modelRegistry, name))))
  ).map(tool => tool.name);
  writeRawStdout(`${JSON.stringify({ type: 'pi_n_a2a_tools', names })}\n`);
}

export async function runAcpWorker(args: string[]) {
  // Consume only the bootstrap frame; Pi owns every subsequent byte. In particular,
  // never put a T3 MCP session bearer in argv, settings.json or mcp.json.
  const line = await controlLine();
  if (line === null) return;
  const { mcpServers, v2, a2a } = JSON.parse(line) as {
    mcpServers: McpServer[]; v2: boolean; a2a?: 'catalog' | 'turn';
  };
  const servers = mcpServers.map(clientServer);
  const policy: InlineExtension = {
    name: 'pi-n-acp',
    factory(pi) {
      if (a2a === 'catalog') {
        pi.registerCommand('pi-n-a2a-tools', { handler: (_, ctx) => publishTools(pi, ctx) });
      } else if (a2a === 'turn') {
        pi.on('agent_settled', ({ aborted }, ctx) => aborted ? undefined : publishTools(pi, ctx));
      }
      pi.on('session_start', (_event, ctx) => {
        ctx.ui.setStatus('pi-n:acp:policy', 'ready');
        ctx.ui.setStatus('pi-n:acp:rss', String(process.memoryUsage.rss()));
      });
      pi.on('agent_settled', (_event, ctx) => ctx.ui.setStatus('pi-n:acp:rss', String(process.memoryUsage.rss())));
      // Keep live and replay IDs identical without changing upstream Pi or
      // making a second, non-atomic write for a prompt's retry identity.
      pi.on('message_end', async ({ message }, ctx) => {
        if (message.role !== 'user' && message.role !== 'assistant') return;
        const piNAcpMessageId = v2 && await ctx.ui.input('pi-n:acp:message-id', message.role);
        if (piNAcpMessageId) return { message: { ...message, piNAcpMessageId } };
      });
      pi.on('tool_call', async ({ toolName, toolCallId, input }, ctx) => {
        if (toolName === 'read') return;
        const request = JSON.stringify({ toolCallId: toolObservation(ctx, toolCallId).id, toolName, input });
        const allowed = await ctx.ui.confirm('pi-n:acp:permission', request, { signal: ctx.signal });
        if (!allowed || ctx.signal?.aborted) return { block: true, reason: 'Permission denied by the ACP client.' };
      });
    },
  };
  // The Direct worker owns background jobs like any Direct session; the ACP
  // adapter holds the turn open until they finish. Match Direct's job policy.
  const discover = executionResourcePlan(args, resolveAgentDir(), 'node', {
    role: 'direct', bridge: createBashTimeoutBridge('direct'), search: undefined, timeout: undefined,
  });
  // MCP registration errors must never prevent the approval hook from loading.
  const extensions: InlineExtension[] = [policy];
  if (servers.length) extensions.push({ name: 'pi-n-acp-mcp', factory(pi) {
    for (const { name, config } of servers) pi.registerMcpServer(name, config);
  } });
  const load: typeof discover = async context => {
    const resources = await discover(context);
    resources.extensionFactories.push(...extensions);
    return resources;
  };
  if (a2a === 'catalog') return runPiCommandCli(args, load);
  await runPiCli(args, { discover: load });
}
