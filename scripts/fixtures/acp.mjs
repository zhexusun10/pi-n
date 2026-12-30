import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { Readable, Writable } from 'node:stream';
import { client, ndJsonStream } from '@agentclientprotocol/sdk/unstable';
import { client as clientV2 } from '@agentclientprotocol/sdk/experimental/v2/unstable';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { childClosed, scheduleTermination } from '../../engine/process-tree.mjs';
import { removeSandboxMasks } from './sandbox-masks.mjs';
import { compileRuntime } from '../../engine/headless/native-runtime.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
export const launcher = join(root, 'engine/entrypoint.mjs');
export const nativeCompile = compileRuntime(root, process.env);

export async function connect(f, version = 1) {
  const path = join(f.agent, 'acp.json');
  if (!existsSync(path)) writeFileSync(path, JSON.stringify({ enabled: true }));
  const child = spawn(process.execPath, [launcher, 'acp'], { env: f.env, cwd: f.home });
  const closed = childClosed(child);
  let diagnostics = '';
  child.stderr.on('data', bytes => { diagnostics += bytes; });
  const updates = [], approvals = [];
  const connection = (version === 2 ? clientV2() : client()).onNotification('session/update', ({ params }) => {
    updates.push({ sessionId: params.sessionId, ...params.update });
  })
    .onRequest('session/request_permission', async ({ params }) => {
      approvals.push(params);
      if (f.permission) {
        f.permission.resolve();
        await f.decision.promise;
      }
      const choice = params.options.find(option => option.kind === (f.allow ? 'allow_once' : 'reject_once'));
      return { outcome: { outcome: 'selected', optionId: choice.optionId } };
    }).connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
  const call = (method, params, options) => connection.agent.request(method, params, options);
  let closing;
  const api = { call, updates, approvals, hello: undefined, diagnostics: () => diagnostics,
    cancel: sessionId => connection.agent.notify('session/cancel', { sessionId }),
    close() {
      closing ??= (async () => {
        // Release fixture gates so a failed test cannot leave the child waiting
        // for a permission answer after stdin closes.
        f.permission?.resolve();
        f.decision?.resolve();
        try {
          const code = await scheduleTermination(child, closed);
          assert.equal(code, 0, diagnostics);
        } finally {
          f.connections.delete(api);
        }
      })();
      return closing;
    },
  };
  f.connections.add(api);
  try {
    const hello = await call('initialize', version === 2
      ? { protocolVersion: 2, info: { name: 't3-code', version: 'test' }, capabilities: { auth: { terminal: {} } } }
      : { protocolVersion: 1, clientCapabilities: {} });
    assert.equal(hello.protocolVersion, version);
    assert.equal((hello.info ?? hello.agentInfo).name, 'pi-n');
    assert.ok(version === 2 ? hello.capabilities.session : hello.agentCapabilities.loadSession);
    api.hello = hello;
    return api;
  } catch (error) {
    await f.close().catch(() => {});
    throw error;
  }
}

export const ask = (api, sessionId, text) => api.call('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
export const reply = api => api.updates.filter(u => u.sessionUpdate === 'agent_message_chunk').map(u => u.content.text).join('');

// V2 acknowledges insertion, not completion. A resume or an earlier turn can
// already have emitted idle, so only accept a terminal update after this receipt.
export async function waitForTurn(t, api, { messageId }, expected = 'end_turn') {
  assert.ok(messageId);
  let terminal;
  await t.waitFor(() => {
    const start = api.updates.findIndex(u => u.sessionUpdate === 'user_message' && u.messageId === messageId);
    assert.notEqual(start, -1, 'missing user message for ' + messageId);
    const { sessionId } = api.updates[start];
    terminal = api.updates.find((u, i) => i > start && u.sessionId === sessionId &&
      u.sessionUpdate === 'state_update' && u.state === 'idle');
    assert.ok(terminal, 'turn did not finish: ' + messageId);
  }, { timeout: 20000 });
  assert.equal(terminal.stopReason, expected, terminal.error?.message);
  return terminal;
}

// Replace only the inference endpoint. Both acceptance paths run the shipped
// launcher, Pi provider adapter, extension stack, tools and JSONL persistence.
export async function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'pi-n-acp-')));
  const project = join(home, 'project 空格');
  const agent = join(home, '.pi-n', 'pi-agent');
  mkdirSync(project);
  mkdirSync(agent, { recursive: true });
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home,
    PI_CODING_AGENT_DIR: agent, PI_N_ISOLATED_PI_MODELS: '1', PI_OFFLINE: '1', DO_NOT_TRACK: '1',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(home, '.gitconfig') };
  for (const key of ['SystemRoot', 'WINDIR', 'PATHEXT', 'ComSpec', 'LANG',
    'CARGO_TARGET_DIR', 'CARGO_BUILD_TARGET_DIR', 'CARGO_BUILD_TARGET']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const requests = [];
  let bgCalls = 0;
  const waiting = Promise.withResolvers();
  // The client releases each stage only after observing the previous one live.
  const progress = Object.fromEntries(['start', 'args', 'read', 'search', 'command'].map(key => [key, Promise.withResolvers()]));
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const bytes of req) chunks.push(bytes);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(body);
    const { model, messages } = body;
    const user = JSON.stringify(messages.findLast(message => message.role === 'user')?.content);
    const result = messages.at(-1);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    function emit(delta, finish_reason = null) {
      res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model,
        ...(finish_reason && state.usage && { usage: state.usage }),
        choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    }
    emit({ role: 'assistant' });
    if (user.includes('hold-open')) {
      emit({ content: 'started' });
      waiting.resolve();
      return;
    }
    // A real failed tool, followed by an explicit provider failure. Neither
    // the tool's diagnostic nor the earlier streamed text settles the task.
    if (user.includes('tool-failure-proof')) {
      if (result.role !== 'tool') {
        emit({ content: 'working' });
        emit({ tool_calls: [{ id: 'failed', index: 0, type: 'function',
          function: { name: 'bash', arguments: JSON.stringify({ command: 'exit 7' }) } }] });
        emit({}, 'tool_calls');
      } else emit({}, 'content_filter');
      res.end('data: [DONE]\n\n');
      return;
    }
    if (user.includes('progress-proof')) {
      const step = messages.slice(messages.findLastIndex(m => m.role === 'user')).filter(m => m.role === 'tool').length;
      const [gate, name, args] = [
        ['start', 'read', { path: 'activity.txt' }],
        ['read', 'bash', { command: 'grep -n needle activity.txt' }],
        ['search', 'bash', { command: 'printf command-ready' }],
        ['command'],
      ][step];
      await progress[gate].promise;
      if (name) {
        const id = `call_${'x'.repeat(36)}|fc_${'y'.repeat(45)}${step}`;
        emit({ tool_calls: [{ id, index: 0, type: 'function', function: { name, arguments: '' } }] });
        if (!step) await progress.args.promise;
        emit({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] });
        emit({}, 'tool_calls');
      } else emit({ content: 'Piⁿ:finished' }, 'stop');
      res.end('data: [DONE]\n\n');
      return;
    }
    if (JSON.stringify(messages).includes('background-proof')) {
      bgCalls++;
      if (bgCalls === 1) {
        emit({ tool_calls: [{ id: 'bg-job', index: 0, type: 'function', function: { name: 'bash',
          arguments: JSON.stringify({ command: 'until test -f bg-finish; do sleep 0.05; done; printf bg-result-done', background: true, timeout: 60 }) } }] });
        emit({}, 'tool_calls');
      } else emit({ content: bgCalls === 2 ? 'Piⁿ:waiting' : 'Piⁿ:resumed' }, 'stop');
      res.end('data: [DONE]\n\n');
      return;
    }
    const scripted = body.tools?.some(tool => tool.function.name === 'codemode');
    const planner = body.tools?.some(tool => tool.function.name === 'edit_graph') ||
      (scripted && messages.some(m => m.role === 'system' && JSON.stringify(m.content).includes('edit_graph(')));
    const planning = planner && user.includes('compile-proof');
    const reviewing = planner && user.includes('All nodes are completed');
    const node = !planner && user.includes('NODE_ACTION');
    if (node && result.role !== 'tool') state.onNodeStart?.();
    const writing = user.includes('write-proof');
    const mcp = user.includes('mcp-proof');
    const script = code => ({ name: 'codemode', arguments: JSON.stringify({ code }) });
    if (scripted && user.includes('a2a-discovery-proof') && result.role !== 'tool') {
      emit({ tool_calls: [{ id: 'a2a-list-' + requests.length, index: 0, type: 'function',
        function: script('return [await api("a2a"), await tools.a2a({ action: "list" })]') }] });
      emit({}, 'tool_calls');
    } else if (user.includes('delegate-proof') && result.role !== 'tool') {
      const args = user.includes('delegate-proof missing')
        ? { action: 'send', agent: 'reviewer' }
        : { action: 'send', agent: 'reviewer', text: 'Check this change' };
      emit({ tool_calls: [{ id: 'delegate', index: 0, type: 'function',
        function: { name: 'a2a', arguments: JSON.stringify(args) } }] });
      emit({}, 'tool_calls');
    } else if (scripted && user.includes('nested-proof') && result.role !== 'tool') {
      const code = 'await tools.read({path:"activity.txt"}); try { await tools.read({path:"missing.txt"}) } catch {}';
      emit({ tool_calls: [{ id: 'script', index: 0, type: 'function', function: script(code) }] });
      emit({}, 'tool_calls');
    } else if (reviewing && state.interruptReview === 'after-tool' && result.role !== 'tool') {
      emit({ content: 'Planner:checking' });
      emit({ tool_calls: [{ id: 'review-check', index: 0, type: 'function',
        function: { name: 'read_graph', arguments: '{}' } }] });
      emit({}, 'tool_calls');
    } else if (reviewing && state.interruptReview) {
      emit({}, 'content_filter');
    } else if (scripted && planner && result.role !== 'tool' && (reviewing || user.includes('background-probe'))) {
      // Reuse the planning call ID on review. The native graph snapshot must
      // still reach the second child after the usual background launch window.
      const code = reviewing
        ? `await tools.bash({command:"sleep 0.7"});
           await tools.read({path:"compiled.txt"});
           return await tools.read_graph({node_id:"proof"})`
        : '// @options: {"background":true}\nreturn await tools.read_graph({})';
      emit({ tool_calls: [{ id: reviewing ? 'graph' : 'probe', index: 0, type: 'function', function: script(code) }] });
      emit({}, 'tool_calls');
    } else if (planning && result.role !== 'tool') {
      const nodes = [{ id: 'proof', ...(user.includes('private-proof') && { isolatedWorkspace: true }), task: user.includes('hold-node') ? 'NODE_ACTION hold-open' : 'NODE_ACTION' }];
      // Providers can start a tool block before streaming visible text. The
      // original content index must survive redaction until message_end.
      emit({ tool_calls: [{ id: scripted ? 'graph' : `graph-${requests.length}`, index: 0, type: 'function',
        function: scripted ? script(`return await tools.edit_graph(${JSON.stringify({ nodes })})`)
          : { name: 'edit_graph', arguments: JSON.stringify({ nodes }) } }] });
      emit({ content: 'Planner:starting' });
      emit({}, 'tool_calls');
    } else if (node && result.role !== 'tool') {
      emit({ content: 'private node stream' });
      emit({ tool_calls: [{ id: `node-${requests.length}`, index: 0, type: 'function',
        function: scripted ? script('return await tools.bash({command:"printf compiled > compiled.txt"})')
          : { name: 'write', arguments: JSON.stringify({ path: 'compiled.txt', content: 'Executed by Runtime\n' }) } }] });
      emit({}, 'tool_calls');
    } else if (planner || node) {
      emit({ content: node ? 'private node result' : 'Planner:' });
      emit({ content: reviewing ? 'reviewed' : planning ? 'planned' : 'continued' });
      emit({}, 'stop');
    } else if ((writing || mcp) && result.role !== 'tool') {
      const path = user.includes('write-proof-prefixed') ? '@proof.txt' : 'proof.txt';
      const tool = mcp ? { name: 'mcp__t3_code__orchestrator_capabilities', arguments: '{}' }
        : { name: 'write', arguments: JSON.stringify({ path, content: 'Piⁿ ACP ✓\n' }) };
      emit({ tool_calls: [{ id: `call-${requests.length}`, index: 0, type: 'function', function: tool }] });
      emit({}, 'tool_calls');
    } else {
      const reply = writing ? (/denied/i.test(JSON.stringify(result.content)) ? 'rejected' : 'written')
        : mcp ? (JSON.stringify(result.content).includes('inheritedProviderInstanceId') ? 'connected' : 'missing')
        : user.includes('remember-proof') ? (JSON.stringify(messages).includes('Piⁿ:written') ? 'remembered' : 'lost')
        : 'hello';
      emit({ content: 'Piⁿ:' });
      emit({ content: reply });
      emit({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: { fixture: {
    baseUrl, api: 'openai-completions', apiKey: 'not-a-live-key', models: [
      { id: 'small', name: 'Fixture Small' }, { id: 'vision/test', name: 'Fixture Vision', input: ['text', 'image'], reasoning: true },
      { id: 'hidden' },
    ],
  } } }));
  writeFileSync(join(agent, 'model-visibility.json'), JSON.stringify({ hiddenModels: ['fixture/hidden'] }));
  const connections = new Set();
  const state = { home, env, project, agent, requests, progress, waiting: waiting.promise, connections };
  state.setUsage = (input, output) => {
    state.usage = { prompt_tokens: input, completion_tokens: output, total_tokens: input + output };
  };
  let closing;
  state.close = () => closing ??= (async () => {
    state.permission?.resolve();
    state.decision?.resolve();
    waiting.resolve();
    for (const gate of Object.values(progress)) gate.resolve();
    const results = await Promise.allSettled([...connections].map(api => api.close()));
    server.closeAllConnections();
    await new Promise(resolve => server.close(() => resolve()));
    // Compile strips PI_N_* cache overrides. The fixture HOME owns the default
    // Linux runtime cache; reclaim its masks only after the workers have exited.
    removeSandboxMasks(join(home, '.cache/pi-n/workspaces/.pi-n-workspaces'));
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  })();
  return state;
}
