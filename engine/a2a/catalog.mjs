import { PiRpc } from '../headless/pi-rpc.mjs';

const priority = ['codemode', 'bash', 'read', 'edit', 'write', 'web_search'];

async function collect(rpc) {
  const { commands } = await rpc.request('get_commands');
  const owns = (name, path) => commands.some(command =>
    command.source === 'extension' && command.name === name && command.sourceInfo?.path === path);
  if (!owns('pi-n-a2a-tools', '<inline:pi-n-acp>')) throw new Error('Piⁿ Direct tool discovery unavailable');
  // Pi's built-in /mcp waits for direct servers too, unlike pending
  // namespaces. Never run an extension or template that took its name.
  if (owns('mcp', 'builtin:mcp')) {
    let deadline;
    try {
      await Promise.race([
        rpc.request('prompt', { message: '/mcp' }),
        new Promise(resolve => { deadline = setTimeout(resolve, 10000); }),
      ]);
    } finally { clearTimeout(deadline); }
  }
  await rpc.request('prompt', { message: '/pi-n-a2a-tools' });
}

export class DirectToolCatalog {
  constructor(cwd, model) {
    this.cwd = cwd;
    this.model = model;
  }

  update(names) {
    // This text is public. Only publish identifiers, never arbitrary prose
    // or paths supplied by extension metadata.
    const remaining = new Set(names.filter(name =>
      typeof name === 'string' && /^[\p{L}\p{N}_.:-]+$/u.test(name)));
    const first = priority.filter(name => remaining.delete(name));
    this.names = [...first, ...[...remaining].sort()];
  }

  async load() {
    // Use Direct's actual extension loader, MCP client and trust policy. The
    // command-only host blocks inference and does not persist a conversation.
    const rpc = new PiRpc({ cwd: this.cwd, model: this.model, mcpServers: [], a2a: 'catalog' }, event => {
      if (event.type === 'pi_n_a2a_tools') this.update(event.names);
      if (event.type === 'extension_ui_request' && ['confirm', 'select', 'input', 'editor'].includes(event.method)) {
        rpc.send({ type: 'extension_ui_response', id: event.id, cancelled: true });
      }
    }, () => {});
    let deadline;
    try {
      await Promise.race([
        collect(rpc),
        new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error('A2A tool discovery timed out')), 30000); }),
      ]);
      if (!this.names) throw new Error('Piⁿ Direct did not report its tool catalog');
    } finally {
      clearTimeout(deadline);
      await rpc.close();
    }
  }
}
