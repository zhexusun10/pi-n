import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { requireRunStore } from '../fixtures/run-store.mjs';

export const digest = data => createHash('sha256').update(data).digest('hex');
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

export const plans = {
  fresh: ['begin', 'installed', 'smoke', 'removed'],
  upgrade: ['begin', 'installed', 'live', 'cancelled', 'upgraded', 'restarted', 'removed'],
  'no-git': ['begin', 'installed', 'live', 'cancelled', 'removed'],
};

export function admit(vm, machine, stage, version, setupDigest) {
  assert.ok(uuid.test(vm.uuid) && vm.uuid.toLowerCase() === machine.uuid.toLowerCase() &&
    typeof vm.nonce === 'string' && uuid.test(vm.nonce) && vm.isolated === true &&
    typeof vm.plan === 'string' && Object.hasOwn(plans, vm.plan));
  const stages = plans[vm.plan];
  const index = stages.indexOf(stage);
  assert.ok(index >= 0);
  const list = vm.plan === 'upgrade' ? [vm.current, vm.old] : [vm.current];
  assert.equal(vm.current.version, version);
  for (const item of list) {
    assert.match(item.version, /^\d+\.\d+\.\d+$/);
    assert.match(item.setup, /^[a-f0-9]{64}$/);
    assert.match(item.gui, /^[a-f0-9]{64}$/);
    assert.match(item.backend, /^[a-f0-9]{64}$/);
    const setup = 'Pi-n_' + item.version + '_x64-setup.exe';
    assert.equal(setupDigest(setup), item.setup, 'Official package digest mismatch');
  }
  if (list.length === 2) {
    assert.ok(vm.old.version.localeCompare(vm.current.version, 'en', { numeric: true }) < 0);
    assert.notEqual(vm.old.setup, vm.current.setup);
    assert.notEqual(vm.old.gui, vm.current.gui);
  }
  return { stages, index };
}

export function ordinary(path, directory = false) {
  const stat = lstatSync(path);
  assert.ok((directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) &&
    !stat.isSymbolicLink() && realpathSync.native(path) === resolve(path), 'Unsafe test path');
  return path;
}

// Inventory only the controlled non-app tree, including empty directories.
export function inventory(root) {
  const entries = [];
  function walk(path, key) {
    const directory = lstatSync(path).isDirectory();
    ordinary(path, directory);
    entries.push([key, directory ? 'dir' : digest(readFileSync(path))]);
    if (directory) for (const child of readdirSync(path).sort()) walk(join(path, child), key + '/' + child);
  }
  walk(root, '.');
  return entries;
}

export async function probeExpression() {
  const { build } = await import('esbuild');
  const { outputFiles } = await build({
    stdin: { contents: 'import * as client from "./browser.mjs"; publish(client);',
      resolveDir: resolve('scripts/native-acceptance') },
    bundle: true, write: false, format: 'esm', platform: 'browser',
  });
  // i18n has top-level await. Keep that initialization inside the same async closure.
  return '(async () => { let probe; const publish = x => { probe = x; };' +
    'const fetch = (...args) => probe.observed(...args);\n' + outputFiles[0].text + '\nreturn probe; })()';
}

export function verifyTrace({ trace, run, repository, approved }, project) {
  assert.deepEqual(trace.map(row => row.command), ['operation_epoch', 'save_graph', 'operation_status', 'snapshot']);
  const [epoch, write, receipt, snapshot] = trace;
  assert.ok(uuid.test(epoch.instance) && uuid.test(run));
  assert.ok(trace.every(row => row.status === 200 && row.instance === epoch.instance && uuid.test(row.request)));
  assert.equal(new Set(trace.map(row => row.request)).size, 4);
  const [owner, timestamp, suffix, ...extra] = (write.operation ?? '').split(':');
  assert.ok(owner === epoch.instance && /^\d+$/.test(timestamp) && uuid.test(suffix) && !extra.length);
  assert.ok([epoch, receipt, snapshot].every(row => row.operation === null));
  assert.ok(receipt.state === 'completed' && receipt.lookup === write.operation && receipt.echo === write.operation);
  assert.ok([write.run, receipt.run, snapshot.named, snapshot.run].every(id => id === run));
  assert.equal(repository, project);
  assert.equal(approved, false);
  return { sequence: trace.map(row => row.command), statuses: trace.map(row => row.status),
    instance: epoch.instance, run, tokenHash: digest(write.operation) };
}

export function verifyStore(db, { trace, run }) {
  requireRunStore(db);
  const events = db.prepare('SELECT run_id, kind FROM events ORDER BY sequence').all();
  const receipts = db.prepare('SELECT token, run_id, sealed FROM operation_receipts').all();
  assert.ok(events.every(row => row.run_id === run));
  // backend/src/runtime/creation.rs: the entire manual, automatic-environment
  // admission batch and nothing else (no approvals, starts or second Run).
  const kinds = events.map(row => row.kind);
  assert.deepEqual(kinds, ['created', 'workspace_isolation_selected', 'environment_policy_requested', 'routed']);
  const created = kinds.filter(kind => kind === 'created').length;
  assert.ok(receipts.length === 1 && receipts[0].run_id === run &&
    receipts[0].token === trace[1].operation && receipts[0].sealed === 1);
  return { events: events.length, created, receipts: receipts.length };
}

export function endpoint(contents, listeners, gui) {
  const match = /^(\d{1,5})\r?\n(\/devtools\/browser\/[a-f\d-]+)\s*$/i.exec(contents);
  assert.ok(match && uuid.test(match[2].split('/').at(-1)), 'Invalid DevToolsActivePort');
  const port = Number(match[1]);
  assert.ok(port > 1024 && port <= 65535);
  const owners = listeners.filter(item => item.port === port);
  assert.ok(owners.length === 1 && owners[0].address === '127.0.0.1' &&
    owners[0].parent === gui && owners[0].profile === true, 'Unowned CDP listener');
  return { port, pid: owners[0].pid, ws: 'ws://127.0.0.1:' + port + match[2] };
}
