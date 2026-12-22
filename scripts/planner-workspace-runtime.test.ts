import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import workspacePolicy from '../engine/prompt-extension.ts';

function loadPolicy(mode: 'planner' | 'node', kind: 'graph' | 'source', isolate = true) {
  Object.assign(process.env, {
    PI_N_MODE: mode,
    PI_N_EXECUTION_KIND: kind,
    PI_N_ORIGINAL_ROOT: process.cwd(),
    PI_N_SOURCE_ALIAS: process.cwd(),
    PI_N_ISOLATE_PARALLEL_NODES: String(isolate),
    PI_N_CONTINUE_INTERRUPTED: 'false',
  });
  if (mode === 'node') process.env.PI_N_AGENT_KIND = 'node';
  else delete process.env.PI_N_AGENT_KIND;
  const tools: string[] = [];
  const optional: string[] = [];
  const handlers = new Map<string, Array<(event: any) => any>>();
  workspacePolicy({
    getAllTools: () => ['bash', 'edit', 'read', 'write', 'find', 'grep', 'ls'].map(name => ({ name, sourceInfo: { source: 'builtin' } })),
    on(name: string, handler: (event: any) => any) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    registerTool(tool: { name: string; defaultActive?: boolean }) {
      (tool.defaultActive === false ? optional : tools).push(tool.name);
    },
  } as any, 'bound');
  const beforeStart = async (systemPromptOptions: any) => {
    for (const handler of handlers.get('before_agent_start') ?? []) await handler({ systemPromptOptions });
  };
  return { tools, optional, handlers, beforeStart };
}

const previous = { ...process.env };
test.afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
  Object.assign(process.env, previous);
});

test('Planner includes the Code Mode guideline once in its own rules only while active', async () => {
  const { createHarness } = await import('./fixtures/pi-session.ts');
  const { createCodemodeExtension } = await import('../engine/pi-compat.ts');
  const { fauxAssistantMessage, getCurrentSystemPrompt } = await import('../pi/packages/ai/src/index.ts');
  const { default: planner } = await import('../backend/resources/planner.ts');
  const rule = 'Use codemode to batch independent tool calls (Promise.allSettled), chain them, or filter large output, instead of many separate calls.';
  const base = 'Planner.\n<rules>\n- Existing rule.\n</rules>';
  const enabled = base.replace('</rules>', `- ${rule}\n</rules>`);
  let customPrompt = base;
  const harness = await createHarness({
    initialActiveToolNames: ['read'],
    extensionFactories: [planner, createCodemodeExtension(), pi => {
      pi.on('before_agent_start', event => { event.systemPromptOptions.customPrompt = customPrompt; });
    }],
  });
  try {
    for (const [mode, promptText] of [
      ['off', base], ['on', base], ['only', base], ['only', enabled], ['off', base],
    ] as const) {
      customPrompt = promptText;
      harness.settingsManager.applyOverrides({ codemode: { mode: mode === 'only' ? 'only' : 'on' } });
      harness.session.setActiveToolsByName(mode === 'off' ? ['read'] : ['read', 'codemode']);
      let prompt = '';
      harness.setResponses([context => {
        prompt = getCurrentSystemPrompt(context.messages);
        return fauxAssistantMessage('done');
      }]);
      await harness.session.prompt('probe');
      assert.ok(prompt.startsWith(mode === 'off' ? base : enabled), prompt);
      assert.equal(prompt.split(rule).length - 1, mode === 'off' ? 0 : 1);
    }
  } finally { harness.cleanup(); }
});

test('Planner keeps one source binding and never mounts a workspace switch', async () => {
  // Even a stale launch environment must not make a private target available.
  process.env.PI_N_PLANNER_WORKSPACES = 'invalid old catalog';
  process.env.PI_N_PLANNER_WORKSPACES_FILE = join(process.cwd(), 'missing-catalog.json');
  for (const isolate of [true, false]) {
    const { tools, optional, beforeStart } = loadPolicy('planner', 'source', isolate);
    assert.deepEqual(optional.sort(), ['bash', 'edit', 'find', 'grep', 'ls', 'read', 'write']);
    assert.deepEqual(tools, [], 'workspace adapters inherit the active tools selected by Pi');
    const options = { cwd: process.cwd(), appendSystemPrompt: `Inspect ${process.cwd()}/file.txt` };
    await beforeStart(options);
    assert.equal(options.cwd, '.');
    assert.equal(options.appendSystemPrompt, 'Inspect ./file.txt');
  }
});

test('shared-source Graph nodes retain the existing Graph rules and feedback protocol', async () => {
  process.env.PI_N_FEEDBACK_SOURCE = 'true';
  delete process.env.PI_N_PREVIOUS_AGENT_ENVIRONMENT_HINTS;
  const rules: string[] = [];
  for (const kind of ['graph', 'source'] as const) {
    const { beforeStart } = loadPolicy('node', kind);
    const options = { sections: { rules: '- Show file paths clearly when working with files' }, customPrompt: false, appendSystemPrompt: '', promptGuidelines: [] };
    await beforeStart(options);
    rules.push(options.sections.rules);
  }
  assert.equal(rules[0], rules[1]);
  assert.ok(rules[1].includes('<ACCEPT>') && rules[1].includes('<FEEDBACK>'));
});

test('the mandatory Planner extension removes steer identity from every model context', async () => {
  const { handlers } = loadPolicy('planner', 'source');
  const id = '12345678-1234-4234-8234-123456789abc';
  const text = 'inspect 🚀';
  const image = { type: 'image', mimeType: 'image/png', data: 'abc' };
  const stored = [{ role: 'user', piNPlannerSteerId: id, content: [{ type: 'text', text }, image] }];
  let messages: any[] = stored;
  for (const handler of handlers.get('context') ?? []) {
    messages = (await handler({ type: 'context', messages }))?.messages ?? messages;
  }
  assert.equal(messages[0].content[0].text, 'inspect 🚀');
  assert.deepEqual(messages[0].content[1], image);
  assert.ok(!('piNPlannerSteerId' in messages[0]));
  assert.equal(stored[0].piNPlannerSteerId, id, 'the durable Pi session is not rewritten');
  assert.deepEqual(stored[0].content[0], { type: 'text', text });
});

test('graph feedback rule handles customPrompt without pre-initialized sections and avoids duplicating forced rules', async () => {
  process.env.PI_N_FEEDBACK_SOURCE = 'true';
  const { beforeStart } = loadPolicy('node', 'graph');
  const customOptions: any = { customPrompt: 'Custom identity', appendSystemPrompt: '' };
  await beforeStart(customOptions);
  assert.match(customOptions.sections?.rules ?? '', /<ACCEPT>/);
  const forcedOptions: any = { forceSystemPrompt: 'Forced base', appendSystemPrompt: '' };
  await beforeStart(forcedOptions);
  await beforeStart(forcedOptions);
  assert.equal(forcedOptions.forceSystemPrompt.split('<ACCEPT>').length - 1, 1);
});

test('legacy Planner steers use only the admitted Run receipts when resuming a persisted Pi session', async t => {
  const { mkdtempSync, rmSync, writeFileSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { getHostSessionManager } = await import('../engine/pi-history-compat.ts');
  const SessionManager = await getHostSessionManager();
  const { createHarness } = await import('./fixtures/pi-session.ts');
  const { contentText, fauxAssistantMessage } = await import('../pi/packages/ai/src/index.ts');
  const root = mkdtempSync(join(tmpdir(), 'pi-n-steer-replay-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = '11111111-1111-4111-8111-111111111111';
  const id = '22222222-2222-4222-8222-222222222222';
  const path = join(root, 'request.json');
  process.env.PI_N_ACTIVE_RUN_ID = run;
  process.env.PI_N_MODE = 'planner';
  process.env.PI_N_PLANNER_LEGACY_REQUEST = path;
  const admit = (runId: string) => writeFileSync(path, JSON.stringify({ runId, legacyPlannerSteers: { [id]: [10, 30] } }));
  const marker = '\n\n<pi-n-steer-id>' + id + '</pi-n-steer-id>';
  const marked = 'literal' + marker;
  const source = SessionManager.create(root, root, { id: run });
  for (const timestamp of [1, 20, 40]) source.appendMessage({
    role: 'user', content: [{ type: 'text', text: timestamp === 20 ? 'inspect' + marker : marked }], timestamp,
  });
  source.appendMessage(fauxAssistantMessage('done'));
  const file = source.getSessionFile()!;
  const original = readFileSync(file);
  admit('different-run');
  assert.deepEqual(SessionManager.open(file, root).getBranch(), source.getBranch());
  admit(run);
  const sessionManager = SessionManager.open(file, root);
  const branch = sessionManager.getBranch();
  assert.ok(branch[1].type === 'message');
  assert.equal('piNPlannerSteerId' in branch[1].message && branch[1].message.piNPlannerSteerId, id);
  assert.deepEqual(readFileSync(file), original);
  const h = await createHarness({ sessionManager, extensionFactories: [workspacePolicy] });
  t.after(h.cleanup);
  h.session.agent.state.messages = sessionManager.buildSessionContext().messages;
  await h.session.bindExtensions({ mode: 'rpc' });
  const received: string[][] = [];
  h.setResponses([({ messages }) => {
    received.push(messages.filter(m => m.role === 'user').map(m => contentText(m.content)));
    return fauxAssistantMessage('ok');
  }]);
  await h.session.prompt(marked, { source: 'rpc' });
  assert.deepEqual(received, [[marked, 'inspect', marked, marked]]);
  h.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
  const summaries: string[] = [];
  const summary = ({ messages }: { messages: readonly unknown[] }) => {
    summaries.push(JSON.stringify(messages));
    return fauxAssistantMessage('summary');
  };
  h.setResponses([summary, summary]);
  await h.session.compact();
  const compactInput = summaries.join('\n');
  assert.ok(compactInput.includes('inspect'));
  assert.ok(compactInput.includes(JSON.stringify(marked).slice(1, -1)));
  assert.ok(!compactInput.includes(JSON.stringify('inspect' + marker).slice(1, -1)));
  assert.deepEqual(readFileSync(file).subarray(0, original.length), original);
});
