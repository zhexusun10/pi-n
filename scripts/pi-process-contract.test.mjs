import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve as resolvePath } from 'node:path';
import { test } from 'node:test';
import { EXECUTION, HOST_BINDING } from '../engine/contracts/execution.generated.ts';
import { root, lock } from './pi-baseline.mjs';

// Exercise the same CLI and IPC entrypoints the Rust host launches, without
// loading user credentials or contacting a provider. This catches SDK imports,
// CLI flags and DTO drift that a types-only compatibility probe cannot see.

// Ensure direct `node --test scripts/pi-process-contract.test.mjs` runs inside
// an outer Pi^n/Pi shell do not leak outer Run/session bindings into child probes.
for (const key of Object.keys(process.env)) {
  const upper = key.toUpperCase();
  if ((upper.startsWith('PI_N_') && !['PI_N_TRUSTED_GIT', 'PI_N_TRUSTED_NODE', 'PI_N_NODE_PATH', 'PI_N_MANAGED_GIT_PATH'].includes(upper)) ||
      /^PI_(?:SESSION_ID|SESSION_FILE|CODING_AGENT_DIR|CODING_AGENT|MODEL|PROVIDER|REASONING_LEVEL|THINKING)$/i.test(key)) {
    delete process.env[key];
  }
}

function settleRpc(child, role) {
  // Match Rust's Planner/Node/Merger handoff window. Immediate EOF can race extension
  // and source-loader cleanup on Windows/Node 24 (UV_HANDLE_CLOSING assertion).
  const timer = setTimeout(() => child.stdin.end(), ['planner', 'node', 'merger'].includes(role) ? 500 : 0);
  child.once('close', () => clearTimeout(timer));
}

test('production Pi CLI reports the pinned version', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-n-pi-cli-'));
  try {
    const stdout = execFileSync(process.execPath, [join(root, 'engine/entrypoint.mjs'), '--version'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 30000,
      env: { ...process.env, PI_CODING_AGENT_DIR: dir },
    });
    assert.equal(stdout.trim(), lock.packageVersion);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Provider/Auth private readiness loads code only and preserves authentication bytes', { timeout: 30000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pi-n-auth-prepared-'));
  const auth = join(directory, 'auth.json');
  const original = '{ "sentinel": { "type": "api_key", "key": "isolated-not-a-real-key" } }\n';
  writeFileSync(auth, original);
  const child = spawn(process.execPath, [join(root, 'engine/provider-host.ts')], {
    cwd: root, env: { ...process.env, PI_CODING_AGENT_DIR: directory, PI_N_ISOLATED_PI_MODELS: '1', PI_OFFLINE: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exit = new Promise((resolve, reject) => { child.on('error', reject); child.on('close', code => resolve(code)); });
  const lines = createInterface({ input: child.stdout });
  let diagnostics = '';
  child.stderr.on('data', bytes => { diagnostics += bytes; });
  let timer;
  try {
    const reply = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`Provider/Auth readiness timed out: ${diagnostics}`)), 20000);
      lines.once('line', line => { try { resolve(JSON.parse(line)); } catch (error) { reject(error); } });
    });
    child.stdin.write(`${JSON.stringify({ version: 1, operation: 'pi_n_prepare', id: 'isolated-ready' })}\n`);
    const ready = await Promise.race([reply, exit.then(code => { throw new Error(`Provider/Auth exited before readiness: ${code}: ${diagnostics}`); })]);
    assert.deepEqual(ready, { version: 1, id: 'isolated-ready', result: { ready: true } });
    assert.equal(readFileSync(auth, 'utf8'), original);
    child.stdin.end();
    assert.equal(await exit, 0, diagnostics);
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exit;
    lines.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Provider/Auth Codex browser login exposes method and callback prompts and can restart after cancellation', { timeout: 30000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pi-n-codex-login-'));
  const auth = join(directory, 'auth.json');
  const original = '{}\n';
  writeFileSync(auth, original);
  const child = spawn(process.execPath, [join(root, 'engine/provider-host.ts')], {
    cwd: root, env: { ...process.env, PI_CODING_AGENT_DIR: directory, PI_N_ISOLATED_PI_MODELS: '1', PI_OFFLINE: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exit = new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
  const lines = createInterface({ input: child.stdout });
  const replies = lines[Symbol.asyncIterator]();
  let diagnostics = '';
  child.stderr.on('data', bytes => { diagnostics += bytes; });
  async function call(fields) {
    child.stdin.write(`${JSON.stringify({ version: 1, ...fields })}\n`);
    const next = await replies.next();
    assert.equal(next.done, false, diagnostics);
    const reply = JSON.parse(next.value);
    assert.ok(reply.result, 'Provider/Auth must not return a transport error');
    return reply.result;
  }
  async function pollUntil(id, ready) {
    for (let attempt = 0; attempt < 150; attempt++) {
      const state = await call({ operation: 'poll', id });
      if (ready(state)) return state;
      assert.equal(state.status, 'pending', 'login must stay interactive until cancellation');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('Expected Codex authentication prompt did not arrive');
  }
  try {
    const started = await call({ operation: 'login', provider: 'openai-codex', method: 'oauth' });
    const selection = await pollUntil(started.id, state => state.prompt?.type === 'select');
    assert.ok(selection.prompt.options.some(option => option.id === 'browser'));
    assert.ok(selection.prompt.options.some(option => option.id === 'device_code'));
    await call({ operation: 'respond', id: started.id, promptId: selection.prompt.id, value: 'browser' });
    const browser = await pollUntil(started.id, state => state.prompt?.type === 'manual_code' && state.events.some(event => event.type === 'auth_url'));
    const authorization = browser.events.find(event => event.type === 'auth_url');
    assert.equal(new URL(authorization.url).origin, 'https://auth.openai.com');
    await call({ operation: 'cancel', id: started.id });
    await pollUntil(started.id, state => state.status === 'cancelled');
    const restarted = await call({ operation: 'login', provider: 'openai-codex', method: 'oauth' });
    assert.notEqual(restarted.id, started.id);
    await pollUntil(restarted.id, state => state.prompt?.type === 'select');
    await call({ operation: 'cancel', id: restarted.id });
    await pollUntil(restarted.id, state => state.status === 'cancelled');
    assert.equal(readFileSync(auth, 'utf8'), original, 'starting and cancelling login never stores credentials');
    child.stdin.end();
    assert.equal(await exit, 0, diagnostics);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exit;
    lines.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Provider/Auth OpenAI OAuth exposes its browser URL and callback prompt', { timeout: 30000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pi-n-openai-login-'));
  const auth = join(directory, 'auth.json');
  writeFileSync(auth, '{}\n');
  const child = spawn(process.execPath, [join(root, 'engine/provider-host.ts')], {
    cwd: root, env: { ...process.env, PI_CODING_AGENT_DIR: directory, PI_N_ISOLATED_PI_MODELS: '1', PI_OFFLINE: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exit = new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
  const lines = createInterface({ input: child.stdout });
  const replies = lines[Symbol.asyncIterator]();
  let diagnostics = '';
  child.stderr.on('data', bytes => { diagnostics += bytes; });
  async function call(fields) {
    child.stdin.write(`${JSON.stringify({ version: 1, ...fields })}\n`);
    const next = await replies.next();
    assert.equal(next.done, false, diagnostics);
    const reply = JSON.parse(next.value);
    assert.ok(reply.result, 'Provider/Auth must not return a transport error');
    return reply.result;
  }
  try {
    const started = await call({ operation: 'login', provider: 'openai', method: 'oauth' });
    let state;
    for (let attempt = 0; attempt < 150; attempt++) {
      state = await call({ operation: 'poll', id: started.id });
      if (state.status !== 'pending' || (state.prompt?.type === 'manual_code' && state.events.some(event => event.type === 'auth_url'))) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    if (state.status === 'failed' && /1455/.test(state.error || '')) {
      assert.match(state.error, /1455/, 'an occupied OAuth callback port is reported clearly');
      child.stdin.end();
      assert.equal(await exit, 0, diagnostics);
      return;
    }
    assert.equal(state.status, 'pending', state.error || 'OpenAI OAuth should remain interactive');
    assert.equal(state.prompt?.type, 'manual_code');
    const authorization = state.events.find(event => event.type === 'auth_url');
    assert.equal(new URL(authorization.url).origin, 'https://auth.openai.com');
    await call({ operation: 'cancel', id: started.id });
    for (let attempt = 0; attempt < 150; attempt++) {
      state = await call({ operation: 'poll', id: started.id });
      if (state.status === 'cancelled') break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(state.status, 'cancelled');
    assert.equal(readFileSync(auth, 'utf8'), '{}\n');
    child.stdin.end();
    assert.equal(await exit, 0, diagnostics);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exit;
    lines.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Settings IPC discovers extensions and persists removal/restoration without executing user code', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-n-pi-extensions-ipc-'));
  try {
    const global = join(dir, 'global');
    mkdirSync(join(global, 'extensions'), { recursive: true });
    const file = join(global, 'extensions/probe.ts');
    const code = 'throw new Error("must not execute at discovery");';
    writeFileSync(file, code);
    const call = fields => JSON.parse(execFileSync(process.execPath, [join(root, 'engine/extensions-host.ts')], {
      encoding: 'utf8', timeout: 30000, input: JSON.stringify({ version: 1, ...fields }),
      env: { ...process.env, PI_CODING_AGENT_DIR: join(dir, 'own'), PI_N_GLOBAL_PI_AGENT_DIR: global, PI_N_ISOLATED_PI_MODELS: '1' },
    })).result;
    const catalog = call({ operation: 'catalog' });
    const continuity = catalog.extensions.find(extension => extension.id === 'npm:pi-continuity');
    assert.ok(continuity?.bundled);
    assert.equal(continuity.required, false);
    assert.equal(continuity.enabled, true);
    assert.equal(call({ operation: 'set_enabled', id: continuity.id, enabled: false }).extensions.find(value => value.id === continuity.id).enabled, false);
    assert.equal(call({ operation: 'catalog' }).extensions.find(value => value.id === continuity.id).enabled, false);
    assert.equal(call({ operation: 'set_enabled', id: continuity.id, enabled: true }).extensions.find(value => value.id === continuity.id).enabled, true);
    const simpleTimeout = catalog.extensions.find(extension => extension.id === 'npm:pi-simple-timeout');
    assert.ok(simpleTimeout?.bundled);
    assert.equal(simpleTimeout.required, false);
    assert.equal(simpleTimeout.enabled, true);
    assert.equal(call({ operation: 'set_enabled', id: simpleTimeout.id, enabled: false }).extensions.find(value => value.id === simpleTimeout.id).enabled, false);
    assert.equal(call({ operation: 'catalog' }).extensions.find(value => value.id === simpleTimeout.id).enabled, false);
    assert.equal(call({ operation: 'set_enabled', id: simpleTimeout.id, enabled: true }).extensions.find(value => value.id === simpleTimeout.id).enabled, true);
    const webSearch = catalog.extensions.find(extension => extension.id === 'npm:pi-better-web-search');
    assert.ok(webSearch?.bundled);
    assert.equal(webSearch.required, false);
    assert.equal(webSearch.enabled, true);
    assert.equal(call({ operation: 'set_enabled', id: webSearch.id, enabled: false }).extensions.find(value => value.id === webSearch.id).enabled, false);
    assert.equal(call({ operation: 'catalog' }).extensions.find(value => value.id === webSearch.id).enabled, false);
    assert.equal(call({ operation: 'set_enabled', id: webSearch.id, enabled: true }).extensions.find(value => value.id === webSearch.id).enabled, true);
    const extension = catalog.extensions.find(extension => !extension.bundled);
    assert.ok(extension);
    assert.equal(extension.enabled, false, 'discovered external global extensions default to disabled until manually added');
    assert.equal(call({ operation: 'set_enabled', id: extension.id, enabled: true }).extensions.find(value => value.id === extension.id).enabled, true);
    assert.equal(call({ operation: 'catalog' }).extensions.find(value => value.id === extension.id).enabled, true);
    assert.equal(call({ operation: 'set_enabled', id: extension.id, enabled: false }).extensions.find(value => value.id === extension.id).enabled, false);
    assert.equal(readFileSync(file, 'utf8'), code);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

async function withProviderAudit(provider, respond, check, api = 'openai-completions') {
  const directory = mkdtempSync(join(tmpdir(), `pi-n-${provider}-`));
  const agent = join(directory, 'agent');
  const global = join(directory, 'global');
  for (const path of [agent, global]) mkdirSync(path);
  const requests = [];
  const serverErrors = [];
  const server = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      requests.push(JSON.parse(Buffer.concat(chunks).toString()));
      if (api === 'openai-responses') {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(respond(requests).map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
        return;
      }
      const delta = { role: 'assistant', ...respond(requests) };
      const chunk = (delta, finish_reason) => ({ id: 'audit', object: 'chat.completion.chunk', created: 1, model: 'local',
        choices: [{ index: 0, delta, finish_reason }] });
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(`data: ${JSON.stringify(chunk(delta, null))}\n\ndata: ${JSON.stringify(chunk({}, delta.tool_calls ? 'tool_calls' : 'stop'))}\n\ndata: [DONE]\n\n`);
    } catch (error) {
      serverErrors.push(error);
      response.writeHead(500);
      response.end('Audit server failed');
    }
  });
  const run = (role, args, user, agentKind, onEvent) => new Promise((resolve, reject) => {
    const session = args.includes('--session-dir') ? [] : ['--no-session'];
    const child = spawn(process.execPath, [join(root, 'engine/entrypoint.mjs'), '--mode', 'rpc', ...session,
      '--no-context-files', '--no-prompt-templates', '--no-themes', '--model', `${provider}/local`, '--thinking', 'off', ...args], {
      cwd: directory, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PI_CODING_AGENT_DIR: agent, PI_N_GLOBAL_PI_AGENT_DIR: global,
        TMPDIR: directory, TEMP: directory, TMP: directory, PI_TIMEOUT_SETTINGS: join(agent, 'pi-timeout.json'),
        PI_BETTER_WEB_SEARCH_AUTH: join(agent, 'better-web-search-auth.json'),
        PI_BETTER_WEB_SEARCH_SETTINGS: join(agent, 'better-web-search-settings.json'),
        PI_N_PLANNER_MCP_ROOT: role === 'planner' ? directory : undefined,
        PI_N_ISOLATED_PI_MODELS: '1', PI_N_EXECUTION_CONTRACT: HOST_BINDING, PI_N_MODE: role, PI_N_AGENT_KIND: agentKind, PI_N_EXECUTION_KIND: 'source', PI_OFFLINE: '1' },
    });
    let stderr = '';
    const events = [];
    child.stderr.on('data', value => { stderr += value.toString(); });
    child.stdin.on('error', () => {}); // An early exit is reported with its stderr below.
    const lines = createInterface({ input: child.stdout });
    const send = (...commands) => child.stdin.write(commands.map(command => JSON.stringify(command) + '\n').join(''));
    lines.on('line', line => {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      events.push(event);
      if (onEvent?.(event, send)) return;
      if (event.type === 'agent_settled') settleRpc(child, role);
    });
    const timeout = setTimeout(() => {
      if (process.platform === 'win32' && child.pid) {
        try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
      } else child.kill('SIGTERM');
      reject(new Error(`${role} timed out: ${stderr}`));
    }, 20000);
    child.once('error', error => { clearTimeout(timeout); lines.close(); reject(error); });
    child.once('close', code => {
      clearTimeout(timeout);
      lines.close();
      if (code !== 0) reject(new Error(`${role} exited ${code}: ${stderr}`));
      else resolve(events);
    });
    send({ id: role, type: 'prompt', message: user });
  });
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: { [provider]: {
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api, apiKey: 'local-audit-only',
      models: [{ id: 'local', reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 4096,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    } } }));
    await check({ directory, agent, global, run, requests, serverErrors });
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  }
}

test('pi-trim transforms actual provider requests for every role without removing tools or task prompts', { timeout: 90000 }, async () => {
  const identity = 'You are a coding assistant running inside pi, a coding agent harness.';
  const opaqueUser = `${identity}\n<docs>\nPi documentation (read only in user content)\n</docs>`;
  const text = content => typeof content === 'string' ? content : (content ?? []).map(block => block.text ?? '').join('\n');
  await withProviderAudit('pi-trim-audit', () => ({ content: 'audit complete' }), async ({ directory, agent, global, run, requests, serverErrors }) => {
    for (const role of ['partition', 'planner', 'node', 'merger']) {
      const args = role === 'node' ? ['--approve'] : role === 'planner' ? ['--no-approve']
        : ['--no-extensions', '--no-skills'];
      const custom = `<role_policy>\n${role} instructions remain intact\n<docs>\nProject documentation\n</docs>\n</role_policy>`;
      if (role === 'partition' || role === 'planner') {
        const promptFile = join(directory, `${role}-prompt.md`);
        writeFileSync(promptFile, custom);
        args.push('--system-prompt', promptFile);
      }
      if (role === 'partition') args.push('--no-tools');
      const addendum = 'Resolve the current Git merge conflicts. Preserve valid changes. Do not modify unrelated files.';
      if (role === 'merger') {
        const file = join(directory, 'merger-addendum.md');
        writeFileSync(file, addendum);
        args.push('--append-system-prompt', file);
      }
      const before = requests.length;
      const user = `TRIM_AUDIT[${role}]\n${opaqueUser}`;
      const events = await run(role, args, user);
      assert.deepEqual(serverErrors, []);
      assert.equal(requests.length, before + 1, `${role}: exactly one local model request`);
      const body = requests[before];
      const system = body.messages.filter(message => message.role === 'system').map(message => text(message.content)).join('\n');
      assert.ok(body.messages.some(message => message.role === 'user' && text(message.content) === user), `${role}: preserve user text`);
      if (role === 'partition' || role === 'planner') assert.ok(system.includes(custom), `${role}: preserve role policy and nested docs`);
      else {
        assert.ok(system.includes('You are a coding assistant.'), `${role}: trim Pi identity; provider roles=${body.messages.map(message => message.role)}\n${system}`);
        assert.ok(!system.includes(identity), `${role}: no Pi identity in provider system prompt`);
        assert.ok(!system.includes('Help users inspect files, run commands, and modify code.'), `${role}: aggressive mode strips Pi helper sentence`);
        assert.match(system, /<model>\nYou are powered by the model local\.\n<\/model>/, `${role}: retain Pi model name only`);
        assert.ok(!system.includes('provider: pi-trim-audit'), `${role}: omit model provider`);
        assert.ok(!system.includes('Pi documentation (read only'), `${role}: no Pi docs in provider system prompt`);
        assert.ok(!system.includes('<tools>') && !system.includes('Additional tools may be available.'), `${role}: default aggressive mode strips <tools> summary`);
        assert.ok(system.includes('<rules>'), `${role}: retain rule section`);
      }
      if (role === 'merger') assert.ok(system.includes(addendum), 'preserve conflict-repair instructions');
      const tools = body.tools?.map(tool => tool.function.name) ?? [];
      if (role === 'partition') assert.deepEqual(tools, []);
      else assert.ok(tools.includes('read') && tools.includes('bash'), `${role}: retain provider tool schemas`);
      assert.ok(events.some(event => event.type === 'message_end' && event.message?.role === 'assistant' &&
        event.message.content.some(part => part.type === 'text' && part.text === 'audit complete')), `${role}: request completes successfully`);
    }

    // Verify /pi-trim mode can still toggle back from Pi^n's aggressive default to default mode.
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [join(root, 'engine/entrypoint.mjs'), '--mode', 'rpc', '--no-session',
        '--no-context-files', '--no-prompt-templates', '--no-themes', '--model', 'pi-trim-audit/local', '--thinking', 'off', '--approve'], {
        cwd: directory, stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, PI_CODING_AGENT_DIR: agent, PI_N_GLOBAL_PI_AGENT_DIR: global,
          PI_N_ISOLATED_PI_MODELS: '1', PI_N_EXECUTION_CONTRACT: HOST_BINDING, PI_N_MODE: 'node', PI_N_EXECUTION_KIND: 'source', PI_OFFLINE: '1' },
      });
      let stderr = '';
      let sawDefaultNotify = false;
      const lines = createInterface({ input: child.stdout });
      const timeout = setTimeout(() => { child.kill('SIGTERM'); reject(new Error(`mode toggle timed out: ${stderr}`)); }, 20000);
      child.stderr.on('data', value => { stderr += value.toString(); });
      lines.on('line', line => {
        let event;
        try { event = JSON.parse(line); } catch { return; }
        if (event.type === 'extension_ui_request' && event.method === 'notify' && /mode set to default/.test(event.message)) {
          sawDefaultNotify = true;
          child.stdin.write(`${JSON.stringify({ id: 'after-toggle', type: 'prompt', message: 'TRIM_AUDIT[toggle]' })}\n`);
        }
        if (event.type === 'agent_settled') settleRpc(child, 'node');
      });
      child.once('error', error => { clearTimeout(timeout); lines.close(); reject(error); });
      child.once('close', code => {
        clearTimeout(timeout);
        lines.close();
        if (code !== 0) reject(new Error(`mode toggle exited ${code}: ${stderr}`));
        else {
          assert.ok(sawDefaultNotify, 'toggling /pi-trim mode from aggressive default switches to default');
          resolve(undefined);
        }
      });
      child.stdin.write(`${JSON.stringify({ id: 'mode-toggle', type: 'prompt', message: '/pi-trim mode' })}\n`);
    });
    const toggledBody = requests.at(-1);
    const toggledSystem = toggledBody.messages.filter(message => message.role === 'system').map(message => text(message.content)).join('\n');
    assert.ok(toggledSystem.includes('Help users inspect files, run commands, and modify code.'), 'default mode restores Pi helper sentence');
    assert.ok(toggledSystem.includes('<tools>') && toggledSystem.includes('Additional tools may be available.'), 'default mode restores <tools> section');

    // Verify a brand-new Pi^n Pi session honors the persisted pi-trim.json choice instead of overriding it back to aggressive.
    const nextSessionBefore = requests.length;
    await run('node', ['--approve'], 'TRIM_AUDIT[persisted-default]');
    const nextSessionBody = requests[nextSessionBefore];
    const nextSessionSystem = nextSessionBody.messages.filter(message => message.role === 'system').map(message => text(message.content)).join('\n');
    assert.ok(nextSessionSystem.includes('<tools>') && nextSessionSystem.includes('Additional tools may be available.'), 'new Pi^n session preserves user-saved default mode');
  });
});

test('Direct and Compile expose web search up front while MCP uses Code Mode or tool search', { timeout: 120000 }, async () => {
  const lookup = 'mcp__docs__lookup';
  const names = request => request.tools.map(tool => tool.function.name);
  const respond = requests => {
    if (requests.length > 1) return { content: 'done' };
    const name = names(requests[0]).includes('codemode') ? 'codemode' : 'tool_search';
    const args = name === 'codemode' ? {
      code: `return await Promise.all([1, 2].map(async id => JSON.parse((await tools.${lookup}({ id })).content[0].text).title))`,
    } : { query: lookup };
    return { tool_calls: [{ index: 0, id: 'batch', type: 'function', function: { name, arguments: JSON.stringify(args) } }] };
  };
  await withProviderAudit('mcp-audit', respond, async ({ directory, agent, run, requests, serverErrors }) => {
    const stub = join(directory, 'docs.mjs');
    writeFileSync(stub, `
      import { createInterface } from 'node:readline';
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method, params } = JSON.parse(line);
        if (id === undefined) continue;
        let result = {};
        if (method === 'initialize') result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
          serverInfo: { name: 'docs', version: '1.0.0' } };
        if (method === 'tools/list') result = { tools: [{ name: 'lookup', description: 'Look up a document by ID',
          inputSchema: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] } }] };
        if (method === 'tools/call') result = { content: [{ type: 'text',
          text: JSON.stringify({ title: 'item ' + params.arguments.id, body: 'omitted-body'.repeat(400) }) }] };
        console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
      }
    `);
    const mcpServers = { docs: { command: process.execPath, args: [stub], description: 'Look up documents' } };
    writeFileSync(join(agent, 'better-web-search-auth.json'), JSON.stringify({ version: 1, keys: { exa: 'test-only' } }));
    mkdirSync(join(directory, '.pi'));
    // Even with no space for optional MCP declarations, active tools stay visible.
    writeFileSync(join(agent, 'settings.json'), JSON.stringify({ codemode: { inlineBudget: 0 } }));
    for (const [mode, role, kind] of [
      ['default', 'node', 'serial'], ['config-off', 'node', 'serial'], ['harness-off', 'node', 'serial'],
      ['only', 'planner'], ['on', 'node', 'node'], ['only', 'node', 'node'],
    ]) {
      requests.length = 0;
      const autoEnableCodemode = mode === 'config-off' ? false : undefined;
      const codeMode = mode === 'harness-off' ? 'off' : mode === 'on' || mode === 'only' ? mode : undefined;
      const useScript = mode === 'default' || mode === 'on' || mode === 'only';
      // The Planner must reach the project server even with --no-approve.
      const project = role === 'planner';
      writeFileSync(join(agent, 'mcp.json'), JSON.stringify(project ? {} : { mcpServers, autoEnableCodemode }));
      writeFileSync(join(directory, '.pi/mcp.json'), JSON.stringify(project ? { mcpServers } : {}));
      writeFileSync(join(agent, 'extensions.json'), JSON.stringify({ overrides: {}, codeMode }));
      const args = role === 'planner' ? ['--no-approve', '--exclude-tools', 'write,edit',
        '--system-prompt', join(root, 'backend/resources/prompts/planner-shared.md'),
        '--extension', join(root, 'backend/resources/planner.ts')] : ['--approve'];
      const events = await run(role, args, 'List the titles of documents 1 and 2.', kind);
      assert.deepEqual(serverErrors, []);
      assert.equal(requests.length, 2, mode);
      const first = names(requests[0]);
      assert.equal(first.includes('codemode'), useScript, mode);
      assert.equal(first.includes('tool_search'), !useScript, mode);
      assert.ok(!first.includes(lookup), mode);
      // Search follows the same first-request policy as the built-in tools.
      const system = requests[0].messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
      if (role === 'planner') {
        assert.ok(system.includes('Dependency edges determine execution order, not file visibility, and do not pass node IDs, tasks, or conversations.'));
        assert.ok(system.includes('You and all nodes share the source workspace:'));
        assert.doesNotMatch(system, /Choose shared or isolated workspaces|isolatedWorkspace/);
      }
      const roleTools = role === 'planner' ? ['read_graph', 'edit_graph'] : ['write', 'edit'];
      for (const name of ['read', 'bash', 'web_search', ...roleTools]) {
        assert.equal(first.includes(name), mode !== 'only', `${role} ${mode}: ${name}`);
        if (mode === 'only') assert.ok(system.includes(`declare const tools: { ${name}(`), name);
      }
      if (useScript) {
        const children = events.filter(event => event.type === 'tool_execution_end' && event.toolName === lookup);
        assert.deepEqual(children.map(event => event.parentToolCallId), ['batch', 'batch']);
        assert.match(requests[1].messages.at(-1).content, /\[\s*"item 1",\s*"item 2"\s*\]/);
        assert.doesNotMatch(JSON.stringify(requests[1].messages), /omitted-body/);
      } else {
        assert.ok(names(requests[1]).includes(lookup), `${mode}: search should load the MCP tool`);
      }
    }
  });
});

test('Pi defaultTools exposes optional searches to scripts without bypassing Planner exclusions', { timeout: 30000 }, async () => {
  const code = 'text(ALL_TOOLS.map(t => t.name).sort()); return await tools.ls({path:"."})';
  const respond = requests => requests.length === 1
    ? { tool_calls: [{ index: 0, id: 'list', type: 'function', function: { name: 'codemode', arguments: JSON.stringify({ code }) } }] }
    : { content: 'done' };
  await withProviderAudit('search-tools', respond, async ({ agent, directory, run, requests }) => {
    writeFileSync(join(directory, 'project-marker.txt'), 'sample');
    writeFileSync(join(agent, 'settings.json'), JSON.stringify({
      defaultTools: ['+ls', '+find', '+grep', '+codemode'], codemode: { mode: 'only' },
    }));
    const events = await run('planner', ['--no-approve', '--exclude-tools', 'write,edit,grep'], 'List project files');
    assert.deepEqual(requests[0].tools.map(t => t.function.name), ['codemode']);
    const result = events.find(e => e.type === 'tool_execution_end' && e.toolName === 'codemode');
    assert.equal(result?.isError, false);
    const output = result.result.content.map(part => part.text).join('\n');
    assert.match(output, /"find"/);
    assert.match(output, /"ls"/);
    assert.doesNotMatch(output, /"(?:grep|write|edit)"/);
    assert.match(output, /project-marker\.txt/);
    assert.ok(events.some(e => e.type === 'tool_execution_end' && e.toolName === 'ls' && e.parentToolCallId === 'list' && !e.isError));
  });
});

test('a transferred Direct history follows the Planner system prompt on first send and restart', { timeout: 60000 }, async () => {
  await withProviderAudit('transfer-audit', () => ({ content: 'Planner answer' }), async ({ directory, agent, run, requests }) => {
    const modelsPath = join(agent, 'models.json');
    const config = JSON.parse(readFileSync(modelsPath, 'utf8'));
    // Providers that collapse system updates would mask a misplaced Planner prompt.
    config.providers['transfer-audit'].models[0].compat = { supportsMidConvoSystemMessages: true };
    writeFileSync(modelsPath, JSON.stringify(config));
    const id = '6816076a-c027-4f14-aa58-17f22416754a';
    const sessions = join(directory, 'planner-sessions', id);
    mkdirSync(sessions, { recursive: true });
    const timestamp = new Date().toISOString();
    const cwd = execFileSync(process.execPath, ['-p', 'process.cwd()'], { cwd: directory, encoding: 'utf8' }).trimEnd();
    const entries = [
      { type: 'session', version: 3, piNFormat: 1, piNRunId: id, id, timestamp, cwd,
        parentSession: join(directory, 'direct.jsonl'), piNInheritedEntries: 2 },
      { type: 'message', id: 'u1', parentId: null, timestamp, message: { role: 'user', timestamp: 1, content: 'Direct task' } },
      { type: 'message', id: 'a1', parentId: 'u1', timestamp, message: { role: 'assistant', timestamp: 2,
        api: 'openai-completions', provider: 'transfer-audit', model: 'local', stopReason: 'stop',
        content: [{ type: 'text', text: 'Direct answer' }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } },
    ];
    writeFileSync(join(sessions, `pi_n_${id}.jsonl`), entries.map(JSON.stringify).join('\n') + '\n');
    const args = ['--session-dir', sessions, '--session-id', id, '--no-approve', '--exclude-tools', 'write,edit',
      '--system-prompt', 'Planner policy.', '--extension', join(root, 'backend/resources/planner.ts')];
    const expected = ['Direct task', 'Direct answer'];
    for (const prompt of ['Plan this', 'Revise it']) {
      await run('planner', args, prompt);
      expected.push(prompt);
      const { messages, tools } = requests.at(-1);
      assert.equal(messages[0].role, 'system');
      assert.match(messages[0].content, /^Planner policy\./);
      assert.deepEqual(messages.slice(1).map(m => typeof m.content === 'string' ? m.content : m.content[0].text), expected);
      const names = tools.map(t => t.function.name);
      assert.ok(names.includes('read_graph') && names.includes('edit_graph'));
      assert.ok(!names.includes('write') && !names.includes('edit'));
      expected.push('Planner answer');
    }
  });
});

test('the host CLI sends Only as raw JavaScript and replays the result on a third-party Responses route', { timeout: 30000 }, async () => {
  const reply = requests => {
    const item = requests.length === 1
      ? { type: 'custom_tool_call', name: 'codemode', id: 'ctc_script', call_id: 'call_script', input: 'return 6 * 7;' }
      : { type: 'message', id: 'msg_done', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] };
    return [{ type: 'response.output_item.done', item, output_index: 0 },
      { type: 'response.completed', response: { status: 'completed', output: [item] } }];
  };
  await withProviderAudit('script-wire', reply, async ({ agent, run, requests, serverErrors }) => {
    writeFileSync(join(agent, 'extensions.json'), JSON.stringify({ codeMode: 'only', overrides: {} }));
    await run('node', [], 'Run a calculation', 'serial');
    assert.deepEqual(serverErrors, []);
    assert.equal(requests.length, 2);
    for (const request of requests) {
      const script = request.tools.find(tool => tool.name === 'codemode');
      assert.equal(script.type, 'custom');
      assert.deepEqual(script.format, { type: 'text' });
      assert.equal(request.parallel_tool_calls, false);
    }
    const output = requests[1].input.find(item => item.type === 'custom_tool_call_output');
    assert.equal(output?.call_id, 'call_script');
    assert.match(JSON.stringify(output.output), /42/);
  }, 'openai-responses');
});

test('Code Mode stays with the session across process restarts and Harness changes', { timeout: 60000 }, async () => {
  await withProviderAudit('mode-audit', () => ({ content: 'done' }), async ({ directory, agent, run, requests }) => {
    const open = async (id, codeMode, prompt, modifier) => {
      writeFileSync(join(agent, 'extensions.json'), JSON.stringify({ codeMode, overrides: {} }));
      const before = requests.length;
      const args = ['--session-dir', join(directory, 'sessions'), '--session-id', id];
      if (modifier) args.push('--tools', modifier);
      await run('node', args, prompt, 'serial');
      assert.equal(requests.length, before + 1);
      return requests[before];
    };
    const scripts = '6816076a-c027-4f14-aa58-17f22416754c';
    const direct = '6816076a-c027-4f14-aa58-17f22416754d';
    const automatic = '6816076a-c027-4f14-aa58-17f22416754e';
    const only = await open(scripts, 'only', 'First script request');
    const off = await open(direct, 'off', 'First direct request');
    const both = await open(automatic, 'auto', 'First mixed request', '+codemode');
    assert.deepEqual(only.tools.map(t => t.function.name), ['codemode']);
    assert.ok(!off.tools.some(t => t.function.name === 'codemode'));
    assert.ok(both.tools.some(t => t.function.name === 'codemode') && both.tools.some(t => t.function.name === 'bash'));
    for (const [id, preference, first] of [[scripts, 'off', only], [direct, 'only', off], [automatic, 'only', both]]) {
      const resumed = await open(id, preference, 'Follow up');
      assert.deepEqual(resumed.tools, first.tools);
      assert.deepEqual(resumed.messages.slice(0, first.messages.length), first.messages);
    }
    const disabled = await open(automatic, 'only', 'Disable scripts', '-codemode');
    assert.ok(!disabled.tools.some(t => t.function.name === 'codemode'));
    assert.ok(disabled.tools.some(t => t.function.name === 'bash'));
    const restored = await open(automatic, 'on', 'Keep direct tools');
    assert.deepEqual(restored.tools, disabled.tools, 'Pi restores the last loadout of an Auto session');
    const enabled = await open(automatic, 'off', 'Enable scripts', '+codemode');
    assert.ok(enabled.tools.some(t => t.function.name === 'codemode'));
  });
});

function readSessionEntries(sessionDir) {
  const session = readdirSync(sessionDir).find(name => name.endsWith('.jsonl'));
  return readFileSync(join(sessionDir, session), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
}

function checkStoredResult(entries, notification, expected) {
  const records = entries.filter(e => e.type === 'custom' && e.customType === 'pi-n:background-result' &&
    e.data.jobId === notification.details.jobId);
  assert.deepEqual(records.map(e => e.data.piNJobResult), [expected]);
  assert.ok(entries.indexOf(records[0]) < entries.indexOf(notification));
  assert.equal(notification.details.piNJobResult, undefined);
}

function checkStoppedJobs(entries, results) {
  const stops = entries.filter(entry => entry.type === 'custom' && entry.customType === 'pi-n:background-stop');
  assert.equal(stops.length, results.length);
  for (const result of results) {
    const receipt = entries.find(entry => entry.type === 'message' && entry.message.role === 'toolResult'
      && entry.message.toolCallId === result.toolCallId);
    const stop = stops.find(entry => entry.data.jobId === receipt.message.details.jobId);
    assert.ok(entries.indexOf(stop) > entries.indexOf(receipt));
    assert.deepEqual(stop.data.piNJobResult, result);
  }
}

function checkLaunchReceipt(receipt, fullOutputPath, subject) {
  assert.ok(receipt.includes(`Full output: ${fullOutputPath}`));
  assert.equal(receipt.split('\n').at(-1), 'Continue independent work or end your turn. ' +
    `You will be resumed automatically with the output when the ${subject} finishes.`);
  assert.doesNotMatch(receipt, /Do not poll|start another copy/i);
}

function checkStoppedContext(requests, stopped, completed, expected) {
  const receipt = (index, call) => requests[index].messages.find(m => m.role === 'tool' && m.tool_call_id === call).content;
  assert.match(receipt(1, stopped), /resumed automatically/i);
  assert.equal(receipt(2, stopped), expected);
  assert.equal(receipt(2, completed), receipt(1, completed), 'the other job keeps its original receipt');
}

for (const launch of ['explicit', 'steer', 'reload']) test(launch === 'reload'
  ? 'reload stops steered codemode scripts and drains their children before releasing Direct, Planner and Graph nodes'
  : `${launch} background codemode keeps native Bash, supports /bg stop and wakes idle Direct, Planner and Graph nodes once`, { timeout: 60000 }, async () => {
  const steer = launch !== 'explicit';
  const call = (id, code, index = 0) => ({ index, id, type: 'function',
    function: { name: 'codemode', arguments: JSON.stringify({ code }) } });
  const background = `// @options: {"background":${!steer},"timeout_ms":15000,"max_output_tokens":120}\n`;
  const respond = requests => {
    if (requests.length === 1) return { tool_calls: [
      call('cancel', background + 'text("script-ready"); await tools.bash({command:"exec sleep 30", timeout:15})'),
      call('script', (steer ? '' : background) + `const result = await tools.bash({command:"until test -f finish; do sleep 0.05; done; printf nested-ok", timeout:15});
        const timed = await tools.bash({command:"sleep 0.4; printf normal"}).then(r => r.output, e => e.message);
        const next = await tools.bash({command:"sleep 0.4; printf again; printf %030720d 1; exit 7", timeout:5});
        store("nested", result.output);
        return ["script-" + result.output + "-" + next.output.slice(0,5), next.output.length, next.exit_code, next.truncated, timed].join(":") + "x".repeat(1200) + "END";`, 1),
    ] };
    if (requests.length === 3 && launch !== 'reload') return { tool_calls: [
      call('verify', '// @options: {"max_output_tokens":30}\nreturn "stored-" + load("nested") + "v".repeat(1200)'),
    ] };
    return { content: requests.length === 2 ? 'waiting' : 'done' };
  };
  await withProviderAudit('background-script', respond, async ({ directory, agent, run, requests, serverErrors }) => {
    for (const [role, codeMode] of [['node', 'auto'], ['graph', 'auto'], ['planner', 'only']]) {
      requests.length = 0;
      const timeoutEnabled = role !== 'planner';
      const overrides = timeoutEnabled ? {} : { 'npm:pi-simple-timeout': false };
      writeFileSync(join(agent, 'extensions.json'), JSON.stringify({ overrides, codeMode }));
      const finish = join(directory, 'finish');
      rmSync(finish, { force: true });
      let stopId, settled = 0;
      // A cold sandbox can still be loading when the launch receipt arrives.
      // To exercise cancellation of a running child, wait for that child too.
      const bashStarted = Promise.withResolvers();
      const waiting = new Set(['cancel', 'script']);
      const sessionDir = join(directory, role + '-session');
      mkdirSync(sessionDir);
      const args = ['--session-dir', sessionDir];
      if (role !== 'planner') args.push('--tools', '+codemode');
      const events = await run(role === 'planner' ? 'planner' : 'node', args,
        'Run both scripts', role === 'node' ? 'serial' : role === 'graph' ? 'node' : undefined, (event, send) => {
          if (event.type === 'extension_ui_request' && event.title === 'pi-n:tool-file-evidence:v1') {
            send({ type: 'extension_ui_response', id: event.id, confirmed: true });
          }
          if (event.type === 'tool_execution_start' && event.toolName === 'bash') {
            if (event.parentToolCallId === 'cancel') bashStarted.resolve();
            if (steer && waiting.delete(event.parentToolCallId) && !waiting.size) {
              send({ type: 'prompt', id: 'inspect', message: '/bg', streamingBehavior: 'steer' });
            }
          }
          if (event.type === 'tool_execution_end' && event.toolCallId === 'cancel') stopId = event.result.details?.jobId;
          if (event.type === 'agent_settled' && ++settled === 1 && stopId) {
            if (launch === 'reload') send({ type: 'prompt', id: 'reload', message: '/reload' });
            else send({ type: 'get_commands', id: 'commands' });
            return true; // Keep the original RPC owner through the idle interval.
          }
          if (event.type !== 'response') return;
          if (event.id === 'reload') send({ type: 'prompt', id: 'next', message: 'Check the reloaded session' });
          if (event.id === 'inspect') {
            // A single write tests two steers racing for the same running calls,
            // not an OS-delayed second prompt after the next turn starts.
            send({ type: 'prompt', id: 'steer', message: 'Handle the new instruction', streamingBehavior: 'steer' },
              { type: 'prompt', id: 'steer-2', message: 'Also check the result', streamingBehavior: 'steer' });
          }
          // Change the timer after launch, before letting the next nested call run.
          if (event.id === 'commands' && timeoutEnabled) send({ type: 'prompt', id: 'timer', message: '/timeout 0.1s' });
          else if (event.id === 'commands' || event.id === 'timer') send({ type: 'prompt', id: 'list', message: '/bg' });
          if (event.id === 'list') void bashStarted.promise.then(() => send({ type: 'prompt', id: 'stop', message: `/bg stop ${stopId}` }));
          if (event.id === 'stop') writeFileSync(finish, '');
        });
      assert.deepEqual(serverErrors, []);
      assert.ok(stopId, `${role}: missing launch receipt: ${JSON.stringify(events.filter(event =>
        event.type === 'tool_execution_end' || event.type === 'extension_error' || event.success === false))}`);
      const tools = requests[0].tools.map(tool => tool.function);
      const script = tools.find(tool => tool.name === 'codemode');
      assert.match(script.description, /"background":true/);
      assert.deepEqual(Object.keys(script.parameters.properties), ['code']);
      const bash = tools.find(tool => tool.name === 'bash');
      if (codeMode === 'only') assert.equal(bash, undefined);
      else assert.equal(bash.parameters.properties.background, undefined);
      if (launch === 'reload') {
        assert.ok(events.some(e => e.type === 'response' && e.id === 'reload' && e.success));
        const jobs = events.filter(e => e.type === 'pi_n_bash_jobs');
        assert.deepEqual(jobs.map(e => [e.pending, e.waking]), [[1, false], [2, false], [0, false]]);
        const results = events.filter(e => e.type === 'pi_n_bash_result');
        assert.deepEqual(results.map(e => e.toolCallId).sort(), ['cancel', 'script']);
        for (const result of results) {
          assert.equal(result.result.details.backgroundStatus, 'stopped');
          const child = events.find(e => e.type === 'tool_execution_end' && e.parentToolCallId === result.toolCallId);
          assert.ok(child?.isError && events.indexOf(child) < events.indexOf(result));
          assert.ok(events.indexOf(result) < events.indexOf(jobs.at(-1)));
        }
        assert.ok(!events.some(e => e.message?.customType === 'codemode-background-result'));
        assert.equal(requests.length, 3, JSON.stringify(requests.map(request => request.messages.slice(-2))));
        assert.match(JSON.stringify(requests[2].messages), /Check the reloaded session/);
        continue;
      }
      const commands = events.find(e => e.type === 'response' && e.id === 'commands').data.commands.map(c => c.name);
      assert.ok(commands.includes('bg'));
      assert.equal(commands.includes('timeout'), timeoutEnabled);
      if (timeoutEnabled) assert.ok(events.some(e => e.type === 'response' && e.id === 'timer' && e.success));
      const receipts = events.filter(e => e.type === 'tool_execution_end' && e.result.details?.backgroundStatus === 'launched');
      assert.deepEqual(receipts.map(e => e.toolCallId).sort(), ['cancel', 'script']);
      if (steer) {
        const inspect = events.findIndex(e => e.type === 'response' && e.id === 'inspect' && e.success);
        assert.ok(inspect >= 0 && inspect < events.findIndex(e => e.type === 'pi_n_bash_jobs'), '/bg alone does not promote scripts');
        assert.match(JSON.stringify(requests[1].messages), /Handle the new instruction/);
        for (const receipt of receipts) {
          assert.match(receipt.result.content[0].text, /because a new user instruction arrived/);
          assert.ok(!events.slice(events.indexOf(receipt) + 1).some(e => e.type === 'tool_execution_update' && e.toolCallId === receipt.toolCallId));
        }
      }
      for (const receipt of receipts) {
        const { fullOutputPath, jobId } = receipt.result.details;
        const path = resolvePath(directory, fullOutputPath);
        assert.equal(dirname(path), sessionDir);
        assert.match(jobId, /^[1-9]\d{5}$/);
        assert.match(basename(path), /^pi-codemode-[a-f0-9]{16}\.log$/);
        checkLaunchReceipt(receipt.result.content[0].text, fullOutputPath, 'script');
        assert.ok(events.some(e => e.method === 'notify' && e.message.includes(jobId) && e.message.includes(path)));
        if (receipt.toolCallId === 'script') {
          const content = readFileSync(path, 'utf8');
          assert.match(content, /script-nested-ok-again/);
          assert.ok(content.includes('x'.repeat(1200) + 'END'), 'the job log contains the full script output');
        }
      }
      const inline = events.find(e => e.type === 'tool_execution_end' && e.toolCallId === 'verify');
      const inlinePath = resolvePath(directory, inline.result.details.fullOutputPath);
      assert.equal(dirname(inlinePath), sessionDir);
      assert.match(basename(inlinePath), /^pi-codemode-[a-f0-9]{16}\.log$/);
      assert.equal(readFileSync(inlinePath, 'utf8'), 'stored-nested-ok' + 'v'.repeat(1200));
      assert.equal(readdirSync(sessionDir).filter(name => name.startsWith('pi-codemode-')).length, 3,
        'one foreground spill and two jobs, without a duplicate preview file');
      // Receipt commit must not reset the script's counters. Later calls
      // still have independent identities, cards and evidence.
      const children = events.filter(e => e.type === 'tool_execution_end' && e.parentToolCallId === 'script');
      const callIds = ['script/1', 'script/2', 'script/3'];
      assert.deepEqual(children.map(e => e.toolCallId), callIds);
      assert.equal(children[1].isError, timeoutEnabled);
      if (role !== 'planner') {
        const samples = events.filter(e => e.title === 'pi-n:tool-file-evidence:v1').map(e => JSON.parse(e.message));
        assert.deepEqual(samples.filter(e => e.phase === 'begin' && e.id.startsWith('script/')).map(e => e.id), callIds);
      }
      const jobs = events.filter(e => e.type === 'pi_n_bash_jobs');
      assert.deepEqual(jobs.map(e => [e.pending, e.waking]), [[1, false], [2, false], [1, false], [0, true], [0, false]]);
      assert.deepEqual(jobs.filter(e => e.toolCallId).map(e => e.toolName), ['codemode', 'codemode']);
      const results = events.filter(e => e.type === 'pi_n_bash_result');
      assert.deepEqual(results.map(e => [e.toolName, e.toolCallId, e.result.details.backgroundStatus]),
        [['codemode', 'cancel', 'stopped'], ['codemode', 'script', 'completed']]);
      const cancelled = events.find(e => e.type === 'tool_execution_end' && e.parentToolCallId === 'cancel');
      assert.ok(cancelled?.isError && events.indexOf(cancelled) < events.indexOf(results[0]));
      assert.deepEqual(results[1].result.details.calls.map(c => c.id), callIds);
      const output = JSON.stringify(results[1].result.content);
      assert.match(output, /script-nested-ok-again:30725:7:false:/, 'explicit timeout preserves native structured output');
      assert.match(output, timeoutEnabled ? /timed out after 0\.1/ : /false:normal/);
      const completions = events.filter(e => e.type === 'message_end' && e.message.customType === 'codemode-background-result');
      assert.deepEqual(completions.map(e => e.message.details.jobId), [receipts.find(e => e.toolCallId === 'script').result.details.jobId]);
      const saved = readSessionEntries(sessionDir);
      checkStoppedJobs(saved, [results[0]]);
      const notification = saved.find(entry => entry.type === 'custom_message' && entry.customType === 'codemode-background-result');
      assert.equal(notification.details.script, undefined, 'no parallel copy of script state');
      checkStoredResult(saved, notification, results[1]);
      assert.doesNotMatch(JSON.stringify(requests[2].messages), /piNJobResult|pi-n:background-stop/);
      checkStoppedContext(requests, 'cancel', 'script', 'script-ready\n\nBackground script aborted');
      assert.equal(settled, 2);
      assert.equal(requests.length, 4);
      assert.match(JSON.stringify(requests[2].messages), /script-nested-ok/);
      assert.match(JSON.stringify(requests[3].messages), /stored-nested-ok/);
    }
  });
});

for (const [scenario, name] of [
  ['explicit', 'background Bash keeps /bg in the original RPC session and wakes idle Pi exactly once'],
  ['steer', 'a user steer backgrounds running Bash in the original RPC session and wakes idle Pi exactly once'],
  ['reload', 'reloading cancels explicit and promoted Bash once before releasing RPC without waking Pi'],
]) test(name, { timeout: 45000 }, async () => {
  const steer = scenario !== 'explicit';
  const directory = mkdtempSync(join(tmpdir(), 'pi-n-background-bash-'));
  const agent = join(directory, 'agent');
  const timeoutFile = join(agent, 'pi-timeout.json');
  mkdirSync(agent);
  const requests = [];
  let delayedCommand;
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    const first = requests.length === 1;
    const delta = first ? { role: 'assistant', tool_calls: [
      "printf 'inline-done Full output:'", 'printf partial; exec sleep 30',
      // Exercise both truncation paths. The extension saves the first
      // foreground log, and Pi's native output accumulator saves the second.
      "printf '%030000d' 1", "printf '%060000d' 2",
      `${steer ? 'printf ready; ' : ''}until test -f finish; do sleep 0.05; done; ${delayedCommand}`,
    ].map((command, index) => ({ index, id: `job-${index}`, type: 'function',
      function: { name: 'bash', arguments: JSON.stringify({ command, background: index < 2 || (index === 4 && !steer), timeout: 15 }) } })) }
      : { role: 'assistant', content: requests.length === 2 ? 'waiting' : 'resumed' };
    const chunk = (delta, finish_reason) => JSON.stringify({ id: 'background', object: 'chat.completion.chunk', created: 1,
      model: 'local', choices: [{ index: 0, delta, finish_reason }] });
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`data: ${chunk(delta, null)}\n\ndata: ${chunk({}, first ? 'tool_calls' : 'stop')}\n\ndata: [DONE]\n\n`);
  });
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: { 'background-audit': {
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions', apiKey: 'fixture',
      models: [{ id: 'local', contextWindow: 32000, maxTokens: 4096 }],
    } } }));
    for (const role of ['node', 'planner']) {
      requests.length = 0;
      const padding = steer ? 130000 : 30000;
      delayedCommand = role === 'node' ? "printf 'job-done <&> Full output:'; exit 7" : `printf '%0${padding}d' 1; printf 'job-done <&> Full output:'`;
      // Markup-heavy output must arrive verbatim, even after a steer.
      const ampersands = steer && role === 'node' ? '&'.repeat(6000) : '';
      if (ampersands) delayedCommand = "printf '%06000d' 0 | tr 0 '&'; " + delayedCommand;
      rmSync(join(directory, 'finish'), { force: true });
      const sessionDir = join(directory, role + '-session');
      mkdirSync(sessionDir);
      const child = spawn(process.execPath, [join(root, 'engine/entrypoint.mjs'), '--mode', 'rpc', '--session-dir', sessionDir,
        '--no-context-files', '--no-skills', '--no-prompt-templates', '--model', 'background-audit/local'], {
        cwd: directory, timeout: 19000, env: { ...process.env, PI_CODING_AGENT_DIR: agent, TMPDIR: directory, TEMP: directory, TMP: directory,
          PI_TIMEOUT_SETTINGS: timeoutFile,
          PI_N_GLOBAL_PI_AGENT_DIR: directory, PI_N_ISOLATED_PI_MODELS: '1', PI_N_EXECUTION_CONTRACT: HOST_BINDING, PI_N_MODE: role,
          PI_N_EXECUTION_KIND: 'source', PI_OFFLINE: '1', ...(role === 'node' ? { PI_N_AGENT_KIND: 'serial' } : {}) },
      });
      let stderr = '', settled = 0, steered = false, ready = false;
      const otherJobs = new Set(['job-0', 'job-1', 'job-2', 'job-3']);
      const events = [];
      const input = (id, message) => JSON.stringify({ type: 'prompt', id, message, ...(id === 'start' ? {} : { streamingBehavior: 'steer' }) }) + '\n';
      const prompt = (id, message) => child.stdin.write(input(id, message));
      child.stderr.on('data', value => { stderr += value; });
      child.stdin.on('error', () => {});
      createInterface({ input: child.stdout }).on('line', line => {
        const event = JSON.parse(line);
        events.push(event);
        if (event.type === 'extension_ui_request' && event.title === 'pi-n:tool-file-evidence:v1') {
          child.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: event.id, confirmed: true }) + '\n');
        }
        // Steer only after the two fast foreground commands have finished.
        // A user steer moves every concurrent foreground call to the background.
        if (event.type === 'tool_execution_end') otherJobs.delete(event.toolCallId);
        if (event.type === 'tool_execution_update' && event.toolCallId === 'job-4'
          && event.partialResult.content.some(block => block.text === 'ready')) ready = true;
        if (steer && !steered && ready && !otherJobs.size) {
          steered = true;
          prompt('inspect', '/bg');
        }
        if (event.type === 'response' && event.id === 'inspect') {
          child.stdin.write(input('steer', 'Handle the new instruction') + input('steer-2', 'Also check the result'));
        }
        if (event.type === 'agent_settled') {
          if (++settled === 1 && scenario === 'reload') prompt('reload', '/reload');
          else if (settled === 1) prompt('timeout', role === 'node' ? '/timeout off' : '/timeout reset');
          else settleRpc(child, role);
        }
        if (event.type === 'response' && event.id === 'reload') settleRpc(child, role);
        if (event.type === 'response' && event.id === 'timeout') prompt('list', '/bg');
        if (event.type === 'extension_ui_request' && event.method === 'notify') {
          const stop = /^([1-9]\d{5}): "printf partial; exec sleep 30"/m.exec(event.message);
          if (settled && stop) prompt('stop', `/bg stop ${stop[1]}`);
        }
        if (event.type === 'response' && event.id === 'stop') writeFileSync(join(directory, 'finish'), '');
        if (event.type === 'extension_error' || event.success === false) stderr += line;
      });
      prompt('start', 'Run the background and foreground commands');
      const code = await new Promise((resolve, reject) => child.once('error', reject).once('close', resolve));
      const jobs = events.filter(event => event.type === 'pi_n_bash_jobs');
      assert.equal(code, 0, `${role}: ${stderr} ${JSON.stringify(jobs)} ${JSON.stringify(events.filter(
        event => event.type === 'tool_execution_end' && event.isError)).slice(0, 1500)}`);
      const results = events.filter(event => event.type === 'pi_n_bash_result');
      const saved = readSessionEntries(sessionDir);
      checkStoppedJobs(saved, results.filter(event => event.result.details.bashStatus === 'cancelled'));
      if (scenario === 'reload') {
        assert.ok(events.some(event => event.type === 'response' && event.id === 'reload' && event.success), stderr);
        assert.deepEqual(results.map(event => event.toolCallId).sort(), ['job-1', 'job-4']);
        assert.ok(results.every(event => event.isError && event.result.details.bashStatus === 'cancelled'));
        assert.deepEqual(jobs.map(event => [event.pending, event.waking]), [[1, false], [2, false], [0, false]]);
        assert.ok(results.every(event => events.indexOf(event) < events.indexOf(jobs.at(-1))));
        assert.equal(requests.length, 2);
        assert.equal(settled, 1);
        assert.ok(!events.some(event => event.message?.customType === 'bash-background-result'));
        continue;
      }
      assert.deepEqual(jobs.map(event => [event.pending, event.waking]), [[1, false], [2, false], [1, false], [0, true], [0, false]]);
      assert.ok(events.indexOf(jobs.at(-2)) < events.findLastIndex(event => event.type === 'agent_start'),
        'the wake reservation must precede the new turn');
      assert.ok(events.indexOf(jobs.at(-1)) > events.findLastIndex(event => event.type === 'agent_settled'),
        'only the actual delivery promise releases the wake');
      const evidence = events.filter(event => event.title === 'pi-n:tool-file-evidence:v1')
        .map(event => JSON.parse(event.message));
      assert.equal(evidence.filter(e => e.phase === 'begin').length, role === 'node' ? 5 : 0);
      assert.deepEqual(evidence.filter(e => e.phase === 'finish').map(e => e.id).sort(), role === 'node' ? ['job-0', 'job-2', 'job-3'] : [],
        'the inline and foreground commands finish their samples at tool_result');
      assert.deepEqual(jobs.flatMap(event => event.toolCallId ?? []).sort(), ['job-1', 'job-4']);
      const inline = events.find(event => event.type === 'tool_execution_end' && event.toolCallId === 'job-0');
      assert.equal(inline.result.details.bashStatus, 'completed');
      assert.equal(inline.result.content[0].text, 'inline-done Full output:');
      assert.equal(inline.result.details.truncation.truncated, false);
      assert.equal(results.length, 2, 'only long jobs have a deferred display result');
      const [stopped, finished] = results;
      assert.equal(stopped.toolCallId, 'job-1');
      assert.equal(stopped.result.details.bashStatus, 'cancelled');
      assert.equal(stopped.isError, true);
      assert.equal(finished.toolCallId, 'job-4');
      assert.equal(finished.result.details.exitCode, role === 'node' ? 7 : 0);
      assert.equal(finished.result.details.bashStatus, role === 'node' ? 'failed' : 'completed');
      assert.equal(finished.isError, role === 'node');
      assert.equal(finished.result.details.truncation.truncated, role === 'planner');
      assert.match(finished.result.content[0].text, /job-done <&> Full output:/);
      assert.ok(finished.durationMs >= (steer ? 0 : 500));
      assert.ok(events.indexOf(finished) < events.indexOf(jobs.at(-2)));
      const receipts = events.filter(event => event.type === 'tool_execution_end' && event.result?.details?.jobId);
      assert.equal(receipts.length, 2);
      assert.ok(receipts.every(event => event.result.details.backgroundStatus === 'launched'));
      // Only truncated or detached commands need logs.
      assert.equal(inline.result.details.fullOutputPath, undefined);
      assert.equal(inline.result.structuredContent.full_output_path, undefined);
      const logs = {
        'job-1': 'partial',
        'job-2': '1'.padStart(30000, '0'), 'job-3': '2'.padStart(60000, '0'),
        'job-4': (steer ? 'ready' : '') + ampersands +
          (role === 'planner' ? '1'.padStart(padding, '0') : '') + 'job-done <&> Full output:',
      };
      for (const [id, output] of Object.entries(logs)) {
        const event = events.find(e => e.type === 'tool_execution_end' && e.toolCallId === id);
        // Planner maps paths inside the workspace to relative paths.
        const path = resolvePath(directory, event.result.details.fullOutputPath);
        assert.equal(dirname(path), sessionDir, `${role} ${id} should be deleted with the session`);
        assert.match(basename(path), /^pi-bash-[a-f0-9]{16}\.log$/);
        assert.equal(readFileSync(path, 'utf8'), output);
      }
      assert.equal(readdirSync(sessionDir).filter(name => /^pi-bash-.*\.log$/.test(name)).length,
        Object.keys(logs).length, 'each command owns just one output file');
      const completions = events.filter(event => event.type === 'message_end' && event.message.customType === 'bash-background-result');
      const delayed = receipts.find(event => event.toolCallId === 'job-4');
      const { fullOutputPath } = delayed.result.details;
      checkLaunchReceipt(delayed.result.content[0].text, fullOutputPath, 'command');
      assert.equal(delayed.result.structuredContent.full_output_path, fullOutputPath);
      assert.ok(events.some(e => e.method === 'notify' && e.message.includes(resolvePath(directory, fullOutputPath))));
      assert.equal(completions[0].message.details.fullOutputPath, resolvePath(directory, fullOutputPath));
      assert.deepEqual(completions.map(event => event.message.details.jobId), [delayed.result.details.jobId]);
      const notification = saved.find(entry => entry.type === 'custom_message' && entry.customType === 'bash-background-result');
      const launch = saved.find(entry => entry.type === 'message' && entry.message.role === 'toolResult' &&
        entry.message.toolName === 'bash' && entry.message.toolCallId === finished.toolCallId);
      assert.equal(launch.message.details.jobId, notification.details.jobId);
      assert.ok(saved.indexOf(launch) < saved.indexOf(notification));
      assert.equal(notification.details.jobId, delayed.result.details.jobId);
      assert.match(notification.details.jobId, /^[1-9]\d{5}$/);
      assert.ok(notification.content.startsWith(`<background-result id="${notification.details.jobId}">\n`));
      if (role === 'node') {
        const text = logs['job-4'] + '\n\nCommand exited with code 7';
        assert.equal(notification.content, `<background-result id="${notification.details.jobId}">\n${text}\n</background-result>`);
        assert.equal(finished.result.content[0].text, text);
      }
      checkStoredResult(saved, notification, finished);
      assert.doesNotMatch(JSON.stringify(requests[2].messages), /piNJobResult/);
      checkStoppedContext(requests, stopped.toolCallId, finished.toolCallId, 'partial\n\nBackground command aborted');
      assert.deepEqual(readdirSync(directory).filter(name => name.startsWith('pi-bash-')), []);
      if (steer) {
        const inspection = events.findIndex(event => event.type === 'response' && event.id === 'inspect');
        const promotion = events.findIndex(event => event.type === 'tool_execution_end' &&
          event.result?.content.some(block => block.text?.includes('because a new user instruction arrived.')));
        assert.ok(inspection >= 0 && promotion > inspection, '/bg handled during execution keeps Bash in the foreground');
      }
      assert.equal(settled, 2);
      assert.equal(requests.length, 3);
      assert.ok(events.some(event => event.type === 'response' && event.id === 'timeout' && event.success));
      assert.equal(JSON.parse(readFileSync(timeoutFile, 'utf8')).defaultTimeoutSeconds, role === 'node' ? null : 120);
      const bash = requests.map(request => request.tools.find(tool => tool.function.name === 'bash').function);
      const timed = /default 120s for foreground commands, no default for background commands/;
      const off = /no default timeout/;
      assert.match(bash[0].parameters.properties.timeout.description, role === 'node' ? timed : off);
      assert.match(bash[2].parameters.properties.timeout.description, role === 'node' ? off : timed);
      assert.ok(bash[2].parameters.properties.background, 'changing the foreground timer keeps background jobs available');
      assert.ok(requests[1].messages.some(message => message.role === 'tool' && JSON.stringify(message.content).includes('inline-done')),
        'short commands return inline without acquiring a background lease');
      assert.match(JSON.stringify(requests[2].messages), /<background-result/);
      if (steer) {
        assert.ok(requests[1].messages.some(message => message.role === 'tool' && JSON.stringify(message.content)
          .includes('The command moved to the background because a new user instruction arrived.')));
        assert.ok(requests[1].messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes('Handle the new instruction')));
        assert.ok(requests[1].messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes('Also check the result')));
      }
      assert.ok(events.some(event => event.method === 'notify' && /Stopped background bash job/.test(event.message)));
      assert.equal(events.filter(event => event.type === 'message_end' && event.message.role === 'user').length, steer ? 3 : 1);
    }
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a Home session can request a turn from session_start without a command or a model request', { timeout: 20000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pi-n-start-input-'));
  const agent = join(directory, 'agent');
  const sessions = join(directory, 'sessions');
  mkdirSync(join(agent, 'extensions'), { recursive: true });
  writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: { local: {
    baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-completions', apiKey: 'fixture',
    models: [{ id: 'test', contextWindow: 32000, maxTokens: 4096 }],
  } } }));
  writeFileSync(join(agent, 'extensions/input.ts'), `export default pi => {
    pi.on('input', event => event.text === 'local only' ? { action:'handled' }
      : { action:'transform', text:'prepared ' + event.text });
    pi.on('session_start', () => {
      pi.sendUserMessage('local only');
      pi.sendUserMessage('open from startup');
      pi.sendMessage({ customType:'watch', content:'private payload', display:false }, {triggerTurn:true});
    });
  }`);
  const child = spawn(process.execPath, [join(root, 'engine/entrypoint.mjs'), '--pi-n-home', '--mode', 'rpc',
    '--no-session', '--session-id', crypto.randomUUID(), '--session-dir', sessions, '--offline', '--approve',
    '--no-prompt-templates', '--no-themes', '--model', 'local/test'], {
    cwd: directory, timeout: 14000, env: { ...process.env, PI_CODING_AGENT_DIR: agent, PI_N_GLOBAL_PI_AGENT_DIR: directory,
      PI_N_ISOLATED_PI_MODELS: '1', PI_N_EXECUTION_CONTRACT: HOST_BINDING, PI_N_MODE: 'node',
      PI_N_EXECUTION_KIND: 'source', PI_OFFLINE: '1' },
  });
  const close = new Promise(resolve => child.once('close', resolve));
  try {
    let errors = '';
    child.stderr.on('data', data => { errors += data; });
    const events = [];
    createInterface({ input: child.stdout }).on('line', line => {
      const event = JSON.parse(line);
      events.push(event);
      if (event.id === 'catalog' && event.type === 'response') child.stdin.end();
    });
    child.stdin.write(JSON.stringify({ id: 'catalog', type: 'get_commands' }) + '\n');
    assert.equal(await close, 0, errors);
    const openings = events.filter(event => event.type === EXECUTION.opening.home);
    assert.deepEqual(openings, [{ type: EXECUTION.opening.home, late: true, goal: 'prepared open from startup' }]);
    assert.ok(events.some(event => event.id === 'catalog' && event.success));
    assert.ok(!events.some(event => ['agent_start', 'extension_error'].includes(event.type)));
    assert.ok(!JSON.stringify(events).includes('private payload'));
    assert.ok(!readdirSync(directory).includes('sessions'));
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await close;
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

// A real extension callback between admission and the worker's first RPC.
// set_model is the same fence used by the Rust host during promotion.
for (const prepared of [false, true]) test(`Home reserves a ${prepared ? 'prepared' : 'plain'} input across promotion`, { timeout: 25000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'pi-n-reserve-'));
  const agent = join(directory, 'agent');
  const sessions = join(directory, 'sessions');
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const part of request) chunks.push(part);
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    const event = { id: 'ok', object: 'chat.completion.chunk', created: 1, model: 'two',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end('data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n');
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  mkdirSync(join(agent, 'extensions'), { recursive: true });
  writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: { local: {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions', apiKey: 'fixture',
    models: ['one', 'two'].map(id => ({ id, contextWindow: 32000, maxTokens: 4096 })),
  } } }));
  writeFileSync(join(agent, 'extensions/input.ts'), `import { appendFileSync } from 'node:fs';
    export default pi => {
      pi.on('input', (event, ctx) => {
        appendFileSync('inputs', event.text + ':' + ctx.isIdle() + '\\n');
        if (event.text === 'later') return { action: 'handled' };
      });
      pi.on('model_select', event => {
        if (event.source !== 'set') return;
        if (${prepared}) pi.sendMessage({ customType:'watch', content:'private payload', display:false }, { triggerTurn:true });
        else pi.sendUserMessage('later', { deliverAs: 'followUp' });
      });
    }`);
  const session = crypto.randomUUID();
  const args = ['--mode', 'rpc', '--session-id', session, '--session-dir', sessions, '--approve', '--no-prompt-templates', '--no-themes'];
  const environment = { PI_N_EXECUTION_CONTRACT: HOST_BINDING, PI_N_MODE: 'node', PI_N_EXECUTION_KIND: 'source' };
  const child = spawn(process.execPath, [join(root, 'engine/entrypoint.mjs'), '--pi-n-home', '--no-session', '--offline',
    ...args, '--model', 'local/one'], {
    cwd: directory, timeout: 19000, env: { ...process.env, ...environment, PI_CODING_AGENT_DIR: agent,
      PI_N_GLOBAL_PI_AGENT_DIR: directory, PI_N_ISOLATED_PI_MODELS: '1', PI_OFFLINE: '1' },
  });
  const close = new Promise(resolve => child.once('close', resolve));
  let errors = '';
  child.stderr.on('data', part => { errors += part; });
  const events = [];
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function until(matches) {
    for (;;) {
      const next = await lines.next();
      assert.equal(next.done, false, errors);
      const event = JSON.parse(next.value);
      events.push(event);
      if (matches(event)) return event;
    }
  }
  async function rpc(body, success = true) {
    const id = crypto.randomUUID();
    child.stdin.write(JSON.stringify({ id, ...body }) + '\n');
    const response = await until(e => e.type === 'response' && e.id === id);
    assert.equal(response.success, success, JSON.stringify(response));
    return response.data?.disposition;
  }
  const frame = (body, success) => rpc({ type: 'prompt', message: EXECUTION.prefix + JSON.stringify(body) }, success);
  const control = async (body, ok = true) => assert.equal(await frame(body, ok), ok ? 'handled' : undefined);
  const reserve = (reservationId, opening, ok) => control({ kind: 'reserveInput', reservationId, opening }, ok);
  const rollback = (reservationId, ok) => control({ kind: 'rollbackInput', reservationId }, ok);
  const first = crypto.randomUUID();
  const claim = crypto.randomUUID();
  const binding = { type: 'pi_n_bind', role: 'node', cwd: directory, args: [...args, '--model', 'local/two'],
    environment: { ...environment, PI_N_AGENT_KIND: 'serial', PI_N_ACTIVE_RUN_ID: session, PI_N_NODE_EXECUTION_ID: crypto.randomUUID(),
      PI_N_WORKSPACE_ROOT: directory, PI_N_ORIGINAL_ROOT: directory, PI_N_SOURCE_ALIAS: directory } };
  const promote = (reservationId, ok) => control({ kind: 'promoteInput', reservationId, binding }, ok);
  try {
    await reserve(first, false);
    await reserve(first, false); // lost reservation acknowledgement
    await reserve(first, true, false);
    await reserve(claim, false, false);
    await rollback(claim, false);
    await promote(claim, false);
    await control({ kind: 'refresh' }, false);
    if (!prepared) {
      await rollback(first);
      await reserve(claim, false);
    }
    await rpc({ type: 'set_model', provider: 'local', modelId: 'two' });
    assert.ok(!events.some(e => e.type === EXECUTION.opening.home));
    assert.ok(!readdirSync(directory).includes('inputs'));
    if (prepared) {
      await rollback(first);
      const opening = events.find(e => e.type === EXECUTION.opening.home) ?? await until(e => e.type === EXECUTION.opening.home);
      assert.equal(opening.goal, '/watch');
      await reserve(claim, false, false);
      const rejected = crypto.randomUUID();
      await reserve(rejected, true);
      await rollback(rejected);
      await reserve(claim, true);
    }
    await rollback(first); // delayed acknowledgement must not release a newer claim
    await reserve(first, prepared, false);
    await promote(first, false);
    mkdirSync(sessions);
    await promote(claim);
    await rollback(claim, false);
    await promote(claim, false);
    const turnId = crypto.randomUUID();
    const prompt = { kind: 'nodeTurn', turnId, text: 'ordinary', literal: false };
    const resume = { kind: 'residentOpening', accept: true, turnId };
    await frame(prepared ? prompt : resume, false);
    assert.equal(requests.length, 0);
    assert.ok(!events.some(e => e.type === 'agent_start'));
    assert.ok(!JSON.stringify(events).includes('private payload'));
    assert.ok(!readdirSync(directory).includes('inputs'));
    assert.equal(await frame(prepared ? resume : prompt), 'started');
    await frame(prepared ? resume : prompt, false);
    if (!events.some(e => e.type === 'agent_settled')) await until(e => e.type === 'agent_settled');
    settleRpc(child, 'node');
    assert.equal(await close, 0, errors);
    assert.equal(events.filter(e => e.type === EXECUTION.opening.home).length, Number(prepared));
    assert.equal(requests.length, 1);
    assert.ok(JSON.stringify(requests[0].messages).includes(prepared ? 'private payload' : 'ordinary'));
    if (prepared) assert.ok(!readdirSync(directory).includes('inputs'));
    else assert.equal(readFileSync(join(directory, 'inputs'), 'utf8'), 'ordinary:true\nlater:false\n');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await close;
  }
});

test('bundled /goal rechecks a Direct or Planner task before settling', { timeout: 45000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pi-n-goal-'));
  const agent = join(directory, 'agent');
  mkdirSync(agent);
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString()).messages);
    const delta = { role: 'assistant', content: 'Verified.\n<promise>task_complete</promise>' };
    const chunk = (delta, finish_reason) => JSON.stringify({ id: 'goal', object: 'chat.completion.chunk', created: 1,
      model: 'local', choices: [{ index: 0, delta, finish_reason }] });
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`data: ${chunk(delta, null)}\n\ndata: ${chunk({}, 'stop')}\n\ndata: [DONE]\n\n`);
  });
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: { 'goal-audit': {
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions', apiKey: 'fixture',
      models: [{ id: 'local', contextWindow: 32000, maxTokens: 4096 }],
    } } }));
    const note = '补充上下文。\n\nThis wording can change.';
    const quoted = readFileSync(join(root, 'backend/src/planner_protocol.rs'), 'utf8').match(/PLANNER_REWORK_NOTE: &str = "([^"]+)"/)[1];
    for (const [name, role, text, context, goal] of [
      ['direct', 'node', '/goal check this task', undefined, true],
      ['revision', 'planner', '/goal check this task', { kind: 'rework', note }, true],
      ['quoted', 'planner', quoted + '\n\n/goal check this task', undefined, false],
      ['literal', 'planner', '/goal check this task', { kind: 'rework', note }, false],
      ['review', 'planner', 'Review the work.', { kind: 'review' }, false],
    ]) {
      requests.length = 0;
      const turnId = '12345678-1234-4123-8123-123456789abc';
      const message = role === 'node' ? EXECUTION.prefix + JSON.stringify({ kind: 'nodeTurn', turnId, text, literal: false })
        : !context ? text : EXECUTION.prefix + JSON.stringify(context.kind === 'review'
        ? { kind: 'plannerReview', text }
        : { kind: 'plannerRework', note, text, literal: !goal, requestId: null });
      const users = [], responses = [];
      const sessions = join(directory, 'sessions-' + name);
      mkdirSync(sessions);
      const child = spawn(process.execPath, [join(root, 'engine/entrypoint.mjs'), '--mode', 'rpc', '--session-dir', sessions,
        '--no-context-files', '--no-skills', '--no-prompt-templates', '--model', 'goal-audit/local',
        ...(role === 'planner' ? ['--system-prompt', 'Plan the work.'] : [])], {
        cwd: directory, timeout: 18000, env: { ...process.env, PI_CODING_AGENT_DIR: agent,
          PI_N_GLOBAL_PI_AGENT_DIR: directory, PI_N_ISOLATED_PI_MODELS: '1', PI_N_EXECUTION_CONTRACT: HOST_BINDING, PI_N_MODE: role,
          PI_N_EXECUTION_KIND: 'source', PI_OFFLINE: '1', ...(role === 'node' ? { PI_N_AGENT_KIND: 'serial' } : {}) },
      });
      let stderr = '';
      child.stderr.on('data', value => { stderr += value; });
      const lines = createInterface({ input: child.stdout });
      lines.on('line', line => {
        const event = JSON.parse(line);
        if (event.type === 'agent_settled') settleRpc(child, role);
        if (event.type === 'message_end' && event.message.role === 'user') users.push(event.message.content[0].text);
        if (event.type === 'response' && event.id === 'goal') responses.push(event.data?.disposition);
        if (event.type === 'extension_error' || event.success === false) stderr += line;
      });
      child.stdin.on('error', () => {});
      child.stdin.write(`${JSON.stringify({ id: 'goal', type: 'prompt', message })}\n`);
      const code = await new Promise((resolve, reject) => child.once('error', reject).once('close', resolve));
      assert.equal(code, 0, `${role}: ${stderr}`);
      assert.deepEqual(users, [text], name + ': preserve the original turn for history and edits');
      const file = readdirSync(sessions).find(name => name.endsWith('.jsonl'));
      const saved = readFileSync(join(sessions, file), 'utf8').trim().split('\n').map(line => JSON.parse(line))
        .find(entry => entry.message?.role === 'user');
      assert.equal(saved.message.content[0].text, text);
      assert.deepEqual(saved.message.piNPlannerContext, context, name);
      assert.equal(saved.message.piNGoal, goal ? true : undefined, name);
      assert.equal(saved.message.piNTurnId, role === 'node' ? turnId : undefined, name);
      assert.deepEqual(responses, ['started'], stderr);
      assert.equal(requests.length, goal ? 2 : 1, name + ': ' + stderr);
      for (const messages of requests) {
        assert.doesNotMatch(JSON.stringify(messages), /piNPlannerContext|piNGoal/);
        const expected = (context?.note ? note + '\n\n' : '') + (goal ? 'check this task' : text);
        const user = messages.find(message => message.role === 'user');
        assert.equal(typeof user.content === 'string' ? user.content : user.content[0].text, expected, name);
      }
      if (goal) {
        assert.match(JSON.stringify(requests[0]), /completion_signal/);
        assert.doesNotMatch(JSON.stringify(requests), /\/goal/);
        assert.match(JSON.stringify(requests[1]), /re-check the task/);
      }
    }
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('bundled continuity recovers capped provider turns only while selected for allowed roles', { timeout: 90000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pi-n-continuity-provider-'));
  const agent = join(directory, 'agent');
  const global = join(directory, 'global');
  for (const path of [agent, global]) mkdirSync(path);
  const requests = [];
  const serverErrors = [];
  const server = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      requests.push(JSON.parse(Buffer.concat(chunks).toString()));
      const first = requests.length === 1;
      const chunk = (delta, finish_reason) => ({ id: 'continuity-audit', object: 'chat.completion.chunk', created: 1, model: 'local',
        choices: [{ index: 0, delta, finish_reason }] });
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(`data: ${JSON.stringify(chunk({ role: 'assistant', content: first ? 'partial progress' : 'recovered final' }, null))}\n\ndata: ${JSON.stringify(chunk({}, first ? 'length' : 'stop'))}\n\ndata: [DONE]\n\n`);
    } catch (error) {
      serverErrors.push(error);
      response.writeHead(500);
      response.end('Audit server failed');
    }
  });
  const run = (role, noExtensions) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(root, 'engine/entrypoint.mjs'), '--mode', 'rpc', '--no-session',
      '--no-context-files', '--no-skills', '--no-tools', '--model', 'continuity-audit/local', '--thinking', 'off',
      ...(noExtensions ? ['--no-extensions'] : [])], {
      cwd: directory, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PI_CODING_AGENT_DIR: agent, PI_N_GLOBAL_PI_AGENT_DIR: global,
        PI_N_ISOLATED_PI_MODELS: '1', PI_N_EXECUTION_CONTRACT: HOST_BINDING, PI_N_MODE: role, PI_N_EXECUTION_KIND: 'source', PI_OFFLINE: '1' },
    });
    let stderr = '';
    const events = [];
    child.stderr.on('data', value => { stderr += value.toString(); });
    child.stdin.on('error', () => {});
    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => {
      try {
        const event = JSON.parse(line);
        events.push(event);
        // agent_end can precede extension recovery; wait for the public settled boundary.
        if (event.type === 'agent_settled') settleRpc(child, role);
      } catch {}
    });
    const timeout = setTimeout(() => {
      if (process.platform === 'win32' && child.pid) {
        try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
      } else child.kill('SIGTERM');
      reject(new Error(`${role} continuity audit timed out: ${stderr}`));
    }, 20000);
    child.once('error', error => { clearTimeout(timeout); lines.close(); reject(error); });
    child.once('close', code => {
      clearTimeout(timeout);
      lines.close();
      if (code !== 0) reject(new Error(`${role} exited ${code}: ${stderr}`));
      else resolve(events);
    });
    child.stdin.write(`${JSON.stringify({ id: role, type: 'prompt', message: 'Complete CONTINUITY_AUDIT' })}\n`);
  });
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: { 'continuity-audit': {
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions', apiKey: 'local-audit-only',
      models: [{ id: 'local', reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 4096,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    } } }));
    for (const [role, enabled, noExtensions] of [
      ['planner', true, false], ['node', true, false], ['planner', false, false], ['node', false, false],
      ['node', true, false], ['node', true, true], ['partition', true, true], ['merger', true, true],
      ['merger', true, false], ['merger', false, false],
    ]) {
      writeFileSync(join(agent, 'extensions.json'), JSON.stringify({ overrides: { 'npm:pi-continuity': enabled } }));
      requests.length = 0;
      const events = await run(role, noExtensions);
      assert.deepEqual(serverErrors, []);
      const recover = enabled && !noExtensions && (role === 'planner' || role === 'node' || role === 'merger');
      assert.equal(requests.length, recover ? 2 : 1, `${role}: selected=${enabled}, noExtensions=${noExtensions}`);
      const assistants = events.filter(event => event.type === 'message_end' && event.message?.role === 'assistant');
      assert.equal(assistants.at(-1)?.message.stopReason, recover ? 'stop' : 'length');
      assert.ok(events.some(event => event.type === 'agent_settled'));
      if (recover) {
        const recovery = JSON.stringify(requests[1].messages);
        assert.ok(recovery.includes('Complete CONTINUITY_AUDIT'), 'recovery request keeps the original instruction');
        assert.ok(!recovery.includes('partial progress'), 'interrupted partial text is dropped instead of replayed');
        assert.ok(!requests[1].messages.some(message => message.role === 'assistant'), 'interrupted assistant protocol is omitted');
      }
    }
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  }
});

test('manual continuation preserves tool history and uses Pi native missing-result normalization', { timeout: 90000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pi-n-continuation-context-'));
  const agent = join(directory, 'agent'), global = join(directory, 'global');
  const workspace = join(directory, 'workspace'), alias = join(directory, 'workspace-alias');
  for (const path of [agent, global, workspace]) mkdirSync(path);
  symlinkSync(workspace, alias, process.platform === 'win32' ? 'junction' : 'dir');
  // Pi records the child's cwd, which resolves symlinked paths on Unix (e.g.
  // macOS /var -> /private/var) but can retain the launched spelling on Windows.
  const savedCwd = execFileSync(process.execPath, ['-p', 'process.cwd()'], { cwd: alias, encoding: 'utf8' }).trimEnd();
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    const chunk = (delta, finish_reason) => ({ id: 'context-audit', object: 'chat.completion.chunk', created: 1, model: 'local',
      choices: [{ index: 0, delta, finish_reason }] });
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify(chunk({ role: 'assistant', content: 'done' }, null))}\n\ndata: ${JSON.stringify(chunk({}, 'stop'))}\n\ndata: [DONE]\n\n`);
  });
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: { 'context-audit': {
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions', apiKey: 'local-audit-only',
      models: [{ id: 'local', reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 4096,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    } } }));
    for (const [index, role, complete, continuity, stopReason = 'toolUse'] of [[1, 'node', false, true], [2, 'node', true, true],
      [3, 'planner', false, true], [4, 'planner', true, true], [5, 'node', false, false], [6, 'planner', false, false],
      [7, 'node', false, false, 'error'], [8, 'planner', false, false, 'length']]) {
      writeFileSync(join(agent, 'extensions.json'), JSON.stringify({ overrides: { 'npm:pi-continuity': continuity } }));
      const sessions = join(directory, `sessions-${index}`); mkdirSync(sessions);
      const id = `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
      const now = new Date().toISOString();
      const entry = (id, parentId, message) => ({ type: 'message', id, parentId, timestamp: now, message });
      const call = (id, name) => ({ type: 'toolCall', id, name, arguments: { command: 'echo test' } });
      const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
      const entries = [
        { type: 'session', version: 3, piNFormat: 1, piNRunId: null, id, timestamp: now, cwd: savedCwd },
        entry('user', null, { role: 'user', content: [{ type: 'text', text: 'ORIGINAL_TASK_ONLY' }], timestamp: 1 }),
        entry('assistant', 'user', { role: 'assistant', content: [call('call_alpha', 'bash'), call('call_beta', 'bash')],
          api: 'openai-completions', provider: 'context-audit', model: 'local', usage, stopReason, timestamp: 2 }),
        entry('result-a', 'assistant', { role: 'toolResult', toolCallId: 'call_alpha', toolName: 'bash',
          content: [{ type: 'text', text: 'SAVED_RESULT_ALPHA' }], isError: false, timestamp: 3 }),
      ];
      if (complete) entries.push(entry('result-b', 'result-a', { role: 'toolResult', toolCallId: 'call_beta', toolName: 'bash',
        content: [{ type: 'text', text: 'SAVED_RESULT_BETA' }], isError: false, timestamp: 4 }));
      const sessionFile = join(sessions, `audit_${id}.jsonl`);
      writeFileSync(sessionFile, entries.map(item => JSON.stringify(item)).join('\n') + '\n');
      const events = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [join(root, 'engine/entrypoint.mjs'), '--mode', 'rpc', '--no-context-files',
          '--no-skills', '--no-tools', '--model', 'context-audit/local', '--thinking', 'off', '--session-id', id, '--session-dir', sessions], {
          cwd: alias, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, PI_CODING_AGENT_DIR: agent,
            PI_N_GLOBAL_PI_AGENT_DIR: global, PI_N_ISOLATED_PI_MODELS: '1', PI_N_EXECUTION_CONTRACT: HOST_BINDING, PI_N_MODE: role,
            PI_N_EXECUTION_KIND: 'source', PI_N_CONTINUE_INTERRUPTED: 'true', PI_OFFLINE: '1' },
        });
        let stderr = ''; const seen = [];
        child.stderr.on('data', chunk => { stderr += chunk.toString(); });
        child.stdin.on('error', () => {});
        const lines = createInterface({ input: child.stdout });
        lines.on('line', line => { try { const event = JSON.parse(line); seen.push(event); if (event.type === 'agent_settled') settleRpc(child, role); } catch {} });
        const timer = setTimeout(() => { child.kill(); reject(new Error(`${role} continuation timed out: ${stderr}`)); }, 20000);
        child.once('error', error => { clearTimeout(timer); lines.close(); reject(error); });
        child.once('close', code => { clearTimeout(timer); lines.close(); code === 0 ? resolve(seen) : reject(new Error(`${role} exited ${code}: ${stderr}`)); });
        child.stdin.write(`${JSON.stringify({ id: 'continue', type: 'prompt', message: '\0pi-n-v1:{"kind":"continue"}' })}\n`);
      });
      assert.ok(events.some(event => event.type === 'message_end' && event.message?.role === 'assistant' && event.message.stopReason === 'stop'));
      assert.equal(requests.length, index);
      const messages = requests.at(-1).messages;
      const serialized = JSON.stringify(messages);
      assert.equal(messages.filter(message => message.role === 'user').length, 1,
        `${role} case ${index}: the original session must be loaded from the workspace alias`);
      assert.ok(serialized.includes('ORIGINAL_TASK_ONLY'));
      assert.ok(!serialized.includes('pi-n-v1:'));
      const retainedBatch = stopReason === 'toolUse';
      assert.equal(serialized.includes('No result provided'), retainedBatch && !complete,
        'only Pi supplies its native missing-result text');
      assert.ok(!serialized.includes('side effects are unknown'), 'Pi^n adds no custom warning');
      assert.equal(serialized.includes('SAVED_RESULT_ALPHA'), retainedBatch, 'saved sibling results are retained');
      assert.equal(serialized.includes('SAVED_RESULT_BETA'), complete);
      assert.ok(readFileSync(sessionFile, 'utf8').includes('SAVED_RESULT_ALPHA'), 'raw session history stays intact');
    }
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a resumed Pi session honors a replacement model while retaining its conversation', { timeout: 60000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pi-n-model-retry-'));
  const agent = join(directory, 'agent');
  const global = join(directory, 'global');
  const sessions = join(directory, 'sessions');
  for (const path of [agent, global, sessions]) mkdirSync(path);
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(body);
    const chunk = (delta, finish_reason) => ({ id: 'model-retry', object: 'chat.completion.chunk', created: 1,
      model: body.model, choices: [{ index: 0, delta, finish_reason }] });
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify(chunk({ role: 'assistant', content: 'recorded answer' }, null))}\n\ndata: ${JSON.stringify(chunk({}, 'stop'))}\n\ndata: [DONE]\n\n`);
  });
  const run = (model, message) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(root, 'engine/entrypoint.mjs'), '--mode', 'rpc', '--no-context-files',
      '--no-skills', '--no-tools', '--model', model, '--thinking', 'off', '--session-id',
      '6816076a-c027-4f14-aa58-17f22416754c', '--session-dir', sessions], {
      cwd: directory, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, PI_CODING_AGENT_DIR: agent,
        PI_N_GLOBAL_PI_AGENT_DIR: global, PI_N_ISOLATED_PI_MODELS: '1', PI_N_EXECUTION_CONTRACT: HOST_BINDING, PI_N_MODE: 'node',
        PI_N_EXECUTION_KIND: 'source', PI_OFFLINE: '1' },
    });
    let stderr = '';
    const events = [];
    child.stderr.on('data', value => { stderr += value.toString(); });
    child.stdin.on('error', () => {});
    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => {
      try {
        const event = JSON.parse(line);
        events.push(event);
        if (event.type === 'agent_settled') settleRpc(child, 'node');
      } catch {}
    });
    const timer = setTimeout(() => { child.kill(); reject(new Error(`Pi model retry timed out: ${stderr}`)); }, 20000);
    child.once('error', error => { clearTimeout(timer); lines.close(); reject(error); });
    child.once('close', code => {
      clearTimeout(timer); lines.close();
      if (code !== 0) reject(new Error(`Pi exited ${code}: ${stderr}`));
      else resolve(events);
    });
    child.stdin.write(`${JSON.stringify({ id: 'turn', type: 'prompt', message })}\n`);
  });
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const provider = id => ({ baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions',
      apiKey: 'local-audit-only', models: [{ id, reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 4096,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] });
    writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: {
      'original-audit': provider('old'), 'replacement-audit': provider('new'),
    } }));
    const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
    const turn = (text, turnId) => EXECUTION.prefix + JSON.stringify({ kind: 'nodeTurn', text, literal: false, turnId });
    await run('original-audit/old', turn('Original task', ids[0]));
    await run('replacement-audit/new', turn('Continue task', ids[1]));
    const file = readdirSync(sessions).find(name => name.endsWith('.jsonl'));
    const entries = readFileSync(join(sessions, file), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(entries.filter(e => e.message?.role === 'user').map(e => e.message.piNTurnId), ids);
    for (const request of requests) {
      assert.doesNotMatch(JSON.stringify(request.messages), /piNTurnId|pi-n-v1:/);
    }
    assert.equal(requests.length, 2);
    assert.equal(requests[0].model, 'old');
    assert.equal(requests[1].model, 'new');
    assert.ok(JSON.stringify(requests[1].messages).includes('Original task'), 'the resumed session keeps its history');
    assert.ok(JSON.stringify(requests[1].messages).includes('Continue task'));
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Provider refresh and Pi CLI use the same refreshed local model overlay', { timeout: 90000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pi-n-overlay-contract-'));
  const agent = join(directory, 'agent');
  const source = join(directory, 'upstream-models.json');
  mkdirSync(agent);
  const model = id => ({ id, contextWindow: 32000, maxTokens: 4096 });
  const provider = models => ({ baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-completions', apiKey: 'fixture-key', models });
  writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: { 'overlay-audit': provider([model('dedicated')]) } }));
  const writeSource = id => writeFileSync(source,
    `\uFEFF// Pi supports JSONC\n{"providers": ${JSON.stringify({ 'overlay-audit': provider([model(id)]) })},}`);
  writeSource('first');
  // Managed execution replaces HOME; the explicit host path must still win.
  const env = { ...process.env, HOME: directory, USERPROFILE: directory, PI_CODING_AGENT_DIR: agent, PI_N_UPSTREAM_PI_MODELS: source,
    PI_N_ISOLATED_PI_MODELS: '0', PI_OFFLINE: '1' };
  const child = spawn(process.execPath, [join(root, 'engine/provider-host.ts')], {
    cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exit = new Promise(resolve => child.once('close', resolve));
  const lines = createInterface({ input: child.stdout });
  const iterator = lines[Symbol.asyncIterator]();
  let diagnostics = '';
  child.stderr.on('data', bytes => { diagnostics += bytes; });
  async function catalog() {
    child.stdin.write(`${JSON.stringify({ version: 1, operation: 'catalog', refresh: true })}\n`);
    const next = await iterator.next();
    assert.equal(next.done, false, diagnostics);
    const reply = JSON.parse(next.value);
    assert.ok(reply.result, JSON.stringify(reply));
    return reply.result;
  }
  const ids = catalog => catalog.models.filter(m => m.provider === 'overlay-audit').map(m => m.id).sort();
  try {
    assert.deepEqual(ids(await catalog()), ['dedicated', 'first']);
    writeSource('second');
    assert.deepEqual(ids(await catalog()), ['dedicated', 'second']);
    const cli = execFileSync(process.execPath, [join(root, 'engine/entrypoint.mjs'), '--list-models', 'overlay-audit'], {
      cwd: root, env, encoding: 'utf8', timeout: 45000,
    });
    assert.match(cli, /second/);
    assert.match(cli, /dedicated/);
    assert.doesNotMatch(cli, /first/);
    // The preferred layer must not mask an invalid dedicated layer. Pi should
    // report the configuration error while retaining its built-in catalog.
    writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: { 'overlay-audit': { models: 'invalid' } } }));
    const invalid = await catalog();
    assert.ok(invalid.warning, 'invalid schema should produce the normal Pi warning');
    assert.ok(invalid.providers.length > 0, 'built-in providers remain available');
    writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: {} }));
    assert.deepEqual(ids(await catalog()), ['second'], 'emptying the dedicated layer keeps the upstream catalog');
    writeFileSync(source, JSON.stringify({ providers: { 'overlay-audit': { models: 'invalid' } } }));
    const invalidUpstream = await catalog();
    assert.ok(invalidUpstream.warning, 'an invalid Pi schema must not be masked by dedicated settings');
    assert.ok(invalidUpstream.providers.length > 0, 'built-in providers remain available');
    writeFileSync(source, '{ invalid');
    const malformed = await catalog();
    assert.ok(malformed.warning, 'invalid JSON should produce the normal Pi warning');
    assert.ok(malformed.providers.length > 0, 'built-in providers remain available');
  } finally {
    child.stdin.end();
    await exit;
    lines.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('execution sends requests to a model loaded from the Pi overlay', { timeout: 45000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pi-n-overlay-execution-'));
  const agent = join(directory, 'agent');
  const source = join(directory, 'upstream.json');
  mkdirSync(agent);
  const overrides = models => ({ fresh: { samplingParams: { models } } });
  writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: {
    'overlay-execution': { modelOverrides: overrides(['old-route']) },
  } }));
  let payload;
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    payload = JSON.parse(Buffer.concat(chunks).toString());
    const chunk = (delta, finish_reason) => ({ id: 'overlay', object: 'chat.completion.chunk', created: 1, model: 'fresh',
      choices: [{ index: 0, delta, finish_reason }] });
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify(chunk({ role: 'assistant', content: 'ok' }, null))}\n\ndata: ${JSON.stringify(chunk({}, 'stop'))}\n\ndata: [DONE]\n\n`);
  });
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    writeFileSync(source, JSON.stringify({ providers: { 'overlay-execution': {
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions', apiKey: 'fixture-key',
      models: [{ id: 'fresh', contextWindow: 32000, maxTokens: 4096 }],
      modelOverrides: overrides(['preferred-route']),
    } } }));
    const child = spawn(process.execPath, [join(root, 'engine/entrypoint.mjs'), '--mode', 'rpc', '--no-session',
      '--no-context-files', '--no-extensions', '--no-skills', '--model', 'overlay-execution/fresh'], {
      cwd: directory, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, HOME: directory, USERPROFILE: directory,
        PI_CODING_AGENT_DIR: agent, PI_N_UPSTREAM_PI_MODELS: source, PI_N_ISOLATED_PI_MODELS: '0', PI_OFFLINE: '1' },
    });
    let stderr = '';
    child.stderr.on('data', value => { stderr += value; });
    child.stdin.on('error', () => {});
    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => {
      try { if (JSON.parse(line).type === 'agent_settled') settleRpc(child, 'node'); } catch {}
    });
    const exit = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => code === 0 ? resolve() : reject(new Error(`Pi exited ${code}: ${stderr}`)));
    });
    child.stdin.write(`${JSON.stringify({ type: 'prompt', message: 'test overlay' })}\n`);
    await exit;
    lines.close();
    assert.equal(payload.model, 'fresh');
    assert.deepEqual(payload.models, ['preferred-route'], 'request fields named models are not provider catalogs');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Provider/Auth IPC returns a catalog after input EOF without exposing credentials', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-n-pi-provider-'));
  try {
    writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { 'thinking-audit': {
      baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-completions', apiKey: 'local-audit-only',
      models: [{ id: 'restricted', reasoning: true, input: ['text'], contextWindow: 128000, maxTokens: 4096,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max' } }],
    } } }));
    const env = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      TEMP: process.env.TEMP,
      SystemRoot: process.env.SystemRoot,
      windir: process.env.windir,
      PI_CODING_AGENT_DIR: dir,
      PI_N_ISOLATED_PI_MODELS: '1',
      PI_OFFLINE: '1',
    };
    // Reject expensive session/UI imports at runtime, including transitive
    // imports that a source-level assertion on provider-host.ts would miss.
    const requireModelsOnly = `data:text/javascript,${encodeURIComponent(`
      import { registerHooks } from 'node:module';
      const forbidden = /\\/coding-agent\\/src\\/(?:index\\.ts|core\\/(?:agent-session|settings-manager)\\.ts|modes\\/)/;
      registerHooks({ load(url, context, nextLoad) {
        if (forbidden.test(url)) throw new Error('Unexpected Provider/Auth catalog dependency: ' + url);
        return nextLoad(url, context);
      }});
    `)}`;
    const output = execFileSync(process.execPath, ['--import', requireModelsOnly, join(root, 'engine/provider-host.ts')], {
      cwd: root,
      encoding: 'utf8',
      timeout: 45000,
      maxBuffer: 8 * 1024 * 1024,
      input: [
        { version: 1, operation: 'catalog', refresh: false },
        { version: 0, operation: 'catalog', refresh: false },
      ].map(request => JSON.stringify(request)).join('\n') + '\n',
      env,
    });
    const lines = output.trim().split('\n');
    assert.equal(lines.length, 2);
    for (const line of lines) assert.ok(Buffer.byteLength(line) <= 4 * 1024 * 1024, 'Rust adapter rejects responses over 4 MiB');
    const replies = lines.map(JSON.parse);
    const catalog = replies.find(reply => reply.result?.providers);
    assert.equal(catalog?.version, 1);
    assert.ok(Array.isArray(catalog.result.providers) && catalog.result.providers.length > 0);
    assert.ok(catalog.result.providers.every(p => typeof p.id === 'string' && Array.isArray(p.methods)));
    assert.ok(Array.isArray(catalog.result.models) && catalog.result.models.length > 0);
    assert.ok(catalog.result.models.every(m => typeof m.id === 'string' && typeof m.provider === 'string' && typeof m.available === 'boolean'));
    const vocabulary = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
    for (const model of catalog.result.models) {
      assert.ok(Array.isArray(model.thinkingLevels) && model.thinkingLevels.every(level => vocabulary.includes(level)));
      assert.ok(model.thinkingLevelFallbacks && Object.values(model.thinkingLevelFallbacks).every(level => model.thinkingLevels.includes(level)));
    }
    const restricted = catalog.result.models.find(model => model.provider === 'thinking-audit');
    assert.equal(restricted.contextWindow, 128_000, 'OpenAI-compatible providers keep their own limits');
    for (const provider of ['openai', 'openai-codex']) {
      const models = catalog.result.models.filter(model => model.provider === provider);
      assert.ok(models.length && models.every(model => model.contextWindow >= 500_000), provider);
    }
    assert.equal(catalog.result.models.find(m => m.provider === 'openai' && m.id === 'gpt-4.1').contextWindow, 1_047_576);
    assert.deepEqual(restricted.thinkingLevels, ['low', 'high', 'max'], 'custom models use the same upstream capability lookup');
    assert.deepEqual(restricted.thinkingLevelFallbacks, { off: 'low', minimal: 'low', medium: 'high', xhigh: 'max' });
    const plain = catalog.result.models.find(model => model.provider === 'azure' && model.id === 'gpt-4o-mini');
    assert.deepEqual(plain.thinkingLevels, ['off']);
    assert.equal(plain.thinkingLevelFallbacks.high, 'off');
    assert.ok(!output.includes('local-audit-only'), 'model metadata must not expose custom provider credentials');
    assert.ok(catalog.result.providers.some(provider => provider.id === 'azure'));
    assert.ok(!catalog.result.providers.some(provider => provider.id === 'azure-openai-responses'));
    const azure = catalog.result.models.filter(model => model.provider === 'azure');
    assert.ok(azure.some(model => model.api === 'azure-openai-responses'), 'Responses API id is unchanged');
    assert.ok(azure.some(model => model.id === 'deepseek-v4-pro' && model.api === 'openai-completions'));
    assert.deepEqual(replies.find(reply => reply.error), { version: 1, error: 'Provider/Auth operation failed. Refresh providers or restart login.' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RPC keeps overlapping scripts, Bash evidence and results separate when the provider repeats an ID', { timeout: 30000 }, async () => {
  const respond = requests => {
    const index = requests.length;
    if (index > 3) return { content: 'done' };
    const script = index < 3;
    const args = script ? { code: `// @options: {"background":true,"timeout_ms":15000}
      await tools.bash({command:"until test -f gate${index}; do sleep 0.05; done"});
      return (await tools.bash({command:"printf child${index}"})).output` } : { command: 'printf foreground' };
    return { tool_calls: [{ index: 0, id: 'same', type: 'function',
      function: { name: script ? 'codemode' : 'bash', arguments: JSON.stringify(args) } }] };
  };
  await withProviderAudit('reused-ids', respond, async ({ agent, directory, run, requests }) => {
    writeFileSync(join(agent, 'extensions.json'), JSON.stringify({ overrides: {}, codeMode: 'on' }));
    const sessions = join(directory, 'sessions');
    mkdirSync(sessions);
    let settled = 0;
    const events = await run('node', ['--session-dir', sessions], 'Run both scripts', 'serial', (event, send) => {
      if (event.title === 'pi-n:tool-file-evidence:v1') send({ type: 'extension_ui_response', id: event.id, confirmed: true });
      if (event.type !== 'agent_settled' || ++settled > 2) return;
      writeFileSync(join(directory, 'gate' + (3 - settled)), '');
      return true;
    });
    const roots = events.filter(e => e.type === 'tool_execution_start' && !e.parentToolCallId).map(e => e.toolCallId);
    assert.equal(roots.length, 3);
    assert.equal(new Set(roots).size, 3);
    assert.equal(roots[0], 'same');
    const deltas = events.filter(e => e.type === 'message_update').map(e => e.assistantMessageEvent);
    assert.deepEqual(deltas.filter(d => d.type === 'toolcall_start').map(d => d.id), roots);
    assert.deepEqual(deltas.filter(d => d.type === 'toolcall_end').map(d => d.toolCall.id), roots);
    assert.deepEqual(events.filter(e => e.type === 'message_end' && e.message.role === 'toolResult').map(e => e.message.toolCallId), roots);
    const jobs = events.filter(e => e.type === 'pi_n_bash_jobs' && e.jobId);
    const results = events.filter(e => e.type === 'pi_n_bash_result');
    assert.deepEqual(jobs.map(e => e.toolCallId), roots.slice(0, 2));
    assert.deepEqual(results.map(e => e.jobId), [jobs[1].jobId, jobs[0].jobId]);
    assert.deepEqual(results.map(e => e.toolCallId), [roots[1], roots[0]]);
    for (const result of results) {
      const id = result.toolCallId;
      const ids = [id + '/1', id + '/2'];
      assert.deepEqual(result.result.details.calls.map(c => c.id), ids);
      assert.deepEqual(events.filter(e => e.type === 'tool_execution_end' && e.parentToolCallId === id).map(e => e.toolCallId), ids);
    }
    const samples = events.filter(e => e.title === 'pi-n:tool-file-evidence:v1').map(e => JSON.parse(e.message));
    for (const phase of ['begin', 'finish']) {
      assert.deepEqual(samples.filter(s => s.phase === phase).map(s => s.id).sort(),
        [roots[2], ...roots.slice(0, 2).flatMap(id => [id + '/1', id + '/2'])].sort());
    }
    const saved = readSessionEntries(sessions);
    const stored = saved.filter(e => e.message?.role === 'toolResult').map(e => e.message.toolCallId);
    assert.deepEqual(stored, ['same', 'same', 'same']);
    const replies = saved.filter(e => e.message?.role === 'assistant' && e.message.stopReason === 'toolUse');
    assert.deepEqual(replies.map(e => new Map(e.message.piNToolIds).get('same') ?? 'same'), roots);
    const frames = saved.filter(e => e.customType === 'pi-n:background-result').map(e => e.data.piNJobResult);
    assert.deepEqual(frames.map(frame => frame.jobId), results.map(frame => frame.jobId));
    assert.deepEqual(frames.map(frame => frame.toolCallId), ['same', 'same']);
    assert.ok(frames.every(frame => frame.result.details.calls.every(c => c.id.startsWith('same/'))));
    assert.doesNotMatch(JSON.stringify(requests), /piNToolIds|piNJobResult/);
    assert.deepEqual(requests[3].messages.filter(m => m.role === 'tool').map(m => m.tool_call_id), stored);
  });
});
