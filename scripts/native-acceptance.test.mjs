import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, linkSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fixtureConfig, homeFixture, runFixture } from './fixtures/run-snapshot.ts';
import { RUN_SCHEMA_ID } from './fixtures/run-store.mjs';
import { createContext, runInContext, runInNewContext } from 'node:vm';
import { admit, endpoint, inventory, probeExpression, verifyStore, verifyTrace } from './native-acceptance/evidence.mjs';

const origin = 'http://127.0.0.1:54321';
const instance = '11111111-1111-4111-8111-111111111111';
const runId = '22222222-2222-4222-8222-222222222222';
const project = 'synthetic [测试]';
const expression = probeExpression();

async function fixture(noEpoch = false) {
  const calls = [];
  const snapshot = { ...homeFixture(), ...runFixture(runId, 1), phase: 'draft',
    events: [{ type: 'created', sequence: 1, timestamp: 1 }], config: fixtureConfig({ repository: project }) };
  // Parse both fetched and reconstructed receipt JSON in the client realm,
  // just as the WebView does, rather than importing foreign object prototypes.
  const client = createContext();
  const parse = runInContext('JSON.parse', client);
  class ClientResponse extends Response {
    async json() { return parse(await this.text()); }
  }
  Object.assign(client, {
    __TAURI_INTERNALS__: { invoke(command) { assert.equal(command, 'backend_url'); return Promise.resolve(origin); } },
    crypto, AbortController, AbortSignal, URL, Headers, DOMException, TextDecoder, TextEncoder, setTimeout, clearTimeout,
    Response: ClientResponse, fetch: async (url, init) => {
      const command = url.split('/').at(-1);
      calls.push(command);
      assert.equal(url, origin + '/api/' + command);
      let result = snapshot;
      if (command === 'operation_epoch') result = null;
      if (command === 'operation_status') result = {
        operationId: JSON.parse(init.body).operationId, state: 'completed',
        response: { status: 200, body: { result: snapshot } }, outcome: null,
      };
      return new ClientResponse(JSON.stringify({ result }), { headers: noEpoch ? {} : { 'X-Pi-N-Instance': instance,
        'X-Pi-N-Replayed': '0', 'X-Pi-N-Request-Id': new Headers(init.headers).get('X-Pi-N-Request-Id') } });
    },
  });
  const probe = await runInContext(await expression, client);
  return { calls, write: () => probe.firstWrite(origin, project) };
}

test('offline client: one first write, lost reply, original receipt and named snapshot', async () => {
  const { calls, write } = await fixture();
  const evidence = structuredClone(await write());
  const report = verifyTrace(evidence, project);
  assert.deepEqual(calls, report.sequence);
  assert.equal(calls.filter(c => c === 'save_graph').length, 1);
  assert.equal(report.run, runId);
  assert.equal(report.instance, instance);
  for (const edit of [
    rows => rows.push(rows[1]), rows => { rows[1].operation = rows[1].operation.replace(instance, runId); },
    rows => { rows[2].echo = 'foreign'; }, rows => { rows[2].state = 'unknown'; },
    rows => { rows[3].named = instance; }, rows => { rows[3].instance = runId; },
  ]) {
    const bad = structuredClone(evidence);
    edit(bad.trace);
    assert.throws(() => verifyTrace(bad, project));
  }
});

test('no instance means zero writes', async () => {
  const { calls, write } = await fixture(true);
  await assert.rejects(write());
  assert.deepEqual(calls, ['operation_epoch']);
});

test('synthetic Tauri events: require a computed PTY marker and a single matching exit', async () => {
  for (const mode of ['ok', 'echo', 'foreign', 'double']) {
    const listeners = new Map();
    const commands = [];
    const sessionId = 'ours';
    const ipc = {
      transformCallback: callback => callback,
      async invoke(command, args) {
        if (command === 'plugin:event|listen') return listeners.set(args.event, args.handler).size;
        if (command === 'plugin:event|unlisten') return;
        commands.push(command);
        if (command === 'terminal_create') return { sessionId, cwd: project, shell: 'pwsh', ptyBackend: 'conpty' };
        assert.equal(args.sessionId, sessionId);
        if (command === 'terminal_write') {
          assert.ok(!args.data.includes('PIN-3151') && args.data.endsWith('\\r'));
          const data = btoa(args.data + (mode === 'echo' ? '' : 'PIN-3151'));
          listeners.get('pi-n://terminal-output')({ payload: { sessionId: mode === 'foreign' ? 'other' : sessionId, data } });
          for (let i = 0; i < (mode === 'double' ? 2 : 1); i++) {
            listeners.get('pi-n://terminal-exit')({ payload: { sessionId, exitCode: 0 } });
          }
        }
      },
    };
    const world = { __TAURI_INTERNALS__: ipc, navigator: { platform: 'Win32' }, atob, setTimeout, AbortController,
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: event => listeners.delete(event) } };
    const probe = await runInNewContext(await expression, { ...world, window: world });
    if (mode === 'ok') assert.equal((await probe.terminal(project)).markers, 1);
    else await assert.rejects(probe.terminal(project), /ConPTY evidence/);
    assert.deepEqual(commands, ['terminal_create', 'terminal_resize', 'terminal_write']);
  }
});

test('SQLite counts cannot be replaced by HTTP success or another Run', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec("CREATE TABLE events(sequence INTEGER PRIMARY KEY, run_id, kind); CREATE TABLE operation_receipts(token, run_id, sealed);" +
      "INSERT INTO events(run_id,kind) VALUES('A','created'),('A','workspace_isolation_selected')," +
      "('A','environment_policy_requested'),('A','routed'); INSERT INTO operation_receipts VALUES('t','A',1)");
    const evidence = { run: 'A', trace: [{}, { operation: 't' }] };
    db.exec('PRAGMA user_version=1');
    assert.throws(() => verifyStore(db, evidence), /Not a Piⁿ Run database/);
    db.exec("PRAGMA application_id=0x50494e52; PRAGMA user_version=999");
    assert.throws(() => verifyStore(db, evidence), /Unsupported Piⁿ Run database format/);
    db.exec('PRAGMA user_version=1');
    db.exec("CREATE TABLE transcript_format(id, version, schema_id); INSERT INTO transcript_format VALUES(1,1,'unreviewed')");
    assert.throws(() => verifyStore(db, evidence), /Unsupported Piⁿ Run database schema/);
    db.prepare('UPDATE transcript_format SET schema_id=?').run(RUN_SCHEMA_ID);
    db.exec('UPDATE transcript_format SET version=999');
    assert.throws(() => verifyStore(db, evidence), /Unsupported Piⁿ transcript format/);
    db.exec('UPDATE transcript_format SET version=1');
    assert.deepEqual(verifyStore(db, evidence), { events: 4, created: 1, receipts: 1 });
    for (const change of ["INSERT INTO events(run_id,kind) VALUES('A','created')", "UPDATE events SET run_id='B' WHERE sequence=2",
      "INSERT INTO events(run_id,kind) VALUES('A','approved')", "UPDATE operation_receipts SET run_id='B'", "UPDATE operation_receipts SET sealed=0", "DELETE FROM operation_receipts"]) {
      db.exec('BEGIN; ' + change);
      assert.throws(() => verifyStore(db, evidence));
      db.exec('ROLLBACK');
    }
  } finally { db.close(); }
});

test('only one proved loopback listener from our GUI and new profile', () => {
  const file = '51123\r\n/devtools/browser/' + instance;
  const owner = { address: '127.0.0.1', port: 51123, pid: 10, parent: 7, profile: true };
  assert.equal(endpoint(file, [owner], 7).pid, 10);
  for (const owners of [[], [owner, owner], [{ ...owner, parent: 9 }], [{ ...owner, profile: false }],
    [{ ...owner, address: '0.0.0.0' }]]) assert.throws(() => endpoint(file, owners, 7));
  assert.throws(() => endpoint(file + '?proxy', [owner], 7));
});

test('non-app inventory records empty folders, changed bytes and refuses hard links', t => {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), 'pin-10b [测试] '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'empty'));
  const file = join(dir, 'keep');
  writeFileSync(file, 'A', { flag: 'wx' });
  const initial = inventory(dir);
  assert.equal(initial.length, 3);
  writeFileSync(file, 'B');
  assert.notDeepEqual(inventory(dir), initial);
  linkSync(file, join(dir, 'alias'));
  assert.throws(() => inventory(dir));
});

test('VM gate binds the guest, scenario and both release digests before creating a root', () => {
  const current = { version: '2.10.0', setup: 'a'.repeat(64), gui: 'b'.repeat(64), backend: 'c'.repeat(64) };
  const old = { version: '2.9.1', setup: 'd'.repeat(64), gui: 'e'.repeat(64), backend: 'f'.repeat(64) };
  const vm = { isolated: true, uuid: instance, nonce: runId, current, old, plan: 'upgrade' };
  const digests = { 'Pi-n_2.10.0_x64-setup.exe': current.setup, 'Pi-n_2.9.1_x64-setup.exe': old.setup };
  const check = changes => admit({ ...vm, ...changes }, { uuid: instance }, 'upgraded', current.version, key => digests[key]);
  assert.equal(check({}).index, 4);
  for (const invalid of [{ isolated: false }, { uuid: runId }, { nonce: '../existing' }, { plan: 'fresh' },
    { old: current }, { old: undefined }, { old: { ...old, setup: current.setup } },
    { current: { ...current, version: '2.10.1' } }, { current: { ...current, setup: old.setup } }]) {
    assert.throws(() => check(invalid));
  }
});

test('CLI is dry by default and rejects partial consent or an arbitrary CDP target', () => {
  const run = (...args) => spawnSync(process.execPath, ['scripts/native-acceptance/windows.mjs', ...args],
    { encoding: 'utf8', env: { COMPUTERNAME: 'NOT-A-VM', SystemRoot: process.env.SystemRoot } });
  assert.equal(JSON.parse(run().stdout).dryRun, true);
  assert.equal(JSON.parse(run('--dry-run').stdout).dryRun, true);
  for (const args of [['--vm', 'begin'], ['--cdp', origin], ['--vm', 'smoke', 'I-OWN-DISPOSABLE-PIN-10B']]) {
    const blocked = run(...args);
    assert.equal(blocked.status, 1);
    assert.match(blocked.stderr, /Refusing outside disposable VM/);
  }
});
