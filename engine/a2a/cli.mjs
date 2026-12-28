import { realpathSync, statSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { resolveAgentDir } from '../agent-dir.mjs';
import { a2aEnabled, defaultPort, requireA2aAccess, saveA2aAccess } from './settings.mjs';

const usage = `Usage: node engine/entrypoint.mjs a2a
  --enable | --disable
  serve --cwd DIR [--port ${defaultPort}] [--public-url https://host] [--model provider/id]
        [--mode direct|compile] [--queue 0..128]    (requires PI_N_A2A_TOKEN; grants tool execution)
  list | card AGENT | tasks AGENT [--context-id ID] [--page-token TOKEN]
  send AGENT TEXT [--message-id ID] [--context-id ID] [--task-id ID] [--stream | --async]
  get AGENT ID | cancel AGENT ID | subscribe AGENT ID`;

export async function main(args) {
  const [command, ...rest] = args;
  if (!command || command === '--help') return console.log(usage);
  if (!rest.length && ['--enable', '--disable'].includes(command)) {
    saveA2aAccess(command === '--enable');
    return console.log(`Piⁿ A2A ${command === '--enable' ? 'enabled' : 'disabled'}.`);
  }
  const string = { type: 'string' }, flag = { type: 'boolean' };
  if (command === 'serve') {
    const { values } = parseArgs({ args: rest, options: {
      cwd: string, port: string, 'public-url': string, mode: string, model: string, queue: string,
    } });
    if (!values.cwd || !statSync(values.cwd).isDirectory()) throw new Error(usage);
    requireA2aAccess();
    const token = process.env.PI_N_A2A_TOKEN;
    delete process.env.PI_N_A2A_TOKEN;
    delete process.env.PI_N_ACTIVE_RUN_ID;
    const options = {
      cwd: realpathSync(values.cwd), mode: values.mode ?? 'direct', model: values.model,
      publicUrl: values['public-url'], queue: Number(values.queue ?? 0),
      port: values.port === undefined ? undefined : Number(values.port),
    };
    const { serve } = await import('./server.mjs');
    const { createRunner } = await import('./runner.mjs');
    console.error('Warning: bearer holders may execute commands and change files as this user. Direct publishes tool names on the public Agent Card.');
    const { catalog, run } = createRunner(options);
    const server = await serve({ ...options, token, catalog, enabled: a2aEnabled }, run);
    console.log(`Piⁿ A2A ${options.mode}: ${server.origin}/.well-known/agent-card.json`);
    let closing;
    const stop = () => { closing ??= server.close(); };
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, stop);
    return;
  }
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
    'context-id': string, 'task-id': string, 'message-id': string, 'page-token': string, stream: flag, async: flag,
  } });
  const lengths = { list: 0, card: 1, tasks: 1, get: 2, cancel: 2, subscribe: 2, send: 2 };
  if (lengths[command] !== positionals.length || (values.stream && values.async)) throw new Error(usage);
  const [agent, input] = positionals;
  const print = data => console.log(JSON.stringify(data));
  const { callAgent } = await import('./client.mjs');
  const result = await callAgent(resolveAgentDir(), {
    action: command, agent, messageId: values['message-id'], text: command === 'send' ? input : undefined,
    taskId: command === 'send' ? values['task-id'] : input, contextId: values['context-id'],
    pageToken: values['page-token'], returnImmediately: values.async,
  }, { onEvent: values.stream || command === 'subscribe' ? print : undefined });
  if (result !== undefined) print(result);
}
