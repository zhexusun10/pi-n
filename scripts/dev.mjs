import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ensureDependencies, findCargoExecutable, root } from './ensure-deps.mjs';
import { toolchainEnv, prependPath } from './cargo.mjs';
import { cleanStaleArtifacts } from './clean-stale-artifacts.mjs';

const DEV_BUILD_STAMP = '.pi-n-dev-build.json';
const DEV_BUILD_STAMP_VERSION = 1;
const DEFAULT_FRONTEND_PORT = 1420;
const DEFAULT_BACKEND_PORT = 1421;

const customBuildEnv = /^(?:CARGO$|CARGO_BUILD_|CARGO_ENCODED_RUSTFLAGS$|CARGO_INCREMENTAL$|CARGO_PROFILE_|CARGO_TARGET_(?!DIR$)|RUSTFLAGS$|RUSTC(?:_|$)|RUSTUP_TOOLCHAIN$|(?:CC|CXX|AR|CFLAGS|CXXFLAGS)(?:_|$)|(?:LIBSQLITE3|SQLITE3)_|LIBGIT2_NO_VENDOR$|SDKROOT$|MACOSX_DEPLOYMENT_TARGET$)/;

function devBuildContext(installationRoot, env) {
  // Only bypass Cargo for the predictable default build. Config can contain
  // includes, target/profile settings, or [env]; leave its semantics to Cargo.
  // CARGO_TARGET_DIR alone is safe because we know the exact output layout.
  if (env.CARGO_TARGET_DIR === '' || Object.keys(env).some(key =>
    customBuildEnv.test(process.platform === 'win32' ? key.toUpperCase() : key))) return null;
  try {
    const checkout = realpathSync(installationRoot);
    const home = (process.platform === 'win32' ? env.USERPROFILE : env.HOME) || homedir();
    const cargoHome = resolve(checkout, env.CARGO_HOME ?? join(home, '.cargo'));
    const hasConfig = dir => ['config', 'config.toml'].some(name =>
      lstatSync(join(dir, name), { throwIfNoEntry: false }));
    if (hasConfig(cargoHome)) return null;
    // Cargo searches from cwd (the checkout root), not from --manifest-path.
    for (let dir = checkout; ; dir = dirname(dir)) {
      if (hasConfig(join(dir, '.cargo'))) return null;
      if (dir === dirname(dir)) break;
    }

    // Use Git rather than guessing which loose or packed ref holds HEAD.
    const gitEnv = { ...env };
    for (const key of Object.keys(gitEnv)) {
      if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR)$/i.test(key)) delete gitEnv[key];
    }
    const head = execFileSync('git', ['--no-optional-locks', 'rev-parse', '--verify', 'HEAD'], {
      cwd: checkout, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!/^[0-9a-f]{40}$/.test(head)) return null;
    return JSON.stringify([checkout, cargoHome, head]);
  } catch {
    return null;
  }
}

function fileIdentity(path) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.size === 0n) return null;
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

// Cargo's binary dep-info includes include_str! / include_bytes! inputs from
// outside the Rust crates. Only accept a single rule for this executable.
// Cargo escapes spaces with a backslash, including in the target path.
function cargoInputsFresh(binary, depInfo, isFresh) {
  const rule = readFileSync(depInfo, 'utf8').trimEnd();
  const prefix = binary.replaceAll(' ', '\\ ') + ': ';
  if (!rule.startsWith(prefix) || /[\r\n]/.test(rule)) return false;
  return rule.slice(prefix.length).split(/(?<!\\) /).every(token => {
    const path = token.replaceAll('\\ ', ' ');
    return isAbsolute(path) && isFresh(path);
  });
}

function backendBuildUpToDate(root, binary, depInfo, stampPath, context) {
  try {
    const stamp = JSON.parse(readFileSync(stampPath, 'utf8'));
    if (stamp?.version !== DEV_BUILD_STAMP_VERSION || stamp.context !== context || !stamp.identity ||
        stamp.identity !== fileIdentity(binary) || !Number.isFinite(stamp.startedAt) ||
        !stamp.depIdentity || stamp.depIdentity !== fileIdentity(depInfo)) return false;

    // Compare inputs to when Cargo checked them, not to the executable's mtime:
    // a no-op Cargo build can validate newer inputs without relinking.
    const isFresh = path => {
      const { mtimeMs, ctimeMs } = statSync(path);
      return Math.max(mtimeMs, ctimeMs) < stamp.startedAt;
    };
    const treeFresh = directory => isFresh(directory) &&
      readdirSync(directory, { withFileTypes: true }).every(entry => {
        const child = join(directory, entry.name);
        return entry.isDirectory() ? treeFresh(child) : !entry.isSymbolicLink() && isFresh(child);
      });
    // The backend links the local host crate. Its independent target/ and
    // Cargo.lock are not inputs to the backend's locked dependency graph.
    const host = join(root, 'crates', 'host');
    return ['api-contract.lock', 'execution-contract.lock', 'store-schema.lock'].every(file => isFresh(join(root, file))) &&
      ['Cargo.toml', 'Cargo.lock', 'build.rs'].every(file => isFresh(join(root, 'backend', file))) &&
      ['src', 'resources'].every(dir => treeFresh(join(root, 'backend', dir))) &&
      isFresh(join(host, 'Cargo.toml')) && treeFresh(join(host, 'src')) &&
      cargoInputsFresh(binary, depInfo, isFresh);
  } catch {
    return false;
  }
}

// Shared by browser and desktop dev. On a miss, use the executable from this
// Cargo invocation, never an old binary from a guessed target directory.
export async function prepareDevBackend(installationRoot, env, start, onBuild = () => {}) {
  const targetBase = env.CARGO_TARGET_DIR
    ? resolve(installationRoot, env.CARGO_TARGET_DIR)
    : join(installationRoot, 'backend', 'target');
  const debugDir = join(targetBase, 'debug');
  const expected = join(debugDir, process.platform === 'win32' ? 'pi-n.exe' : 'pi-n');
  const stampPath = join(debugDir, DEV_BUILD_STAMP);
  const depInfo = join(debugDir, 'pi-n.d');
  const context = devBuildContext(installationRoot, env);
  if (context && env.PI_N_FORCE_BUILD !== '1' && backendBuildUpToDate(installationRoot, expected, depInfo, stampPath, context)) {
    return { binary: expected, built: false, cleanAfterBuild: false };
  }
  // Retire the old stamp even if a configured build uses another output path.
  try { rmSync(stampPath, { force: true }); } catch {}
  onBuild();
  const startedAt = Date.now();
  const cargo = findCargoExecutable(env) ?? 'cargo';
  const child = start(cargo, ['build', '--quiet', '--locked', '--manifest-path', 'backend/Cargo.toml',
    '--bin', 'pi-n', '--message-format=json-render-diagnostics'], { stdio: ['inherit', 'pipe', 'inherit'] });
  const artifacts = new Map();
  createInterface({ input: child.stdout }).on('line', line => {
    try {
      const msg = JSON.parse(line);
      if (msg.reason === 'compiler-artifact' && msg.target?.name === 'pi-n' &&
          msg.target.kind.includes('bin') && msg.executable) {
        artifacts.set(resolve(installationRoot, msg.executable), msg.fresh);
      }
    } catch {}
  });
  const [code, signal] = await once(child, 'close');
  if (code !== 0) throw new Error(`Cargo backend build failed (${signal ?? code}).`);
  if (artifacts.size !== 1) throw new Error('Cargo must report exactly one pi-n backend executable for dev.');
  const [[binary, fresh]] = artifacts;
  const identity = fileIdentity(binary);
  if (!identity) throw new Error(`Cargo did not produce a usable backend executable: ${binary}`);
  const defaultLayout = context !== null && binary === expected;
  if (defaultLayout) {
    try {
      const depIdentity = fileIdentity(depInfo);
      writeFileSync(stampPath, `${JSON.stringify({ version: DEV_BUILD_STAMP_VERSION, context, startedAt, identity, depIdentity })}\n`);
    } catch {}
  }
  // Cleanup assumes the default layout and can itself replace the top-level
  // binary. Do not run it after a no-op build or for custom Cargo settings.
  return { binary, built: true, cleanAfterBuild: defaultLayout && fresh === false };
}

export function loadDevEnvironment(installationRoot, base = process.env) {
  const env = Object.create(null);
  const keys = new Set();
  const launcherKeys = new Set(['PI_N_PORT', 'PI_N_FRONTEND_PORT', 'PI_N_ALLOWED_ORIGINS', 'PI_N_FORCE_BUILD', 'PI_N_BACKEND_BIN',
    'PI_N_INSTALLATION_ROOT', 'PI_N_DEV_LAZY_PRIMARY', 'PI_N_DEV_HIDE_BACKEND_URL', 'PI_N_DEV_PIN_ENGINE',
    'PI_N_DESKTOP_DEV', 'USERPROFILE']);
  const setIfMissing = (name, value) => {
    const windows = process.platform === 'win32';
    const key = windows ? name.toUpperCase() : name;
    if (!name || keys.has(key)) return;
    // Cargo may enumerate config env vars by their canonical spelling even
    // on Windows. Keep PATH's original case for Node's executable lookup.
    const canonical = launcherKeys.has(key) || /^(?:CARGO(?:_|$)|RUST(?:FLAGS$|C(?:_|$)|UP_))/.test(key);
    env[windows && key === 'NPM_EXECPATH' ? 'npm_execpath' : canonical ? key : name] = value;
    keys.add(key);
  };
  for (const [name, value] of Object.entries(base)) {
    if (value !== undefined) setIfMissing(name, value);
  }
  // Match the backend's first-existing-file and inherited-environment precedence.
  // Pass the same values to Vite so .env-only PI_N_PORT cannot split the proxy.
  for (const path of ['.env', 'backend/.env']) {
    let content;
    try { content = readFileSync(join(installationRoot, path), 'utf8'); } catch { continue; }
    for (const line of content.split(/\r?\n/)) {
      const text = line.trim();
      const separator = text.indexOf('=');
      if (text.startsWith('#') || separator < 0) continue;
      const key = text.slice(0, separator).trim();
      setIfMissing(key, text.slice(separator + 1).trim().replace(/^["']+|["']+$/g, ''));
    }
    break;
  }
  // The build runs at the repository root. Tauri can change cwd before it
  // resolves the sidecar, so hand both processes the same absolute path.
  if (env.CARGO_TARGET_DIR) env.CARGO_TARGET_DIR = resolve(installationRoot, env.CARGO_TARGET_DIR);
  // Keep the launcher-delivered key casing ("Path" vs "PATH") so the child
  // environment never carries both names, which breaks spawn's executable
  // search on Windows.
  prependPath(env, join(homedir(), '.cargo/bin'));
  return toolchainEnv(env);
}

export function devPort(value, fallback, name) {
  if (value === undefined) return fallback;
  const port = Number(value);
  if (!/^\d+$/.test(value) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name} must be an integer from 1 to 65535.`);
  }
  return port;
}

export function assertPortAvailable(port) {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', error => {
      error.message = `Port ${port} is unavailable (${error.code}). Select a different port; dev will not terminate unrelated processes.`;
      reject(error);
    });
    server.listen(port, '127.0.0.1', () => {
      const boundPort = server.address().port;
      server.close(error => error ? reject(error) : resolve(boundPort));
    });
  });
}

async function waitForBackend(port, signal, timeoutMs) {
  const started = Date.now();
  const deadline = started + timeoutMs;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    try {
      // /api/ is deliberately a lightweight HTTP readiness probe, not bootstrap
      // (which can load history/providers). GET returns JSON-POST-required (415).
      const response = await fetch(`http://127.0.0.1:${port}/api/`, {
        headers: { Connection: 'close' },
        signal: AbortSignal.any([signal, AbortSignal.timeout(Math.min(800, timeoutMs))]),
      });
      await response.body?.cancel();
      if (response.status === 415) return;
    } catch { signal.throwIfAborted(); }
    const elapsed = Date.now() - started;
    const pollMs = elapsed < 300 ? 15 : elapsed < 1000 ? 40 : 100;
    await delay(pollMs, undefined, { signal });
  }
  throw new Error(`Backend did not become ready on port ${port} within ${timeoutMs / 1000}s after compilation finished.`);
}

function terminateChild(child, force = false) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
  } else {
    try { process.kill(-child.pid, force ? 'SIGKILL' : 'SIGTERM'); }
    catch { try { child.kill(force ? 'SIGKILL' : 'SIGTERM'); } catch {} }
  }
}

// Importable for isolated lifecycle tests; the CLI never accepts custom engine commands.
export async function runDev({
  installationRoot = root, env: baseEnv = process.env, spawnProcess = spawn,
  ensureReady = ensureDependencies, checkPort = assertPortAvailable, startupTimeoutMs = 60_000,
  cleanStale = cleanStaleArtifacts, queryBackend = execFileSync,
  signals = process, log = console.log, logError = console.error,
} = {}) {
  const children = new Set();
  const controller = new AbortController();
  let stopping = false;
  let stopPromise;
  let finish;
  const completed = new Promise(resolve => { finish = resolve; });
  const onInterrupt = () => { void stop(130); };
  const onTerminate = () => { void stop(143); };
  // Closing the terminal window sends SIGHUP. Treat it like other shutdown
  // signals so detached backend/Vite process groups are not left running.
  const onHangup = process.platform === 'win32' ? null : () => { void stop(129); };
  async function stop(code = 0) {
    if (stopPromise) return stopPromise;
    stopping = true;
    controller.abort();
    signals.off('SIGINT', onInterrupt);
    signals.off('SIGTERM', onTerminate);
    if (onHangup) signals.off('SIGHUP', onHangup);
    stopPromise = Promise.all([...children].map(child => new Promise(resolve => {
      if (child.exitCode !== null || child.signalCode !== null || !child.pid) return resolve();
      const timer = setTimeout(() => { terminateChild(child, true); resolve(); }, 5000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
      terminateChild(child);
    }))).then(() => { finish(code); });
    return stopPromise;
  }
  signals.on('SIGINT', onInterrupt);
  signals.on('SIGTERM', onTerminate);
  if (onHangup) signals.on('SIGHUP', onHangup);
  const handle = { stop, completed };
  try {
    const env = loadDevEnvironment(installationRoot, baseEnv);
    let frontendPort = devPort(env.PI_N_FRONTEND_PORT, DEFAULT_FRONTEND_PORT, 'PI_N_FRONTEND_PORT');
    let backendPort = devPort(env.PI_N_PORT, DEFAULT_BACKEND_PORT, 'PI_N_PORT');
    if (frontendPort === backendPort) throw new Error('Frontend and backend ports must be different.');
    // Windows can deny a default port even without a listener (e.g. an outbound
    // connection). Keep explicit ports and ordinary listener conflicts strict.
    const selectPort = async (name, port, otherPort) => {
      try {
        await checkPort(port);
        return port;
      } catch (error) {
        if (env[name] !== undefined || error.code !== 'EACCES') throw error;
        // The other server hasn't bound yet, so the OS could offer its port.
        for (let attempt = 0; attempt < 5; attempt++) {
          const replacement = await checkPort(0);
          if (replacement === otherPort) continue;
          env[name] = String(replacement);
          log(`[dev] Port ${port} denied (EACCES); using ${name}=${replacement} for this launch.`);
          return replacement;
        }
        throw new Error(`Could not find a separate port for ${name}. Set ${name} explicitly.`);
      }
    };
    const checkPorts = async () => {
      frontendPort = await selectPort('PI_N_FRONTEND_PORT', frontendPort, backendPort);
      backendPort = await selectPort('PI_N_PORT', backendPort, frontendPort);
    };
    await checkPorts();
    const options = { cwd: installationRoot, env, stdio: 'inherit', detached: process.platform !== 'win32' };
    const start = (command, args, overrides = {}) => {
      controller.signal.throwIfAborted();
      const child = spawnProcess(command, args, { ...options, ...overrides });
      children.add(child);
      return child;
    };
    // Downloads, audits and cold compilation have no server-readiness deadline.
    // They are owned children too, so Ctrl+C cancels setup rather than orphaning it.
    const run = (command, args, overrides) => new Promise((resolve, reject) => {
      const child = start(command, args, overrides);
      child.once('error', reject);
      child.once('exit', (code, signal) => {
        if (code === 0) resolve();
        else reject(new Error(`${command} ${args.join(' ')} failed (${signal ?? code}).`));
      });
    });
    await ensureReady({ installationRoot, env, run, log });
    const { binary, built, cleanAfterBuild } = await prepareDevBackend(installationRoot, env, start, () => {
      log('[dev] Building backend. The first download/compilation can take several minutes; Ctrl+C cancels.');
    });
    controller.signal.throwIfAborted();
    if (built) {
      // Recheck after the potentially long build without killing a new listener.
      await checkPorts();
    }
    const watch = (child, label) => {
      child.once('error', error => {
        if (!stopping) { logError(`[dev] Cannot start ${label}: ${error.message}`); void stop(1); }
      });
      child.once('exit', (code, signal) => {
        if (!stopping) { logError(`[dev] ${label} exited unexpectedly (${signal ?? code}).`); void stop(code || 1); }
      });
    };
    log(`[dev] Starting backend; waiting for port ${backendPort}...`);
    const backendEnv = {
      ...env, PI_N_DEV_LAZY_PRIMARY: '1', PI_N_DEV_HIDE_BACKEND_URL: '1', PI_N_DEV_PIN_ENGINE: '1',
    };
    if (frontendPort !== DEFAULT_FRONTEND_PORT) {
      // Vite forwards the browser's Origin. Trust only this launch's loopback URL.
      backendEnv.PI_N_ALLOWED_ORIGINS = [env.PI_N_ALLOWED_ORIGINS, `http://127.0.0.1:${frontendPort}`]
        .filter(Boolean).join(',');
    }
    const backend = start(binary, [], { env: backendEnv });
    watch(backend, 'Backend');
    await waitForBackend(backendPort, controller.signal, startupTimeoutMs);
    controller.signal.throwIfAborted();
    await checkPort(frontendPort);
    log('[dev] Backend ready. Starting frontend...');
    // Pin the proxy to the exact Cargo artifact for this launch. HMR can
    // change both the generated frontend and the on-disk lock afterwards.
    const mediaType = queryBackend(binary, ['--browser-api-media-type'], {
      cwd: installationRoot, env, encoding: 'utf8', windowsHide: true,
    }).trim();
    const frontend = start(process.execPath, [
      join(installationRoot, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(frontendPort),
    ], { env: { ...env, PI_N_WEB_DEV_MEDIA_TYPE: mediaType } });
    watch(frontend, 'Frontend');
    // Stale Cargo artifact cleanup is housekeeping, not a startup prerequisite.
    // Defer it until after Vite and the initial page load settle, and only when
    // a build actually ran in this launch.
    if (cleanAfterBuild && typeof cleanStale === 'function') {
      void delay(3000, undefined, { signal: controller.signal })
        .then(() => cleanStale({ installationRoot, env, silent: true, log, signal: controller.signal }))
        .catch(() => {});
    }
  } catch (error) {
    if (!stopping) { logError(`[dev] ${error.message}`); await stop(1); }
  }
  return handle;
}

const cliPath = value => {
  const resolvedPath = resolve(value);
  return process.platform === 'win32' ? resolvedPath.toLowerCase() : resolvedPath;
};
if (process.argv[1] && cliPath(process.argv[1]) === cliPath(fileURLToPath(import.meta.url))) {
  const dev = await runDev();
  process.exitCode = await dev.completed;
}
