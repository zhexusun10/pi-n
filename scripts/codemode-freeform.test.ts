import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { discoveryExtensions, type CodeMode } from '../engine/codemode-discovery.ts';
import { withCodemodeFreeform } from '../engine/codemode-freeform.ts';
import { createPiNModelRuntime } from '../engine/pi-provider-compat.ts';
import {
  createAssistantMessageEventStream, fauxAssistantMessage, fauxToolCall, getCurrentTools, InMemoryCredentialStore,
  type Context, type Tool,
} from '../pi/packages/ai/src/index.ts';
import { createHarness, getToolResult } from './fixtures/pi-session.ts';

type Declaration = { type: string; name: string; format?: { type: string }; defer_loading?: boolean };
type Payload = {
  parallel_tool_calls?: boolean;
  tools?: Declaration[];
  input: { type?: string; tools?: Declaration[]; input?: string; call_id?: string }[];
};
const formats = (payload: Payload) => [...payload.tools ?? [], ...payload.input.flatMap(i => i.tools ?? [])]
  .map(tool => [tool.name, tool.format?.type ?? tool.type]);
const token = 'a.' + Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'test' } })).toString('base64') + '.b';
const complete = { type: 'response.completed', response: { status: 'completed', output: [] } };
const events = (...items: object[]) => new Response(items.map(item => 'data: ' + JSON.stringify(item) + '\n\n').join(''),
  { headers: { 'content-type': 'text/event-stream' } });
const reject = (message: string, status = 400) => Response.json({ error: { message, type: 'invalid_request_error' } }, { status });

async function fixture(t: TestContext, mode: CodeMode = 'only', provider = 'test', replacement = false) {
  const payloads: Payload[] = [];
  const hooks: { edit?: (payload: Payload) => Payload } = {};
  const discovery = discoveryExtensions(mode, '', () => '', { allowBackground: false, reset() {} }, false);
  const h = await createHarness({
    provider, initialActiveToolNames: ['read', 'codemode'],
    extensionFactories: [pi => {
      pi.on('before_provider_request', ({ payload }) => {
        const request = hooks.edit?.(payload as Payload) ?? payload as Payload;
        payloads.push(request);
        return request;
      });
      if (replacement) pi.registerTool({
        name: 'codemode', label: 'Mine', description: 'Extension script', parameters: { type: 'object',
          properties: { code: { type: 'string' } }, required: ['code'] },
        constrainedSampling: { type: 'grammar', variants: { openai_lark: 'start: /.+/' } },
        execute: async () => ({ content: [], details: undefined }),
      });
    }, discovery.codemode],
  });
  t.after(() => h.cleanup());
  await h.session.bindExtensions({ mode: 'rpc' });
  const credentials = new InMemoryCredentialStore();
  await credentials.modify('openai-codex', async () => ({
    type: 'oauth', access: token, refresh: 'test', expires: Date.now() + 3_600_000,
  }));
  const runtime = await createPiNModelRuntime({
    credentials, modelsPath: null, refreshOnCreate: false, allowModelNetwork: false,
  }, withCodemodeFreeform);
  t.after(() => runtime.dispose());
  const model = (provider = 'openai', native = false) => {
    const base = runtime.getModels(provider)[0]!;
    assert.ok(base);
    return { ...base, baseUrl: 'https://test.invalid/v1', id: 'unlisted', compat: { supportsOpenAIGrammarTools: native } };
  };
  const responses: Response[] = [];
  const options = {
    apiKey: token, transport: 'sse' as const, maxRetries: 0, onPayload: h.session.agent.onPayload,
    fetch: async () => responses.shift() ?? events(complete),
  };
  let request: Context = { messages: [] };
  h.session.agent.streamFunction = (_, context, opts) => {
    request = context;
    return runtime.streamSimple(model(), context, { ...opts, ...options });
  };
  return {
    h, payloads, responses, model, runtime, hooks, options,
    context: () => request,
    script: () => getCurrentTools(request.messages).find(tool => tool.name === 'codemode')!,
    send: (target: Parameters<typeof runtime.streamSimple>[0] = model(), context = request) =>
      runtime.streamSimple(target, context, options).result(),
  };
}

test('Only sends raw JavaScript, executes it once and replays custom input/output through Pi', async t => {
  const f = await fixture(t);
  const code = 'const value = "raw";\nreturn value;';
  const item = { type: 'custom_tool_call', name: 'codemode', id: 'ctc_one', call_id: 'call_one', input: '' };
  f.responses.push(events(
    { type: 'response.output_item.added', output_index: 0, item },
    { type: 'response.custom_tool_call_input.delta', output_index: 0, delta: code.slice(0, 8) },
    { type: 'response.custom_tool_call_input.done', output_index: 0, input: code },
    { type: 'response.output_item.done', output_index: 0, item: { ...item, input: code } }, complete));
  await f.h.session.prompt('test', { source: 'rpc' });
  assert.deepEqual(f.payloads.map(formats), [[['codemode', 'text']], [['codemode', 'text']]]);
  assert.deepEqual(f.payloads.map(p => p.parallel_tool_calls), [false, false]);
  const call = f.payloads[1].input.find(item => item.type === 'custom_tool_call');
  assert.equal(call?.input, code);
  assert.equal(f.payloads[1].input.find(item => item.type === 'custom_tool_call_output')?.call_id, 'call_one');
  assert.match(JSON.stringify(getToolResult(f.h, 'codemode').content), /raw/);
  assert.equal(f.h.eventsOfType('tool_execution_start').length, 1);

  // A model switch can require replaying the very same call as a function.
  f.responses.push(reject('Custom tools are not supported.'));
  const result = await f.send(f.model('openai', true));
  assert.equal(result.stopReason, 'stop', result.errorMessage);
  const replay = f.payloads.at(-1)!;
  assert.deepEqual(formats(replay), [['codemode', 'function']]);
  assert.deepEqual(replay.input.filter(i => i.call_id === 'call_one').map(i => i.type), ['function_call', 'function_call_output']);
  assert.equal(f.h.eventsOfType('tool_execution_start').length, 1);
});

test('all Responses adapters preserve unrelated grammar tools and incremental declarations', async t => {
  const f = await fixture(t);
  await f.h.session.prompt('test');
  const script = f.script();
  const sibling: Tool = { ...script, name: 'sibling' };
  const context: Context = { messages: [
    { role: 'system', timestamp: 1, content: '', toolsAdded: [sibling] },
    { role: 'user', timestamp: 2, content: 'test' },
    { role: 'system', timestamp: 3, content: '', toolsAdded: [script] },
  ] };
  for (const provider of ['openai', 'openai-codex', 'azure']) {
    for (const native of [true, false]) {
      const model = f.model(provider, native);
      const result = await f.send(model, context);
      assert.equal(result.stopReason, 'stop', result.errorMessage);
      assert.deepEqual(formats(f.payloads.at(-1)!), [['sibling', native ? 'grammar' : 'function'], ['codemode', 'text']]);
      assert.equal(f.payloads.at(-1)!.parallel_tool_calls, false, provider);
      assert.equal(model.compat.supportsOpenAIGrammarTools, native);
      assert.ok(sibling.constrainedSampling);
    }
  }
  const native = f.model('openai', true);
  f.responses.push(reject("Unsupported parameter: 'tools[0].format'."));
  const before = f.payloads.length;
  assert.equal((await f.send(native, context)).stopReason, 'error');
  assert.equal(f.payloads.length, before + 1, 'an unrelated tool cannot trigger negotiation');
  f.responses.push(reject("Invalid value: 'custom' for tools[1].type."));
  assert.equal((await f.send(native, context)).stopReason, 'stop');
  assert.deepEqual(formats(f.payloads.at(-1)!), [['sibling', 'grammar'], ['codemode', 'function']]);

  for (const additional of [true, false]) {
    const model = { ...f.model(), id: 'incremental' };
    const result = await f.send({ ...model, compat: { ...model.compat, supportsMidConvoSystemMessages: true,
      supportsAdditionalTools: additional, supportsToolSearch: !additional } }, context);
    assert.equal(result.stopReason, 'stop', result.errorMessage);
    const item = f.payloads.at(-1)!.input.find(i => i.type === (additional ? 'additional_tools' : 'tool_search_output')
      && i.tools?.some(tool => tool.name === 'codemode'));
    assert.deepEqual(item?.tools?.[0].format, { type: 'text' });
    if (!additional) assert.equal(item?.tools?.[0].defer_loading, true);
  }
});

test('a third-party Responses provider need not declare grammar support', async t => {
  const f = await fixture(t);
  await f.h.session.prompt('test');
  f.runtime.registerProvider('gateway', {
    baseUrl: 'https://gateway.invalid/v1', api: 'openai-responses', apiKey: 'fixture',
    models: [{ id: 'unlisted', name: 'Unlisted', reasoning: false, input: ['text'], contextWindow: 8192,
      maxTokens: 1024, cost: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 } }],
  });
  const model = f.runtime.getModel('gateway', 'unlisted')!;
  assert.equal(model.api, 'openai-responses');
  f.responses.push(reject("Invalid value: 'text'. Supported values are: 'grammar'.", 422));
  const result = await f.send(model);
  assert.equal(result.stopReason, 'stop', result.errorMessage);
  assert.deepEqual(f.payloads.slice(-2).map(formats), [[['codemode', 'text']], [['codemode', 'function']]]);
});

test('Only is scoped to the host tool and session, not the provider API or a same-name replacement', async t => {
  for (const [mode, provider, replacement, expected] of [
    ['on', 'test', false, 'grammar'], ['auto', 'test', false, 'grammar'], ['off', 'test', false, undefined],
    ['only', 'test', true, 'grammar'], ['auto', 'openai', false, 'text'],
  ] as const) {
    const f = await fixture(t, mode, provider, replacement);
    await f.h.session.prompt('test');
    const result = await f.send(f.model('openai', true));
    assert.equal(result.stopReason, 'stop', result.errorMessage);
    assert.equal(formats(f.payloads.at(-1)!).find(([name]) => name === 'codemode')?.[1], expected, mode);
    const only = expected === 'text';
    assert.equal(f.payloads.at(-1)!.parallel_tool_calls, only ? false : undefined, mode);
    const codex = await f.send(f.model('openai-codex', true));
    assert.equal(codex.stopReason, 'stop', codex.errorMessage);
    assert.equal(f.payloads.at(-1)!.parallel_tool_calls, !only, mode);
  }
});

for (const [reason, format] of [
  ["Invalid value: 'custom'. Supported values are: 'function'.", 'function'],
  ['This model does not support the following tools: custom.', 'function'],
  ["Unsupported parameter: 'tools[0].format.type'.", 'grammar'],
  ["Tool format 'text' is not supported.", 'grammar'],
] as const) test('retry once and cache the endpoint fallback to ' + format + ': ' + reason, async t => {
  const f = await fixture(t);
  await f.h.session.prompt('test');
  f.payloads.length = 0;
  const model = f.model('openai', true);
  f.responses.push(reject(reason));
  for (const target of [model, model, { ...model, baseUrl: 'https://other.invalid/v1' }, { ...model, id: 'second' }]) {
    const result = await f.send(target);
    assert.equal(result.stopReason, 'stop', result.errorMessage);
  }
  assert.deepEqual(f.payloads.map(p => formats(p)[0][1]), ['text', format, format, 'text', 'text']);
  assert.ok(f.payloads.every(p => p.parallel_tool_calls === false));
});

test('Only follows the projected request, not a shared callback or a persisted declaration', async t => {
  const only = await fixture(t);
  const direct = await fixture(t, 'on');
  await Promise.all([only.h.session.prompt('test'), direct.h.session.prompt('test')]);
  const model = only.model('openai-codex', true);
  const seen: Payload[] = [];
  const options = { ...only.options, onPayload(payload: unknown) { seen.push(payload as Payload); } };
  const send = async (context: Context) => {
    const result = await only.runtime.streamSimple(model, context, options).result();
    assert.equal(result.stopReason, 'stop', result.errorMessage);
  };
  // The two projections use the same endpoint, runtime and payload callback.
  await send(only.context());
  await send(direct.context());
  await send(structuredClone(only.context()));
  await send(only.context()); // replay the original projection, as cache warming does
  assert.deepEqual(seen.map(p => [formats(p).find(([name]) => name === 'codemode')?.[1], p.parallel_tool_calls]),
    [['text', false], ['grammar', true], ['grammar', true], ['text', false]]);
});

test('a legacy function call without code does not break replay or downgrade later requests', async t => {
  const f = await fixture(t);
  await f.h.session.prompt('test');
  const script = f.script();
  const context: Context = { tools: [script], messages: [
    fauxAssistantMessage(fauxToolCall('codemode', { input: 'old script' }, { id: 'call_legacy' }), { stopReason: 'toolUse' }),
    { role: 'toolResult', toolCallId: 'call_legacy', toolName: 'codemode', timestamp: 1, isError: true,
      content: [{ type: 'text', text: 'Missing code' }] },
  ] };
  for (const native of [false, true]) {
    const model = f.model('openai', native);
    const result = await f.send(model, context);
    assert.equal(result.stopReason, 'stop', result.errorMessage);
    const request = f.payloads.at(-1)!;
    assert.deepEqual(formats(request), [['codemode', 'function']]);
    assert.equal(request.parallel_tool_calls, false);
    assert.deepEqual(request.input.map(i => i.type), ['function_call', 'function_call_output']);
    assert.equal((await f.send(model)).stopReason, 'stop');
    assert.deepEqual(formats(f.payloads.at(-1)!), [['codemode', 'text']]);
  }
});

test('an endpoint rejecting parallel_tool_calls keeps freeform and omits just that parameter', async t => {
  const f = await fixture(t);
  await f.h.session.prompt('test');
  f.payloads.length = 0;
  f.responses.push(reject("Unsupported parameter: 'parallel_tool_calls' with custom tools."));
  for (const model of [f.model(), f.model(), { ...f.model(), id: 'another' }]) {
    const result = await f.send(model);
    assert.equal(result.stopReason, 'stop', result.errorMessage);
  }
  assert.deepEqual(f.payloads.map(p => p.parallel_tool_calls), [false, undefined, undefined, false]);
  assert.ok(f.payloads.every(p => formats(p)[0][1] === 'text'));
});

test('concurrent negotiations merge independent endpoint limits without sharing attempt state', async t => {
  const f = await fixture(t);
  await f.h.session.prompt('test');
  const model = f.model('openai', true);
  f.payloads.length = 0;
  const send = (reason: string) => {
    let first = true;
    return f.runtime.streamSimple(model, f.context(), {
      ...f.options,
      fetch: async () => {
        if (!first) return events(complete);
        first = false;
        return reject(reason);
      },
    }).result();
  };
  const results = await Promise.all([send('Custom tools are not supported.'), send('Unsupported parameter: parallel_tool_calls')]);
  assert.deepEqual(results.map(r => r.stopReason), ['stop', 'stop']);
  assert.equal(f.payloads.length, 4);
  assert.ok(f.payloads.some(p => formats(p)[0][1] === 'function' && p.parallel_tool_calls === false));
  assert.ok(f.payloads.some(p => formats(p)[0][1] === 'text' && p.parallel_tool_calls === undefined));
  await f.send(model);
  const cached = f.payloads.at(-1)!;
  assert.deepEqual(formats(cached), [['codemode', 'function']]);
  assert.equal(cached.parallel_tool_calls, undefined);
});

test('separate capability rejections expire independently on one endpoint', async t => {
  const f = await fixture(t);
  await f.h.session.prompt('test');
  f.payloads.length = 0;
  const model = f.model('openai', true);
  const minute = 60_000;
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  f.responses.push(reject("Unsupported parameter: 'parallel_tool_calls'."));
  await f.send(model);
  now += 10 * minute;
  f.responses.push(reject("Tool format 'text' is not supported."));
  await f.send(model);
  now += 21 * minute;
  await f.send(model);
  now += 10 * minute;
  await f.send(model);
  assert.deepEqual(f.payloads.map(p => [formats(p)[0][1], p.parallel_tool_calls]), [
    ['text', false], ['text', undefined],
    ['text', undefined], ['grammar', undefined],
    ['grammar', false], ['text', false],
  ]);
});

test('format errors use the final declaration position after provider hooks', async t => {
  const f = await fixture(t);
  await f.h.session.prompt('test');
  f.payloads.length = 0;
  f.hooks.edit = p => ({ ...p, tools: [{ type: 'custom', name: 'external', format: { type: 'grammar' } }, ...p.tools!] });
  const model = f.model('openai', true);
  f.responses.push(reject("Unsupported parameter: 'tools[0].format.type'."));
  assert.equal((await f.send(model)).stopReason, 'error');
  assert.equal(f.payloads.length, 1);
  f.responses.push(reject("Invalid value: 'text' at tools[1].format.type."));
  assert.equal((await f.send(model)).stopReason, 'stop');
  assert.deepEqual(f.payloads.map(p => formats(p)[1][1]), ['text', 'text', 'grammar']);
});

test('structured error parameters take precedence over message text and identify incremental declarations', async t => {
  const f = await fixture(t);
  await f.h.session.prompt('test');
  const context: Context = { tools: [f.script()], messages: [] };
  const base = f.model('openai', true);
  const model = { ...base, compat: { ...base.compat, supportsMidConvoSystemMessages: true, supportsAdditionalTools: true } };
  const invalid = (param: string) => Response.json({ error: {
    type: 'invalid_request_error', message: "Invalid value: 'text'. Supported values are: 'grammar'.", param,
  } }, { status: 400 });
  f.payloads.length = 0;
  f.responses.push(invalid('text.format'));
  assert.equal((await f.send(model, context)).stopReason, 'error');
  assert.equal(f.payloads.length, 1);
  const index = f.payloads[0].input.findIndex(i => i.type === 'additional_tools');
  assert.ok(index >= 0);
  f.responses.push(invalid(`input[${index}].tools[0].format.type`));
  assert.equal((await f.send(model, context)).stopReason, 'stop');
  assert.deepEqual(f.payloads.map(p => formats(p)[0][1]), ['text', 'text', 'grammar']);
});

test('unrelated invalid values listing custom as an allowed option must not trigger fallback', async t => {
  const f = await fixture(t);
  await f.h.session.prompt('test');
  f.payloads.length = 0;
  f.responses.push(reject("Invalid value: 'unknown'. Supported values are 'custom' and 'function'."));
  assert.equal((await f.send()).stopReason, 'error');
  assert.equal(f.payloads.length, 1);
});

test('a provider ending with only a final result cannot leave the outer stream pending', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  await f.h.session.prompt('test');
  const message = fauxAssistantMessage('done');
  const send = withCodemodeFreeform(() => {
    const stream = createAssistantMessageEventStream();
    stream.end(message);
    return stream;
  });
  const stream = send(f.model(), f.context(), f.options);
  for await (const event of stream) assert.fail('Unexpected event: ' + event.type);
  const pending = Symbol();
  assert.equal(await Promise.race([stream.result(), Promise.resolve(pending)]), message);
});

test('abort at the rejection boundary never starts a second provider request', async t => {
  const f = await fixture(t);
  await f.h.session.prompt('test');
  f.payloads.length = 0;
  const controller = new AbortController();
  f.responses.push(reject('Custom tools are not supported.'));
  const result = await f.runtime.streamSimple(f.model(), f.context(), {
    ...f.options, signal: controller.signal, onResponse: () => controller.abort(),
  }).result();
  assert.equal(result.stopReason, 'aborted');
  assert.equal(f.payloads.length, 1);
});

test('ordinary failures and errors after start never negotiate; failed fallback is not cached', async t => {
  const f = await fixture(t);
  await f.h.session.prompt('test');
  const reason = 'Custom tools are not supported by this model.';
  for (const response of [reject(reason, 401), reject(reason, 403), reject(reason, 429), reject(reason, 500),
    reject('Invalid value: bad reasoning effort'), reject("Unsupported parameter: 'text.format'."),
    events({ type: 'error', code: 'invalid_request', message: reason })]) {
    f.payloads.length = 0;
    f.responses.push(response);
    assert.equal((await f.send()).stopReason, 'error');
    assert.deepEqual(f.payloads.map(formats), [[['codemode', 'text']]]);
  }
  f.payloads.length = 0;
  f.responses.push(reject(reason), reject(reason));
  assert.equal((await f.send()).stopReason, 'error');
  assert.equal((await f.send()).stopReason, 'stop');
  assert.deepEqual(f.payloads.map(p => formats(p)[0][1]), ['text', 'function', 'text']);
});
