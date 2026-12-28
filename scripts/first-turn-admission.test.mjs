// Exercise the real workbench HTTP -> Pi -> Run path. The only replacement
// is a loopback model. No test hooks, scheduler sleeps or real credentials.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BROWSER_API_MEDIA_TYPE as media } from '../src/services/apiContract.generated.ts';
import { recoveryTarget } from '../engine/contracts/run-decision.ts';
import { apiPost } from './fixtures/api-post.ts';
import { gitFixture } from './fixtures/git-fixture.mjs';
import { backend, completed } from './fixtures/release-perf.mjs';
import { requireRunStore } from './fixtures/run-store.mjs';
import { removeSandboxMasks } from './fixtures/sandbox-masks.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const target = resolve(process.env.CARGO_TARGET_DIR || process.env.CARGO_BUILD_TARGET_DIR || 'backend/target',
  process.env.CARGO_BUILD_TARGET || '');
const exe = join(target, 'debug', process.platform === 'win32' ? 'pi-n.exe' : 'pi-n');
const model = 'admission/first';
const hidden = 'private Pi payload not present in the display title';
const image = { type: 'image', mimeType: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' };

function scenario(name, run, afterRestart) {
  test(name, { timeout: 120_000 }, async t => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'pi-n-first-turn-')));
    const source = join(home, 'source'), agent = join(home, 'agent');
    const env = Object.fromEntries(['PATH', 'PATHEXT', 'SystemRoot', 'WINDIR', 'ComSpec', 'ProgramFiles', 'LANG']
      .map(key => [key, process.env[key]]));
    Object.assign(env, {
      HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home,
      APPDATA: join(home, 'roaming'), LOCALAPPDATA: join(home, 'local'), XDG_CONFIG_HOME: home,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(home, 'empty.gitconfig'), GIT_TERMINAL_PROMPT: '0',
      PI_N_INSTALLATION_ROOT: root, PI_N_TRUSTED_NODE: process.execPath, PI_N_PORT: '0',
      PI_N_DATA_DIR: join(home, 'data'), PI_N_CACHE_DIR: join(home, 'cache'),
      PI_N_NATIVE_RUNTIME_PARENT: join(home, 'native'), PI_N_WORKSPACE_PARENT: join(home, 'workspaces'),
      PI_CODING_AGENT_DIR: agent, PI_N_GLOBAL_PI_AGENT_DIR: join(home, 'global'),
      PI_N_ISOLATED_PI_MODELS: '1', PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1',
      PLANNER_MODEL: model, NODE_AGENT_MODEL: model, MERGER_MODEL: model,
      PLANNER_THINKING: 'off', NODE_AGENT_THINKING: 'off', MERGER_THINKING: 'off',
    });
    const requests = [], release = Promise.withResolvers(), entered = Promise.withResolvers();
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      requests.push(body);
      if (JSON.stringify(body.messages).includes('hold-planner')) {
        entered.resolve();
        await release.promise;
      }
      const frame = (delta, finish_reason) => 'data: ' + JSON.stringify({
        id: 'first', object: 'chat.completion.chunk', created: 1, model: body.model,
        choices: [{ index: 0, delta, finish_reason }],
      }) + '\n\n';
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(frame({ role: 'assistant', content: 'Done' }, null) + frame({}, 'stop') + 'data: [DONE]\n\n');
    });
    const calls = join(home, 'handler.log');
    try {
      await mkdir(source);
      await writeFile(join(home, '.env'), '');
      const git = gitFixture(source, { env });
      git('init', '-q');
      git('commit', '--allow-empty', '-qm', 'empty project');
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      await mkdir(join(agent, 'extensions'), { recursive: true });
      const provider = {
        baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', api: 'openai-completions',
        apiKey: 'loopback-only', models: [{ id: 'first', reasoning: false, input: ['text', 'image'] }],
      };
      await writeFile(join(agent, 'models.json'), JSON.stringify({ providers: { admission: provider, spare: provider } }));
      // A replacement process cannot reconstruct this in-memory nonce.
      await writeFile(join(agent, 'extensions/admission.ts'), `
        import { randomUUID } from 'node:crypto';
        import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
        import { createServer } from 'node:http';
        import { spawn } from 'node:child_process';
        export default function(pi) {
          const nonce = randomUUID();
          pi.on('session_start', async (_, ctx) => {
            ctx.ui.setStatus('admission', nonce);
            if (existsSync('record-pids')) ctx.ui.setStatus('pid', String(process.pid));
            const watch = setInterval(() => {
              if (existsSync('exit-' + nonce)) process.exit(0);
              if (existsSync('serve-' + nonce)) {
                clearInterval(watch);
                let requests = 0;
                const service = createServer((req, res) => res.end(nonce + ':' + ++requests));
                service.listen(0, '127.0.0.1', () => writeFileSync('port-' + nonce, String(service.address().port)));
              }
              if (existsSync('trigger-' + nonce)) {
                clearInterval(watch);
                pi.sendUserMessage(existsSync('with-image')
                  ? [{ type: 'text', text: 'image turn' }, ${JSON.stringify(image)}]
                  : 'autonomous opening');
              }
            }, 50);
            watch.unref();
            if (existsSync('ask-startup') && !await ctx.ui.confirm('First turn?', 'Continue')) {
              throw new Error('startup declined');
            }
          });
          pi.on('input', async ({ text }, ctx) => {
            if (text === 'autonomous opening' && existsSync('pause-hook')) {
              const accepted = await ctx.ui.confirm('Finish input hook?', 'Continue');
              return accepted ? { action: 'transform', text: 'approved by hook' } : { action: 'handled' };
            }
          });
          pi.registerCommand('first-turn', { handler: () => {
            appendFileSync(${JSON.stringify(calls)}, nonce + '\\n');
            pi.sendMessage({ customType: 'native', display: false, content: ${JSON.stringify(hidden)} }, { triggerTurn: true });
          } });
          pi.on('before_provider_request', (event, ctx) => {
            if (existsSync('spawn-' + nonce)) {
              const child = spawn(process.execPath, ['server.cjs'], {
                stdio: 'ignore', detached: process.platform === 'win32',
              });
              child.unref();
            }
            if (existsSync('fail-' + nonce)) {
              appendFileSync(${JSON.stringify(calls)}, 'exit:' + nonce + '\\n');
              process.exit(1);
            }
            return { ...event.payload, probe: { nonce, session: ctx.sessionManager.getSessionId() } };
          });
        }`);
      const config = { repository: source, model, thinkingLevel: 'off', autoApprove: false, postTaskReview: false };
      const launch = check => backend({ exe, media, env, source }, async ({ api, origin }) => {
        const port = new URL(origin).port;
        const post = (name, body) => apiPost(port, name, body, AbortSignal.any([t.signal, AbortSignal.timeout(45_000)]));
        const read = async (name, body) => {
          const response = await post(name, body);
          const value = await response.json();
          assert.ok(response.ok && !value.error, name + ': ' + JSON.stringify(value.errorInfo));
          return value.result;
        };
        const open = (leaseId = randomUUID()) => read('workbench_session', { operation: 'open', repository: source, leaseId });
        const select = (ref, mode = 'serial') => read('workbench_session', {
          operation: 'select', repository: source, ...ref, mode, model, thinkingLevel: 'off',
        });
        const display = async ({ workbenchSessionId }) => (await read('session_ui', {
          operation: 'home', repository: source, workbenchSessionId,
        })).display;
        const db = new DatabaseSync(join(env.PI_N_DATA_DIR, 'events.sqlite'));
        try {
          requireRunStore(db);
          db.exec('PRAGMA busy_timeout=5000');
          const starts = () => db.prepare("SELECT run_id FROM events WHERE kind='planning_started' ORDER BY sequence")
            .all().map(row => row.run_id);
          const plan = (ref, goal, fields) => post('plan_goal_stream', { ...ref, goal, mode: 'serial', config, ...fields });
          return await check({ t, api, read, post, open, select, display, plan, db, starts, source, agent, requests, calls,
            config, origin, entered: entered.promise, release: release.resolve });
        } finally {
          release.resolve();
          db.close();
        }
      });
      const saved = await launch(run);
      if (afterRestart) await launch(client => afterRestart(client, saved));
    } finally {
      if (server.listening) {
        const closed = once(server, 'close');
        server.close();
        server.closeAllConnections();
        await closed;
      }
      if (process.platform === 'linux') removeSandboxMasks(env.PI_N_NATIVE_RUNTIME_PARENT);
      await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });
}

async function frames(reply) {
  const text = await reply.text();
  assert.equal(reply.status, 200, text);
  assert.match(text, /^event: run_started\n/);
  assert.match(text, /\nevent: complete\n/);
  return JSON.parse(text.split('\n')[1].slice('data: '.length));
}

scenario('Direct fences stale bindings after Direct → Compile → Direct and accepts one of two independent writes',
  async ({ open, select, display, read, plan, api, starts, requests }) => {
    const first = await select(await open());
    const status = async ref => (await display(ref)).serial.find(row => row.key === 'admission').text;
    const nonce = await status(first);
    const graph = await select(first, 'graph');
    const planner = (await display(graph)).graph.find(row => row.key === 'admission');
    assert.ok(planner && planner.text !== nonce, 'the two roles must not share a Pi runtime');
    const current = await select(graph);
    assert.equal(current.workbenchSessionId, first.workbenchSessionId);
    assert.notEqual(current.sessionBinding, first.sessionBinding);
    assert.equal(await status(current), nonce);
    const stale = await plan(first, 'old window');
    assert.equal((await stale.json()).errorInfo.code, 'SESSION_BINDING_STALE');
    assert.deepEqual(starts(), []);
    // Different operation tokens: HTTP deduplication cannot decide this race.
    // No catalog request has occurred on either role.
    const goals = [randomUUID(), randomUUID()];
    const results = await Promise.all(goals.map(goal => plan(current, goal)));
    const winner = results.filter(response => response.ok);
    assert.equal(winner.length, 1);
    const loser = results.find(response => !response.ok);
    assert.ok(['SESSION_IN_USE', 'SESSION_NOT_FOUND'].includes((await loser.json()).errorInfo.code));
    const { runId } = await frames(winner[0]);
    const { sessionId } = await completed(api, runId, 1);
    assert.deepEqual(starts(), [runId]);
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].probe, { nonce, session: runId });
    const messages = JSON.stringify(requests[0].messages);
    assert.deepEqual(goals.filter(goal => messages.includes(goal)), [goals[results.indexOf(winner[0])]]);
    const parked = await read('session_ui', { operation: 'run', runId, sessionId });
    assert.equal(parked.display.find(row => row.key === 'admission')?.text, nonce);
  });

async function visitService(t, file) {
  let url;
  await t.waitFor(async () => {
    const port = await readFile(file, 'utf8');
    assert.match(port, /^[1-9][0-9]+$/);
    url = 'http://127.0.0.1:' + port;
  }, { timeout: 10_000 });
  return async () => (await fetch(url, { signal: AbortSignal.timeout(3000) })).text();
}

async function deleteSettled(t, post, runId) {
  // The execution record can be visible just before the driver exits.
  const deadline = Date.now() + 10_000;
  for (;;) {
    const response = await post('delete_run', { runId });
    const body = await response.json();
    if (response.ok) return;
    assert.equal(body.errorInfo?.code, 'CONFLICT', JSON.stringify(body));
    assert.match(body.errorInfo.message, /Wait for the current operation to finish/);
    assert.ok(Date.now() < deadline, 'driver did not release the Run');
    await new Promise(resolve => setTimeout(resolve, 50));
    t.signal.throwIfAborted();
  }
}

scenario('Direct protects a localhost service started AFTER settlement under real resident pressure',
  async ({ t, api, open, select, plan, source, read, post, requests }) => {
    const start = async lease => {
      const { runId } = await frames(await plan(await select(await open(lease)), 'park ' + randomUUID()));
      await completed(api, runId, 1);
      return runId;
    };
    const lease = randomUUID();
    const runId = await start(lease);
    const nonce = requests[0].probe.nonce;
    // No child, listener or pending command existed when agent_settled fired.
    const { maxParkedAgents, idleTtlSecs } = await api('get_resident_processes');
    assert.equal(idleTtlSecs, 0);
    assert.equal(maxParkedAgents, 8);
    await writeFile(join(source, 'serve-' + nonce), '');
    const visit = await visitService(t, join(source, 'port-' + nonce));
    assert.equal(await visit(), nonce + ':1');
    await read('workbench_session', { operation: 'abandon', leaseIds: [lease] });
    const next = await start();
    for (let i = 1; i < maxParkedAgents; i++) await start();
    const { parkedAgents } = await api('get_resident_processes');
    assert.ok(parkedAgents.some(agent => agent.runId === runId), 'lost the serving agent');
    assert.ok(!parkedAgents.some(agent => agent.runId === next), 'should evict the oldest eligible agent');
    assert.equal((await read('release_resident_processes', { runId, scope: 'agents' })).releasedAgents, 0);
    assert.equal(await visit(), nonce + ':2');
    await read('control', { action: 'intervene', runId, node: 'task', requestId: randomUUID(), instruction: 'follow-up' });
    await completed(api, runId, 2);
    assert.equal(requests.at(-1).probe.nonce, nonce);
    assert.equal(requests.length, maxParkedAgents + 2, 'an eviction check is never a model input');
    assert.equal(await visit(), nonce + ':3');
    await deleteSettled(t, post, runId);
    await t.waitFor(() => assert.rejects(visit()), { timeout: 10_000 });
  });

scenario('A Direct child server keeps its state across page departure, another project and agent rotation',
  async ({ t, api, open, select, display, plan, source, read, post, requests }) => {
    const lease = randomUUID();
    const ref = await select(await open(lease));
    const nonce = (await display(ref)).serial.find(item => item.key === 'admission').text;
    await writeFile(join(source, 'server.cjs'), `
      let n = 0;
      const server = require('node:http').createServer((req, res) => res.end('count:' + ++n));
      server.listen(0, '127.0.0.1', () => require('node:fs').writeFileSync('service-port', String(server.address().port)));
      setTimeout(() => process.exit(1), 90000);
    `);
    await writeFile(join(source, 'spawn-' + nonce), '');
    const { runId } = await frames(await plan(ref, 'start the server'));
    await completed(api, runId, 1);
    const visit = await visitService(t, join(source, 'service-port'));
    assert.equal(await visit(), 'count:1');
    const repository = join(source, '..', 'other');
    await mkdir(repository);
    const other = randomUUID();
    const opened = await read('workbench_session', { operation: 'open', repository, leaseId: other });
    await read('workbench_session', { operation: 'select', repository, ...opened, mode: 'graph', model });
    await read('workbench_session', { operation: 'abandon', leaseIds: [lease, other] });
    assert.equal(await visit(), 'count:2');
    await read('provider_auth', { version: 1, operation: 'logout', provider: 'spare' });
    await read('control', { action: 'intervene', runId, node: 'task', requestId: randomUUID(), instruction: 'follow-up' });
    await completed(api, runId, 2);
    assert.notEqual(requests.at(-1).probe.nonce, nonce, 'expected a fresh agent after invalidation');
    assert.equal(await visit(), 'count:3');
    assert.ok((await api('get_resident_processes')).backgroundServices.some(item => item.runId === runId));
    await deleteSettled(t, post, runId);
    await t.waitFor(() => assert.rejects(visit()), { timeout: 10_000 });
  });

scenario('A page can leave during startup without retiring another window or leaving a live Pi',
  async ({ t, open, select, display, source, read, post, starts }) => {
    await writeFile(join(source, 'record-pids'), '');
    const other = await select(await open());
    const kept = await display(other);
    const lease = randomUUID();
    const base = await select(await open(lease), 'graph');
    await writeFile(join(source, 'ask-startup'), '');
    const loading = post('workbench_session', { operation: 'select', repository: source, ...base, mode: 'serial', model });
    let prompt, pids;
    await t.waitFor(async () => {
      const view = await display(base);
      prompt = view.serial.find(item => item.request?.title === 'First turn?');
      assert.ok(prompt);
      pids = [view.serial, view.graph].map(rows => Number(rows.find(item => item.key === 'pid').text));
      for (const pid of pids) { assert.ok(pid > 0); process.kill(pid, 0); }
    }, { timeout: 15_000 });
    await read('workbench_session', { operation: 'abandon', leaseIds: [lease] });
    assert.equal((await (await loading).json()).errorInfo.code, 'SESSION_NOT_FOUND');
    await t.waitFor(async () => {
      assert.deepEqual(await display(base), { serial: [], graph: [] });
      for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    }, { timeout: 5000 });
    assert.equal((await post('session_ui', { operation: 'respond', key: prompt.key, response: { confirmed: true } })).ok, false);
    assert.deepEqual(await display(other), kept);
    assert.deepEqual(starts(), []);
  });

async function prepareOpening({ read, source, t }, ref, mode = 'serial') {
  const command = body => read('extension_command', { repository: source, ...body });
  const { instance } = await command({ operation: 'catalog', ...ref, mode });
  const address = { instance, sessionBinding: ref.sessionBinding, commandId: randomUUID() };
  await command({ ...address, operation: 'execute', mode, text: '/first-turn' });
  let reply;
  await t.waitFor(async () => {
    reply = await command({ ...address, operation: 'poll' });
    assert.notEqual(reply.status, 'pending');
  }, { timeout: 10_000 });
  assert.equal(reply.status, 'complete');
  // The callback may reach Pi's queue after the handler has acknowledged.
  let opening = reply.opening;
  if (!opening) {
    await t.waitFor(async () => {
      opening = await command({ operation: 'pending_opening', ...ref, mode });
      assert.ok(opening);
    }, { timeout: 10_000 });
  }
  assert.equal(opening.instance, instance);
  assert.ok(opening.ticket);
  assert.equal(opening.goal, '/native');
  assert.ok(!JSON.stringify(opening).includes(hidden));
  return opening;
}

scenario('A rejected native opening keeps the exact Pi call; competing text and a second use never dispatch',
  async fixture => {
    const { open, select, plan, starts, db, requests, calls, api, read, source } = fixture;
    const ref = await select(await open());
    const opening = await prepareOpening(fixture, ref);
    const submit = (goal = opening.goal) => plan(ref, goal, { literalSlash: true, openingTicket: opening.ticket });
    const foreign = await plan(ref, opening.goal, { literalSlash: true, openingTicket: randomUUID() });
    for (const result of [foreign, await plan(ref, opening.goal), await submit('substituted')]) {
      assert.equal((await result.json()).errorInfo.code, 'SESSION_INPUT_CHANGED');
    }
    db.exec(`CREATE TRIGGER reject_first AFTER INSERT ON operation_receipts
      WHEN json_extract(NEW.payload, '$.kind')='Admitted'
      BEGIN SELECT RAISE(ABORT,'reject native admission'); END`);
    try {
      const failure = await (await submit()).text();
      assert.match(failure, /reject native admission/);
      assert.doesNotMatch(failure, /event: run_started/);
    } finally { db.exec('DROP TRIGGER reject_first'); }
    assert.deepEqual(starts(), []);
    assert.equal(requests.length, 0);
    const pending = () => read('extension_command', { ...ref, operation: 'pending_opening', mode: 'serial', repository: source });
    assert.deepEqual(await pending(), opening, 'rollback returns the same pending call');
    assert.deepEqual(await pending(), opening, 'observing the call must not consume it');
    const { runId } = await frames(await submit());
    await completed(api, runId, 1);
    const replay = await submit();
    assert.equal((await replay.json()).errorInfo.code, 'SESSION_NOT_FOUND');
    const start = db.prepare("SELECT payload FROM events WHERE run_id=? AND kind='planning_started'").get(runId);
    for (const secret of [opening.ticket, ref.sessionBinding, hidden]) assert.ok(!start.payload.includes(secret));
    assert.deepEqual(starts(), [runId]);
    assert.equal(requests.length, 1);
    assert.ok(JSON.stringify(requests[0].messages).includes(hidden));
    assert.equal(await readFile(calls, 'utf8'), requests[0].probe.nonce + '\n');
  });

scenario('Compile consumes its own native opening through the Planner, not a graph worker', async fixture => {
  const { open, select, plan, calls, starts, requests } = fixture;
  const ref = await select(await open(), 'graph');
  const { ticket, goal } = await prepareOpening(fixture, ref, 'graph');
  const { runId } = await frames(await plan(ref, goal, { mode: 'graph', openingTicket: ticket, literalSlash: true }));
  assert.deepEqual(starts(), [runId]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].probe.session, runId);
  assert.ok(JSON.stringify(requests[0].messages).includes(hidden));
  assert.equal(await readFile(calls, 'utf8'), requests[0].probe.nonce + '\n');
});

scenario('Native image openings keep their exact input through Direct and Compile promotion',
  async ({ t, open, select, display, read, requests, api, plan, source, starts }) => {
    await writeFile(join(source, 'with-image'), '');
    for (const mode of ['serial', 'graph']) {
      const ref = await select(await open(), mode);
      const nonce = (await display(ref))[mode].find(row => row.key === 'admission').text;
      await writeFile(join(source, 'trigger-' + nonce), '');
      let opening;
      await t.waitFor(async () => {
        opening = await read('extension_command', { operation: 'pending_opening', ...ref, mode, repository: source });
        assert.equal(opening?.images?.length, 1);
      }, { timeout: 10_000 });
      const fields = { mode, openingTicket: opening.ticket, literalSlash: true };
      const missingImage = await plan(ref, opening.goal, fields);
      assert.equal((await missingImage.json()).errorInfo.code, 'SESSION_INPUT_CHANGED');
      const { runId } = await frames(await plan(ref, opening.goal, { ...fields, images: opening.images }));
      if (mode === 'serial') await completed(api, runId, 1);
      const request = requests.at(-1);
      assert.deepEqual(request.probe, { nonce, session: runId });
      const users = request.messages.filter(row => row.role === 'user');
      assert.equal(users.length, 1);
      assert.deepEqual(users[0].content.map(item => item.text ?? item.image_url.url),
        ['image turn', 'data:image/png;base64,' + image.data]);
    }
    assert.equal(starts().length, 2);
    assert.equal(requests.length, 2);
  });

scenario('A typed send racing an unfinished Pi input hook loses before Run admission',
  async ({ open, select, display, plan, source, requests, starts, read, api, t }) => {
    const ref = await select(await open());
    const nonce = (await display(ref)).serial.find(row => row.key === 'admission').text;
    await writeFile(join(source, 'pause-hook'), '');
    await writeFile(join(source, 'trigger-' + nonce), '');
    let question;
    await t.waitFor(async () => {
      question = (await display(ref)).serial.find(row => row.request?.title === 'Finish input hook?');
      assert.ok(question);
    }, { timeout: 10_000 });
    const pending = () => read('extension_command', { operation: 'pending_opening', ...ref, repository: source, mode: 'serial' });
    assert.equal(await pending(), null, 'there is no ticket until the input hook returns');
    const typed = await plan(ref, 'competing user text');
    assert.equal((await typed.json()).errorInfo.code, 'SESSION_INPUT_CHANGED');
    assert.deepEqual(starts(), []);
    assert.equal(requests.length, 0);
    await read('session_ui', { operation: 'respond', key: question.key, response: { confirmed: true } });
    let opening;
    await t.waitFor(async () => {
      opening = await pending();
      assert.equal(opening?.goal, 'approved by hook');
    }, { timeout: 10_000 });
    const { runId } = await frames(await plan(ref, opening.goal, { openingTicket: opening.ticket, literalSlash: true }));
    await completed(api, runId, 1);
    assert.deepEqual(starts(), [runId]);
    assert.equal(requests.length, 1);
    assert.match(JSON.stringify(requests[0].messages), /approved by hook/);
    assert.doesNotMatch(JSON.stringify(requests[0].messages), /competing user text/);
  });

scenario('An admitted Direct opening whose Pi exits before inference stays with the failed Run', async fixture => {
  const { open, select, calls, source, plan, api, starts, requests, t } = fixture;
  const ref = await select(await open());
  const { ticket, goal } = await prepareOpening(fixture, ref);
  const nonce = (await readFile(calls, 'utf8')).trim();
  await writeFile(join(source, 'fail-' + nonce), '');
  const send = () => plan(ref, goal, { openingTicket: ticket, literalSlash: true });
  const { runId } = await frames(await send());
  await t.waitFor(async () => {
    const state = await api('snapshot', { runId });
    assert.deepEqual(state.executions.map(e => e.status), ['failed']);
  }, { timeout: 30_000 });
  assert.equal(await readFile(calls, 'utf8'), nonce + '\nexit:' + nonce + '\n');
  const repeated = await send();
  assert.equal((await repeated.json()).errorInfo.code, 'SESSION_NOT_FOUND');
  assert.deepEqual(starts(), [runId]);
  assert.equal(requests.length, 0, 'a replacement host must not send the display title');
});

// Stop the worker after Started, before it can obtain the launch capability.
// The native custom call exists only in that Pi process, never in the title.
async function failBeforeLaunch(fixture) {
  const { open, select, db, plan, t, api, requests, calls } = fixture;
  const ref = await select(await open());
  const { goal, ticket } = await prepareOpening(fixture, ref);
  db.exec(`CREATE TRIGGER reject_worker BEFORE INSERT ON events WHEN NEW.kind='prepared'
    BEGIN SELECT RAISE(ABORT, 'worker preparation failed'); END`);
  try {
    const { runId } = await frames(await plan(ref, goal, { openingTicket: ticket, literalSlash: true }));
    let failed;
    await t.waitFor(async () => {
      failed = await api('snapshot', { runId });
      assert.equal(failed.executions[0]?.status, 'failed');
    }, { timeout: 20_000 });
    assert.equal(requests.length, 0);
    const nonce = (await readFile(calls, 'utf8')).trim();
    return { runId, nonce, first: failed.executions[0].id };
  } finally { db.exec('DROP TRIGGER reject_worker'); }
}

const resume = state => ({ action: 'resume_node', ...recoveryTarget(state), node: 'task' });

scenario('A Direct opening survives worker preparation failure and hot service eviction', async fixture => {
  const { api, read, requests, starts, calls, config } = fixture;
  const { runId, nonce, first } = await failBeforeLaunch(fixture);
  for (let i = 0; i < 3; i++) {
    await read('save_graph', { config, graph: { nodes: [{ id: 'other', task: 'wait' }], edges: [] } });
  }
  const conflict = await fixture.post('control', {
    action: 'intervene', runId, node: 'task', requestId: randomUUID(), instruction: 'must not replace the native call',
  });
  assert.equal(conflict.ok, false);
  assert.match((await conflict.json()).error, /prepared Pi input/);
  await read('control', resume(await api('snapshot', { runId })));
  const next = await completed(api, runId, 2);
  assert.notEqual(next.id, first);
  assert.equal(next.sessionId, runId);
  assert.deepEqual(starts(), [runId]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].probe.nonce, nonce);
  assert.ok(JSON.stringify(requests[0].messages).includes(hidden));
  assert.equal(await readFile(calls, 'utf8'), nonce + '\n');
});

scenario('Losing the reserved process before promotion cannot become a cold Direct launch', async fixture => {
  const { read, post, api, requests, source, starts, t } = fixture;
  const { runId, nonce } = await failBeforeLaunch(fixture);
  const display = async () => (await read('session_ui', { operation: 'run', runId, sessionId: runId })).display;
  assert.ok((await display()).some(row => row.text === nonce));
  await writeFile(join(source, 'exit-' + nonce), '');
  await t.waitFor(async () => assert.equal((await display()).length, 0), { timeout: 10_000 });
  await read('control', resume(await api('snapshot', { runId })));
  let failed;
  await t.waitFor(async () => {
    failed = await api('snapshot', { runId });
    assert.deepEqual(failed.executions.map(e => e.status), ['failed', 'failed']);
  }, { timeout: 20_000 });
  const retry = await post('control', resume(failed));
  assert.equal(retry.status, 409);
  assert.match((await retry.json()).error, /original Pi host/);
  assert.deepEqual(starts(), [runId]);
  assert.equal(requests.length, 0);
});

scenario('Deleting a Direct Run retires its unconsumed launch and display', async fixture => {
  const { read, requests, t } = fixture;
  const { runId, nonce } = await failBeforeLaunch(fixture);
  const display = async () => (await read('session_ui', { operation: 'run', runId, sessionId: runId })).display;
  assert.ok((await display()).some(row => row.text === nonce));
  await read('delete_run', { runId });
  await t.waitFor(async () => assert.deepEqual(await display(), []), { timeout: 10_000 });
  assert.equal(requests.length, 0);
});

scenario('A settled Direct opening does not block follow-ups after restart',
  async ({ open, select, plan, api, requests }) => {
    const { runId } = await frames(await plan(await select(await open()), 'original question'));
    await completed(api, runId, 1);
    assert.equal(requests.length, 1);
    return runId;
  },
  async ({ read, api, requests, starts }, runId) => {
    await read('control', { action: 'intervene', runId, node: 'task', requestId: randomUUID(), instruction: 'follow-up' });
    const next = await completed(api, runId, 2);
    assert.equal(next.sessionId, runId);
    assert.equal(requests.length, 2);
    const users = requests[1].messages.filter(row => row.role === 'user');
    assert.equal(users.length, 2);
    assert.match(JSON.stringify(users[1]), /follow-up/);
    assert.deepEqual(starts(), [runId]);
  });

scenario('A restarted Direct Run cannot replay a lost native opening as its title', failBeforeLaunch,
  async ({ api, post, requests, starts, calls }, { runId, nonce }) => {
    const failed = await api('snapshot', { runId });
    const response = await post('control', resume(failed));
    const body = await response.json();
    assert.equal(response.status, 409, JSON.stringify(body));
    assert.match(body.error, /original Pi host/);
    assert.equal((await api('snapshot', { runId })).executions.length, 1);
    assert.deepEqual(starts(), [runId]);
    assert.equal(requests.length, 0);
    assert.equal(await readFile(calls, 'utf8'), nonce + '\n');
  });

scenario('A startup question is answerable before host selection completes', async ({ open, select, display, source, read, t, starts }) => {
  const ref = await open();
  await writeFile(join(source, 'ask-startup'), '');
  const [selected] = await Promise.all([select(ref), (async () => {
    let prompt;
    await t.waitFor(async () => {
      prompt = (await display(ref)).serial.find(row => row.request?.title === 'First turn?');
      assert.ok(prompt);
    }, { timeout: 20_000 });
    await read('session_ui', { operation: 'respond', key: prompt.key, response: { confirmed: true } });
  })()]);
  assert.equal(selected.workbenchSessionId, ref.workbenchSessionId);
  assert.deepEqual(starts(), []);
  await read('workbench_session', { operation: 'release', ...selected, repository: source });
});

for (const loss of ['logout', 'generation change', 'process exit']) {
  scenario('A stateful Home without slash commands rejects silent replacement after ' + loss,
    async ({ t, open, select, display, source, plan, requests, starts, agent, read, post }) => {
      const base = await open();
      const withPlanner = loss === 'process exit' ? await select(base, 'graph') : base;
      const ref = await select(withPlanner);
      const view = await display(ref);
      const nonce = view.serial.find(row => row.key === 'admission').text;
      if (loss === 'process exit') {
        // The extension exits its own test process, never a PID supplied by the environment.
        await writeFile(join(source, 'exit-' + nonce), '');
        await t.waitFor(async () => {
          assert.equal((await display(ref)).serial.length, 0);
        }, { timeout: 10_000 });
      } else if (loss === 'logout') {
        // Logging out a second local provider invalidates startup resources
        // without making model preflight reject the selected provider.
        const value = await read('provider_auth', { version: 1, operation: 'logout', provider: 'spare' });
        assert.equal(value.loggedOut, true);
      } else {
        const listener = { operation: 'pending_opening', ...ref, repository: source, mode: 'serial' };
        await writeFile(join(source, 'trigger-' + nonce), '');
        await t.waitFor(async () => {
          assert.equal((await read('extension_command', listener))?.goal, 'autonomous opening');
        }, { timeout: 10_000 });
        await writeFile(join(agent, 'extensions.json'), JSON.stringify({ overrides: { 'pi-n:fast': true } }));
        const check = await post('extension_command', listener);
        const observed = await check.json();
        if (check.ok) assert.equal(observed.result, null, 'must not publish a stale opening');
        else assert.equal(observed.errorInfo.code, 'SESSION_CONTINUITY_LOST');
      }
      const reply = await plan(ref, 'do not replay under another host');
      assert.equal(reply.status, 409);
      assert.equal((await reply.json()).errorInfo.code, 'SESSION_CONTINUITY_LOST');
      if (loss === 'process exit') {
        const prior = view.graph.find(row => row.key === 'admission').text;
        const planner = await select(ref, 'graph');
        assert.equal((await display(planner)).graph.find(row => row.key === 'admission').text, prior);
      }
      assert.deepEqual(starts(), []);
      assert.equal(requests.length, 0);
    });
}

scenario('A replacement backend rejects the old binding even with a fresh write token',
  async ({ open, select, post }) => {
    const ref = await select(await open());
    const response = await post('operation_epoch', {});
    await response.body.cancel();
    return { ref, epoch: response.headers.get('X-Pi-N-Instance') };
  },
  async ({ plan, open, starts, requests }, { ref, epoch }) => {
    const reply = await plan(ref, 'stale UI');
    const next = reply.headers.get('X-Pi-N-Instance');
    assert.ok(epoch && next && next !== epoch);
    assert.equal((await reply.json()).errorInfo.code, 'SESSION_NOT_FOUND');
    assert.notEqual((await open()).workbenchSessionId, ref.workbenchSessionId);
    assert.deepEqual(starts(), []);
    assert.equal(requests.length, 0);
  });

scenario('A lost Planner stream retains its admission; later completion cannot reselect over a different Run',
  async ({ t, api, post, config, requests, starts, origin, db, entered, release }) => {
    // A non-Home creation uses the same transaction without reserving a host.
    const epoch = await post('operation_epoch', {});
    await epoch.body.cancel();
    const operationId = epoch.headers.get('X-Pi-N-Instance') + ':' + Date.now() + ':' + randomUUID();
    const transport = new AbortController();
    const send = signal => fetch(origin + '/api/plan_goal_stream', {
      method: 'POST', signal,
      headers: { 'Content-Type': media, 'X-Pi-N-Request-Id': randomUUID(), 'X-Pi-N-Operation': operationId },
      body: JSON.stringify({ mode: 'graph', goal: 'hold-planner', config }),
    });
    const stream = send(AbortSignal.any([transport.signal, t.signal])).then(response => response.text()).catch(error => error);
    // The provider is the barrier. Do not infer admission from the SSE socket
    // being open and do not wait for an HTTP buffer to fill before detaching.
    await Promise.race([entered, stream.then(value => assert.fail('Planner ended before provider: ' + value))]);
    const status = () => api('operation_status', { operationId });
    const pending = await status();
    assert.equal(pending.state, 'pending');
    const { pendingRunId: run, pendingPlanningId: planning } = pending;
    assert.ok(run && planning);
    assert.deepEqual(starts(), [run]);
    const journal = db.prepare('SELECT payload FROM operation_receipts WHERE token=?').get(operationId);
    assert.deepEqual(JSON.parse(journal.payload), { kind: 'Admitted', run, planning });
    transport.abort();
    assert.equal((await stream).name, 'AbortError');
    const duplicate = await send(AbortSignal.timeout(5_000));
    assert.equal(duplicate.status, 409);
    assert.equal((await duplicate.json()).errorInfo.code, 'OPERATION_IN_PROGRESS');
    // Exceed the two-entry hot cache while the original Planner is held.
    let other;
    for (let i = 0; i < 3; i++) {
      other = await api('save_graph', { config, graph: { nodes: [{ id: 'other', task: 'wait' }], edges: [] } }, true);
    }
    assert.deepEqual(await status(), pending);
    const selected = () => db.prepare('SELECT run_id FROM workspace_selection WHERE id=1').get().run_id;
    assert.notEqual(other.runId, run);
    assert.equal(selected(), other.runId);
    release();
    let result;
    await t.waitFor(async () => {
      result = await status();
      assert.equal(result.state, 'completed');
    }, { timeout: 20_000 });
    assert.equal(result.response.status, 200, JSON.stringify(result.response.body.errorInfo));
    const snapshot = result.response.body.result.snapshot;
    assert.equal(snapshot.runId, run);
    assert.equal(snapshot.planningId, planning);
    assert.equal(selected(), other.runId);
    assert.deepEqual(starts(), [run]);
    assert.equal(requests.length, 1);
  });
