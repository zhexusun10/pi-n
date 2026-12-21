// A Direct RPC process owns exactly one cwd, extension registry and session.
// ACP itself lives in the parent: Pi output and extension logs never share its stdout.
import type { McpServer } from '@agentclientprotocol/sdk';
import { resolveAgentDir } from '../agent-dir.mjs';
import { executionResourcePlan } from '../global-extensions.ts';
import { controlLine } from '../prepared-host.ts';
import { createBashTimeoutBridge } from '../bash-timeout.ts';
import { executionToolCallId } from '../tool-context.ts';
import { runPiCli } from '../pi-cli-services.ts';
import { validateMcpServerConfig, type InlineExtension } from '../pi-compat.ts';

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

export async function runAcpWorker(args: string[]) {
  // Consume only the bootstrap frame; Pi owns every subsequent byte. In particular,
  // never put a T3 MCP session bearer in argv, settings.json or mcp.json.
  const line = await controlLine();
  if (line === null) return;
  const { mcpServers, v2 } = JSON.parse(line) as { mcpServers: McpServer[]; v2: boolean };
  const servers = mcpServers.map(clientServer);
  const policy: InlineExtension = {
    name: 'pi-n-acp',
    factory(pi) {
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
        const request = JSON.stringify({ toolCallId: executionToolCallId(ctx.sessionManager, toolCallId), toolName, input });
        const allowed = await ctx.ui.confirm('pi-n:acp:permission', request, { signal: ctx.signal });
        if (!allowed || ctx.signal?.aborted) return { block: true, reason: 'Permission denied by the ACP client.' };
      });
    },
  };
  // Neither adapter owns background work after the foreground turn ends.
  // Use the existing foreground-only timeout policy without changing user settings.
  const discover = executionResourcePlan(args, resolveAgentDir(), 'node', {
    role: 'direct', bridge: createBashTimeoutBridge('node'), search: undefined, timeout: undefined,
  });
  // MCP registration errors must never prevent the approval hook from loading.
  const extensions: InlineExtension[] = [policy];
  if (servers.length) extensions.push({ name: 'pi-n-acp-mcp', factory(pi) {
    for (const { name, config } of servers) pi.registerMcpServer(name, config);
  } });
  await runPiCli(args, { async discover(context) {
    const resources = await discover(context);
    resources.extensionFactories.push(...extensions);
    return resources;
  } });
}
