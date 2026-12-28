import type { McpServer } from '@agentclientprotocol/sdk';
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

export function clientMcp(servers: McpServer[]): InlineExtension {
  const validated = servers.map(clientServer);
  return { name: 'pi-n-client-mcp', factory(pi) {
    for (const { name, config } of validated) pi.registerMcpServer(name, config);
  } };
}
