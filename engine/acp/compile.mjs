import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { compileResult } from './result.mjs';
import { root } from '../../scripts/pi-baseline.mjs';
import { resolveAgentDir } from '../agent-dir.mjs';
import { openAcpTranscriptWriter } from '../pi-history-compat.ts';
import { cleanEnvironment } from './pi-rpc.mjs';
import { childClosed, killProcessTree } from '../process-tree.mjs';

function executable() {
  const name = process.platform === 'win32' ? 'pi-n.exe' : 'pi-n';
  // Never run a command from the client's cwd or PATH, and never install or
  // build anything on the client's behalf. Both distributions ship at root.
  for (const dir of [root, join(root, 'backend/target/debug'), join(root, 'backend/target/release')]) {
    const path = join(dir, name);
    if (existsSync(path)) return path;
  }
  throw new Error('Piⁿ Compile requires the native runtime. Build it with cargo build --manifest-path backend/Cargo.toml --bin pi-n.');
}

// This JSONL is a display projection only. Runtime owns Planner context, graph
// history, and all worker sessions in its own per-conversation store.
async function transcript(session, { message, images }, piNAcpMessageId) {
  const { plannerDirectory, plannerFile, cwd, id } = session.options;
  mkdirSync(plannerDirectory, { recursive: true, mode: 0o700 });
  const history = await openAcpTranscriptWriter(plannerFile, { cwd, id, directory: plannerDirectory });
  history.appendModelChange(session.model.provider, session.model.id);
  history.appendThinkingLevelChange(session.thinking);
  history.appendMessage({ role: 'user', content: [{ type: 'text', text: message }, ...images], timestamp: Date.now(), piNAcpMessageId });
  session.options.plannerFile = history.file;
  return history;
}

export async function runCompile(session, input, turn, trustProject) {
  const { id, cwd, model, thinking } = session;
  if (!/^[a-z0-9_-]{1,128}$/i.test(id)) throw new Error('Invalid Piⁿ Compile session id');
  const binary = executable();
  const data = join(resolveAgentDir(), 'acp-compile', id);
  if (session.options.plannerFile && !existsSync(join(data, 'events.sqlite'))) {
    throw new Error('Missing Piⁿ Compile history; start a new thread instead of replaying a graph.');
  }
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const env = cleanEnvironment();
  for (const name of Object.keys(env)) {
    if (/^(?:(PLANNER|NODE_AGENT|MERGER)_(MODEL|THINKING)|PLANNER_SYSTEM_PROMPT)$/i.test(name)) delete env[name];
  }
  const child = spawn(binary, ['--acp-compile'], { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...env, PWD: root, PI_N_INSTALLATION_ROOT: root, PI_N_TRUSTED_NODE: process.execPath, PI_N_DATA_DIR: data } });
  let failure, history, terminal, deadline, hardDeadline, releaseClosed;
  const closed = childClosed(child);
  const boundedClosed = Promise.race([
    closed,
    new Promise(resolve => { releaseClosed = resolve; }),
  ]);
  child.once('error', error => { failure = error; });
  child.stdin.on('error', error => { failure ??= error; });
  const cancel = () => {
    if (deadline) return;
    child.stdin.end(); // Rust stops this Run, including any active review and nodes.
    deadline = setTimeout(() => killProcessTree(child.pid), 12000);
    hardDeadline = setTimeout(() => {
      killProcessTree(child.pid);
      child.stdout?.destroy();
      child.stderr?.destroy();
      releaseClosed(null);
    }, 17000);
    deadline.unref?.();
    hardDeadline.unref?.();
  };
  const signal = turn.cancellation.signal;
  signal.addEventListener('abort', cancel, { once: true });
  try {
    // Standalone Compile has no workbench defaults. Only the host may opt in.
    const config = { repository: cwd, model: `${model.provider}/${model.id}`, thinkingLevel: thinking,
      isolatedWorkspacesEnabled: process.env.PI_N_ISOLATED_WORKSPACES_ENABLED === 'true' };
    child.stdin.write(`${JSON.stringify({ goal: input.message, images: input.images, config, trustProject, control: input.control })}\n`);
    for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
      if (signal.aborted) continue;
      const event = JSON.parse(line);
      if (terminal || (history && event.type === 'started')) throw new Error('Unexpected Piⁿ Compile frame');
      if (['error', 'complete', 'stopped'].includes(event.type)) {
        terminal = event;
        continue;
      }
      if (event.type === 'started') history = await transcript(session, input, turn.userMessageId);
      if (!history || !['message_start', 'message_update', 'message_end'].includes(event.type)) continue;
      if (event.type === 'message_end') {
        // Redacted tool slots only exist to preserve live delta indices.
        const content = event.message.content.filter(Boolean);
        if (content.length) history.appendMessage({ ...event.message, content,
          piNAcpMessageId: session.options.v2 ? turn.messageId : undefined });
      }
      for (const update of turn.updates(cwd, event)) await session.update(update);
    }
    const code = await boundedClosed;
    if (failure) throw failure;
    if (code !== 0 || !terminal || (terminal.type === 'complete' && !history)) {
      throw new Error('Piⁿ Compile runtime exited before completion. Check the native runtime version.');
    }
    return compileResult(terminal);
  } finally {
    signal.removeEventListener('abort', cancel);
    if (!terminal) cancel();
    await boundedClosed;
    clearTimeout(deadline);
    clearTimeout(hardDeadline);
  }
}
