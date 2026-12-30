import { randomUUID } from 'node:crypto';
import { validateRequest } from './request.mjs';
import { configuredAgents, endpoint, maxResponseBytes, requireA2aAccess } from './settings.mjs';
import {
  A2A_PROTOCOL_VERSION, AGENT_CARD_PATH, AgentCard, AgentInterface, CancelTaskRequest, GetTaskRequest, ListTasksRequest, ListTasksResponse,
  Message, Role, SendMessageRequest, StreamResponse, SubscribeToTaskRequest, Task, TaskState,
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
          if (bytes > maxResponseBytes) { clear(); throw new Error('A2A response too large'); }
          idle();
          controller.enqueue(chunk);
        },
        flush: clear, cancel: clear,
      }));
      return new Response(limited, { headers: response.headers, status: response.status });
    } catch (error) { clear(); throw error; }
  };
}

const terminal = new Set([
  TaskState.TASK_STATE_COMPLETED, TaskState.TASK_STATE_FAILED, TaskState.TASK_STATE_CANCELED, TaskState.TASK_STATE_REJECTED,
]);

function hasTextParts(value) {
  return value?.parts.length && value.parts.every(part => part.content?.$case === 'text');
}

function checkArtifact(artifact) {
  if (!hasTextParts(artifact)) throw new Error('Invalid A2A text artifact');
}

function checkMessageBinding(message, { taskId, contextId }) {
  if ((taskId && message.taskId && message.taskId !== taskId) ||
      (contextId && message.contextId && message.contextId !== contextId)) {
    throw new Error('A2A task or context mismatch');
  }
}

function checkedState(status, binding) {
  // The SDK maps missing and unknown enum values to UNSPECIFIED and UNRECOGNIZED.
  if (!status || status.state <= TaskState.TASK_STATE_UNSPECIFIED) throw new Error('Invalid A2A task state');
  if (status.message) {
    checkMessageBinding(status.message, binding);
    if (!hasTextParts(status.message)) throw new Error('Invalid A2A status message');
  }
  return status.state;
}

// Check the peer's reply, not just the transport envelope. A standalone
// Message may omit its bindings, but cannot contradict a supplied one.
// Tasks (including every list entry) must always have both identifiers.
function checkedTask(task, { taskId, contextId }) {
  if (!task?.id || !task.contextId || (taskId && task.id !== taskId) ||
      (contextId && task.contextId !== contextId)) {
    throw new Error('A2A task or context mismatch');
  }
  checkedState(task.status, { taskId: task.id, contextId: task.contextId });
  for (const artifact of task.artifacts) checkArtifact(artifact);
  return task;
}

function checkedMessage(message, binding) {
  checkMessageBinding(message, binding);
  // The SDK also parses an empty object as a Message. A standalone reply
  // completes the whole send, so require an agent message with actual parts.
  if (!message.messageId.trim() || message.role !== Role.ROLE_AGENT || !hasTextParts(message)) {
    throw new Error('Invalid A2A agent message');
  }
  return message;
}

// SDK parsers validate frames individually. A clean HTTP EOF alone does
// not establish that we received a complete A2A lifecycle.
async function consumeStream(events, request, onEvent) {
  let task, state, message = false;
  for await (const frame of events) {
    const payload = frame.payload;
    if (message || terminal.has(state)) throw new Error('Unexpected event after A2A stream completion');
    if (!task) {
      if (payload?.$case === 'message' && request.action === 'send') {
        checkedMessage(payload.value, request);
        message = true;
      } else {
        if (payload?.$case !== 'task') throw new Error('Expected an A2A task as the first event');
        task = checkedTask(payload.value, request);
        state = task.status.state;
      }
    } else {
      if ((payload?.$case !== 'statusUpdate' && payload?.$case !== 'artifactUpdate') ||
          payload.value.taskId !== task.id || payload.value.contextId !== task.contextId) {
        throw new Error('A2A stream update mismatch');
      }
      if (payload.$case === 'statusUpdate') state = checkedState(payload.value.status, payload.value);
      else checkArtifact(payload.value.artifact);
    }
    await onEvent(StreamResponse.toJSON(frame));
  }
  if (!message && !terminal.has(state) && state !== TaskState.TASK_STATE_INPUT_REQUIRED && state !== TaskState.TASK_STATE_AUTH_REQUIRED) {
    throw new Error('Incomplete A2A stream; check task status before resending');
  }
  return { contextId: task?.contextId, state };
}

// The SDK otherwise picks the last 1.0 URL per binding, ignoring preference.
function selectInterface(interfaces, origin) {
  let crossOrigin = false;
  for (const entry of interfaces) {
    // Decode separately: the SDK dereferences null entries and coerces URLs.
    if (typeof entry?.url !== 'string' || entry.url !== entry.url.trim()) continue;
    try {
      const iface = AgentInterface.fromJSON(entry);
      if (iface.protocolVersion !== A2A_PROTOCOL_VERSION || !['JSONRPC', 'HTTP+JSON'].includes(iface.protocolBinding)) continue;
      // REST appends method paths. Pass the checked URL, not the raw spelling.
      const url = endpoint(iface.url, iface.protocolBinding === 'JSONRPC');
      if (url.origin === origin) return { ...iface, url: url.href };
      crossOrigin = true;
    } catch { continue; }
  }
  if (crossOrigin) throw new Error('Cross-origin A2A interface denied');
  throw new Error('No supported A2A 1.0 JSONRPC or HTTP+JSON interface');
}

/** @param {{ signal?: AbortSignal, onEvent?: (event: unknown) => unknown, snapshot?: boolean, historyLength?: number }} [options] */
export async function callAgent(directory, request, { signal, onEvent, snapshot, historyLength } = {}) {
  requireA2aAccess(directory);
  const { agent, action, taskId, contextId, text, pageToken, returnImmediately } = validateRequest(request);
  const agents = await configuredAgents(directory);
  if (action === 'list') return Object.keys(agents);
  if (!Object.hasOwn(agents, agent)) throw new Error('Unknown A2A agent; use list to see configured names');
  const config = agents[agent];
  const url = endpoint(config.url);
  const token = config.tokenEnv && process.env[config.tokenEnv];
  if (config.tokenEnv && !token) throw new Error(`Missing A2A credential: ${config.tokenEnv}`);
  if (token && !/^[A-Za-z0-9._~+/-]+=*$/.test(token)) throw new Error('Invalid A2A bearer token');
  const timeout = AbortSignal.timeout(config.taskTimeoutMs ?? 15 * 60_000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const fetchImpl = scopedFetch(directory, url.origin, token, deadline, config, Boolean(onEvent));
  const cardUrl = url.pathname === '/' ? new URL(AGENT_CARD_PATH, url) : url;
  const response = await fetchImpl(cardUrl, { headers: { 'A2A-Version': A2A_PROTOCOL_VERSION } });
  const raw = await response.json();
  const interfaces = raw?.supportedInterfaces ?? raw?.supported_interfaces;
  if (!Array.isArray(interfaces) || !interfaces.length) throw new Error('Missing A2A interfaces');
  if (action === 'card') return raw;
  const selected = selectInterface(interfaces, url.origin);
  const card = AgentCard.fromJSON({ ...raw, supportedInterfaces: [selected] });
  if (card.capabilities?.extensions?.some(extension => extension.required)) {
    throw new Error('Agent requires unsupported A2A extensions');
  }
  const factory = new ClientFactory({
    transports: [new JsonRpcTransportFactory({ fetchImpl }), new RestTransportFactory({ fetchImpl })],
  });
  const client = await factory.createFromAgentCard(card);
  const options = { signal: deadline };
  const readTask = async (limit, stream) => {
    const result = await client.getTask(GetTaskRequest.fromJSON({ id: taskId, historyLength: limit }), options);
    checkedTask(result, { taskId, contextId: stream?.contextId ?? contextId });
    // A paused task can resume between the stream and GetTask, but a terminal verdict cannot change.
    if (terminal.has(stream?.state) && result.status.state !== stream.state) throw new Error('A2A task state mismatch');
    return result;
  };
  switch (action) {
    case 'get':
      return Task.toJSON(await readTask(historyLength));
    case 'cancel':
      // CancelTask takes only an ID. Check the caller's context before this
      // irreversible request, then validate the returned task as usual.
      if (contextId) await readTask(0);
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
      const stream = await consumeStream(events, request, onEvent);
      // A status frame doesn't contain the artifact. Use the same authenticated
      // peer and overall deadline, without rediscovering or switching peers.
      if (action === 'subscribe' && snapshot) return Task.toJSON(await readTask(historyLength, stream));
      return;
    }
    default: throw new Error('Unknown A2A action');
  }
}
