import { randomUUID } from 'node:crypto';
import { configuredAgents, endpoint, requireA2aAccess } from './settings.mjs';
import {
  A2A_PROTOCOL_VERSION, AGENT_CARD_PATH, AgentCard, CancelTaskRequest, GetTaskRequest, ListTasksRequest, ListTasksResponse,
  Message, Role, SendMessageRequest, StreamResponse, SubscribeToTaskRequest, Task,
} from '@a2a-js/sdk';
import { ClientFactory, JsonRpcTransportFactory, RestTransportFactory } from '@a2a-js/sdk/client';

// Never send a configured credential or prompt to a second origin chosen by
// a remote card, redirect, or model. This also covers REST method URLs.
function scopedFetch(directory, origin, token, signal, config, streaming) {
  return async (url, init) => {
    // A peer may have kept card discovery pending while access was revoked.
    requireA2aAccess(directory);
    if (endpoint(url, true).origin !== origin) throw new Error('Cross-origin A2A interface denied');
    const headers = new Headers(init?.headers);
    if (token) headers.set('Authorization', `Bearer ${token}`);
    const deadline = new AbortController();
    const requestSignal = AbortSignal.any([signal, deadline.signal]);
    let timer;
    const clear = () => clearTimeout(timer);
    const arm = (ms, phase) => {
      clear();
      timer = setTimeout(() => deadline.abort(new Error('A2A ' + phase + ' timeout')), ms);
      timer.unref();
    };
    // A blocking SendMessage may legitimately have no headers until the
    // entire job finishes. Only the overall deadline bounds that wait.
    if (!init?.method || streaming) arm(config.connectTimeoutMs ?? 30000, 'connection');
    requestSignal.addEventListener('abort', clear, { once: true });
    try {
      const response = await fetch(url, { ...init, headers, signal: requestSignal, redirect: 'error' });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error(`A2A HTTP ${response.status}`);
      }
      let bytes = 0;
      const idle = () => arm(config.idleTimeoutMs ?? 300000, 'idle');
      idle();
      const limited = response.body.pipeThrough(new TransformStream({
        transform(chunk, controller) {
          bytes += chunk.byteLength;
          if (bytes > 4 * 1024 * 1024) { clear(); throw new Error('A2A response too large'); }
          idle();
          controller.enqueue(chunk);
        },
        flush: clear, cancel: clear,
      }));
      return new Response(limited, { headers: response.headers, status: response.status });
    } catch (error) { clear(); throw error; }
  };
}

const terminal = new Set(['TASK_STATE_COMPLETED', 'TASK_STATE_FAILED', 'TASK_STATE_CANCELED', 'TASK_STATE_REJECTED']);

// Check the peer's reply, not just the transport envelope. A standalone
// Message may omit its bindings, but cannot contradict a supplied one.
// Tasks (including every list entry) must always have both identifiers.
function checkedTask(task, { taskId, contextId }) {
  if (!task?.id || !task.contextId || (taskId && task.id !== taskId) ||
      (contextId && task.contextId !== contextId)) {
    throw new Error('A2A task or context mismatch');
  }
  return task;
}

function checkedMessage(message, { taskId, contextId }) {
  if ((taskId && message.taskId && message.taskId !== taskId) ||
      (contextId && message.contextId && message.contextId !== contextId)) {
    throw new Error('A2A task or context mismatch');
  }
  // The SDK also parses an empty object as a Message. A standalone reply
  // completes the whole send, so require an agent message with actual parts.
  if (!message.messageId.trim() || message.role !== Role.ROLE_AGENT ||
      !message.parts.length || message.parts.some(part => !part.content)) {
    throw new Error('Invalid A2A agent message');
  }
  return message;
}

// SDK parsers validate frames individually. A clean HTTP EOF alone does
// not establish that we received a complete A2A lifecycle.
async function consumeStream(events, request, onEvent) {
  let task, state, message = false;
  for await (const frame of events) {
    const event = StreamResponse.toJSON(frame);
    if (message || terminal.has(state)) throw new Error('Unexpected event after A2A stream completion');
    if (!task) {
      if (event.message && request.action === 'send') {
        checkedMessage(frame.payload.value, request);
        message = true;
      } else {
        if (!event.task) throw new Error('Expected an A2A task as the first event');
        task = checkedTask(event.task, request);
        state = task.status?.state;
      }
    } else {
      const update = event.statusUpdate ?? event.artifactUpdate;
      if (update?.taskId !== task.id || update.contextId !== task.contextId) throw new Error('A2A stream update mismatch');
      if (event.statusUpdate) state = update.status?.state;
    }
    await onEvent(event);
  }
  if (!message && !terminal.has(state) && state !== 'TASK_STATE_INPUT_REQUIRED' && state !== 'TASK_STATE_AUTH_REQUIRED') {
    throw new Error('Incomplete A2A stream; check task status before resending');
  }
}

/** @param {{ signal?: AbortSignal, onEvent?: (event: unknown) => unknown, snapshot?: boolean }} [options] */
export async function callAgent(directory, request, { signal, onEvent, snapshot } = {}) {
  const { agent, action, taskId, contextId, text, pageToken, returnImmediately } = request;
  requireA2aAccess(directory);
  const agents = await configuredAgents(directory);
  if (action === 'list') return Object.keys(agents);
  if (!agent || !Object.hasOwn(agents, agent)) throw new Error('Unknown A2A agent; use list to see configured names');
  const config = agents[agent];
  const url = endpoint(config.url);
  const token = config.tokenEnv && process.env[config.tokenEnv];
  if (config.tokenEnv && !token) throw new Error(`Missing A2A credential: ${config.tokenEnv}`);
  if (token && !/^[A-Za-z0-9._~+/-]+=*$/.test(token)) throw new Error('Invalid A2A bearer token');
  if (['get', 'cancel', 'subscribe'].includes(action) && !taskId) throw new Error('taskId is required');
  if (action === 'send' && !text?.trim()) throw new Error('text is required');
  if (request.messageId !== undefined && (typeof request.messageId !== 'string' || !request.messageId.trim())) {
    throw new Error('Expected a nonempty messageId');
  }
  const timeout = AbortSignal.timeout(config.taskTimeoutMs ?? 15 * 60_000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const fetchImpl = scopedFetch(directory, url.origin, token, deadline, config, Boolean(onEvent));
  const cardUrl = url.pathname === '/' ? new URL(AGENT_CARD_PATH, url) : url;
  const response = await fetchImpl(cardUrl, { headers: { 'A2A-Version': A2A_PROTOCOL_VERSION } });
  const raw = await response.json();
  const card = AgentCard.fromJSON(raw);
  if (!card.supportedInterfaces.length) throw new Error('Missing A2A interfaces');
  if (action === 'card') return raw;
  // Preserve the original card (including signatures) for discovery. The
  // SDK otherwise picks the last 1.0 URL per binding, ignoring preference.
  const compatible = card.supportedInterfaces.filter(iface =>
    iface.protocolVersion === A2A_PROTOCOL_VERSION && ['JSONRPC', 'HTTP+JSON'].includes(iface.protocolBinding));
  if (!compatible.length) throw new Error('No supported A2A 1.0 JSONRPC or HTTP+JSON interface');
  const selected = compatible.find(iface => URL.parse(iface.url)?.origin === url.origin);
  if (!selected) throw new Error('Cross-origin A2A interface denied');
  if (card.capabilities?.extensions?.some(extension => extension.required)) {
    throw new Error('Agent requires unsupported A2A extensions');
  }
  const factory = new ClientFactory({
    transports: [new JsonRpcTransportFactory({ fetchImpl }), new RestTransportFactory({ fetchImpl })],
  });
  const client = await factory.createFromAgentCard({ ...card, supportedInterfaces: [selected] });
  const options = { signal: deadline };
  const readTask = async () => Task.toJSON(checkedTask(
    await client.getTask(GetTaskRequest.fromJSON({ id: taskId }), options), request));
  switch (action) {
    case 'get':
      return readTask();
    case 'cancel':
      return Task.toJSON(checkedTask(await client.cancelTask(CancelTaskRequest.fromJSON({ id: taskId }), options), request));
    case 'tasks': {
      const page = await client.listTasks(ListTasksRequest.fromJSON({ contextId, pageToken, historyLength: 0 }), options);
      for (const task of page.tasks) checkedTask(task, { contextId });
      // Protobuf JSON omits default values, but these fields are required even on the last/empty page.
      return { tasks: [], nextPageToken: '', pageSize: 0, totalSize: 0, ...ListTasksResponse.toJSON(page) };
    }
    case 'send':
    case 'subscribe': {
      const params = action === 'send' && SendMessageRequest.fromJSON({
        message: { messageId: request.messageId ?? randomUUID(), role: 'ROLE_USER', parts: [{ text }], taskId, contextId },
        configuration: { acceptedOutputModes: ['text/plain'], returnImmediately, historyLength: 0 },
      });
      if (action === 'send' && !onEvent) {
        const result = await client.sendMessage(params, options);
        return 'messageId' in result
          ? { message: Message.toJSON(checkedMessage(result, request)) }
          : { task: Task.toJSON(checkedTask(result, request)) };
      }
      if (!card.capabilities?.streaming || !onEvent) throw new Error('A2A streaming unavailable');
      const events = action === 'send' ? client.sendMessageStream(params, options)
        : client.resubscribeTask(SubscribeToTaskRequest.fromJSON({ id: taskId }), options);
      await consumeStream(events, request, onEvent);
      // A status frame doesn't contain the artifact. Use the same authenticated
      // peer and overall deadline, without rediscovering or switching peers.
      if (action === 'subscribe' && snapshot) return readTask();
      return;
    }
    default: throw new Error('Unknown A2A action');
  }
}
