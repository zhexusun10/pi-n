import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import test from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { RadiusAccess, radiusHostUrl, radiusToken } from '../engine/radius/remote.mjs';

const origin = 'https://workbench.example.org';
const owner = { user: 'usr_owner', org: 'org_owner' };
const principal = { kind: 'user', id: owner.user, organization_id: owner.org };
const mediaType = 'application/vnd.pi-n.test+json';
const build = async () => mediaType;
function workbench(t, port = 1421) {
  const root = mkdtempSync(join(tmpdir(), 'pi-n-radius-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { port, mediaType, settings: join(root, 'radius.json') };
}

test('Radius labels the host without changing the registered server ID', () => {
  const id = randomUUID();
  const url = radiusHostUrl(id, '工作站 A');
  assert.equal(new URL(url.href).searchParams.get('name'), 'Piⁿ - 工作站 A');
  const renamed = radiusHostUrl(id, '🖥'.repeat(64));
  assert.equal(renamed.pathname, url.pathname);
  assert.equal(renamed.searchParams.get('name'), 'Piⁿ - ' + '🖥'.repeat(57));
});

test('Radius credentials stay with the built-in OAuth provider, not API keys or model overrides', async () => {
  let method = 'api_key', resolutions = 0;
  const signal = AbortSignal.timeout(5000);
  const adapter = { withRuntime({ modelsPath, refreshOnCreate }, use) {
    assert.equal(modelsPath, null);
    assert.equal(refreshOnCreate, false);
    return use({
      checkAuth: async id => { assert.equal(id, 'radius'); return { type: method }; },
      getAuth: async () => { resolutions++; return { source: 'OAuth', auth: { apiKey: 'private' } }; },
    });
  } };
  assert.equal(await radiusToken(adapter, () => new Set(), signal), undefined);
  method = 'oauth';
  assert.equal(await radiusToken(adapter, () => new Set(['radius']), signal), undefined);
  assert.equal(resolutions, 0);
  assert.equal(await radiusToken(adapter, () => new Set(), signal), 'private');
});

test('Radius waits for a matching build, and disable fences an outstanding login', async t => {
  const target = workbench(t);
  writeFileSync(target.settings, JSON.stringify({ enabled: 'true' }));
  const stale = new RadiusAccess(() => assert.fail(), { workbench: target, build: async () => 'old' });
  assert.equal(stale.view().enabled, false);
  stale.configure(true);
  await t.waitFor(() => assert.deepEqual(stale.view(), { enabled: true, status: 'build' }));
  stale.configure(false);
  const pending = Promise.withResolvers();
  let dials = 0;
  const access = new RadiusAccess(() => pending.promise, {
    workbench: target, identity: async () => owner, build, connect() { dials++; },
  });
  assert.equal(access.view().enabled, false);
  assert.equal(access.configure(true).status, 'connecting');
  await new Promise(resolve => setImmediate(resolve));
  await access.configure(false);
  pending.resolve('private');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(dials, 0);
  assert.deepEqual(access.view(), { enabled: false, status: 'off' });
  assert.throws(() => access.configure('true'));
  assert.throws(() => new RadiusAccess(() => {}, { workbench: { ...target, port: '1421' } }));
});

function frame(id, type, content = '') {
  return Buffer.concat([Buffer.from([2, type]), Buffer.from(id.replaceAll('-', ''), 'hex'), Buffer.from(content)]);
}

async function setup(t, handler, verifyClient) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  const relay = new WebSocketServer({ port: 0, host: '127.0.0.1', verifyClient });
  relay.on('headers', lines => lines.push('x-radius-origin: ' + origin));
  await Promise.all([once(server, 'listening'), once(relay, 'listening')]);
  let person = owner;
  let attempts = 0;
  const target = workbench(t, server.address().port);
  const make = () => new RadiusAccess(async () => 'test-token', {
    workbench: target, build, identity: async () => person,
    connect(id, token, replace) {
      assert.equal(token, 'test-token');
      attempts++;
      const { search } = radiusHostUrl(id, 'test', replace);
      return new WebSocket('ws://127.0.0.1:' + relay.address().port + '/' + search, 'pi-server.host.v6');
    },
  });
  const access = make();
  t.after(() => {
    access.stop();
    for (const ws of relay.clients) ws.terminate();
    relay.close();
    server.closeAllConnections();
    server.close();
  });
  const connection = once(relay, 'connection');
  access.configure(true);
  const [ws] = await connection;
  const messages = [];
  ws.on('message', (bytes, binary) => messages.push(binary ? bytes : JSON.parse(bytes)));
  await t.waitFor(() => assert.equal(access.view().status, 'online'));
  assert.ok(!JSON.stringify(access.view()).includes('test-token'));
  assert.match(access.view().url, /^https:\/\/radius\.earendil\.com\/pi\/org_owner\//);
  const open = (request, extra) => {
    const connection_id = randomUUID();
    ws.send(JSON.stringify({ version: 2, type: 'connection_open', connection_id, public_origin: origin,
      kind: 'http', principal, request, ...extra }));
    return connection_id;
  };
  return { access, relay, ws, open, messages, make, target, signIn(value) { person = value; }, attempts: () => attempts };
}

test('Radius relay admits only owner requests for this origin and excludes internal and forwarded routes', async t => {
  let requests = 0;
  const { open, messages } = await setup(t, (_, res) => { requests++; res.end(); });
  const page = { method: 'GET', path: '/', headers: [] };
  const rejected = [
    ...[{ principal: undefined }, { principal: { ...principal, joining: true } },
      { principal: { ...principal, organization_id: 'other' } }, { principal: { ...principal, id: 'other' } },
      { principal: { ...principal, kind: 'service_account' } }, { public_origin: 'https://other.test' },
      { forward: 'ssh' }, { kind: 'ws' }].map(extra => open(page, extra)),
    ...['/ambient/hook', '/internal/planner/rpc', '//host/', '/api/snapshot'].map(path => open({ ...page, path })),
    ...[[], [['origin', 'https://other.test']], [['origin', origin], ['origin', origin]]].map(headers =>
      open({ method: 'POST', path: '/api/bootstrap', headers: [...headers, ['content-type', mediaType]] })),
  ];
  await t.waitFor(() => assert.equal(messages.length, rejected.length));
  assert.deepEqual(messages.map(m => m.connection_id), rejected);
  assert.ok(messages.every(m => m.type === 'connection_close' && m.code === 1008));
  assert.equal(requests, 0);
});

test('Radius keeps operation headers and streams responses under credit, without forwarding credentials', async t => {
  const received = Promise.withResolvers();
  const { open, ws, messages, access } = await setup(t, async (req, res) => {
    const chunks = [];
    for await (const bytes of req) chunks.push(bytes);
    received.resolve({ headers: req.headers, text: Buffer.concat(chunks).toString() });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'local', 'X-Pi-N-Instance': 'epoch' });
    res.end('123456');
  });
  const id = open({ method: 'POST', path: '/api/start_direct', headers: [
    ['Origin', origin], ['Content-Type', mediaType], ['X-Pi-N-Operation', 'op'], ['Cookie', 'owner'],
    ['Authorization', 'private'], ['X-Pi-N-Relay', 'fake'], ['Host', 'other'], ['X-Pi-N-Request-Id', 'id'],
  ] }, { window: 3 });
  ws.send(frame(id, 1, '{}'));
  ws.send(frame(id, 3));
  await t.waitFor(() => assert.equal(messages.length, 3));
  const { text, headers } = await received.promise;
  assert.equal(text, '{}');
  assert.equal(headers.authorization, undefined);
  assert.equal(headers.cookie, undefined);
  assert.equal(headers['x-pi-n-relay'], 'radius');
  assert.equal(headers.origin, 'http://' + headers.host);
  assert.equal(headers['x-pi-n-operation'], 'op');
  assert.equal(headers['x-pi-n-request-id'], 'id');
  assert.equal(messages[0].bytes, 2);
  assert.equal(messages[1].status, 200);
  const response = Object.fromEntries(messages[1].headers);
  assert.equal(response['set-cookie'], undefined);
  assert.equal(response['x-pi-n-instance'], 'epoch');
  assert.deepEqual(messages[2], frame(id, 1, '123'));
  ws.send(JSON.stringify({ version: 2, type: 'credit', connection_id: id, bytes: 3 }));
  await t.waitFor(() => assert.equal(messages.length, 5));
  assert.deepEqual(messages.slice(3), [frame(id, 1, '456'), frame(id, 3)]);
  const closed = once(ws, 'close');
  await access.configure(false);
  await closed;
  assert.equal(access.view().status, 'off');
});

test('Radius persists opt-in and per-account bookmarks but never credentials', async t => {
  const { access, make, target, signIn } = await setup(t, (_, res) => res.end());
  const original = access.view().url;
  access.stop();
  const next = make();
  try {
    await t.waitFor(() => assert.equal(next.view().url, original));
    next.credentialsChanging(true);
    signIn(undefined);
    next.credentialsChanging(false);
    await t.waitFor(() => assert.deepEqual(next.view(), { enabled: true, status: 'login' }));
    signIn({ ...owner, user: 'another' });
    next.credentialsChanging(false);
    await t.waitFor(() => assert.equal(next.view().status, 'online'));
    assert.notEqual(next.view().url, original);
    signIn(owner);
    next.credentialsChanging(false);
    await t.waitFor(() => assert.equal(next.view().url, original));
    next.configure(false);
    assert.equal(make().view().enabled, false);
    assert.doesNotMatch(readFileSync(target.settings, 'utf8'), /test-token|usr_owner|org_owner/);
  } finally { next.stop(); }
});

test('Radius waits after replacement until it holds the registration again', { timeout: 12000 }, async t => {
  const claims = [];
  const { access, ws, relay } = await setup(t, (_, res) => res.end(), ({ req }, done) => {
    claims.push(new URL(req.url, origin).searchParams.get('replace'));
    if (claims.length === 2) return done(false, 409);
    done(true);
  });
  const url = access.view().url;
  ws.close(1012, 'Server host replaced');
  await t.waitFor(() => assert.equal(claims.length, 3), { timeout: 6500 });
  await t.waitFor(() => assert.equal(access.view().url, url));
  assert.deepEqual(claims, ['1', null, null]);
  for (const socket of relay.clients) socket.close(1012, 'Service restart');
  await t.waitFor(() => assert.equal(claims.length, 4), { timeout: 3500 });
  assert.equal(claims.at(-1), '1');
});

test('Radius closes SSE on network loss and reconnects on the same link', async t => {
  const closed = Promise.withResolvers();
  const { open, ws, messages, access, attempts } = await setup(t, (_, res) => {
    res.on('close', closed.resolve);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: hello\n\n');
  });
  const id = open({ method: 'GET', path: '/api/events', headers: [] });
  ws.send(frame(id, 3));
  await t.waitFor(() => assert.deepEqual(messages[1], frame(id, 1, 'data: hello\n\n')));
  const original = access.view().url;
  ws.terminate();
  await closed.promise;
  await t.waitFor(() => assert.equal(access.view().url, original), { timeout: 4000 });
  assert.equal(attempts(), 2);
});
