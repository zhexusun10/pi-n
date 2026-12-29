import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { devPort, loadDevEnvironment, prepareDevBackend, runDev } from './dev.mjs';
import { runDesktopDev } from './desktop-dev.mjs';

const binaryName = process.platform === 'win32' ? 'pi-n.exe' : 'pi-n';
const backendMedia = `application/vnd.pi-n.v1.${'a'.repeat(64)}+json`;

// npm runs the relative script in the checkout's cwd. Through a Windows
// junction, Node keeps that spelling in argv but resolves the ESM filename.
for (const [script, args, status, expected] of [
  ['dev', [], 1, /PI_N_PORT must be an integer/],
  ['desktop-dev', [], 1, /Rust\/Cargo is not usable/],
  ['desktop-stage', ['--help'], 0, /Usage: node scripts\/desktop-stage/],
  ['desktop-build', ['--help'], 0, /Usage: node scripts\/desktop-build/],
  ['package-release', [], 1, /Package target must match host/],
]) {
  test(`${script} executes through a Windows junction`, { skip: process.platform !== 'win32' }, t => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-n-cli-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const cwd = join(dir, '项目 & Pi^n');
    symlinkSync(join(import.meta.dirname, '..'), cwd, 'junction');
    // Stop at validation, before setup, builds or any application launch.
    const result = spawnSync(process.execPath, [`scripts/${script}.mjs`, ...args], {
      cwd, encoding: 'utf8', timeout: 10000,
      env: {
        SystemRoot: process.env.SystemRoot, PATH: process.env.PATH,
        PI_N_PORT: 'invalid', PI_N_FRONTEND_PORT: '1420', CARGO: join(dir, 'missing-cargo.exe'),
      },
    });
    assert.equal(result.status, status, result.error?.message ?? result.stderr);
    assert.match(result.stdout + result.stderr, expected);
  });
}

async function freePort() {
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function fixture(t, behavior = {}) {
  const root = mkdtempSync(join(tmpdir(), 'pi-n-dev-启动 # %-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = join(root, 'child.mjs');
  const defaultBinary = join(root, 'backend/target/debug', binaryName);
  const binary = behavior.customTarget ? join(root, 'target-other/debug', binaryName) : defaultBinary;
  if (behavior.customTarget) {
    mkdirSync(dirname(defaultBinary), { recursive: true });
    writeFileSync(defaultBinary, 'old default binary');
  }
  writeFileSync(script, `
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
const phase = process.argv[2];
const behavior = JSON.parse(process.env.BEHAVIOR);
if (phase === 'setup' || phase === 'build') {
  await delay(behavior[phase + 'Delay'] ?? 0);
  if (phase === 'build' && !behavior.buildExit && !behavior.noArtifact) {
    const executable = process.argv[3];
    mkdirSync(dirname(executable), { recursive: true });
    writeFileSync(executable, 'stub-binary');
    process.stdout.write(JSON.stringify({ reason: 'compiler-artifact', target: { name: 'pi-n', kind: ['bin'] }, executable, fresh: false }) + '\\n');
  }
  process.exitCode = behavior[phase + 'Exit'] ?? 0;
} else if (behavior[phase + 'Exit'] !== undefined) {
  process.exit(behavior[phase + 'Exit']);
} else if (behavior.noListen) {
  setInterval(() => {}, 1000);
} else {
  createServer((req, res) => { res.writeHead(415); res.end('JSON POST required'); })
    .listen(Number(process.env.PI_N_PORT), '127.0.0.1');
}
`);
  const children = [];
  const phases = [];
  const logs = [];
  const signals = new EventEmitter();
  const env = { ...process.env, CARGO_TARGET_DIR: join(root, 'backend', 'target'), PI_N_PORT: String(await freePort()), PI_N_FRONTEND_PORT: String(await freePort()), BEHAVIOR: JSON.stringify(behavior) };
  const spawnProcess = (command, args, options) => {
    const phase = command === binary ? 'backend' : ['build', 'setup'].includes(args[0]) ? args[0] : 'frontend';
    phases.push(phase);
    assert.equal(options.cwd, root);
    assert.equal(options.env.PI_N_PORT, env.PI_N_PORT);
    if (phase === 'build') assert.equal(options.stdio[2], 'inherit', 'Cargo diagnostics must remain visible');
    if (phase === 'backend') assert.equal(options.env.PI_N_DEV_PIN_ENGINE, '1');
    if (phase === 'frontend') {
      assert.equal(options.env.PI_N_DEV_PIN_ENGINE, env.PI_N_DEV_PIN_ENGINE);
      assert.equal(args.at(-1), env.PI_N_FRONTEND_PORT);
      assert.equal(options.env.PI_N_WEB_DEV_MEDIA_TYPE, backendMedia);
    }
    const child = spawn(process.execPath, [script, phase === 'backend' ? 'run' : phase, binary],
      { ...options, stdio: ['ignore', phase === 'build' ? 'pipe' : 'ignore', 'ignore'] });
    children.push(child);
    return child;
  };
  const queryBackend = (command, args) => {
    assert.equal(command, binary);
    assert.deepEqual(args, ['--browser-api-media-type']);
    return backendMedia + '\r\n';
  };
  const options = { installationRoot: root, env, signals, spawnProcess, queryBackend, ensureReady: async () => {},
    startupTimeoutMs: 1000, log: text => logs.push(text), logError: text => logs.push(text) };
  let dev;
  t.after(async () => { signals.emit('SIGTERM'); if (dev) await dev.stop(); });
  return { root, env, signals, phases, logs, children, options, binary,
    start: async overrides => { dev = await runDev({ ...options, ...overrides }); return dev; } };
}

test('cold compilation is outside the server readiness timeout; frontend starts only after readiness', { timeout: 10000 }, async t => {
  const f = await fixture(t, { buildDelay: 1300, customTarget: true });
  const dev = await f.start();
  assert.deepEqual(f.phases, ['build', 'backend', 'frontend']);
  assert.ok(f.logs.some(text => text.includes('Backend ready')));
  await dev.stop();
  assert.equal(await dev.completed, 0);
  assert.equal(f.signals.listenerCount('SIGINT'), 0);
  assert.equal(f.signals.listenerCount('SIGTERM'), 0);
  assert.equal(f.signals.listenerCount('SIGHUP'), 0);
});

test('only web dev pins Piⁿ API POSTs to the launched backend across hot reloads', async t => {
  const { loadConfigFromFile } = await import('vite');
  const keys = ['PI_N_WEB_DEV_MEDIA_TYPE', 'PI_N_DESKTOP_DEV', 'TAURI_ENV_PLATFORM'];
  const saved = keys.map(key => process.env[key]);
  t.after(() => keys.forEach((key, i) => {
    if (saved[i] === undefined) delete process.env[key];
    else process.env[key] = saved[i];
  }));
  for (const key of keys) delete process.env[key];
  async function proxyForLaunch() {
    const { config } = await loadConfigFromFile({ command: 'serve', mode: 'development' });
    const proxy = new EventEmitter();
    config.server.proxy['/api'].configure(proxy);
    return proxy;
  }
  assert.equal((await proxyForLaunch()).listenerCount('proxyReq'), 0);
  process.env.PI_N_WEB_DEV_MEDIA_TYPE = backendMedia;
  const web = await proxyForLaunch();
  process.env.PI_N_DESKTOP_DEV = '1';
  assert.equal((await proxyForLaunch()).listenerCount('proxyReq'), 0);

  function forward(type, method = 'POST', url = '/api/snapshot') {
    const headers = new Headers({ 'Content-Type': type, 'X-Pi-N-Operation': 'original' });
    web.emit('proxyReq', { setHeader: headers.set.bind(headers) }, { method, url, headers: { 'content-type': type } });
    assert.equal(headers.get('X-Pi-N-Operation'), 'original');
    return headers.get('Content-Type');
  }
  const stale = backendMedia.replace('a'.repeat(64), 'b'.repeat(64));
  assert.equal(forward(stale), backendMedia);
  assert.equal(forward(stale, 'GET', '/api/events'), stale);
  for (const type of ['application/json', 'text/plain', 'application/x-www-form-urlencoded', 'application/vnd.pi-n.v1.bad+json']) {
    assert.equal(forward(type), type);
  }
});

test('setup and build errors fail closed without starting backend/frontend', async t => {
  const missing = await fixture(t);
  const first = await missing.start({ ensureReady: async () => { throw new Error('missing host prerequisite'); } });
  assert.equal(await first.completed, 1);
  assert.deepEqual(missing.phases, []);
  const failed = await fixture(t, { buildExit: 7 });
  const second = await failed.start();
  assert.equal(await second.completed, 1);
  assert.deepEqual(failed.phases, ['build']);
  assert.ok(failed.logs.some(text => text.includes('failed (7)')));
  const missingArtifact = await fixture(t, { noArtifact: true });
  mkdirSync(dirname(missingArtifact.binary), { recursive: true });
  writeFileSync(missingArtifact.binary, 'old-binary');
  assert.equal(await (await missingArtifact.start()).completed, 1);
  assert.deepEqual(missingArtifact.phases, ['build'], 'do not launch an old binary after Cargo reports no artifact');
});

test('a backend exit aborts readiness immediately instead of waiting for the timeout', { timeout: 5000 }, async t => {
  const f = await fixture(t, { runExit: 2 });
  const dev = await f.start({ startupTimeoutMs: 60000 });
  assert.equal(await dev.completed, 2);
  assert.deepEqual(f.phases, ['build', 'backend']);
});

test('an unresponsive backend times out only after compilation and is cleaned up', async t => {
  const f = await fixture(t, { noListen: true });
  const dev = await f.start({ startupTimeoutMs: 200 });
  assert.equal(await dev.completed, 1);
  assert.deepEqual(f.phases, ['build', 'backend']);
  assert.ok(f.logs.some(text => text.includes('after compilation finished')));
  assert.ok(f.children.every(child => child.exitCode !== null || child.signalCode !== null));
});

test('unexpected frontend exit stops the owned backend', async t => {
  const f = await fixture(t, { frontendExit: 3 });
  const dev = await f.start();
  assert.equal(await dev.completed, 3);
  assert.ok(f.children.every(child => child.exitCode !== null || child.signalCode !== null));
});

test('closing the terminal stops owned backend and frontend', { skip: process.platform === 'win32', timeout: 10000 }, async t => {
  const f = await fixture(t);
  const dev = await f.start();
  assert.deepEqual(f.phases, ['build', 'backend', 'frontend']);
  f.signals.emit('SIGHUP');
  assert.equal(await dev.completed, 129);
  assert.ok(f.children.every(child => child.exitCode !== null || child.signalCode !== null));
  assert.equal(f.signals.listenerCount('SIGHUP'), 0);
});

for (const phase of ['setup', 'build']) {
  test(`Ctrl+C cancels owned ${phase} work before any server is started`, { timeout: 10000 }, async t => {
    const f = await fixture(t, { [`${phase}Delay`]: 60000 });
    const spawnProcess = (command, args, options) => {
      const child = f.options.spawnProcess(command, args, options);
      child.once('spawn', () => f.signals.emit('SIGINT'));
      return child;
    };
    const dev = await f.start({ spawnProcess, ensureReady: phase === 'setup' ? async ({ run }) => run(process.execPath, ['setup']) : async () => {} });
    assert.equal(await dev.completed, 130);
    assert.deepEqual(f.phases, [phase]);
    assert.ok(f.children.every(child => child.exitCode !== null || child.signalCode !== null));
  });
}

test('denied defaults switch ports for both servers and trust only the selected frontend for this launch', async t => {
  const f = await fixture(t);
  const env = { ...f.env, PI_N_ALLOWED_ORIGINS: 'https://example.org' };
  delete env.PI_N_FRONTEND_PORT;
  delete env.PI_N_PORT;
  // Only the fixture backend binds a real port.
  const backend = Number(f.env.PI_N_PORT);
  const frontend = backend === 21420 ? 21421 : 21420;
  f.env.PI_N_FRONTEND_PORT = String(frontend);
  const replacements = [1421, frontend, backend];
  const checks = [];
  const checkPort = async port => {
    checks.push(port);
    if (replacements.length && (port === 1420 || port === 1421)) {
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    }
    return port || replacements.shift();
  };
  const spawnProcess = (command, args, options) => {
    assert.equal(options.env.PI_N_FRONTEND_PORT, String(frontend));
    assert.equal(options.env.PI_N_ALLOWED_ORIGINS, command === f.binary
      ? `https://example.org,http://127.0.0.1:${frontend}` : 'https://example.org');
    return f.options.spawnProcess(command, args, options);
  };
  const dev = await f.start({ env, checkPort, spawnProcess });
  assert.deepEqual(f.phases, ['build', 'backend', 'frontend'], f.logs.join('\n'));
  assert.deepEqual(checks, [1420, 0, 0, 1421, 0, frontend, backend, frontend]);
  await dev.stop();
});

test('denied explicit ports and busy defaults fail before setup', async t => {
  for (const code of ['EACCES', 'EADDRINUSE']) {
    const f = await fixture(t);
    const env = { ...f.env, PI_N_FRONTEND_PORT: '1420' };
    if (code === 'EADDRINUSE') delete env.PI_N_FRONTEND_PORT;
    const checks = [];
    const dev = await f.start({ env, checkPort: async port => {
      checks.push(port);
      throw Object.assign(new Error(code), { code });
    } });
    assert.equal(await dev.completed, 1);
    assert.deepEqual(checks, [1420]);
    assert.deepEqual(f.phases, []);
  }
});

test('an occupied port is rejected before setup and its listener is not terminated', async t => {
  const f = await fixture(t);
  const server = createServer((req, res) => res.end('unrelated'));
  await new Promise(resolve => server.listen(Number(f.env.PI_N_PORT), '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  let installed = false;
  const dev = await f.start({ ensureReady: async () => { installed = true; } });
  assert.equal(await dev.completed, 1);
  assert.equal(installed, false);
  assert.deepEqual(f.phases, []);
  assert.equal(await (await fetch(`http://127.0.0.1:${f.env.PI_N_PORT}`)).text(), 'unrelated');
});

test('.env ports are shared with backend and Vite; inherited values win and secrets are not logged', async t => {
  const f = await fixture(t);
  mkdirSync(join(f.root, 'backend'));
  writeFileSync(join(f.root, '.env'), '# comment\nPI_N_PORT="4321"\nSECRET_KEY=private\n');
  writeFileSync(join(f.root, 'backend/.env'), 'PI_N_PORT=9876\nOTHER=ignored\n');
  const env = loadDevEnvironment(f.root, {});
  assert.equal(env.PI_N_PORT, '4321');
  assert.equal(env.SECRET_KEY, 'private');
  assert.equal(env.OTHER, undefined);
  assert.equal(loadDevEnvironment(f.root, { PI_N_PORT: '5432' }).PI_N_PORT, '5432');
  assert.equal(process.env.SECRET_KEY, undefined);
});

test('the PATH key keeps the launcher casing and stays spawnable on Windows', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-n-dev-path-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const withoutPath = { ...process.env };
  for (const name of Object.keys(withoutPath)) if (/^path$/i.test(name)) delete withoutPath[name];
  // Explorer/PowerShell chains deliver "Path", POSIX shells "PATH"; a child env
  // containing both names makes spawn fail to locate any executable.
  for (const [key, value] of [['Path', 'C:\\Git\\cmd'], ['PATH', '/usr/bin']]) {
    const env = loadDevEnvironment(root, { ...withoutPath, [key]: value });
    assert.deepEqual(Object.keys(env).filter(name => /^path$/i.test(name)), [key]);
    assert.equal(env[key], `${join(homedir(), '.cargo/bin')}${delimiter}${value}`);
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-p', '0'], { env, cwd: root });
      child.once('error', reject);
      child.once('exit', code => code === 0 ? resolve() : reject(new Error(`spawned child exited ${code}`)));
    });
  }
});

test('Windows dev ports inherit case-insensitively and keep one environment entry', { skip: process.platform !== 'win32' }, t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-n-dev-env-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, '.env'), 'PI_N_PORT=9876\nPi_N_Frontend_Port=4320\nPATH=C:\\other\n');
  const env = loadDevEnvironment(root, { pi_n_port: '4321', Path: 'C:\\Git\\cmd' });
  assert.equal(env.PI_N_PORT, '4321');
  assert.equal(env.PI_N_FRONTEND_PORT, '4320');
  assert.deepEqual(Object.keys(env).filter(key => /^pi_n_(frontend_)?port$/i.test(key)).sort(),
    ['PI_N_FRONTEND_PORT', 'PI_N_PORT']);
  assert.equal(env.Path.split(delimiter).at(-1), 'C:\\Git\\cmd');
});

test('desktop child can find a custom Cargo target after changing directories', t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-n-target-中文 space-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'src-tauri');
  mkdirSync(cwd);
  writeFileSync(join(root, '.env'), 'CARGO_TARGET_DIR=.cache/from-dotenv\n');
  assert.equal(loadDevEnvironment(root, {}).CARGO_TARGET_DIR, join(root, '.cache', 'from-dotenv'));

  const key = process.platform === 'win32' ? 'Cargo_Target_Dir' : 'CARGO_TARGET_DIR';
  const inherited = { ...process.env };
  for (const name of Object.keys(inherited)) {
    if (name.toUpperCase() === 'CARGO_TARGET_DIR') delete inherited[name];
  }
  const env = loadDevEnvironment(root, { ...inherited, [key]: '.cache/custom cargo' });
  const expected = join(root, '.cache', 'custom cargo');
  assert.equal(env.CARGO_TARGET_DIR, expected);
  const child = spawnSync(process.execPath, ['-p', 'require("node:path").resolve(process.env.CARGO_TARGET_DIR)'],
    { cwd, env, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), expected);
});

test('invalid and conflicting ports fail before installation', async t => {
  for (const value of ['', '0', '-1', '65536', '1421oops', '1.5']) {
    assert.throws(() => devPort(value, 1421, 'PI_N_PORT'), /integer from 1 to 65535/);
  }
  assert.equal(devPort(undefined, 1421, 'PI_N_PORT'), 1421);
  const f = await fixture(t);
  const dev = await f.start({ env: { ...f.env, PI_N_PORT: f.env.PI_N_FRONTEND_PORT } });
  assert.equal(await dev.completed, 1);
  assert.deepEqual(f.phases, []);
});

function cargoFixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'dev-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'repo');
  const gitConfig = join(dir, 'gitconfig');
  writeFileSync(gitConfig, '');
  const env = loadDevEnvironment(root, {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CARGO(?:_|$)|RUSTFLAGS$|RUSTC(?:_|$)|GIT_|PI_N_FORCE_BUILD$)/i.test(key))),
    CARGO_HOME: join(dir, 'cargo-home'), CARGO_NET_OFFLINE: 'true',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: gitConfig,
    GIT_AUTHOR_NAME: 'Dev', GIT_AUTHOR_EMAIL: 'dev@example.invalid',
    GIT_COMMITTER_NAME: 'Dev', GIT_COMMITTER_EMAIL: 'dev@example.invalid',
  });
  function run(cwd, command, ...args) {
    const result = spawnSync(command, args, { cwd, env, encoding: 'utf8' });
    assert.equal(result.status, 0, `${command} ${args.join(' ')}: ${result.error ?? result.stderr}`);
    return result.stdout.trim();
  }
  mkdirSync(join(root, 'backend/src'), { recursive: true });
  mkdirSync(join(root, 'backend/resources'));
  mkdirSync(join(root, 'crates/host/src'), { recursive: true });
  writeFileSync(join(root, 'crates/host/Cargo.toml'), '[package]\nname = "pi-n-host"\nversion = "0.0.0"\nedition = "2021"\n');
  writeFileSync(join(root, 'crates/host/src/lib.rs'), 'pub const NAME: &str = "default";');
  writeFileSync(join(root, 'backend/Cargo.toml'), '[package]\nname = "pi-n"\nversion = "0.0.0"\nedition = "2021"\n[dependencies]\npi-n-host = { path = "../crates/host" }\n[profile.dev]\ndebug = 0\n');
  copyFileSync(new URL('../backend/build.rs', import.meta.url), join(root, 'backend/build.rs'));
  writeFileSync(join(root, 'backend/src/main.rs'), `
fn main() {
    println!("{} {}", env!("PI_N_BUILD_COMMIT"), option_env!("DEV_TEST_CONFIG").unwrap_or(pi_n_host::NAME));
}`);
  writeFileSync(join(root, 'backend/resources/keep'), '');
  const locks = ['api-contract.lock', 'execution-contract.lock', 'store-schema.lock'];
  for (const lock of locks) writeFileSync(join(root, lock), 'binding\n');
  run(root, 'cargo', 'generate-lockfile', '--offline', '--manifest-path', 'backend/Cargo.toml');
  run(root, 'git', 'init', '-b', 'main');
  run(root, 'git', 'add', 'backend', 'crates/host', ...locks);
  const commit = cwd => run(cwd, 'git', 'commit', '--allow-empty', '-qm', 'test commit');
  commit(root);
  async function launch(cwd, buildExpected, overrides = {}) {
    let builds = 0;
    const buildEnv = { ...env, ...overrides };
    const { binary } = await prepareDevBackend(cwd, buildEnv, (command, args, options) => {
      builds++;
      return spawn(command, args, { cwd, env: buildEnv, ...options });
    });
    assert.equal(builds, Number(buildExpected));
    return { binary, output: run(cwd, binary) };
  }
  return { dir, root, env, run, commit, launch, head: cwd => run(cwd, 'git', 'rev-parse', 'HEAD') };
}

test('dev rebuilds for host source and manifest changes but ignores host build output', async t => {
  const { root, launch, head } = cargoFixture(t);
  const host = join(root, 'crates/host');
  assert.equal((await launch(root, true)).output, `${head(root)} default`);
  await launch(root, false);
  writeFileSync(join(host, 'src/lib.rs'), 'pub const NAME: &str = "updated-host";');
  assert.equal((await launch(root, true)).output, `${head(root)} updated-host`);
  await launch(root, false);
  const manifest = join(host, 'Cargo.toml');
  writeFileSync(manifest, `${readFileSync(manifest, 'utf8')}\n# Recheck path dependency\n`);
  await launch(root, true);
  mkdirSync(join(host, 'target'));
  writeFileSync(join(host, 'target/output'), 'not a source file');
  await launch(root, false);
  writeFileSync(join(root, 'store-schema.lock'), 'new schema binding\n');
  await launch(root, true);
  await launch(root, false);
});

test('dev rebuilds when Cargo inputs outside the Rust crates change without a new commit', async t => {
  const { root, launch } = cargoFixture(t);
  const inputs = [
    'api-contract.lock', 'execution-contract.lock', 'engine/contracts/bundled-extensions.json',
    'engine/session-environment.json', 'package.json', 'future input # 1.txt',
  ];
  for (const file of inputs) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), 'a');
  }
  const includes = inputs.map(file => `include_str!("../../${file}")`);
  writeFileSync(join(root, 'backend/src/main.rs'),
    `fn main() { println!("{}", [${includes.join(', ')}].concat()); }`);
  assert.equal((await launch(root, true)).output, 'a'.repeat(inputs.length));
  for (const [index, file] of inputs.entries()) {
    await launch(root, false);
    writeFileSync(join(root, file), 'b');
    assert.equal((await launch(root, true)).output, 'b'.repeat(index + 1) + 'a'.repeat(inputs.length - index - 1), file);
  }
  await launch(root, false);
  // A missing dependency list cannot authorize reuse of the last binary.
  rmSync(join(root, 'backend/target/debug/pi-n.d'));
  await launch(root, true);
  await launch(root, false);
});

test('dev refreshes the embedded commit on ordinary and packed worktree branch advances', async t => {
  const { dir, root, run, commit, launch, head } = cargoFixture(t);
  await launch(root, true);
  await launch(root, false);
  const headFile = readFileSync(join(root, '.git/HEAD'), 'utf8');
  commit(root);
  assert.equal(readFileSync(join(root, '.git/HEAD'), 'utf8'), headFile);
  assert.equal((await launch(root, true)).output, `${head(root)} default`);
  await launch(root, false);

  const linked = join(dir, 'linked');
  run(root, 'git', 'worktree', 'add', '-qb', 'linked', linked);
  const loose = join(root, '.git/refs/heads/linked');
  run(root, 'git', 'pack-refs', '--all');
  assert.equal(existsSync(loose), false);
  assert.equal((await launch(linked, true)).output, `${head(linked)} default`);
  await launch(linked, false);
  commit(linked);
  run(root, 'git', 'pack-refs', '--all');
  assert.equal(existsSync(loose), false);
  assert.equal((await launch(linked, true)).output, `${head(linked)} default`);
  commit(linked);
  assert.equal(existsSync(loose), true);
  assert.equal((await launch(linked, true)).output, `${head(linked)} default`);
});

test('dev defers to Cargo after config changes/deletion and does not trust a replaced artifact', async t => {
  const { dir, root, launch, head } = cargoFixture(t);
  const { binary } = await launch(root, true);
  const time = new Date(Date.now() - 60_000);
  // A new binary can have the same size and mtime as the saved one.
  const replacement = `${binary}.replacement`;
  const { size, mtimeMs } = statSync(binary);
  writeFileSync(replacement, Buffer.alloc(size, 42));
  const sameMillisecond = (Math.trunc(mtimeMs) + 0.5) / 1000;
  utimesSync(replacement, sameMillisecond, sameMillisecond);
  assert.equal(Math.trunc(statSync(replacement).mtimeMs), Math.trunc(mtimeMs));
  renameSync(replacement, binary);
  assert.equal((await launch(root, true)).output, `${head(root)} default`);

  // Cargo searches ancestors of the invocation cwd, including the legacy
  // config filename. Old/restored timestamps must not hide config changes.
  const config = join(dir, '.cargo/config');
  mkdirSync(dirname(config));
  for (const value of ['first', 'second']) {
    writeFileSync(config, `[env]\nDEV_TEST_CONFIG = "${value}"\n`);
    utimesSync(config, time, time);
    assert.equal((await launch(root, true)).output, `${head(root)} ${value}`);
  }
  rmSync(config);
  assert.equal((await launch(root, true)).output, `${head(root)} default`);
  await launch(root, false);
  await launch(root, true, { CARGO_ENCODED_RUSTFLAGS: '' });
  await launch(root, true);
  await launch(root, true, { PI_N_FORCE_BUILD: '1' });
  // Cargo can validate an unused resource without changing executable mtime.
  rmSync(join(root, 'backend/resources/keep'));
  await launch(root, true);
  await launch(root, false);
});

test('release identity follows untracked file creation and removal', t => {
  const { root, dir, run, commit } = cargoFixture(t);
  writeFileSync(join(root, 'backend/src/main.rs'), 'fn main() { println!("{}", env!("PI_N_BUILD_DIRTY")); }');
  run(root, 'git', 'add', 'backend/src/main.rs');
  commit(root);
  const target = join(dir, 'release-target');
  const build = () => {
    run(root, 'cargo', 'build', '--release', '--manifest-path', 'backend/Cargo.toml', '--target-dir', target);
    return run(root, join(target, 'release', binaryName));
  };
  const untracked = join(root, 'backend/resources/untracked');
  assert.equal(build(), '0');
  writeFileSync(untracked, 'local');
  assert.equal(build(), '1');
  rmSync(untracked);
  assert.equal(build(), '0');
});

test('dev rechecks libgit2 selection when set, changed or cleared', async t => {
  const { root, launch } = cargoFixture(t);
  const flag = process.platform === 'win32' ? 'Libgit2_No_Vendor' : 'LIBGIT2_NO_VENDOR';
  writeFileSync(join(root, 'backend/src/main.rs'), 'fn main() { println!("{}", option_env!("LIBGIT2_NO_VENDOR").unwrap_or("default")); }');
  await launch(root, true);
  await launch(root, false);
  for (const value of ['1', '0']) {
    assert.equal((await launch(root, true, { [flag]: value })).output, value);
  }
  assert.equal((await launch(root, true)).output, 'default');
});

test('macOS dev refreshes the backend after deployment target changes', { skip: process.platform !== 'darwin' }, async t => {
  const { root, launch, env } = cargoFixture(t);
  delete env.MACOSX_DEPLOYMENT_TARGET;
  writeFileSync(join(root, 'backend/src/main.rs'), 'fn main() { println!("{}", option_env!("MACOSX_DEPLOYMENT_TARGET").unwrap_or("default")); }');
  await launch(root, true);
  await launch(root, false);
  for (const version of ['11.0', '12.0']) {
    assert.equal((await launch(root, true, { MACOSX_DEPLOYMENT_TARGET: version })).output, version);
  }
  assert.equal((await launch(root, true)).output, 'default');
});

test('dev rechecks SQLite flags when set, changed or cleared', async t => {
  const { root, launch } = cargoFixture(t);
  writeFileSync(join(root, 'backend/src/main.rs'), 'fn main() { println!("{}", option_env!("LIBSQLITE3_FLAGS").unwrap_or("default")); }');
  assert.equal((await launch(root, true)).output, 'default');
  await launch(root, false);
  for (const flags of ['-DSQLITE_MAX_ATTACHED=20', '-DSQLITE_MAX_ATTACHED=25']) {
    assert.equal((await launch(root, true, { LIBSQLITE3_FLAGS: flags })).output, flags);
  }
  assert.equal((await launch(root, true)).output, 'default');
  await launch(root, false);
});

test('Windows native compiler flags bypass a fresh dev stamp regardless of case', { skip: process.platform !== 'win32' }, async t => {
  const { root, launch } = cargoFixture(t);
  for (const key of ['Cflags', 'CFLAGS']) {
    await launch(root, true);
    await launch(root, false);
    await launch(root, true, { [key]: '/Od' });
  }
});

test('desktop dev passes Cargo’s actual backend artifact to Tauri with target options', async t => {
  const { root, env, run, launch } = cargoFixture(t);
  const { binary: defaultBinary } = await launch(root, true);
  const host = run(root, 'rustc', '--print', 'host-tuple');
  const tauri = join(root, 'node_modules/@tauri-apps/cli/tauri.js');
  mkdirSync(dirname(tauri), { recursive: true });
  writeFileSync(tauri, `
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
process.chdir('backend');
const path = process.env.PI_N_BACKEND_BIN;
execFileSync(path);
fs.writeFileSync('../selected', path);
`);
  const key = name => process.platform === 'win32' ? name.toLowerCase() : name;
  const config = join(root, '.cargo/config.toml');
  mkdirSync(dirname(config));
  writeFileSync(config, '[build]\ntarget-dir = "from-config"\n');
  for (const [options, expected] of [
    [{}, join(root, 'from-config', 'debug', binaryName)],
    [{ [key('CARGO_BUILD_TARGET_DIR')]: 'custom', [key('CARGO_BUILD_TARGET')]: host },
      join(root, 'custom', host, 'debug', binaryName)],
    [{ [key('CARGO_TARGET_DIR')]: 'explicit', [key('CARGO_BUILD_TARGET')]: host },
      join(root, 'explicit', host, 'debug', binaryName)],
  ]) {
    assert.equal(await runDesktopDev([], { installationRoot: root, env: { ...env, ...options }, ensureReady: async () => {} }), 0);
    assert.equal(readFileSync(join(root, 'selected'), 'utf8'), expected);
  }
  assert.ok(existsSync(defaultBinary), 'a competing default-layout executable is still present');
});
