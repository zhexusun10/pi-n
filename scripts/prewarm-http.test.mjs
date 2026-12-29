// Real production launcher/RPC with a loopback model only. No paid providers.
import assert from 'node:assert/strict';
import { apiPost } from './fixtures/api-post.ts';
import { fixtureDirectConfig } from './fixtures/run-snapshot.ts';
import { test } from 'node:test';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { root } from './pi-baseline.mjs';
import { cargoTestEnv } from './cargo.mjs';
import { gitFixture } from './fixtures/git-fixture.mjs';
import { graphDraft } from '../engine/contracts/run-decision.ts';

const delay = ms => new Promise(completed => setTimeout(completed, ms));

const firstTextOnly = process.env.PI_N_FIRST_TEXT_ONLY === '1';
test(firstTextOnly ? 'First visible text with a local provider'
  : 'NodeAgent refills during execution and model changes retain the unbound ready worker', { timeout: 180000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pi-n-prewarm-http-'));
  let backend, vite, origin;
  let diagnostics = '';
  let executionSummary;
  let nextModelReceivedAt;
  let plannerReceivedAt;
  let nodeReceivedAt;
  let releaseTurn;
  const turnRelease = new Promise(completed => { releaseTurn = completed; });
  let enteredTurn;
  const turnEntered = new Promise(completed => { enteredTurn = completed; });
  const followUp = Promise.withResolvers();
  let visibleReply;
  const heldPrompt = 'Hold this Direct follow-up for the startup Stop test';
  const errors = [];
  const requests = [];
  const homeRequests = [];
  const metered = [];
  const graphRequests = [];
  const scaled = process.env.PI_N_PROBE_SCALE === '1';
  const probeTimes = [];
  let startup;
  const modelServer = createServer(async (request, response) => {
    try {
      let body = '';
      for await (const chunk of request) body += chunk;
      const value = JSON.parse(body);
      requests.push(value.model);
      if (value.model === 'metered') metered.push(value);
      if (origin && JSON.stringify(value.messages.at(-1)).includes(heldPrompt)) await followUp.promise;
      if (value.model === 'probe') probeTimes.push(Date.now());
      if (!value.homeProbe && (value.model === 'planner' || (plannerReceivedAt && value.model === 'node-next'))) graphRequests.push(value);
      if (value.model === 'node-next') {
        if (plannerReceivedAt) nodeReceivedAt ??= Date.now();
        else nextModelReceivedAt ??= Date.now();
      }
      if (value.model === 'planner') plannerReceivedAt ??= Date.now();
      if (value.homeProbe) homeRequests.push(value);
      if (value.model === 'node') {
        enteredTurn();
        await turnRelease;
      }
      const chunk = (delta, finish_reason) => ({ id: 'prewarm-test', object: 'chat.completion.chunk', created: 1,
        model: value.model, choices: [{ index: 0, delta, finish_reason }],
        ...(value.model === 'metered' && finish_reason ? { usage: { prompt_tokens: 50000,
          completion_tokens: 1, total_tokens: 50001, prompt_tokens_details: { cached_tokens: metered.length === 1 ? 0 : 49000 } } } : {}) });
      const createGraph = value.model === 'planner' && !value.messages.some(message => message.role === 'tool');
      // The streamed home command also exercises a new plan with no workspace annotations.
      const nodes = [{ id: 'A', task: 'Return completed' }];
      if (scaled && !value.homeProbe) nodes.push({ id: 'B', task: 'Respond with completed' });
      const delta = createGraph ? { role: 'assistant', tool_calls: [{ index: 0, id: 'create-node', type: 'function',
        function: { name: 'edit_graph', arguments: JSON.stringify({ nodes }) } }] }
        : { role: 'assistant', content: 'Completed' };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const first = `data: ${JSON.stringify(chunk(delta, null))}\n\n`;
      const end = `data: ${JSON.stringify(chunk({}, createGraph ? 'tool_calls' : 'stop'))}\n\ndata: [DONE]\n\n`;
      if (visibleReply && !createGraph && JSON.stringify(value.messages).includes('Browser synthetic probe')) {
        // No message_end or Run settlement can rescue a stalled first delta.
        visibleReply.held = true;
        response.write(first);
        await visibleReply.promise;
        response.end(end);
      } else response.end(first + end);
    } catch (error) {
      errors.push(error);
      response.writeHead(500);
      response.end(String(error));
    }
  });
  try {
    const source = join(directory, 'source');
    const data = join(directory, 'data');
    const agent = join(directory, 'agent');
    await mkdir(source);
    await mkdir(agent);
    await writeFile(join(source, 'base.txt'), 'keep');
    if (scaled) await writeFile(join(agent, 'model-visibility.json'), JSON.stringify({ hiddenModels: [],
      promptCacheKeys: ['node-next', 'planner'].map(id => ({ provider: 'prewarm-test', id, mode: 'enabled' })) }));
    await new Promise(completed => modelServer.listen(0, '127.0.0.1', completed));
    const modelPort = modelServer.address().port;
    const model = id => ({ id, reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
    // Exercise the real backend's host-home binding as well as prewarming:
    // HOME is replaced inside a task, so only the bound upstream path can load
    // the newer model definitions after process preparation.
    await mkdir(join(directory, '.pi', 'agent'), { recursive: true });
    await writeFile(join(agent, 'models.json'), JSON.stringify({ providers: { 'prewarm-test': {
      baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-completions', apiKey: 'loopback-only',
      models: [model('old')],
    } } }));
    await writeFile(join(directory, '.pi', 'agent', 'models.json'), JSON.stringify({ providers: { 'prewarm-test': {
      baseUrl: `http://127.0.0.1:${modelPort}/v1`, api: 'openai-completions', apiKey: 'loopback-only',
      models: [model('node'), model('node-next'), model('planner'), model('probe'), { ...model('metered'),
        promptCache: { short: 13 }, cost: { input: 30, output: 5, cacheRead: 0.1, cacheWrite: 0 } }],
    } } }));
    const listener = createServer();
    await new Promise(completed => listener.listen(0, '127.0.0.1', completed));
    const port = listener.address().port;
    await new Promise(completed => listener.close(completed));
    if (['1', 'production'].includes(process.env.PI_N_PROBE_UI)) {
      const { createServer: createViteServer, build, preview } = await import('vite');
      const options = {
        host: '127.0.0.1', port: 0, strictPort: false, open: false,
        proxy: { '/api': { target: `http://127.0.0.1:${port}`, changeOrigin: true } },
      };
      if (process.env.PI_N_PROBE_UI === 'production') {
        const outDir = join(directory, 'web');
        await build({ logLevel: 'error', build: { outDir, reportCompressedSize: false } });
        vite = await preview({ logLevel: 'error', build: { outDir }, preview: options });
      } else {
        vite = await createViteServer({ cacheDir: join(directory, 'vite-cache'), server: {
          ...options, hmr: false, watch: null,
        } });
        await vite.listen();
      }
      origin = `http://127.0.0.1:${vite.httpServer.address().port}`;
    }
    const target = process.env.CARGO_TARGET_DIR ? resolve(process.env.CARGO_TARGET_DIR) : join(root, 'backend/target');
    // A developer may be running this test inside an installed Pi^n. Never
    // mix that older runtime/parent session with the just-built backend.
    const env = { ...cargoTestEnv(), HOME: directory, USERPROFILE: directory,
      PI_N_INSTALLATION_ROOT: root, PI_N_TRUSTED_NODE: process.execPath, PI_CACHE_RETENTION: 'short', PI_N_RUNTIME_TRACE: '1',
      PI_N_DATA_DIR: data, PI_N_PORT: String(port), PI_CODING_AGENT_DIR: agent, PI_N_ALLOWED_ORIGINS: origin,
      PI_N_GLOBAL_PI_AGENT_DIR: join(directory, 'global-agent'), PI_N_ISOLATED_PI_MODELS: '0',
      PI_N_NATIVE_RUNTIME_PARENT: join(directory, 'runtime'), PI_N_WORKSPACE_PARENT: join(directory, 'workspaces'),
      NODE_AGENT_MODEL: undefined, PLANNER_MODEL: 'prewarm-test/planner', MERGER_MODEL: 'prewarm-test/node',
      NODE_AGENT_THINKING: 'off', PLANNER_THINKING: 'off', MERGER_THINKING: 'off' };
    startup = Date.now();
    backend = spawn(join(target, `debug/pi-n${process.platform === 'win32' ? '.exe' : ''}`), [], {
      cwd: source, env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    backend.stdout.on('data', bytes => { diagnostics += bytes; });
    backend.stderr.on('data', bytes => { diagnostics += bytes; });
    let spawnError;
    backend.on('error', error => { spawnError = error; });
    const post = (command, body) => apiPost(port, command, body, AbortSignal.timeout(60000));
    const api = async (command, body = {}) => {
      const response = await post(command, body);
      const payload = await response.json();
      if (!response.ok || payload.error) throw new Error(payload.error || String(response.status));
      return payload.result;
    };
    const until = async (check, label) => {
      const start = Date.now();
      while (Date.now() - start < 60000) {
        if (spawnError) throw spawnError;
        assert.equal(backend.exitCode, null, diagnostics);
        assert.equal(backend.signalCode, null, diagnostics);
        assert.deepEqual(errors, []);
        try {
          if (await check()) return;
        } catch (error) {
          // A stalled loopback fetch must still report the recorded model calls
          // and backend output, not only the abort reason.
          if (error instanceof Error && ['AbortError', 'TimeoutError', 'DOMException'].includes(error.name)) {
            throw new Error(`${label}: ${error.name}: ${error.message}\nmodel calls: ${JSON.stringify(requests)}\n${executionSummary ?? '(no snapshot yet)'}\n${diagnostics}`);
          }
          throw error;
        }
        await delay(50);
      }
      throw new Error(`${label}\nmodel calls: ${JSON.stringify(requests)}\n${executionSummary ?? '(no snapshot yet)'}\n${diagnostics}`);
    };
    await until(async () => { try { await api('snapshot'); return true; } catch { return false; } }, 'Backend not ready');
    // Direct must be ready even without a project. Neither spare invokes a model.
    const readyCount = () => (diagnostics.match(/NodeAgent prewarm ready in /g) || []).length;
    await until(() => readyCount() >= 1, 'Direct was not prewarmed before project selection');
    t.diagnostic(`Backend spawn → Direct ready: ${Date.now() - startup}ms`);
    await until(() => diagnostics.includes('Provider/Auth prewarm ready in '), 'Provider/Auth host not prepared');
    assert.deepEqual(requests, []);
    const config = { repository: source, model: 'prewarm-test/node', thinkingLevel: 'off', maxParallel: 1, maxFeedback: 0,
      autoApprove: false, postTaskReview: false };
    await api('save_config', { config });
    await until(() => diagnostics.includes('Planner prewarm ready in '), 'Planner not prepared');
    const nextConfig = { ...config, model: 'prewarm-test/node-next' };
    // Measure a fresh browser against the initial spares without first running
    // Graph execution, refill, cache warming and extension acceptance scenarios.
    if (firstTextOnly) {
      assert.ok(origin, 'Set PI_N_PROBE_UI=1 or PI_N_PROBE_UI=production');
      await browserProbe(t);
      return;
    }
    assert.equal(readyCount(), 1, 'selecting a project should retain the original Direct spare');
    assert.deepEqual(requests, [], 'preloading must not make model calls');
    const catalog = await api('provider_auth', { version: 1, operation: 'catalog', refresh: false });
    assert.ok(catalog.providers.some(provider => provider.id === 'prewarm-test' && provider.configured));
    assert.equal((diagnostics.match(/Provider\/Auth prewarm ready in /g) || []).length, 1, 'the claimed credential host must not be replenished/duplicated');
    assert.deepEqual(requests, []);
    const state = await api('start_direct', { goal: 'Return Completed without tools', config: fixtureDirectConfig(config) });
    await turnEntered;
    await until(() => readyCount() >= 2, 'Replacement was not prepared during the held Serial turn');
    assert.deepEqual(requests, ['node'], 'the replacement must remain idle');
    await api('save_config', { config: nextConfig });
    assert.equal(readyCount(), 2, 'model changes must retain the unbound replacement; no model is loaded yet');
    assert.deepEqual(requests, ['node'], 'configuration warming must also remain idle');
    releaseTurn();
    const waitSerial = async (runId, submittedAt) => {
      await until(async () => {
        const snapshot = await api('snapshot', { runId });
        executionSummary = `executions: ${snapshot.executions.map(value => `${value.node}:${value.status}${value.error ? ` error=${value.error}` : ''}`).join(', ') || '(none)'}`;
        const execution = snapshot.executions.find(value => value.node === 'task' && value.status === 'completed');
        if (!execution) return false;
        const output = await api('get_execution_output', { runId, executionId: execution.id, full: true });
        const events = output.content.split(/\r?\n/).filter(line => line.startsWith('{')).map(JSON.parse);
        const started = events.find(event => event.type === 'pi_n_process_started');
        assert.equal(started.prewarmed, true, 'Serial first turn must claim its independent prepared process');
        assert.equal(started.prewarmStage, 'process');
        assert.equal(started.sessionId, execution.sessionId);
        assert.equal(typeof started.taskBindingMs, 'number');
        // Only the second request gets an immediate reply. Use the backend's
        // receipt timestamp, not the next snapshot poll, and avoid CI timing gates.
        if (submittedAt !== undefined) {
          const first = events.find(event => event.assistantMessageEvent?.type === 'text_delta' && event.assistantMessageEvent.delta?.trim());
          assert.equal(typeof first?.piNReceivedAt, 'number');
          assert.equal(first.piNTiming.mode, 'direct');
          assert.equal(first.piNTiming.run, runId);
          assert.ok(first.piNTiming.requestMs <= first.piNTiming.streamMs && first.piNTiming.streamMs <= first.piNTiming.textMs);
          assert.equal(events.find(e => e.type === 'message_end' && e.message.role === 'assistant').piNTiming.turn, first.piNTiming.turn);
          assert.equal(typeof nextModelReceivedAt, 'number');
          t.diagnostic(`Direct POST → loopback: ${nextModelReceivedAt - submittedAt}ms (bind: ${started.taskBindingMs}ms); POST → backend first text: ${first.piNReceivedAt - submittedAt}ms`);
        }
        return true;
      }, 'Serial turn did not complete');
    };
    await waitSerial(state.runId);
    const submittedAt = Date.now();
    const nextState = await api('start_direct', { goal: 'Return Completed without tools', config: fixtureDirectConfig(nextConfig) });
    await waitSerial(nextState.runId, submittedAt);
    assert.ok(requests.includes('node-next'), 'the retained host must use the newly bound model, not the older model');
    // Windows has no Graph sandbox prerequisite. The direct source-role
    // contract tests Planner on every host without depending on bubblewrap.
    if (process.platform === 'win32') {
      const planningAt = Date.now();
      const graphState = await api('plan_goal', { goal: 'Create one node A without approving execution',
        config: nextConfig, mode: 'graph' });
      const log = await readFile(join(data, 'planning', graphState.planningId, 'planner.jsonl'), 'utf8');
      const started = log.split(/\r?\n/).filter(line => line.startsWith('{')).map(line => JSON.parse(line))
        .find(event => event.type === 'pi_n_process_started');
      assert.equal(started.prewarmed, true);
      assert.equal(started.prewarmStage, 'process');
      assert.equal(graphState.graph.nodes[0].id, 'A');
      for (const node of graphState.graph.nodes) assert.equal(node.isolatedWorkspace, false);
      assert.equal(graphState.approved, false);
      assert.equal(typeof plannerReceivedAt, 'number');
      const [plan, toolResult] = graphRequests;
      assert.doesNotMatch(JSON.stringify([plan.messages, plan.tools]), /isolatedWorkspace|isolated workspace|awaiting_integration/);
      for (const name of ['write', 'edit']) assert.ok(plan.tools.some(t => t.function.name === name));
      assert.deepEqual(toolResult.messages.slice(0, plan.messages.length), plan.messages);
      assert.deepEqual(toolResult.tools, plan.tools);
      await until(() => diagnostics.includes('Graph node prewarm ready in '), 'No Graph node spare during planning');
      assert.equal(nodeReceivedAt, undefined, 'preparation cannot run an unapproved node');
      const approvedAt = Date.now();
      await api('control', { action: 'approve', ...graphDraft(graphState) });
      await until(async () => {
        const { executions } = await api('snapshot', { runId: graphState.runId });
        const execution = executions.find(item => item.node === 'A' && item.status === 'completed');
        if (!execution) return false;
        assert.equal(resolve(execution.worktree).toLowerCase(), resolve(source).toLowerCase());
        assert.equal(execution.after, '');
        const output = await api('get_execution_output', { runId: graphState.runId, executionId: execution.id, full: true });
        const node = output.content.split(/\r?\n/).filter(line => line.startsWith('{')).map(JSON.parse)
          .find(event => event.type === 'pi_n_process_started');
        assert.equal(node.prewarmStage, 'process');
        assert.equal(node.sessionId, execution.sessionId);
        assert.equal(typeof nodeReceivedAt, 'number');
        t.diagnostic(`Compile POST → Planner: ${plannerReceivedAt - planningAt}ms (bind: ${started.taskBindingMs}ms); approval → node: ${nodeReceivedAt - approvedAt}ms (bind: ${node.taskBindingMs}ms)`);
        return true;
      }, 'Prepared Graph node did not finish');
      if (scaled) {
        await until(async () => (await api('snapshot', { runId: graphState.runId })).executions
          .some(item => item.node === 'B' && item.status === 'completed'), 'Second Graph node did not finish');
        const [a, b] = graphRequests.filter(request => request.model === 'node-next');
        assert.ok(a.prompt_cache_key && b.prompt_cache_key && plan.prompt_cache_key);
        assert.equal(new Set([a.prompt_cache_key, b.prompt_cache_key, plan.prompt_cache_key]).size, 3);
        assert.equal(toolResult.prompt_cache_key, plan.prompt_cache_key);
        assert.deepEqual(a.tools, b.tools);
        const left = JSON.stringify(a.messages), right = JSON.stringify(b.messages);
        let common = 0;
        while (common < left.length && left[common] === right[common]) common++;
        t.diagnostic(`Compile isolated keys, identical tools, common serialized messages prefix: ${Buffer.byteLength(left.slice(0, common))} bytes`);
      }
    }
    await t.test('Home commands survive admission without replacing the selected Pi', async () => {
      // This extension has no persistent state. A new worker, replayed command
      // or copied transcript cannot reproduce the identity on the wire.
      await mkdir(join(agent, 'extensions'), { recursive: true });
      await writeFile(join(agent, 'extensions/home.ts'), `export default function(pi) {
        let starts = 0, count = 0;
        pi.on('session_start', () => { starts++; });
        const probe = ctx => ({ pid: process.pid, session: ctx.sessionManager.getSessionId(), model: ctx.model.id, starts, count });
        pi.registerCommand('speed-test', { handler: async (_, ctx) => { count++; ctx.ui.notify(JSON.stringify(probe(ctx))); } });
        pi.on('before_provider_request', (event, ctx) => ({ ...event.payload, homeProbe: probe(ctx),
          ...(count % 2 ? { service_tier: 'priority' } : {}) }));
      }`);
      for (const mode of process.platform === 'win32' ? ['serial', 'graph'] : ['serial']) {
        const model = mode === 'serial' ? nextConfig.model : env.PLANNER_MODEL;
        const before = requests.length;
        const start = homeRequests.length;
        let ref = await api('workbench_session', { operation: 'open', repository: source, leaseId: randomUUID() });
        let probe;
        for (let count = 1; count <= 3; count++) {
          const prior = ref;
          ref = await api('workbench_session', { operation: 'select', repository: source, mode,
            ...prior, model, thinkingLevel: 'off', refresh: count === 2 });
          assert.equal(ref.workbenchSessionId, prior.workbenchSessionId);
          assert.notEqual(ref.sessionBinding, prior.sessionBinding);
          const menu = await api('extension_command', { operation: 'catalog', repository: source, mode, ...ref });
          assert.ok(menu.commands.some(command => command.name === 'speed-test'));
          assert.equal(menu.instance, ref.workbenchSessionId);
          const fields = { instance: menu.instance, sessionBinding: ref.sessionBinding, repository: source, commandId: randomUUID() };
          await api('extension_command', { ...fields, operation: 'execute', mode, text: '/speed-test' });
          const events = [];
          await until(async () => {
            const reply = await api('extension_command', { ...fields, operation: 'poll' });
            events.push(...reply.events);
            return reply.status !== 'pending';
          }, 'Home command did not settle');
          await api('extension_command', { ...fields, operation: 'cancel' });
          const observed = JSON.parse(events.find(event => event.method === 'notify').message);
          probe = { ...(probe ?? observed), starts: 1, count, model: model.split('/')[1] };
          assert.deepEqual(observed, probe);
        }
        assert.equal(requests.length, before, 'commands must not start a model turn');
        const direct = mode === 'serial';
        const route = direct ? 'start_direct' : 'plan_goal_stream';
        const body = { ...(!direct && { mode }), goal: 'Return Completed', ...ref, config: direct ? fixtureDirectConfig(nextConfig) : nextConfig };
        const response = await post(route, body);
        assert.equal(response.status, 200);
        const frames = direct ? [] : (await response.text()).split(/\r?\n/).filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
        const runId = direct ? (await response.json()).result.runId : frames[0]?.runId;
        assert.equal(runId, probe.session);
        assert.notEqual(runId, ref.workbenchSessionId);
        if (mode === 'serial') {
          const complete = async n => until(async () => {
            const { executions } = await api('snapshot', { runId });
            assert.notEqual(executions.at(-1)?.status, 'failed', executions.at(-1)?.error);
            return executions.length === n && executions.at(-1).status === 'completed';
          }, `Direct turn ${n} did not complete`);
          await complete(1);
          await api('control', { action: 'intervene', node: 'task', instruction: 'Follow up', runId,
            branchSequence: (await api('snapshot', { runId })).eventCursor, requestId: randomUUID() });
          await complete(2);
        } else {
          const node = frames.at(-1)?.snapshot?.graph?.nodes[0];
          assert.equal(node?.id, 'A');
          assert.equal(node.isolatedWorkspace, false, 'an unannotated new plan defaults to shared source');
        }
        const calls = homeRequests.slice(start);
        assert.equal(calls.length, 2);
        for (const call of calls) {
          assert.deepEqual(call.homeProbe, probe);
          assert.equal(call.service_tier, 'priority');
          assert.equal(call.model, probe.model);
        }
        const replay = await post(route, body);
        assert.equal(replay.status, 404, 'a consumed handle must not create a second Run');
        const failure = await replay.json();
        assert.equal(failure.errorInfo.code, 'SESSION_NOT_FOUND');
      }
    });
    if (scaled) await t.test('scale probe: long resumed session and large worktree', async () => {
      const repository = join(directory, 'scale');
      await mkdir(repository);
      const cfg = { ...nextConfig, repository, model: 'prewarm-test/probe' };
      const sample = async (label, existing) => {
        const calls = probeTimes.length;
        const count = readyCount();
        const branchSequence = existing && (await api('snapshot', { runId: existing })).eventCursor;
        const started = Date.now();
        const { runId } = existing
          ? await api('control', { action: 'intervene', node: 'task', runId: existing, branchSequence, instruction: 'Follow up', requestId: randomUUID() })
          : await api('start_direct', { goal: 'Scale probe', config: fixtureDirectConfig(cfg) });
        let exec;
        await until(async () => {
          exec = (await api('snapshot', { runId })).executions.at(-1);
          return probeTimes.length > calls && exec?.status === 'completed';
        }, 'Scale probe did not complete');
        const log = await api('get_execution_output', { runId, executionId: exec.id, full: true });
        const launch = log.content.split(/\r?\n/).filter(line => line.startsWith('{')).map(JSON.parse)
          .find(e => e.type === 'pi_n_process_started');
        t.diagnostic(`${label} POST → loopback: ${probeTimes[calls] - started}ms (${launch?.prewarmStage}, launch preparation ${launch?.launchPreparationMs}ms)`);
        await api('release_resident_processes', { runId, scope: 'agents' });
        if (launch?.prewarmStage === 'process') await until(() => readyCount() > count, 'Spare did not refill');
        return { runId, exec };
      };
      const { runId, exec } = await sample('Empty', undefined);
      const session = join(data, 'sessions', exec.id);
      const file = join(session, (await readdir(session)).find(name => name.endsWith('.jsonl')));
      const last = JSON.parse((await readFile(file, 'utf8')).trimEnd().split('\n').at(-1));
      await appendFile(file, JSON.stringify({ type: 'custom', customType: 'synthetic', id: 'c000abcd', parentId: last.id,
        timestamp: new Date().toISOString(), data: 'p'.repeat(16 * 1024 * 1024) }) + '\n');
      // Simulate one warm charge persisted by an earlier client, without its
      // live entry_appended. Reopen three times to exercise reconciliation.
      await appendFile(file, JSON.stringify({ type: 'usage', kind: 'cache_warm', id: 'c000abce', parentId: 'c000abcd',
        timestamp: new Date().toISOString(), provider: 'prewarm-test', model: 'probe',
        usage: { input: 1, cacheRead: 30, cacheWrite: 0, output: 1, totalTokens: 32, cost: { total: 0.001 } } }) + '\n');
      for (let i = 0; i < 3; i++) await sample('16 MiB history', runId);
      assert.equal((await api('snapshot', { runId })).runMetrics.totalUsage.warming?.requests, 1);
      const git = gitFixture(repository);
      git('init', '-q');
      for (let i = 0; i < 3000; i += 50) await Promise.all(Array.from({ length: 50 }, (_, j) =>
        writeFile(join(repository, `${i + j}.txt`), `row ${i + j}`)));
      git('add', '.');
      git('commit', '-qm', 'base');
      for (let i = 0; i < 3; i++) await sample('3k tracked files');
    });
    await t.test('idle cache refreshes survive a parked shell, replay and follow-up exactly once', async () => {
      const choice = { provider: 'prewarm-test', id: 'metered', mode: 'enabled' };
      const saved = await api('provider_auth', { version: 1, operation: 'set_model_visibility', changes: [], cacheChanges: [choice] });
      assert.deepEqual(saved.promptCacheKeys.find(item => item.id === 'metered'), choice);
      const { runId } = await api('start_direct', { goal: 'Synthetic cache usage',
        config: fixtureDirectConfig({ ...nextConfig, model: 'prewarm-test/metered' }) });
      const snapshot = () => api('snapshot', { runId });
      await until(async () => (await snapshot()).executions[0]?.status === 'completed', 'Metered turn did not finish');
      await until(async () => (await snapshot()).runMetrics.totalUsage.warming?.requests === 1, 'Missing idle usage');
      const { executions, runMetrics } = await snapshot();
      const first = executions[0];
      const usage = runMetrics.sessionUsage[first.sessionId];
      assert.equal(usage.totalTokens, 100002);
      assert.equal(usage.warming.cacheRead, 49000);
      assert.equal(usage.warming.consumedTokens, 1001);
      assert.ok(usage.warming.costUsd > 0);
      assert.equal(runMetrics.assistantMessages, 1);
      assert.equal(metered[1].max_tokens ?? metered[1].max_completion_tokens, 1);
      assert.deepEqual(metered[0].messages, metered[1].messages);
      assert.ok(metered[0].prompt_cache_key);
      assert.equal(metered[1].prompt_cache_key, metered[0].prompt_cache_key);
      const display = await api('get_execution_output', { runId, executionId: first.id, full: true });
      assert.ok(!display.content.includes('pi_n_trace'));
      const final = display.content.split(/\r?\n/).filter(line => line.startsWith('{')).map(JSON.parse)
        .find(event => event.type === 'message_end' && event.message?.role === 'assistant');
      assert.equal(final.message.piNCacheTtlMs, 13000);
      assert.equal(final.message.piNCacheReadPerMillion, 0.1);
      assert.match(diagnostics, /provider_request_ms=/);
      await api('release_resident_processes', { runId, scope: 'agents' });
      await writeFile(join(agent, 'settings.json'), JSON.stringify({ cacheWarming: 'off' }));
      await api('control', { action: 'intervene', node: 'task', instruction: 'Follow up', runId,
        branchSequence: (await api('snapshot', { runId })).eventCursor, requestId: randomUUID() });
      await until(async () => (await snapshot()).executions[1]?.status === 'completed', 'Resumed turn did not finish');
      const after = (await snapshot()).runMetrics;
      assert.equal(after.totalUsage.totalTokens, 150003);
      assert.equal(after.totalUsage.warming.requests, 1);
      assert.equal(metered[2].prompt_cache_key, metered[0].prompt_cache_key);
      assert.deepEqual(metered[2].tools, metered[0].tools);
      assert.deepEqual(metered[2].messages.slice(0, metered[0].messages.length), metered[0].messages);
      await api('provider_auth', { version: 1, operation: 'set_model_visibility', changes: [], cacheChanges: [{ ...choice, mode: 'disabled' }] });
      await api('control', { action: 'intervene', node: 'task', instruction: 'Omit cache key', runId,
        branchSequence: (await snapshot()).eventCursor, requestId: randomUUID() });
      await until(async () => (await snapshot()).executions[2]?.status === 'completed', 'Resident turn did not finish');
      const third = (await snapshot()).executions[2];
      const resumed = await api('get_execution_output', { runId, executionId: third.id, full: true });
      assert.match(resumed.content, /pi_n_session_resumed/);
      assert.equal(metered[3].prompt_cache_key, undefined);
      assert.equal((await snapshot()).runMetrics.totalUsage.warming.requests, 1);
    });
    if (origin) await t.test('browser submit through first Markdown paint with a local provider', browserProbe);
    async function browserProbe(t) {
      const { connectOrLaunchBrowser } = await import('./fixtures/ui-browser.mjs');
      const browser = await connectOrLaunchBrowser({ shared: false });
      try {
        await api('save_config', { config: nextConfig });
        const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, locale: 'en-US', reducedMotion: 'reduce' });
        await page.addInitScript(({ source }) => {
          performance.setResourceTimingBufferSize(4000);
          const trace = window.firstTextProbe = { reads: [], snapshots: [], pushes: [], paints: {} };
          const json = Response.prototype.json;
          Response.prototype.json = async function (...args) {
            const result = await json.apply(this, args);
            const at = performance.now();
            if (this.url.endsWith('/get_execution_output')) {
              trace.reads.push([at, !!result?.result?.content?.includes('piNTiming')]);
            }
            if (this.url.endsWith('/snapshot_if_changed')) trace.snapshots.push(at);
            return result;
          };
          const listen = EventSource.prototype.addEventListener;
          EventSource.prototype.addEventListener = function (type, ...rest) {
            if (type === 'output_available') listen.call(this, type, event => {
              trace.pushes.push([performance.now(), JSON.parse(event.data).firstText === true]);
            });
            return listen.call(this, type, ...rest);
          };
          const log = console.info;
          console.info = function (label, sample, ...rest) {
            if (label === '[Pi^n] [TTFT]') trace.paints[sample.turn] = performance.now() - sample.paintEstimateMs;
            return log.call(this, label, sample, ...rest);
          };
          localStorage.setItem('pi_n_language_v1', 'en');
          localStorage.setItem('pi_n_projects', JSON.stringify([{ id: source, path: source, name: 'Latency probe', lastOpened: 1 }]));
        }, { source });
        const samples = [];
        page.on('console', async entry => {
          if (entry.text().startsWith('[Pi^n] [TTFT]')) samples.push(await entry.args()[1].jsonValue());
        });
        await page.goto(origin, { waitUntil: 'domcontentloaded' });
        for (const mode of ['Direct', 'Compile', 'Direct']) {
          const diagnosticStart = diagnostics.length;
          await page.getByRole('button', { name: 'New conversation', exact: true }).click();
          await page.getByRole('button', { name: mode, exact: true }).click();
          const input = page.locator('.landing-screen textarea');
          await input.fill('Browser synthetic probe');
          const count = samples.length;
          visibleReply = Promise.withResolvers();
          try {
            await input.press('Enter');
            await page.waitForFunction(() => document.querySelector('.chat-bubble-assistant')?.textContent?.includes('Completed'), undefined, { timeout: 15000 });
            await until(() => samples.length > count, 'No first text timing while provider was held');
            assert.equal(visibleReply.held, true, `${mode} must paint before the provider finishes`);
          } finally { visibleReply.resolve(); visibleReply = undefined; }
          await delay(350);
          assert.equal(samples.length, count + 1, `${mode} must report exactly one paint`);
          const sample = samples.at(-1);
          assert.equal(sample.mode, mode === 'Direct' ? 'direct' : 'planner');
          assert.ok(sample.paintEstimateMs >= sample.domMs);
          assert.doesNotMatch(JSON.stringify(sample), /synthetic|Completed|prewarm-test/);
          const stages = await page.evaluate(({ turn, textMs, domMs }) => {
            const trace = window.firstTextProbe;
            const base = trace.paints[turn] + textMs;
            const relative = at => Math.round(at - base);
            const inWindow = n => n >= -textMs && n <= domMs - textMs + 2;
            const loads = performance.getEntriesByType('resource').filter(r => r.startTime >= base - textMs - 5);
            const scripts = loads.filter(r => r.initiatorType === 'script' && inWindow(relative(r.responseEnd)));
            return {
              pushes: trace.pushes.map(([at, first]) => [relative(at), first]).filter(([at]) => inWindow(at)),
              outputResponses: trace.reads.map(([at, timed]) => [relative(at), timed]).filter(([at]) => inWindow(at)),
              snapshotResponses: trace.snapshots.map(relative).filter(inWindow),
              outputRequests: loads.filter(r => r.name.endsWith('/get_execution_output')).map(r => relative(r.startTime)).filter(inWindow),
              scripts: scripts.length, lastScript: scripts.length ? Math.max(...scripts.map(r => relative(r.responseEnd))) : null,
            };
          }, sample);
          t.diagnostic(`${mode} after backend text (ms): ${JSON.stringify(stages)} DOM=${sample.textToDomMs} paint=${sample.textToPaintMs}`);
          const preparation = [...diagnostics.slice(diagnosticStart).matchAll(
            /\[Workbench\] run=[\da-f-]+ stage=(take_spare|spawn|bind_spare|join_spare|select_cold|select_ready|promote_input) us=(\d+)/g,
          )].map(([, stage, us]) => `${stage}=${Math.round(Number(us) / 1000)}ms`);
          t.diagnostic(`${mode} Home: ${preparation.join(', ')}`);
          t.diagnostic(`${mode} (${sample.stage}) submit → dispatch ${sample.dispatchMs}ms → engine ${sample.engineMs}ms → provider hook ${sample.requestMs}ms → backend text ${sample.textMs}ms → DOM ${sample.domMs}ms → estimated paint ${sample.paintEstimateMs}ms`);
        }
        if (firstTextOnly) return;
        await t.test('a delayed Direct startup Stop cannot interrupt the next turn', async () => {
          const plan = Promise.withResolvers(), stop = Promise.withResolvers();
          await page.route('**/api/start_direct', async route => { await plan.promise; await route.continue(); });
          await page.route('**/api/control', async route => {
            if (route.request().postDataJSON().action === 'stop') await stop.promise;
            await route.continue();
          });
          try {
            await page.getByRole('button', { name: 'New conversation', exact: true }).click();
            await page.getByRole('button', { name: 'Direct', exact: true }).click();
            const input = page.locator('.landing-screen textarea');
            await input.fill('Finish before Stop arrives');
            await Promise.all([page.waitForRequest('**/api/start_direct'), input.press('Enter')]);
            const stopped = page.waitForRequest(req => req.url().endsWith('/api/control') && req.postDataJSON().action === 'stop');
            await page.getByRole('button', { name: 'Click to interrupt execution', exact: true }).click();
            plan.resolve();
            const request = await stopped;
            const { runId, directStartIndex, directStartSequence } = request.postDataJSON();
            assert.deepEqual([directStartIndex, directStartSequence], [0, 0]);
            const snapshot = () => api('snapshot', { runId });
            await page.locator('.chat-bubble-assistant', { hasText: 'Completed' }).first().waitFor();
            await until(async () => (await snapshot()).phase === 'completed', 'First Direct turn did not finish');
            // The backend can settle before the visible execution changes
            // from a steer target to an ordinary follow-up. Keep Stop held.
            const composer = page.locator('.pane-bottom-chat textarea[placeholder="Type..."]');
            await composer.waitFor({ timeout: 10_000 });
            await composer.fill(heldPrompt);
            await composer.press('Enter');
            await until(async () => (await snapshot()).executions[1]?.status === 'running', 'Direct follow-up did not start');
            stop.resolve();
            assert.equal((await request.response()).status(), 409);
            assert.equal((await snapshot()).paused, false);
            followUp.resolve();
            await until(async () => (await snapshot()).executions[1]?.status === 'completed', 'Late Stop interrupted follow-up');
          } finally { plan.resolve(); stop.resolve(); followUp.resolve(); }
        });
      } finally { await browser.close(); }
    }
    await t.test('changing Fast scope preserves a workbench session with Fast manually turned off', async () => {
      const setScope = fastScope => api('pi_extensions', {
        version: 1, operation: 'set_enabled', id: 'pi-n:fast', enabled: true, fastScope,
      });
      await setScope('global');
      const opened = await api('workbench_session', { operation: 'open', repository: source, leaseId: randomUUID() });
      const ref = await api('workbench_session', { operation: 'select', repository: source,
        ...opened, mode: 'serial', model: nextConfig.model, thinkingLevel: 'off' });
      const { instance } = await api('extension_command', { operation: 'catalog', repository: source, mode: 'serial', ...ref });
      const status = () => api('pi_extensions', { version: 1, operation: 'fast_status', ...ref });
      assert.equal((await status()).mode, 'fast');
      const command = { instance, sessionBinding: ref.sessionBinding, repository: source, commandId: randomUUID() };
      await api('extension_command', { ...command, operation: 'execute', mode: 'serial', text: '/fast off' });
      await until(async () => {
        const { status } = await api('extension_command', { ...command, operation: 'poll' });
        assert.notEqual(status, 'failed');
        return status === 'complete';
      }, 'Fast command did not settle');
      assert.equal((await status()).mode, 'off');
      await setScope('session');
      const { runId } = await api('start_direct', { goal: 'Send the home message', ...ref, config: fixtureDirectConfig(nextConfig) });
      assert.ok(runId);
      await until(async () => (await api('snapshot', { runId })).executions[0]?.status === 'completed', 'Draft did not finish');
      // Session scope alone creates no file. Only the promoted draft can persist the explicit choice.
      const saved = JSON.parse(await readFile(join(agent, 'fast-sessions', `${runId}.json`), 'utf8'));
      assert.equal(saved.mode, 'off');
    });
    assert.equal(await readFile(join(source, 'base.txt'), 'utf8'), 'keep');
  } finally {
    releaseTurn();
    // Retire the browser proxy before its backend, including late polls.
    vite?.httpServer?.closeAllConnections();
    await vite?.close();
    if (backend?.pid && backend.exitCode === null && backend.signalCode === null) {
      const exited = once(backend, 'exit');
      if (process.platform === 'win32') {
        try { execFileSync('taskkill', ['/PID', String(backend.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
      } else backend.kill('SIGTERM');
      await exited;
    }
    modelServer.closeAllConnections();
    await new Promise(completed => modelServer.close(completed));
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
  }
});
