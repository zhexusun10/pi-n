import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { agent, ndJsonStream, RequestError } from '@agentclientprotocol/sdk/unstable';
import { agent as agentV2, agentProtocolRouter, assertSupportedMcpServers } from '@agentclientprotocol/sdk/experimental/v2/unstable';
import { z } from 'zod';
import pkg from '../../package.json' with { type: 'json' };
import { resolveAgentDir } from '../agent-dir.mjs';
import { enabledSettings, trackConnection } from './runtime.mjs';

const args = process.argv.slice(3);
const trusted = args.includes('--trust-project');
if (args.some(arg => arg !== '--trust-project')) {
  throw new Error('Usage: node engine/entrypoint.mjs acp [--trust-project] [--t3-config] | acp --add-to-t3');
}

function project(path) {
  if (isAbsolute(path) && statSync(path, { throwIfNoEntry: false })?.isDirectory()) return realpathSync(path);
  throw RequestError.invalidParams(undefined, 'cwd must be an existing absolute directory');
}

// Never bind ACP imports or forks to an enclosing workbench Run.
delete process.env.PI_N_ACTIVE_RUN_ID;
const directory = join(resolveAgentDir(), 'acp-sessions');
const plannerDirectory = join(resolveAgentDir(), 'acp-planner-sessions');
mkdirSync(directory, { recursive: true, mode: 0o700 });
const sessions = new Map();
let notices = false;
let loggedOut = false;
function session(id) {
  const current = sessions.get(id);
  if (!current || current.closed) throw RequestError.sessionNotFound(id);
  return current;
}
async function close(id) {
  const current = sessions.get(id);
  if (!current) return {};
  // Concurrent closes must all wait for the final updates before replying.
  try { await current.close(); }
  finally { if (sessions.get(id) === current) sessions.delete(id); }
  return {};
}

const mcp = { stdio: {}, http: {} };
const info = { name: 'pi-n', title: 'Piⁿ', version: pkg.version };
const providers = ['openai-codex', 'openai', 'anthropic'];
const invalid = message => RequestError.invalidParams(undefined, message);

function requireAccess() {
  if (loggedOut) throw RequestError.authRequired(undefined, 'Reconnect after terminal sign-in');
  enabledSettings();
}

function sessionServers(servers = []) {
  // V1 stdio is untagged. Validate both versions before opening a session
  // or replacing a live worker, then forward only the worker's MCP fields.
  const typed = servers.map(server => server.type === undefined ? { ...server, type: 'stdio' } : server);
  assertSupportedMcpServers(typed, mcp);
  return typed.map(server => {
    const { type, name } = server;
    // Match Pi's MCP name and transport constraints before admitting a
    // session. Loading the worker's full SDK here would penalize every probe.
    if (!/^[A-Za-z0-9_-]+$/.test(name)) throw invalid('Invalid MCP server name');
    if (type === 'http') {
      if (!['http:', 'https:'].includes(URL.parse(server.url)?.protocol)) throw invalid('Expected an HTTP or HTTPS MCP URL');
      return { type, name, url: server.url, headers: server.headers ?? [] };
    }
    if (!isAbsolute(server.command)) throw invalid('Expected absolute MCP command');
    return { name, command: server.command, args: server.args ?? [], env: server.env ?? [] };
  });
}

function openV2(ctx) {
  const { params } = ctx;
  if (params.replayFrom && params.replayFrom.type !== 'start') throw invalid('Only replay from start is supported');
  const ids = params.configOptions?.map(o => o.configId) ?? [];
  if (new Set(ids).size !== ids.length) throw invalid('Duplicate initial config option');
  return open(ctx, true);
}

async function open({ params, client, method, signal }, v2 = false) {
  requireAccess();
  if (params.systemPrompt || params.additionalDirectories?.length) throw invalid('Unsupported session instructions or roots');
  params = { ...params, mcpServers: sessionServers(params.mcpServers) };
  const cwd = project(params.cwd);
  const fork = method === 'session/fork';
  const probe = method === 'session/options';
  const create = method === 'session/new' || (probe && params.sessionId == null);
  const { Session } = v2 ? await import('./v2.mjs') : await import('./session.mjs');
  const previous = !create && sessions.get(params.sessionId);
  if (previous && (previous.closed || previous.cwd !== cwd)) throw RequestError.sessionNotFound(params.sessionId);
  if (v2 && previous && !fork) {
    if (!previous.availableCommands) throw invalid('Session is opening');
    if (probe) return previous.selection();
    return previous.resume(params);
  }
  let transcript, file, plannerFile;
  let id = create ? randomUUID() : params.sessionId;
  let mode = 'direct';
  if (!create) {
    if (fork && v2 && (previous?.active || previous?.syncing || previous?.mode === 'compile')) throw invalid('Only idle Direct sessions can be forked');
    if (fork && params.cursorId != null && (!v2 || params.cursorId !== previous?.cursorId)) throw invalid('Only the latest end cursor is supported');
    const { findAcpTranscript, readAcpTranscript } = await import('../pi-transcript-compat.ts');
    // Never interpret a client-supplied sessionId as a path or a prefix.
    file = findAcpTranscript(cwd, params.sessionId, directory);
    plannerFile = findAcpTranscript(cwd, params.sessionId, plannerDirectory);
    if (!file && !plannerFile) throw RequestError.sessionNotFound(params.sessionId);
    // A live v2 Direct session can replay and advertise a fork cursor even
    // when Compile wrote more recently. Use timestamps only for cold restores.
    if (v2 && previous && file) mode = previous.mode;
    else if (plannerFile && (!file || statSync(plannerFile).mtimeMs > statSync(file).mtimeMs)) mode = 'compile';
    if (fork && mode === 'compile') throw RequestError.invalidParams(undefined, 'Compile sessions cannot be forked');
    if (!fork && !probe && previous) {
      if (previous.turn) throw invalid('Cannot reload a running session');
      await close(params.sessionId);
    }
    if (fork) {
      const { forkAcpTranscript } = await import('../pi-history-compat.ts');
      const forked = await forkAcpTranscript(file, { cwd, id, directory });
      file = forked.file;
      id = forked.id;
      plannerFile = undefined;
    }
    transcript = readAcpTranscript(mode === 'compile' ? plannerFile : file, id, cwd);
  }
  if (signal.aborted || loggedOut) throw RequestError.requestCancelled();
  if (sessions.has(id)) throw RequestError.invalidParams(undefined, 'Session already opening');
  const current = new Session({ id, directory, cwd, mode, file, plannerDirectory, plannerFile, v2, notices: v2 || notices,
    trusted, mcpServers: params.mcpServers }, client);
  if (probe) return current.open(transcript, params);
  sessions.set(id, current);
  try {
    const setup = await current.open(transcript, v2 ? params : method === 'session/load');
    if (signal.aborted || sessions.get(id) !== current) throw RequestError.requestCancelled();
    if (v2 && method === 'session/resume') return await current.resume(params, transcript);
    return create || fork ? { sessionId: id, ...setup } : setup;
  } catch (error) {
    if (sessions.get(id) === current) await close(id);
    throw error;
  }
}

const v1 = agent({ name: 'pi-n' })
  .onRequest('initialize', ({ params }) => {
    if (params.protocolVersion < 1) throw RequestError.unsupportedProtocolVersion(params.protocolVersion, [1]);
    notices = Boolean(params.clientCapabilities?.session?.notices);
    return {
      protocolVersion: 1, agentInfo: info,
      agentCapabilities: {
        loadSession: true, promptCapabilities: { image: true, embeddedContext: true }, mcpCapabilities: { http: true },
        sessionCapabilities: { list: {}, resume: {}, fork: {}, close: {} },
      },
      authMethods: params.clientCapabilities?.auth?.terminal ? providers.map(provider => ({
        type: 'terminal', id: provider, name: `Piⁿ · ${provider}`, args: ['login', provider],
      })) : [],
    };
  })
  .onRequest('session/new', open)
  .onRequest('session/load', open)
  .onRequest('session/resume', open)
  .onRequest('session/fork', open)
  .onRequest('session/set_mode', async ({ params }) => {
    const current = session(params.sessionId);
    const { configOptions } = current.configure({ configId: 'mode', value: params.modeId });
    await current.update({ sessionUpdate: 'current_mode_update', currentModeId: current.mode });
    await current.update({ sessionUpdate: 'config_option_update', configOptions });
    return {};
  })
  .onRequest('session/set_model', z.object({ sessionId: z.string(), modelId: z.string() }), async ({ params }) => {
    const current = session(params.sessionId);
    const { configOptions } = current.configure({ configId: 'model', value: params.modelId });
    await current.update({ sessionUpdate: 'config_option_update', configOptions });
    return {};
  })
  .onRequest('session/prompt', ({ params, signal }) => session(params.sessionId).prompt(params.prompt, signal));

const v2 = agentV2({ name: 'pi-n' })
  .onRequest('initialize', ({ params }) => ({
    protocolVersion: 2, info,
    capabilities: { session: { prompt: { image: {}, embeddedContext: {} }, mcp, fork: {}, options: {} } },
    authMethods: params.capabilities?.auth?.terminal ? providers.map(methodId => ({
      type: 'terminal', methodId, name: `Piⁿ · ${methodId}`, args: ['login', methodId],
    })) : [],
  }))
  // Terminal methods run as separate interactive processes, never over RPC.
  .onRequest('auth/login', () => { throw invalid('Run the advertised login command in a terminal'); })
  .onRequest('auth/logout', async () => {
    // End this client's access, not the workbench's shared provider logins.
    loggedOut = true;
    await Promise.all([...sessions.keys()].map(close));
    return {};
  })
  .onRequest('session/options', openV2)
  .onRequest('session/new', openV2)
  .onRequest('session/resume', openV2)
  .onRequest('session/fork', openV2)
  .onRequest('session/prompt', ({ params, signal }) => session(params.sessionId).submit(params, signal));

for (const app of [v1, v2]) {
  app.onRequest('session/close', ({ params }) => close(params.sessionId))
    .onRequest('session/set_config_option', ({ params }) => session(params.sessionId).configure(params))
    .onNotification('session/cancel', ({ params }) => sessions.get(params.sessionId)?.cancel())
    .onRequest('session/list', async ({ params }) => {
      requireAccess();
      const { listAcpTranscripts } = await import('../pi-transcript-compat.ts');
      const cwd = params.cwd == null ? undefined : project(params.cwd);
      const history = await listAcpTranscripts(directory, cwd);
      if (statSync(plannerDirectory, { throwIfNoEntry: false })) history.push(...await listAcpTranscripts(plannerDirectory, cwd));
      const latest = new Map();
      for (const item of history.sort((a, b) => b.modified - a.modified)) if (!latest.has(item.id)) latest.set(item.id, item);
      return { sessions: [...latest.values()].map(({ id, cwd, name, firstMessage, modified }) => ({
        sessionId: id, cwd, title: name || firstMessage.slice(0, 100), updatedAt: modified.toISOString(),
      })) };
    });
}

const router = agentProtocolRouter().withV1(v1).withV2(v2);
const connection = router.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
const stop = () => connection.close();
const untrack = trackConnection(sessions, stop);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, stop);
await connection.closed;
untrack();
await Promise.all([...sessions.keys()].map(close));
