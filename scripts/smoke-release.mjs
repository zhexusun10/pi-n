// Test the actual archive after extraction away from the build checkout.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { lock } from './pi-baseline.mjs';
import { verifyFrontend } from './desktop-payload.mjs';
import { verifyBundledExtensions } from './bundled-extensions.mjs';
import { bundled, declarations, privatePackages, acpPackages } from '../engine/extension-manifest.mjs';
import { BROWSER_API_MEDIA_TYPE } from '../src/services/apiContract.generated.ts';

const [artifact, platform, arch] = process.argv.slice(2);
const crossArch = platform === 'macos' && process.platform === 'darwin' && arch !== process.arch;
if (platform !== ({ win32: 'windows', darwin: 'macos', linux: 'linux' })[process.platform] ||
    (arch !== process.arch && !(crossArch && ['x64', 'arm64'].includes(arch)))) {
  throw new Error('Release smoke requires a matching platform and architecture');
}
const directory = mkdtempSync(join(tmpdir(), 'pi-n-smoke-'));
const extracted = join(directory, 'Relocated 安装 # %');
mkdirSync(extracted);
const installation = join(extracted, `pi-n-${platform}-${arch}`);
const home = join(directory, 'home');
mkdirSync(home);
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(PATH|SystemRoot|windir|COMSPEC|PATHEXT|TMPDIR|TEMP|TMP|APPDATA|LOCALAPPDATA)$/i.test(key)));
Object.assign(env, {
  HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: join(directory, 'agent'),
  PI_N_GLOBAL_PI_AGENT_DIR: join(directory, 'global'), PI_N_ISOLATED_PI_MODELS: '1',
  PI_N_DATA_DIR: join(directory, 'data'), PI_N_NATIVE_RUNTIME_PARENT: join(directory, 'runtimes'), PI_N_WORKSPACE_PARENT: join(directory, 'workspaces'),
  // All relocated smoke children share one verified baseline and V8 compile
  // cache. Without this, every Pi subprocess rescans the bundled runtime and
  // recompiles the TypeScript source graph on Intel macOS.
  PI_N_BASELINE_CONTEXT: 'release-smoke', PI_N_RUNTIME_CACHE_DIR: join(directory, 'runtime-cache'),
  PI_OFFLINE: '1',
});
let launcher;
let launcherLogs = '';
const stopProcess = async process_ => {
  if (!process_ || !process_.pid || process_.exitCode !== null || process_.signalCode !== null) return;
  const exited = new Promise(resolve => process_.once('close', resolve));
  if (process.platform === 'win32') {
    try { execFileSync('taskkill', ['/PID', String(process_.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
  } else {
    try { process_.kill('SIGTERM'); }
    catch { return; }
  }
  // Keep a bounded escalation for a process that ignores termination. The timer
  // must survive until the process actually exits.
  const timer = setTimeout(() => {
    try { process_.kill('SIGKILL'); } catch {}
  }, 5000);
  timer.unref();
  await exited;
  clearTimeout(timer);
};
const run = (script, args = [], options = {}) => execFileSync(process.execPath, [join(installation, script), ...args], {
  cwd: directory, env, encoding: 'utf8', timeout: 180000, maxBuffer: 8 * 1024 * 1024, ...options,
});
try {
  if (platform === 'windows') {
    execFileSync('powershell.exe', ['-NoProfile', '-Command',
      'Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::ExtractToDirectory($env:PI_N_PACKAGE_ARCHIVE, $env:PI_N_PACKAGE_EXTRACT)'], {
      env: { ...process.env, PI_N_PACKAGE_ARCHIVE: resolve(artifact), PI_N_PACKAGE_EXTRACT: extracted }, stdio: 'inherit',
    });
  } else {
    execFileSync('tar', ['xzf', resolve(artifact), '-C', extracted], { stdio: 'inherit' });
  }
  for (const file of ['scripts/pi-baseline.mjs', 'scripts/pi-dependencies.mjs', 'scripts/prepare-native-runtime.mjs',
    'scripts/cargo.mjs', 'scripts/bundled-extensions.mjs', 'scripts/model-data-manifest.mjs', 'package.json', 'dist/index.html', 'pi/.git/HEAD',
    'engine/contracts/bundled-extensions.json', 'engine/extension-manifest.mjs',
    ...declarations.map(item => item.npm ? `node_modules/${item.name}/${item.entry}` : `engine/${item.entry}`),
    ...[...privatePackages, ...acpPackages].map(name => `node_modules/${name}/package.json`),
    `node_modules/${bundled.goal.name}/lib/completion.ts`,
    'START-HERE.md', platform === 'windows' ? 'start.bat' : 'start.sh']) {
    assert.ok(existsSync(join(installation, file)), `Missing package file: ${file}`);
  }
  verifyFrontend(join(installation, 'dist'));
  verifyBundledExtensions(installation, { publicLauncher: true });
  assert.match(readFileSync(join(installation, 'START-HERE.md'), 'utf8'), /Node\.js 22\.19\+/);
  if (platform !== 'windows') {
    assert.ok(statSync(join(installation, 'start.sh')).mode & 0o111, 'start.sh must stay executable inside the archive');
  }
  assert.equal(run('engine/entrypoint.mjs', ['--version']).trim(), lock.packageVersion);
  const provider = JSON.parse(run('engine/entrypoint.mjs', ['acp', '--t3-config'])).providerInstances['pi-n'];
  const acp = join(installation, platform === 'windows' ? 'pi-n-acp.exe' : 'pi-n-acp');
  assert.equal(provider.config.commandPath, realpathSync(acp));
  assert.deepEqual(provider.config.commandArgs, []);
  if (!crossArch) {
    const backend = join(installation, platform === 'windows' ? 'pi-n.exe' : 'pi-n');
    const api = JSON.parse(execFileSync(backend, ['--api-inventory'], {
      cwd: directory, env, encoding: 'utf8', timeout: 10000,
    }));
    assert.equal(api.browserMediaType, BROWSER_API_MEDIA_TYPE);
    assert.equal(api.applicationVersion, JSON.parse(readFileSync(join(installation, 'package.json'), 'utf8')).version);
    const standalone = execFileSync(acp, ['--t3-config'], { cwd: directory, env, encoding: 'utf8', timeout: 15000 });
    assert.deepEqual(JSON.parse(standalone).providerInstances['pi-n'], provider);
  }
  const runtime = run('scripts/prepare-native-runtime.mjs').trim();
  const graphVersion = execFileSync(process.execPath, [join(runtime, 'engine/entrypoint.mjs'), '--version'], {
    cwd: directory, env, encoding: 'utf8', timeout: 60000,
  }).trim();
  assert.equal(graphVersion, lock.packageVersion, 'Prepared Graph runtime must work without the checkout');

  const listener = createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  env.PI_N_PORT = String(port);

  // The packaged launcher must refuse to start without its runtime
  // prerequisites and explain exactly what to install, instead of crashing.
  const systemRoot = env.SystemRoot ?? env.windir ?? process.env.SystemRoot;
  const shimDirectory = label => {
    const path = join(directory, `shim-${label}`);
    mkdirSync(path);
    return path;
  };
  const writeNodeShim = (shimPath, printedVersion) => {
    if (platform === 'windows') {
      writeFileSync(join(shimPath, 'node.cmd'), `@echo ${printedVersion}\r\n`);
    } else {
      writeFileSync(join(shimPath, 'node'), `#!/bin/sh\n[ "$1" = "-p" ] && echo ${printedVersion}\nexit 0\n`);
      execFileSync('chmod', ['+x', join(shimPath, 'node')]);
    }
  };
  const failClosed = async (label, launcherPath, expected) => {
    try {
      if (platform === 'windows') {
        execFileSync('cmd.exe', ['/d', '/c', join(installation, 'start.bat')], {
          cwd: directory, env: launcherPath, encoding: 'utf8', input: '\n', timeout: 30000, maxBuffer: 1024 * 1024,
        });
      } else {
        execFileSync(join(installation, 'start.sh'), [], {
          cwd: directory, env: launcherPath, encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024,
        });
      }
    } catch (error) {
      const output = `${error.stdout ?? ''}\n${error.stderr ?? ''}`;
      assert.match(output, expected, `${label} launcher output: ${output}`);
      return;
    }
    assert.fail(`${label}: the launcher must refuse to start without its prerequisites`);
  };
  const launcherEnv = pathValue => {
    const next = { ...env };
    for (const key of Object.keys(next)) {
      if (/^(?:path|pathext)$/i.test(key)) delete next[key];
    }
    next.PATH = pathValue;
    next.PATHEXT = '.COM;.EXE;.BAT;.CMD';
    return next;
  };
  if (platform === 'windows') {
    await failClosed('missing Node', launcherEnv(join(systemRoot, 'System32')), /\[ERROR\] Node\.js 22\.19\+ was not found on PATH\./);
    const nodeShim = shimDirectory('node');
    writeNodeShim(nodeShim, '22.19.0');
    await failClosed('missing Git', launcherEnv(`${nodeShim};${join(systemRoot, 'System32')}`), /\[ERROR\] Git was not found on PATH\./);
    const oldNode = shimDirectory('old-node');
    writeNodeShim(oldNode, '18.2.0');
    await failClosed('old Node', launcherEnv(`${oldNode};${join(systemRoot, 'System32')}`), /Node\.js 22\.19 or newer is required/);
  } else {
    await failClosed('missing Node', launcherEnv(shimDirectory('empty')), /\[ERROR\] Node\.js 22\.19\+ was not found on PATH\./);
    const nodeShim = shimDirectory('node');
    writeNodeShim(nodeShim, '22.19.0');
    await failClosed('missing Git', launcherEnv(nodeShim), /\[ERROR\] Git was not found on PATH\./);
    const oldNode = shimDirectory('old-node');
    writeNodeShim(oldNode, '18.2.0');
    await failClosed('old Node', launcherEnv(oldNode), /Node\.js 22\.19 or newer is required/);
  }
  if (crossArch) {
    const expectedArch = arch === 'arm64' ? 'arm64' : 'x86_64';
    for (const binary of [join(installation, 'pi-n'), acp]) {
      const lipo = execFileSync('lipo', ['-info', binary], { encoding: 'utf8' }).trim();
      assert.ok(lipo.includes(expectedArch), `Expected ${expectedArch} Mach-O binary, got: ${lipo}`);
    }
    console.log(`Cross-build: host CLI/Graph and Mach-O ${expectedArch} checked; native backend and ACP PENDING. On ${platform}-${arch}: node scripts/smoke-release.mjs "${artifact}" ${platform} ${arch}`);
  } else {
  // Start the packaged launcher once and verify relocated asset serving,
  // launcher URL output, provider catalog, and bundled extension loading.
  writeFileSync(join(installation, 'dist/release-smoke.txt'), 'relocated-release');
  launcher = spawn(process.platform === 'win32' ? 'cmd.exe' : join(installation, 'start.sh'),
    process.platform === 'win32' ? ['/d', '/c', join(installation, 'start.bat')] : [], {
    cwd: directory, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  launcher.stdout.on('data', value => { launcherLogs += value; });
  launcher.stderr.on('data', value => { launcherLogs += value; });
  let launcherError;
  launcher.on('error', error => { launcherError = error; });
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let attempt = 0; attempt < 120; attempt++) {
    if (launcherError) throw launcherError;
    if (launcher.exitCode !== null) throw new Error(`Launcher backend exited: ${launcherLogs}`);
    try {
      const response = await fetch(`${base}/release-smoke.txt`, { signal: AbortSignal.timeout(1000) });
      if (response.ok && await response.text() === 'relocated-release') { ready = true; break; }
    } catch {}
    await sleep(500);
  }
  assert.ok(ready, `Relocated launcher did not serve its assets: ${launcherLogs}`);
  assert.ok(launcherLogs.includes(base), `The launcher must print its URL: ${launcherLogs}`);
  const index = await fetch(base);
  assert.equal(await index.text(), readFileSync(join(installation, 'dist/index.html'), 'utf8'));
  const api = async (command, body) => {
    const response = await fetch(`${base}/api/${command}`, {
      method: 'POST', headers: { 'Content-Type': BROWSER_API_MEDIA_TYPE, Origin: base }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(60000),
    });
    const value = await response.json();
    assert.ok(response.ok && !value.error, `${command}: ${JSON.stringify(value)}\n${launcherLogs}`);
    return value.result;
  };
  const catalog = await api('provider_auth', { version: 1, operation: 'catalog', refresh: false });
  assert.ok(catalog.providers.length > 0 && catalog.models.length > 0);
  const extensions = await api('pi_extensions', { version: 1, operation: 'catalog' });
  for (const { id, defaultEnabled: enabled } of declarations) {
    const extension = extensions.extensions.find(value => value.id === id);
    assert.ok(extension?.bundled, `${id} must be bundled`);
    assert.equal(extension.enabled, enabled, `${id} enabled state`);
    assert.ok(extension.path.replaceAll('\\', '/').includes('Relocated 安装 # %'), 'Backend must load relocated extensions');
  }
  console.log(`Release smoke passed: ${platform}-${arch} (CLI, extensions, Graph runtime, backend, UI and launcher)`);
  }
} finally {
  await stopProcess(launcher);
  rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}
