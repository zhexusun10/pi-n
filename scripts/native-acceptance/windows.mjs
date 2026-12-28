// VM-only observer. Setup, upgrade, uninstall and shell integration stay manual.
// The only program under test we start is a pinned, never-run GUI (smoke).
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { BROWSER_API_MEDIA_TYPE as media } from '../../src/services/apiContract.generated.ts';
import { admit, digest, endpoint, inventory, ordinary, plans, probeExpression, verifyStore, verifyTrace } from './evidence.mjs';

const lab = 'C:\\PiN-Lab';
const consent = 'I-OWN-DISPOSABLE-PIN-10B';
const json = path => JSON.parse(readFileSync(ordinary(path), 'utf8'));
const save = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
const hash = path => digest(readFileSync(ordinary(path)));

function observe(root, released = false) {
  return JSON.parse(execFileSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-File', 'scripts/native-acceptance/observe.ps1',
    '-Consent', consent, ...(root ? ['-Root', root] : []), ...(released ? ['-Released'] : []),
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }));
}

function installed(dir, pkg) {
  ordinary(dir, true);
  const candidates = ['pi-n-desktop.exe', 'Pi^n.exe'].map(name => join(dir, name)).filter(existsSync);
  assert.equal(candidates.length, 1);
  const [gui] = candidates;
  assert.equal(hash(gui), pkg.gui, 'Wrong GUI digest');
  const runtime = join(dir, 'runtime');
  const stage = json(join(runtime, '.pi-n-desktop-stage.json'));
  assert.equal(stage.target, 'windows-x64');
  assert.equal(stage.version, pkg.version);
  const backend = ordinary(join(runtime, 'pi-n.exe'));
  assert.equal(hash(backend), pkg.backend, 'Wrong backend digest');
  ordinary(join(dir, 'node', 'node.exe'));
  ordinary(join(runtime, 'engine', 'entrypoint.mjs'));
  for (const path of [dir, runtime]) assert.ok(!existsSync(join(path, '.pi-n')));
  return { gui, backend };
}

function pair(facts, paths) {
  const gui = facts.apps.find(a => a.image === paths.gui);
  const side = facts.apps.find(a => a.image === paths.backend);
  assert.ok(facts.apps.length === 2 && gui && side && side.parent === gui.pid, 'Expected one GUI and its sidecar');
  return [gui, side].map(({ pid, born }) => ({ pid, born }));
}

function cold(facts) {
  assert.ok(!facts.profileExists && !facts.apps.length && !facts.children.length && !facts.startup.length,
    'Not a pristine, idle VM');
}

async function waitFor(check, label) {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(250);
  }
  throw new Error('Timeout: ' + label);
}

async function smoke(root, paths, project) {
  const { chromium } = await import('@playwright/test');
  const expression = await probeExpression();
  const profile = join(root, 'WebView2');
  const home = join(root, 'Home');
  const tmp = join(root, 'Temp');
  for (const path of [profile, home, tmp]) mkdirSync(path);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|systemroot|windir|comspec|pathext|appdata|localappdata|userprofile|username|programdata|programfiles(\(x86\))?)$/i.test(key)));
  Object.assign(env, {
    HOME: home, TEMP: tmp, TMP: tmp, PI_N_ISOLATED_PI_MODELS: '1', PI_N_GLOBAL_PI_AGENT_DIR: join(home, 'agent'),
    PI_N_DATA_DIR: join(home, 'data'), PI_N_WORKSPACE_PARENT: join(home, 'workspaces'),
    WEBVIEW2_USER_DATA_FOLDER: profile,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-address=127.0.0.1 --remote-debugging-port=0',
  });
  cold(observe(root));
  const launchedAt = Date.now();
  const child = spawn(paths.gui, [], { cwd: home, env, stdio: 'ignore' });
  child.unref();
  let failed = false;
  child.on('error', () => { failed = true; });
  const files = ['', 'EBWebView'].map(dir => join(profile, dir, 'DevToolsActivePort'));
  await waitFor(() => {
    assert.ok(!failed && child.exitCode === null, 'GUI failed to start');
    return files.some(existsSync);
  }, 'private WebView2 profile');
  // Window creation and process readiness now proceed independently.
  let facts;
  await waitFor(() => {
    facts = observe(root);
    const side = facts.apps.find(app => app.image === paths.backend && app.parent === child.pid);
    return side && facts.ports.some(port => port.pid === side.pid);
  }, 'sidecar listener');
  const owners = pair(facts, paths);
  assert.equal(owners[0].pid, child.pid);
  const active = files.filter(existsSync);
  assert.equal(active.length, 1);
  const cdp = endpoint(readFileSync(ordinary(active[0]), 'utf8'), facts.ports, child.pid);
  const api = facts.ports.filter(item => item.pid === owners[1].pid);
  assert.ok(api.length === 1 && api[0].address === '127.0.0.1');
  const origin = 'http://127.0.0.1:' + api[0].port;
  const browser = await chromium.connectOverCDP(cdp.ws, { timeout: 10000, noDefaults: true });
  const pages = browser.contexts().flatMap(context => context.pages());
  assert.equal(pages.length, 1);
  const [page] = pages;
  await page.waitForURL(/^https?:\/\/tauri\.localhost\/$/);
  assert.match(page.url(), /^https?:\/\/tauri\.localhost\/$/);
  await page.waitForFunction(() => document.querySelector('.app-shell') && !document.hidden);
  const timing = await page.evaluate(async ({ launchedAt, origin }) => {
    const ipcMs = [];
    for (let i = 0; i < 21; i++) {
      const start = performance.now();
      if (await window.__TAURI_INTERNALS__.invoke('backend_url') !== origin) throw new Error('Backend changed');
      if (i) ipcMs.push(performance.now() - start);
    }
    const fcp = performance.getEntriesByName('first-contentful-paint')[0];
    ipcMs.sort((a, b) => a - b);
    return {
      firstContentfulPaintMs: fcp ? performance.timeOrigin + fcp.startTime - launchedAt : null,
      backendUrlIpcMs: { samples: ipcMs.length, p50: ipcMs[9], p95: ipcMs[18] },
    };
  }, { launchedAt, origin });
  const sample = () => {
    const info = observe(root);
    assert.deepEqual(pair(info, paths), owners);
    return { sampledAtMs: info.sampledAtMs, processes: info.resources };
  };
  assert.equal(await page.evaluate(() => devicePixelRatio), 1.5);
  assert.equal(await page.evaluate(() => document.hidden), false);
  const args = JSON.stringify([origin, project]);
  const write = await page.evaluate(expression + '.then(p => p.firstWrite(...' + args + '))');
  const protocol = verifyTrace(write, project);
  const terminal = await page.evaluate(expression + '.then(p => p.terminal(' + JSON.stringify(project) + '))');
  const visible = sample();
  console.error('Close the main window to tray, then wait.');
  await page.waitForFunction(() => document.hidden, null, { polling: 200, timeout: 60000 });
  await sleep(2000);
  const hidden = sample();
  await sleep(5000);
  const idle = sample();
  console.error('Restore from tray now.');
  await page.waitForFunction(() => !document.hidden, null, { polling: 200, timeout: 60000 });
  assert.deepEqual(pair(observe(root), paths), owners);
  assert.equal(await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('backend_url')), origin);
  const restored = await page.evaluate(async ({ origin, media, run }) => {
    const reply = await fetch(origin + '/api/snapshot', {
      method: 'POST', cache: 'no-store', redirect: 'error',
      headers: { 'Content-Type': media, 'X-Pi-N-Request-Id': crypto.randomUUID() },
      body: JSON.stringify({ runId: run, detail: 'metadata', compact: true }),
    });
    return [reply.status, reply.headers.get('X-Pi-N-Instance'), (await reply.json()).result.runId];
  }, { origin, media, run: protocol.run });
  assert.deepEqual(restored, [200, protocol.instance, protocol.run]);
  console.error('Choose Quit from tray now.');
  await waitFor(() => child.exitCode !== null && !browser.isConnected(), 'tray quit');
  assert.equal(child.exitCode, 0);
  await sleep(3000);
  const after = observe(root, true);
  assert.ok(!after.pids.some(id => [child.pid, owners[1].pid, cdp.pid].includes(id)));
  assert.ok(!after.ports.some(row => [cdp.port, api[0].port].includes(row.port)));
  const dbPath = join(after.roaming, 'io.github.zhexusun10.pi-n', 'data', 'events.sqlite');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(ordinary(dbPath), { readOnly: true });
  try {
    return { media, owners, webview: cdp.pid, protocol, terminal, visibility: ['visible', 'hidden', 'visible'],
      performance: { ...timing, visible, hidden, idle },
      store: verifyStore(db, write), released: true };
  } finally { db.close(); }
}

async function main(args) {
  if (!args.length || (args.length === 1 && args[0] === '--dry-run')) {
    console.log(JSON.stringify({ dryRun: true, plans, media, instructions: 'scripts/native-acceptance/README.md' }));
    return;
  }
  const [flag, stage, confirmation] = args;
  assert.ok(args.length === 3 && flag === '--vm' && Object.values(plans).flat().includes(stage) &&
    confirmation === consent && process.platform === 'win32' && process.arch === 'x64' &&
    process.env.COMPUTERNAME === 'PIN-VM-10B', 'Refusing outside disposable VM');
  assert.ok(!Object.keys(process.env).some(key => /^(PI_N_|WEBVIEW2_|NODE_OPTIONS$|NODE_PATH$|GIT_|(?:ALL|HTTPS?|WSS?)_PROXY$)/i.test(key)));
  assert.match(media, /^application\/vnd\.pi-n\.v1\./, 'Requires matched v1 release and checkout');
  const machine = observe();
  ordinary(lab, true);
  const marker = join(lab, 'disposable.json');
  const vm = json(marker);
  const { stages, index } = admit(vm, machine, stage, json('package.json').version, name => hash(join(lab, name)));
  const root = join(lab, 'PiN Test [' + vm.nonce + ']');
  const install = join(root, 'Desktop [应用]');
  const project = join(root, 'Unrelated [测试]');
  const file = name => join(root, name + '.json');
  const facts = observe(root);
  assert.equal(facts.git, vm.plan !== 'no-git');
  const record = { stage, at: new Date().toISOString(), plan: vm.plan, marker: hash(marker),
    path: digest(JSON.stringify(facts.path)), links: facts.links, startup: facts.startup.length };
  if (stage === 'begin') {
    cold(facts);
    assert.equal(record.links.length, 0);
    mkdirSync(root);
    mkdirSync(project);
    for (const dir of ['runtime', 'node', 'empty']) mkdirSync(join(project, dir));
    save(join(project, 'runtime', 'keep.json'), { test: vm.nonce });
    save(join(project, 'node', 'keep.json'), { test: vm.nonce });
    console.error('Manual interactive setup destination:', install);
  } else {
    ordinary(root, true);
    const baseline = json(file('begin'));
    assert.equal(record.marker, baseline.marker);
    assert.equal(record.path, baseline.path);
    const previous = json(file(stages[index - 1]));
    const sentinel = join(install, 'unrelated [10b].json');
    assert.equal(previous.marker, record.marker);
    assert.ok(!existsSync(file(stage)), 'Never repeat a checkpoint');
    assert.deepEqual(inventory(project), baseline.inventory);
    if (stage !== 'installed') assert.equal(hash(sentinel), previous.sentinel);
    if (stage === 'removed') {
      assert.ok(!facts.apps.length && !facts.children.length && !record.links.length && !record.startup);
      for (const name of ['runtime', 'node', 'pi-n-desktop.exe', 'Pi^n.exe', 'uninstall.exe']) {
        assert.ok(!existsSync(join(install, name)), 'Residual application files');
      }
    } else {
      const pkg = vm.plan === 'upgrade' && !['upgraded', 'restarted'].includes(stage) ? vm.old : vm.current;
      const paths = installed(install, pkg);
      record.version = pkg.version;
      assert.ok(record.links.some(link => link.startsWith('Programs')));
      if (stage === 'installed' || stage === 'smoke') cold(facts);
      if (stage === 'installed') save(sentinel, { test: vm.nonce });
      if (stage === 'smoke') {
        const timeout = setTimeout(() => {
          console.error('UNKNOWN: native timeout, do not retry. Discard VM.');
          process.exit(1);
        }, 300000);
        record.native = await smoke(root, paths, project);
        clearTimeout(timeout);
      }
      if (stage === 'upgraded') assert.ok(!facts.apps.length && !facts.children.length);
      if (['live', 'cancelled', 'restarted'].includes(stage)) {
        record.owners = pair(facts, paths);
        assert.ok(record.startup === 1 && facts.startup[0].includes(paths.gui) && facts.startup[0].includes('--autostart'));
        if (stage === 'cancelled') {
          assert.deepEqual(record.owners, previous.owners);
          assert.deepEqual(record.links, previous.links);
        }
        if (stage === 'restarted') assert.notDeepEqual(record.owners, json(file('live')).owners);
      }
    }
    record.sentinel = hash(sentinel);
    if (stage !== 'installed') assert.equal(record.sentinel, previous.sentinel);
  }
  record.inventory = inventory(project);
  if (index) assert.deepEqual(record.inventory, json(file('begin')).inventory);
  save(file(stage), record);
  console.log(JSON.stringify(record));
}

main(process.argv.slice(2)).catch(error => {
  console.error('BLOCKED/UNKNOWN; never retry a write or launch; inspect VM, then discard snapshot.', error.message);
  // Drop the observer socket even if a CDP command failed. Never force-close the app.
  process.exit(1);
});
