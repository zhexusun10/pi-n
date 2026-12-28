// Bundled into a fresh client closure in the *existing* main WebView. Never
// replace window.fetch, the app's operation session, IPC, or the server.
import { graphApi } from '../../src/services/backend/graph';
import { createDesktopTerminal, resizeDesktopTerminal, subscribeDesktopTerminalEvents,
  writeDesktopTerminal } from '../../src/services/desktopTerminal';
import { BROWSER_API_MEDIA_TYPE } from '../../src/services/apiContract.generated';

export const trace = [];
const sequence = ['operation_epoch', 'save_graph', 'operation_status', 'snapshot'];
let origin, project, token, runId;
let refused = false;

// Lexically injected only into this bundle by probeExpression. Stop before
// dispatch on any surprise, even if a client regression would retry a write.
export async function observed(url, init) {
  const command = sequence[trace.length];
  const headers = new Headers(init.headers);
  const operation = headers.get('X-Pi-N-Operation');
  const body = JSON.parse(init.body);
  if (!command || url !== origin + '/api/' + command || init.method !== 'POST' ||
      headers.get('Content-Type') !== BROWSER_API_MEDIA_TYPE ||
      !headers.get('X-Pi-N-Request-Id') ||
      (command === 'save_graph' ? !operation?.startsWith(trace[0].instance + ':') : operation) ||
      (command === 'save_graph' && ('runId' in body || body.config?.repository !== project ||
        body.config?.autoApprove !== false || body.config?.model !== 'test/unused')) ||
      (command === 'operation_status' && body.operationId !== token) ||
      (command === 'snapshot' && (!runId || body.runId !== runId))) {
    refused = true;
    throw new Error('Unexpected dispatch');
  }
  const row = { command, operation, request: headers.get('X-Pi-N-Request-Id') };
  trace.push(row);
  const response = await globalThis.fetch(url, { ...init, redirect: 'error' });
  row.instance = response.headers.get('X-Pi-N-Instance');
  row.status = response.status;
  if (row.status !== 200 || !row.instance || row.instance !== trace[0].instance ||
      response.headers.get('X-Pi-N-Request-Id') !== row.request || response.headers.get('X-Pi-N-Replayed') !== '0') {
    throw new Error('Unconfirmed request, instance or replay');
  }
  const { result } = await response.clone().json();
  if (command === 'operation_epoch' && result !== null) throw new Error('Unexpected epoch body');
  if (command === 'save_graph') {
    token = operation;
    runId = row.run = result.runId;
    // Like check-project-binding.mjs: drop only the acknowledged reply.
    throw new TypeError('Synthetic lost save_graph response');
  }
  if (command === 'operation_status') {
    row.lookup = body.operationId;
    row.echo = result.operationId;
    row.state = result.state;
    row.run = result.outcome?.runId ?? result.response?.body?.result?.runId;
  }
  if (command === 'snapshot') {
    row.named = body.runId;
    row.run = result.runId;
  }
  return response;
}

export async function firstWrite(expectedOrigin, repository) {
  origin = expectedOrigin;
  project = repository;
  const draft = await graphApi.saveGraph({ nodes: [{ id: 'worker', task: 'unused' }], edges: [] },
    { repository, model: 'test/unused', autoApprove: false, maxParallel: 2, maxFeedback: 1 }, undefined, '10b offline draft');
  if (refused) throw new Error('Unexpected dispatch attempt');
  return { trace, run: draft.runId, repository: draft.config.repository, approved: draft.approved };
}

export async function terminal(workspace) {
  let output = '', exits = 0, code;
  const sessions = new Set();
  const unsubscribe = await subscribeDesktopTerminalEvents({
    onOutput(event) { sessions.add(event.sessionId); output += new TextDecoder().decode(event.data); },
    onExit(event) { sessions.add(event.sessionId); exits++; code = event.exitCode; },
  });
  try {
    const session = await createDesktopTerminal(workspace, 80, 24);
    const { sessionId, shell, cwd, ptyBackend } = session;
    if (ptyBackend !== 'conpty' || !/^(pwsh|powershell)$/i.test(shell) || cwd !== workspace) {
      throw new Error('Unexpected shell or project');
    }
    await resizeDesktopTerminal(sessionId, 94, 30);
    // The echo of this command cannot contain the computed marker.
    await writeDesktopTerminal(sessionId, "[Console]::WriteLine('PIN-' + (137*23)); exit 0\\r");
    for (let i = 0; !exits && i < 200; i++) await new Promise(resolve => setTimeout(resolve, 100));
    const markers = output.split('PIN-3151').length - 1;
    if (sessions.size !== 1 || !sessions.has(sessionId) || exits !== 1 || code !== 0 || markers !== 1) {
      throw new Error('Missing or ambiguous ConPTY evidence');
    }
    return { ptyBackend, shell, markers, exits, code };
  } finally { unsubscribe(); }
}
