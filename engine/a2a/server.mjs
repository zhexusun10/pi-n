import { timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { A2A_CONTENT_TYPE, A2A_PROTOCOL_VERSION, AGENT_CARD_PATH, AgentCard, Task, formatSSEEvent, SSE_HEADERS } from '@a2a-js/sdk';
import {
  ContentTypeNotSupportedError, PushNotificationNotSupportedError, RequestMalformedError,
  UnsupportedOperationError, toJsonRpcError,
} from '@a2a-js/sdk/errors';
import { DefaultRequestHandler, JsonRpcTransportHandler, ServerCallContext, validateVersion } from '@a2a-js/sdk/server';
import pkg from '../../package.json' with { type: 'json' };
import { Executor } from './executor.mjs';
import { TaskStore } from './store.mjs';
import { defaultPort, maxResponseBytes } from './settings.mjs';

function agentCard(origin, mode, names = []) {
  const name = mode === 'compile' ? 'Compile' : 'Direct';
  const description = mode === 'compile'
    ? 'Piⁿ is a multi-agent system that compiles complex development tasks into executable dependency graphs (DAGs). ' +
      'It decomposes requirements, coordinates parallel coding agents, manages isolated workspaces, integrates changes, and reviews results. ' +
      'Best suited for complex features, large-scale refactoring, cross-module changes, and tasks requiring coordinated implementation and verification.'
    : `Piⁿ is a general-purpose coding agent with available tools: ${names.join(', ') || 'none'}.`;
  return AgentCard.fromJSON({
    name: `Piⁿ ${name}`, description, version: pkg.version,
    supportedInterfaces: [{ url: `${origin}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: A2A_PROTOCOL_VERSION }],
    capabilities: { streaming: true },
    securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: 'Bearer' } } },
    securityRequirements: [{ schemes: { bearer: {} } }],
    defaultInputModes: ['text/plain'], defaultOutputModes: ['text/plain'],
    skills: [{ id: mode, name, description, tags: ['coding', mode] }],
  });
}

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

const rpcError = (id, error) => ({ jsonrpc: '2.0', id: id ?? null, error });

// The SDK accepts both Protobuf and JSON field names, and then coerces
// values. Validate the same fields *before* e.g. Boolean("false") is true.
function field(object, key) {
  const alias = key.replace(/[A-Z]/g, c => '_' + c.toLowerCase());
  if (object?.[key] != null && object[alias] != null) {
    throw new RequestMalformedError(`Ambiguous ${key}`);
  }
  return object?.[key] ?? object?.[alias];
}

async function validateInput({ method, params }, handler, context) {
  if (params?.tenant) throw new UnsupportedOperationError('Tenants are not supported');
  const send = method === 'SendMessage' || method === 'SendStreamingMessage';
  const config = send ? params?.configuration : params;
  const history = field(config, 'historyLength');
  if (history != null && (!Number.isSafeInteger(history) || history < 0)) {
    throw new RequestMalformedError('Expected a nonnegative historyLength');
  }
  // The SDK converts a single-element array into the enclosed task ID,
  // which would let a malformed CancelTask stop a running turn.
  if (['GetTask', 'CancelTask', 'SubscribeToTask'].includes(method) && typeof params?.id !== 'string') {
    throw new RequestMalformedError('Expected a string task ID');
  }
  if (method === 'ListTasks') {
    const artifacts = field(params, 'includeArtifacts');
    const pageSize = field(params, 'pageSize');
    const filters = ['contextId', 'pageToken', 'statusTimestampAfter'].map(key => field(params, key));
    if ((artifacts != null && typeof artifacts !== 'boolean') ||
        (pageSize != null && !Number.isSafeInteger(pageSize)) ||
        filters.some(value => value != null && typeof value !== 'string')) {
      throw new RequestMalformedError('Invalid task list options');
    }
  }
  if (!send) return;
  const immediate = field(config, 'returnImmediately');
  const modes = field(config, 'acceptedOutputModes');
  if ((config != null && (typeof config !== 'object' || Array.isArray(config))) ||
      (immediate != null && typeof immediate !== 'boolean') ||
      (modes != null && (!Array.isArray(modes) || modes.some(mode => typeof mode !== 'string')))) {
    throw new RequestMalformedError('Invalid message configuration');
  }
  if (field(config, 'taskPushNotificationConfig') != null) throw new PushNotificationNotSupportedError();
  if (modes?.length && !modes.includes('text/plain')) {
    throw new ContentTypeNotSupportedError('Only text/plain output is available');
  }
  const message = params?.message;
  const messageId = field(message, 'messageId');
  const contextId = field(message, 'contextId');
  if (typeof messageId !== 'string' || !messageId.trim() ||
      message.role !== 'ROLE_USER' || !Array.isArray(message.parts) || !message.parts.length ||
      (contextId != null && typeof contextId !== 'string')) {
    throw new RequestMalformedError('Expected a ROLE_USER message with messageId and parts');
  }
  // Prevent a single small request from making the SDK clone an unbounded
  // number of stored artifacts. Pi continues conversations by contextId.
  const references = field(message, 'referenceTaskIds');
  if (references != null && (!Array.isArray(references) || references.length > 16 ||
      references.some(id => typeof id !== 'string'))) {
    throw new RequestMalformedError('Expected at most 16 reference task IDs');
  }
  if (message.parts.some(part => {
    const mediaType = field(part, 'mediaType');
    return typeof part?.text !== 'string' || 'raw' in part || 'url' in part || 'data' in part ||
      (mediaType != null && mediaType !== '' && mediaType !== 'text/plain');
  })) {
    throw new ContentTypeNotSupportedError('Only text/plain input is supported');
  }
  if (!message.parts.some(part => part.text.trim())) throw new RequestMalformedError('Empty text');
  // This executor does not pause for input. Never attach a second execution
  // to a running task's SDK event bus. Follow-ups use contextId instead.
  const taskId = field(message, 'taskId');
  if (taskId != null && typeof taskId !== 'string') throw new RequestMalformedError('Invalid taskId');
  if (taskId) {
    await handler.getTask({ id: taskId }, context);
    throw new UnsupportedOperationError('Send a new task with the previous contextId');
  }
}

async function sendSnapshot(res, rpcId, handler, context, retry, stream) {
  const task = await handler.getTask(retry, context);
  const reply = { jsonrpc: '2.0', id: rpcId, result: { task: Task.toJSON(task) } };
  if (!stream) return json(res, 200, reply);
  res.writeHead(200, SSE_HEADERS);
  res.end(formatSSEEvent(reply));
}

async function dispatch(req, res, url, card, handler, transport, enabled, store) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 256 * 1024) return json(res, 413, { error: 'Request too large' });
    chunks.push(chunk);
  }
  if (enabled && !enabled()) return json(res, 403, { error: 'A2A disabled' });
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { return json(res, 200, rpcError(null, { code: -32700, message: 'Parse error' })); }
  if (body?.jsonrpc !== '2.0' || typeof body.method !== 'string' ||
      !(typeof body.id === 'string' || Number.isSafeInteger(body.id) || body.id === null)) {
    return json(res, 200, rpcError(null, { code: -32600, message: 'Invalid request' }));
  }
  const context = new ServerCallContext({
    user: { isAuthenticated: true, userName: 'operator' },
    requestedVersion: req.headers['a2a-version'] ?? url.searchParams.get('A2A-Version'),
  });
  let reservation, retry;
  try {
    validateVersion(context.requestedVersion, card, 'JSONRPC');
    await validateInput(body, handler, context);
    if (body.method === 'SendMessage' || body.method === 'SendStreamingMessage') {
      reservation = store.reserve(body.params.message);
      if (reservation.duplicate) {
        const id = await reservation.duplicate;
        if (!id) throw new RequestMalformedError('Original task was not admitted');
        const stream = body.method === 'SendStreamingMessage';
        const configuration = body.params.configuration;
        retry = { id, historyLength: field(configuration, 'historyLength') };
        if (!stream && !field(configuration, 'returnImmediately')) await store.wait(id);
        if (stream && store.running(id)) {
          body = { ...body, method: 'SubscribeToTask', params: { id } };
        } else {
          return await sendSnapshot(res, body.id, handler, context, retry, stream);
        }
      }
    }
    const result = await transport.handle(body, context);
    if (!result[Symbol.asyncIterator]) return json(res, 200, result);
    // Keep draining an abandoned SendStreamingMessage: the SDK persists the
    // task as events are consumed. Disconnect is not a CancelTask request.
    for await (const event of result) {
      if (res.destroyed) continue;
      if (retry && !res.headersSent) {
        // SubscribeToTask has no historyLength. A duplicate send is still
        // subject to the original send contract, even when joining live.
        if (event.error && !store.running(retry.id)) {
          // Settlement won the race between finding and joining the bus.
          return await sendSnapshot(res, body.id, handler, context, retry, true);
        }
        const task = event.result?.task;
        if (task?.history && retry.historyLength != null) {
          if (retry.historyLength === 0) delete task.history;
          else task.history = task.history.slice(-retry.historyLength);
        }
      }
      if (!res.headersSent) res.writeHead(200, SSE_HEADERS);
      if (!res.write(formatSSEEvent(event)) && res.writableLength > maxResponseBytes) res.destroy();
    }
    res.end();
  } catch (error) {
    const failure = rpcError(body.id, toJsonRpcError(error));
    if (res.headersSent) res.end(formatSSEEvent(failure));
    else json(res, 200, failure);
  } finally {
    reservation?.release?.();
  }
}

export async function serve({ token, port = defaultPort, publicUrl, mode = 'direct', catalog, enabled, cwd, directory, queue = 0 }, run) {
  if (!Number.isSafeInteger(queue) || queue < 0 || queue > 128) throw new Error('Expected --queue 0..128');
  if (typeof token !== 'string' || !/^[A-Za-z0-9._~+/-]{32,}={0,2}$/.test(token)) {
    throw new Error('Set PI_N_A2A_TOKEN to a random bearer token of at least 32 characters');
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid port');
  if (!['direct', 'compile'].includes(mode)) throw new Error('Expected --mode direct or --mode compile');
  if (publicUrl !== undefined) {
    const url = URL.parse(publicUrl);
    if (url?.protocol !== 'https:' || url.href !== url.origin + '/') throw new Error('Expected a public HTTPS origin');
    publicUrl = url.origin;
  }
  // Discovery runs only on a local launch, never on an unauthenticated GET.
  if (mode === 'direct') await catalog?.load();
  const secret = Buffer.from(token);
  const store = await TaskStore.open({ cwd, mode, token, directory });
  const executor = new Executor(run, store, queue);
  const inflight = new Set();
  const currentCard = () => agentCard(publicUrl ?? origin, mode, catalog?.names);
  let card, handler, transport;
  const server = createServer((req, res) => {
    // A standalone listener can outlive the settings window. Disabling
    // access blocks new requests without aborting an already admitted turn.
    if (enabled && !enabled()) return json(res, 403, { error: 'A2A disabled' });
    const url = URL.parse(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url?.pathname === '/' + AGENT_CARD_PATH) return json(res, 200, AgentCard.toJSON(currentCard()));
    if (req.method !== 'POST' || url?.pathname !== '/a2a') return json(res, 404, { error: 'Not found' });
    const provided = Buffer.from(/^Bearer (\S+)$/i.exec(req.headers.authorization)?.[1] ?? '');
    if (provided.length !== secret.length || !timingSafeEqual(provided, secret)) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return json(res, 401, { error: 'Unauthorized' });
    }
    if (!['application/json', A2A_CONTENT_TYPE].includes(req.headers['content-type']?.split(';')[0].trim().toLowerCase())) {
      return json(res, 415, { error: 'JSON required' });
    }
    const work = dispatch(req, res, url, card, handler, transport, enabled, store).catch(() => res.destroy());
    inflight.add(work);
    work.finally(() => inflight.delete(work));
  });
  try {
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
  } catch (error) { store.close(); throw error; }
  const origin = `http://127.0.0.1:${server.address().port}`;
  card = currentCard();
  handler = new DefaultRequestHandler(card, store, executor);
  transport = new JsonRpcTransportHandler(handler);
  return { origin, async close() {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    try {
      await Promise.all([closed, executor.shutdown(), ...inflight]);
      await store.drain();
    } finally { store.close(); }
  } };
}
