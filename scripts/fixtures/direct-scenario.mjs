// Exercise the real workbench HTTP -> Pi -> Run path. The only replacement
// is a loopback model. No test hooks, scheduler sleeps or real credentials.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BROWSER_API_MEDIA_TYPE as media } from '../../src/services/apiContract.generated.ts';
import { apiPost } from './api-post.ts';
import { gitFixture } from './git-fixture.mjs';
import { backend } from './release-perf.mjs';
import { requireRunStore } from './run-store.mjs';
import { removeSandboxMasks } from './sandbox-masks.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const target = resolve(process.env.CARGO_TARGET_DIR || process.env.CARGO_BUILD_TARGET_DIR || 'backend/target',
  process.env.CARGO_BUILD_TARGET || '');
const exe = join(target, 'debug', process.platform === 'win32' ? 'pi-n.exe' : 'pi-n');
export const model = 'admission/first';
export const hidden = 'private Pi payload not present in the display title';
export const image = { type: 'image', mimeType: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' };

// Use a positive field list so a new Compile preference cannot silently
// become part of a Direct request, opened event, checkpoint or response.
export function assertDirectConfig(config) {
  assert.ok(config && typeof config === 'object');
  assert.equal(typeof config.repository, 'string');
  assert.ok(config.repository.length);
  assert.equal(config.model, model);
  assert.equal(config.thinkingLevel, 'off');
  assert.deepEqual(Object.keys(config).filter(key =>
    !['repository', 'model', 'thinkingLevel', 'roleModels'].includes(key)), []);
  if (Object.hasOwn(config, 'roleModels')) {
    assert.deepEqual(Object.keys(config.roleModels), ['nodeAgent']);
    assert.ok(config.roleModels.nodeAgent);
    assert.deepEqual(Object.keys(config.roleModels.nodeAgent)
      .filter(key => !['model', 'thinkingLevel'].includes(key)), []);
  }
}

// Read SQLite directly. A filtered public snapshot alone would not detect
// persisting the full global settings in DirectOpened or in a checkpoint.
export function assertDirectStorage(db, runId, expected) {
  const rows = db.prepare("SELECT payload FROM events WHERE run_id=? AND kind='direct_opened'").all(runId);
  assert.equal(rows.length, 1);
  const opened = JSON.parse(rows[0].payload);
  assertDirectConfig(opened.config);
  assert.deepEqual(opened.config, expected);
  const checkpoint = db.prepare('SELECT payload FROM checkpoints WHERE run_id=?').get(runId);
  assert.ok(checkpoint, 'the worker terminal should have written a checkpoint');
  const stored = JSON.parse(checkpoint.payload);
  assert.equal(stored.entry.kind, 'direct');
  assert.deepEqual(stored.config, expected);
  assert.ok(!Object.hasOwn(stored, 'approved') && !Object.hasOwn(stored, 'approvalSequence'));
  return opened;
}

export function scenario(name, run, afterRestart, { timeout = 120_000, trace = false, createGraph = false, createGraphAt = 1, rejectCustomOnce = false, holdFirst = false } = {}) {
  test(name, { timeout }, async t => {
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
    const stages = new Map(), received = [], launches = [], spares = [], imports = [];
    if (trace) env.PI_N_RUNTIME_TRACE = '1';
    const onDiagnostic = trace ? line => {
      const gate = /^\[Pi\^n\] \[SdkImport\] role=(.+?) claimed=(\w+) wait_ms=(\d+)$/.exec(line);
      if (gate) imports.push({ role: gate[1], claimed: gate[2] === 'true', wait: Number(gate[3]) });
      const failed = /^\[Pi\^n\] (NodeAgent|Planner) prewarm unavailable:/.exec(line);
      if (failed) imports.push({ role: failed[1], failed: true, timedOut: line.includes('timed out') });
      const spare = /^\[Pi\^n\] (NodeAgent|Planner) prewarm ready in /.exec(line);
      if (spare) spares.push(spare[1]);
      const launch = /^\[Pi\^n\] \[Launch\] role=\w+ stage=(\w+) /.exec(line);
      if (launch) launches.push(launch[1]);
      const match = /^\[Pi\^n\] \[Workbench\] run=([\da-f-]+) stage=([a-z_]+) us=(\d+)$/.exec(line);
      if (!match) return;
      const [, run, stage, us] = match;
      if (!stages.has(run)) stages.set(run, {});
      const sample = stages.get(run);
      // The first state read waits on cold Pi startup; keep warm reselection separate.
      const label = Object.hasOwn(sample, stage) ? 'ready_' + stage : stage;
      sample[label] = Number(us) / 1000;
    } : undefined;
    const requests = [], release = Promise.withResolvers(), entered = Promise.withResolvers();
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      received.push(performance.now());
      requests.push(body);
      const rejectCustom = rejectCustomOnce && JSON.stringify(body.messages.at(-1)).includes(hidden);
      if (rejectCustom) rejectCustomOnce = false;
      if (rejectCustom || JSON.stringify(body.messages.at(-1)).includes('refuse-direct-follow-up')) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'explicit validation failure' } }));
        return;
      }
      if ((holdFirst && requests.length === 1) || JSON.stringify(body.messages).includes('hold-provider')) {
        entered.resolve(res);
        await release.promise;
      }
      const frame = (delta, finish_reason) => 'data: ' + JSON.stringify({
        id: 'first', object: 'chat.completion.chunk', created: 1, model: body.model,
        choices: [{ index: 0, delta, finish_reason }],
      }) + '\n\n';
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (createGraph && requests.length === createGraphAt) {
        const ids = Array.isArray(createGraph) ? createGraph : ['worker'];
        const edit = { nodes: ids.map(id => ({ id, task: 'Return Completed' })) };
        const delta = { role: 'assistant', tool_calls: [{ index: 0, id: 'create', type: 'function',
          function: { name: 'edit_graph', arguments: JSON.stringify(edit) } }] };
        res.end(frame(delta, null) + frame({}, 'tool_calls') + 'data: [DONE]\n\n');
      } else {
        res.end(frame({ role: 'assistant', content: 'Done' }, null) + frame({}, 'stop') + 'data: [DONE]\n\n');
      }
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
            if (existsSync('test-stall')) {
              const stall = setInterval(() => {
                if (!existsSync('stall-' + nonce)) return;
                clearInterval(stall);
                writeFileSync('stalled', nonce);
                const start = Date.now();
                const word = new Int32Array(new SharedArrayBuffer(4));
                while (!existsSync('resume') && Date.now() - start < 7000) Atomics.wait(word, 0, 0, 10);
              }, 20);
              stall.unref();
            }
            if (existsSync('record-pids')) ctx.ui.setStatus('pid', String(process.pid));
            const watch = setInterval(() => {
              if (existsSync('exit-' + nonce)) process.exit(0);
              if (existsSync('serve-' + nonce)) {
                clearInterval(watch);
                let requests = 0;
                const service = createServer((req, res) => {
                  if (existsSync('test-writer-' + nonce)) {
                    pi.appendEntry('server-probe', { count: requests + 1 });
                    writeFileSync('writer-' + nonce, ctx.sessionManager.getSessionFile());
                  }
                  const closing = existsSync('request-close-' + nonce);
                  if (closing) res.setHeader('Connection', 'close');
                  res.end(nonce + ':' + ++requests);
                  if (closing) service.close(() => writeFileSync('closed-' + nonce, String(process.pid)));
                });
                service.listen(0, '127.0.0.1', () => {
                  if (existsSync('unref-' + nonce)) service.unref();
                  writeFileSync('port-' + nonce, String(service.address().port));
                });
              }
              if (existsSync('trigger-' + nonce)) {
                clearInterval(watch);
                pi.sendUserMessage(existsSync('with-image')
                  ? [{ type: 'text', text: 'image turn' }, ${JSON.stringify(image)}]
                  : 'autonomous opening');
              }
            }, 50);
            if (existsSync('hold-planner-exit')) {
              // A referenced timer keeps this host alive without an existing
              // listener. In the old EOF-based handoff, stall shutdown until
              // the test releases it, rather than relying on a slow machine.
              process.stdin.prependOnceListener('end', () => {
                const word = new Int32Array(new SharedArrayBuffer(4));
                const deadline = Date.now() + 30000;
                while (existsSync('hold-planner-exit') && Date.now() < deadline) Atomics.wait(word, 0, 0, 10);
              });
            } else watch.unref();
            if (existsSync('ask-startup') && !await ctx.ui.confirm('First turn?', 'Continue')) {
              throw new Error('startup declined');
            }
          });
          pi.on('input', async ({ text }, ctx) => {
            if (text === 'autonomous opening' && existsSync('delay-hook')) {
              writeFileSync('inside-hook', nonce);
              while (!existsSync('release-hook')) await new Promise(resolve => setTimeout(resolve, 20));
            }
            if (text === 'autonomous opening' && existsSync('pause-hook')) {
              const accepted = await ctx.ui.confirm('Finish input hook?', 'Continue');
              return accepted ? { action: 'transform', text: 'approved by hook' } : { action: 'handled' };
            }
          });
          pi.registerCommand('first-turn', { handler: () => {
            appendFileSync(${JSON.stringify(calls)}, nonce + '\\n');
            pi.sendMessage({ customType: 'native', display: false, content: ${JSON.stringify(hidden)} }, { triggerTurn: true });
          } });
          function startChild() {
            const child = spawn(process.execPath, ['server.cjs'], {
              stdio: 'ignore', detached: process.platform === 'win32',
            });
            child.unref();
          }
          pi.on('before_provider_request', (event, ctx) => {
            if (existsSync('spawn-' + nonce)) startChild();
            if (existsSync('spawn-on-eviction-' + nonce)) {
              // No child exists during the eviction probe. Hold the leader
              // between stdin EOF and exit until deletion has committed.
              process.stdin.prependOnceListener('end', () => {
                startChild();
                const word = new Int32Array(new SharedArrayBuffer(4));
                const deadline = Date.now() + 5000;
                while (!existsSync('finish-eviction') && Date.now() < deadline) Atomics.wait(word, 0, 0, 10);
                if (existsSync('finish-eviction')) writeFileSync('eviction-resumed', nonce);
              });
            }
            if (existsSync('fail-' + nonce)) {
              appendFileSync(${JSON.stringify(calls)}, 'exit:' + nonce + '\\n');
              process.exit(1);
            }
            return { ...event.payload, probe: { nonce, session: ctx.sessionManager.getSessionId() } };
          });
        }`);
      const directConfig = { repository: source, model, thinkingLevel: 'off' };
      const config = { ...directConfig, autoApprove: false, postTaskReview: false };
      const launch = check => backend({ exe, media, env, source, onDiagnostic }, async ({ api, origin, pid, start }) => {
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
          const starts = () => db.prepare("SELECT run_id FROM events WHERE kind IN ('planning_started','direct_opened') ORDER BY sequence")
            .all().map(row => row.run_id);
          const plan = (ref, goal, { mode = 'serial', ...fields } = {}) => mode === 'graph'
            ? post('plan_goal_stream', { ...ref, goal, mode, config, ...fields })
            : post('start_direct', { ...ref, goal, config: directConfig, ...fields });
          return await check({ t, api, read, post, open, select, display, plan, db, starts, source, agent, requests, calls,
            config, directConfig, origin, pid, start, stages, received, launches, spares, imports, entered: entered.promise, release: release.resolve });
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
