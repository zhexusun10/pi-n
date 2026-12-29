import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { gitFixture } from './fixtures/git-fixture.mjs';
import {
  buildBundledPiManifest,
  installPiRuntimeResolver,
  BUNDLED_PI_MANIFEST_FILE,
  root as realRoot,
  verifyBaseline,
  verifyRootPiPins,
  verifyRuntimeBaseline,
} from './pi-baseline.mjs';
import {
  computeRuntimeDependencyKeys,
  corePackages,
  dependencyManifest,
  dependencyProfileHashes,
  PI_DEPENDENCIES_MODE_RUNTIME_ONLY,
  verifyPiDependencies,
} from './pi-dependencies.mjs';

const digest = content => createHash('sha256').update(content).digest('hex');
const peers = ['@earendil-works/pi-ai', '@earendil-works/pi-coding-agent'];

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'pi-n-pi-verify-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path, content) => {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  const pi = join(root, 'pi');
  mkdirSync(pi);
  const git = gitFixture(pi);
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  write('pi/.gitignore', 'dist/\n');
  write('pi/package-lock.json', '{}\n');
  write('pi/packages/coding-agent/package.json', '{"version":"1.5.0"}\n');
  write('pi/source.js', 'export {};\n');
  git('add', '.');
  git('commit', '-qm', 'baseline');
  const baseline = { forkCommit: git('rev-parse', 'HEAD'), packageVersion: '1.5.0',
    packageLockSha256: digest('{}\n'), modelData: { '.manifest.json': digest('{}\n') } };
  write('engine/model-data/.manifest.json', '{}\n');
  const dependencies = Object.fromEntries(peers.map(name => [name, '1.5.0']));
  const npmLock = { packages: { '': { dependencies }, ...Object.fromEntries(peers.map(name => [`node_modules/${name}`, { version: '1.5.0' }])) } };
  write('package.json', JSON.stringify({ dependencies }));
  write('package-lock.json', JSON.stringify(npmLock));
  return { root, pi, git, write, baseline, npmLock, verify: () => verifyBaseline({ installationRoot: root, baseline }) };
}

test('Pi runtime keeps upstream Read and Bash limits without extensions', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-n-tool-output-'));
  installPiRuntimeResolver();
  const { createReadTool, createBashTool, DEFAULT_MAX_BYTES } = await import('../pi/packages/coding-agent/src/index.ts');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const read = createReadTool(dir);
  const path = join(dir, 'sample.txt');
  const line = 'a'.repeat(DEFAULT_MAX_BYTES - 1);
  const exact = line + 'b';
  writeFileSync(path, exact);
  const boundary = await read.execute('boundary', { path });
  assert.equal(boundary.content[0].text, exact);

  const over = line + '\nZ';
  writeFileSync(path, over);
  const first = await read.execute('first', { path });
  assert.equal(first.details.truncation.truncatedBy, 'bytes');
  assert.match(first.content[0].text, /offset=2/);
  assert.equal((await read.execute('next', { path, offset: 2 })).content[0].text, 'Z');

  let bashOutput = exact;
  const bash = createBashTool(dir, { operations: {
    async exec(_command, _cwd, { onData }) {
      onData(Buffer.from(bashOutput));
      return { exitCode: 0 };
    },
  } });
  assert.equal((await bash.execute('boundary', { command: 'fixture' })).content[0].text, bashOutput);
  bashOutput += 'Z';
  const result = await bash.execute('bash', { command: 'fixture' });
  const { fullOutputPath, truncation } = result.details;
  t.after(() => rmSync(fullOutputPath, { force: true }));
  assert.equal(truncation.maxBytes, DEFAULT_MAX_BYTES);
  assert.equal(truncation.truncatedBy, 'bytes');
  assert.equal(readFileSync(fullOutputPath, 'utf8'), bashOutput);
});

test('MCP reports text clipping even if the spill fails, without confusing files or sibling calls', async t => {
  installPiRuntimeResolver();
  const { captureOutputLimit, writeOutputFile } = await import('../engine/pi-output-compat.ts');
  const { convertMcpResult } = await import('../pi/packages/coding-agent/src/extensions/mcp/tools.ts');
  const run = text => captureOutputLimit('pi-mcp', () =>
    convertMcpResult('test', 'output', { content: [{ type: 'text', text }] }));
  const explicit = await captureOutputLimit('pi-mcp', async () => ({
    details: { truncation: { truncated: true, totalBytes: 500 } },
  }));
  assert.deepEqual(explicit.details.truncation, { truncated: true, totalBytes: 500 });
  const large = '字'.repeat(10000);
  const warning = 'Warning: truncated output (original token count: 9000)\nTotal output lines: 5';
  const [short, clipped, parent] = await Promise.all([
    run(warning), run(large), captureOutputLimit('pi-codemode', async () => {
      const child = await run(large);
      t.after(() => rmSync(child.details.fullOutputPath, { force: true }));
      assert.equal(child.details.truncation.truncated, true);
      const file = await writeOutputFile('pi-codemode', '.png', new Uint8Array([1]));
      t.after(() => rmSync(file, { force: true }));
      return { details: {} };
    }),
  ]);
  t.after(() => rmSync(clipped.details.fullOutputPath, { force: true }));
  assert.equal(short.details.truncation.truncated, false);
  assert.equal(parent.details.truncation.truncated, false);
  assert.equal(clipped.details.truncation.truncated, true);
  assert.equal(readFileSync(clipped.details.fullOutputPath, 'utf8'), large);
  // Pin all temp-directory sources to a regular file for this call only.
  const env = ['TMPDIR', 'TEMP', 'TMP'].map(key => [key, process.env[key]]);
  try {
    for (const [key] of env) process.env[key] = clipped.details.fullOutputPath;
    const failed = await run(large);
    assert.equal(failed.details.fullOutputPath, undefined);
    assert.equal(failed.details.truncation.truncated, true);
    const binary = await captureOutputLimit('pi-mcp', async () => {
      await assert.rejects(writeOutputFile('pi-mcp', '.txt', new Uint8Array([1])));
      return { details: {} };
    });
    assert.equal(binary.details.truncation.truncated, false);
    const script = await captureOutputLimit('pi-codemode', async () => {
      await assert.rejects(writeOutputFile('pi-codemode', '.txt', large));
      return { details: {} };
    });
    assert.equal(script.details.truncation.truncated, true);
  } finally {
    for (const [key, original] of env) {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    }
  }
});

test('a prepared Pi runtime routes only Bash and Code Mode text logs after the session is bound', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-n-bound-logs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  installPiRuntimeResolver();
  const { createBashTool, DEFAULT_MAX_BYTES, SessionManager } = await import('../pi/packages/coding-agent/src/index.ts');
  const { writeOutputFile } = await import('../pi/packages/coding-agent/src/utils/output-files.ts');
  const { bindBashOutputDirectory } = await import('../engine/bash-output-path.mjs');
  const originalTemp = tmpdir();
  // Load the actual foreground policy before admission. A normal require
  // from the very same plugin directory must still resolve Node's path API.
  const pluginPath = file => createRequire(join(realRoot, 'node_modules/pi-simple-timeout/lib', file))('node:path');
  const log = 'pi-bash-0123456789abcdef.log';
  const { createBashTimeoutBridge, loadBundledSimpleTimeout } = await import('../engine/bash-timeout.ts');
  const bridge = createBashTimeoutBridge('planner');
  const plugin = await loadBundledSimpleTimeout(bridge);
  const settings = process.env.PI_TIMEOUT_SETTINGS;
  process.env.PI_TIMEOUT_SETTINGS = join(dir, 'timeout.json');
  t.after(() => {
    if (settings === undefined) delete process.env.PI_TIMEOUT_SETTINGS;
    else process.env.PI_TIMEOUT_SETTINGS = settings;
  });
  const starts = [];
  plugin({
    on(name, handler) { if (name === 'session_start') starts.push(handler); },
    getAllTools: () => [{ name: 'bash', sourceInfo: { source: 'builtin' } }],
    registerCommand() {}, appendEntry() {},
  });
  const ctx = { cwd: dir, sessionManager: SessionManager.inMemory(dir) };
  for (const start of starts) await start({}, ctx);
  const output = 'x'.repeat(30 * 1024);
  const foreground = bridge.getPolicy()({ operations: {
    async exec(command, _cwd, { onData }) {
      onData(Buffer.from(output));
      if (command === 'deadline') throw new Error('timeout:1');
      return { exitCode: 0 };
    },
  } });
  const foregroundDirectory = async () => {
    const result = await foreground.execute('fixture', { command: 'fixture' }, undefined, undefined, ctx);
    const path = result.details.fullOutputPath;
    assert.ok(path, result.details.fullOutputError);
    t.after(() => rmSync(path, { force: true }));
    assert.equal(readFileSync(path, 'utf8'), output);
    return dirname(path);
  };
  // Exercise the real writer, including Pi's choice of prefix and extension.
  const bash = createBashTool(dir, { operations: {
    async exec(_command, _cwd, { onData }) {
      onData(Buffer.alloc(DEFAULT_MAX_BYTES + 1, 'x'));
      return { exitCode: 0 };
    },
  } });
  const bashDirectory = async () => {
    const result = await bash.execute('bash', { command: 'fixture' });
    const path = result.details.fullOutputPath;
    assert.ok(path, result.details.fullOutputError);
    t.after(() => rmSync(path, { force: true }));
    return dirname(path);
  };
  const scriptOutput = async extension => {
    const path = await writeOutputFile('pi-codemode', extension, 'fixture');
    t.after(() => rmSync(path, { force: true }));
    assert.equal(readFileSync(path, 'utf8'), 'fixture');
    return path;
  };
  t.after(() => bindBashOutputDirectory({ noSession: true }));
  bindBashOutputDirectory({ mode: 'rpc', sessionDir: dir, noSession: true });
  assert.equal(await bashDirectory(), originalTemp);
  assert.equal(await foregroundDirectory(), originalTemp);
  const unbound = await scriptOutput('.txt');
  assert.equal(dirname(unbound), originalTemp);
  assert.match(basename(unbound), /^pi-codemode-[a-f0-9]{16}\.txt$/);
  assert.equal(pluginPath('background.ts').join(originalTemp, log), join(originalTemp, log));
  bindBashOutputDirectory({ mode: 'rpc', sessionDir: dir });
  assert.equal(await bashDirectory(), dir);
  assert.equal(await foregroundDirectory(), dir);
  // On rejection Pi gives the foreground writer only the last progress
  // update. It must still use the bound directory and save exactly once.
  const before = new Set(readdirSync(dir));
  await assert.rejects(foreground.execute('deadline', { command: 'deadline', timeout: 1 }, undefined, undefined, ctx),
    /Command timed out after 1 seconds/);
  const created = readdirSync(dir).filter(name => !before.has(name));
  assert.equal(created.length, 1);
  assert.equal(readFileSync(join(dir, created[0]), 'utf8'), output);
  const script = await scriptOutput('.txt');
  assert.equal(dirname(script), dir);
  assert.match(basename(script), /^pi-codemode-[a-f0-9]{16}\.log$/);
  const image = await scriptOutput('.png');
  assert.equal(dirname(image), originalTemp);
  assert.ok(image.endsWith('.png'));
  assert.equal(pluginPath('bash-output.ts').join(originalTemp, log), join(originalTemp, log));
  assert.equal(pluginPath('bash-output.ts').join(originalTemp, 'other.log'), join(originalTemp, 'other.log'));
  // Piⁿ owns background logs; the plugin's separate controller is not part of its runtime.
  assert.equal(pluginPath('background.ts').join(originalTemp, log), join(originalTemp, log));
  assert.equal(createRequire(import.meta.url)('node:path').join(originalTemp, log), join(originalTemp, log));
  const other = await writeOutputFile('pi-output', '.log', 'output');
  t.after(() => rmSync(other, { force: true }));
  assert.equal(dirname(other), originalTemp);
  assert.equal(tmpdir(), originalTemp);
});

test('Pi verification accepts the pinned clean checkout and ignored artifacts', t => {
  const f = fixture(t);
  f.write('pi/dist/output.js', 'built');
  f.verify();
  verifyRootPiPins({ installationRoot: f.root, baseline: f.baseline });
});

test('Pi verification rejects another commit and tracked, staged or untracked changes', t => {
  const f = fixture(t);
  f.write('pi/source.js', 'changed\n');
  assert.throws(f.verify, /tracked or untracked changes/);
  f.git('add', 'source.js');
  assert.throws(f.verify, /tracked or untracked changes/);
  f.git('reset', '--hard', '-q', 'HEAD');
  f.write('pi/extra.js', 'untracked');
  assert.throws(f.verify, /tracked or untracked changes/);
  rmSync(join(f.pi, 'extra.js'));
  f.git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'other');
  assert.throws(f.verify, /expected .*restore the pinned submodule/);
});

test('Pi verification detects invalid metadata and reviewed model-data drift', t => {
  const f = fixture(t);
  f.baseline.packageVersion = '1.4.0';
  assert.throws(f.verify, /coding-agent version/);
  f.baseline.packageVersion = '1.5.0';
  f.baseline.packageLockSha256 = '0'.repeat(64);
  assert.throws(f.verify, /package-lock.json/);
  f.baseline.packageLockSha256 = digest('{}\n');
  f.write('engine/model-data/.manifest.json', 'modified');
  assert.throws(f.verify, /model data differs/);
  f.write('engine/model-data/.manifest.json', '{}\n');
  f.write('engine/model-data/extra.json', '{}');
  assert.throws(f.verify, /model-data files/);
});

test('root Pi pins and lock entries must match the recorded release', t => {
  const f = fixture(t);
  const verify = () => verifyRootPiPins({ installationRoot: f.root, baseline: f.baseline });
  f.write('package.json', JSON.stringify({ dependencies: { [peers[0]]: '^1.5.0', [peers[1]]: '1.5.0' } }));
  assert.throws(verify, /must be pinned/);
  f.write('package.json', JSON.stringify({ dependencies: Object.fromEntries(peers.map(name => [name, '1.5.0'])) }));
  f.npmLock.packages[`node_modules/${peers[1]}`].version = '1.4.0';
  f.write('package-lock.json', JSON.stringify(f.npmLock));
  assert.throws(verify, /must be pinned/);
});

test('Pi verification rejects an uninitialized checkout', t => {
  const f = fixture(t);
  rmSync(join(f.pi, '.git'), { recursive: true, force: true });
  assert.throws(f.verify, /Cannot inspect Pi checkout/);
});

function runtimeFixture(t) {
  const f = fixture(t);
  const version = '1.5.0';
  f.write('pi/.gitignore', 'dist/\nnode_modules/\npackages/ai/src/providers/data/\n');
  f.write('pi/package.json', JSON.stringify({ devDependencies: { typescript: version, '@types/node': version } }));
  for (const name of corePackages) {
    f.write(`pi/packages/${name}/package.json`, JSON.stringify({ name: `@fixture/${name}`, version }));
  }
  f.write('pi/tsconfig.json', JSON.stringify({ compilerOptions: { paths: { '@earendil-works/probe': ['./source.js'] } } }));
  f.git('add', '.');
  f.git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'workspace-packages');
  f.baseline.forkCommit = f.git('rev-parse', 'HEAD');
  f.write('engine/pi-lock.json', JSON.stringify(f.baseline));
  for (const name of corePackages) {
    const metadata = JSON.stringify({ name: `@fixture/${name}`, version });
    f.write(`pi/node_modules/@fixture/${name}/package.json`, metadata);
  }
  const manifest = dependencyManifest(f.root);
  f.write('engine/pi-dependencies/package.json', JSON.stringify(manifest));
  const packages = { '': { dependencies: manifest.dependencies } };
  for (const [name, depVersion] of Object.entries(manifest.dependencies)) {
    packages[`node_modules/${name}`] = { version: depVersion, resolved: `https://registry.npmjs.org/${name}`, integrity: 'sha512-AAAA' };
    f.write(`pi/node_modules/${name}/package.json`, JSON.stringify({ name, version: depVersion }));
  }
  f.write('engine/pi-dependencies/package-lock.json', JSON.stringify({ name: manifest.name, version, lockfileVersion: 3, packages }));
  f.write('pi/node_modules/.pi-n-pi-dependencies.json', JSON.stringify(dependencyProfileHashes(f.root)));

  return f;
}

test('Pi source resolution does not opt standalone processes into a disk compile cache', t => {
  const f = runtimeFixture(t);
  // V8's cache is process-wide and cannot be disabled after activation.
  const code = cacheSourceModules => `
    import { getCompileCacheDir } from 'node:module';
    import { installPiRuntimeResolver, verifyRuntimeBaseline } from ${JSON.stringify(new URL('./pi-baseline.mjs', import.meta.url).href)};
    const options = ${JSON.stringify({ installationRoot: f.root, baseline: f.baseline })};
    installPiRuntimeResolver(options);
    const resolver = getCompileCacheDir() ?? null;
    const { cached } = verifyRuntimeBaseline({ ...options, cacheSourceModules: ${cacheSourceModules} });
    await import('@earendil-works/probe');
    console.log(JSON.stringify({ resolver, cached, runtime: getCompileCacheDir() ?? null }));
  `;
  const probe = (extra, cacheSourceModules = true) => {
    const env = { ...process.env, TMPDIR: f.root, TEMP: f.root, TMP: f.root };
    for (const key of ['NODE_COMPILE_CACHE', 'NODE_DISABLE_COMPILE_CACHE', 'PI_N_RUNTIME_CACHE_DIR',
      'PI_N_BASELINE_CONTEXT', 'PI_N_VERIFIED_BASELINE']) delete env[key];
    return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', code(cacheSourceModules)],
      { env: { ...env, ...extra }, encoding: 'utf8' }));
  };
  assert.deepEqual(probe({}), { resolver: null, cached: false, runtime: null });
  const host = { PI_N_BASELINE_CONTEXT: 'probe' };
  const cold = probe(host);
  assert.equal(cold.resolver, null);
  assert.equal(cold.cached, false);
  assert.ok(cold.runtime);
  assert.deepEqual(probe(host), { ...cold, cached: true });
  assert.deepEqual(probe(host, false), { resolver: null, cached: true, runtime: null },
    'skipping V8 cache writes must not disable verified baseline reuse');
  const cache = join(f.root, 'private-runtime');
  const seed = probe({ PI_N_RUNTIME_CACHE_DIR: cache }, false);
  assert.equal(seed.resolver, null);
  assert.equal(seed.cached, false);
  assert.ok(seed.runtime.startsWith(join(cache, 'compile')));
  assert.equal(probe({ ...host, NODE_DISABLE_COMPILE_CACHE: '1' }).runtime, null);
  const explicit = probe({ ...host, NODE_COMPILE_CACHE: join(f.root, 'caller-cache') }, false);
  assert.ok(explicit.runtime);
  assert.equal(explicit.runtime, explicit.resolver);
});

test('verifyRuntimeBaseline deduplicates Git/dependency scans per backend context and invalidates on context or input drift', t => {
  const f = runtimeFixture(t);

  const prevContext = process.env.PI_N_BASELINE_CONTEXT;
  const prevVerified = process.env.PI_N_VERIFIED_BASELINE;
  const prevGit = process.env.PI_N_TRUSTED_GIT;
  t.after(() => {
    if (prevContext === undefined) delete process.env.PI_N_BASELINE_CONTEXT;
    else process.env.PI_N_BASELINE_CONTEXT = prevContext;
    if (prevVerified === undefined) delete process.env.PI_N_VERIFIED_BASELINE;
    else process.env.PI_N_VERIFIED_BASELINE = prevVerified;
    if (prevGit === undefined) delete process.env.PI_N_TRUSTED_GIT;
    else process.env.PI_N_TRUSTED_GIT = prevGit;
    verifyRuntimeBaseline({ installationRoot: realRoot });
  });

  process.env.PI_N_BASELINE_CONTEXT = `test-ctx-1:${Date.now()}`;
  delete process.env.PI_N_VERIFIED_BASELINE;

  const first = verifyRuntimeBaseline({ installationRoot: f.root, baseline: f.baseline });
  assert.deepEqual(first, { verified: true, cached: false });

  // Subsequent prewarm workers in the same backend lifecycle reuse the verified stamp without spawning Git.
  delete process.env.PI_N_VERIFIED_BASELINE;
  process.env.PI_N_TRUSTED_GIT = join(f.root, 'missing-git-binary');
  const second = verifyRuntimeBaseline({ installationRoot: f.root, baseline: f.baseline });
  assert.deepEqual(second, { verified: true, cached: true });

  // Even in the same backend, a changed extension deployment cannot
  // inherit a prior SDK verification stamp.
  f.write('engine/contracts/bundled-extensions.json', '{"schema":1}');
  assert.throws(() => verifyRuntimeBaseline({ installationRoot: f.root, baseline: f.baseline }), /Cannot inspect Pi checkout/);
  rmSync(join(f.root, 'engine/contracts/bundled-extensions.json'));

  // A new backend lifecycle context must re-run full verification (and therefore observe the missing Git binary).
  process.env.PI_N_BASELINE_CONTEXT = `test-ctx-2:${Date.now()}`;
  delete process.env.PI_N_VERIFIED_BASELINE;
  assert.throws(() => verifyRuntimeBaseline({ installationRoot: f.root, baseline: f.baseline }), /Cannot inspect Pi checkout/);

  // Without an explicit backend context, standalone runs never reuse a shared stamp.
  delete process.env.PI_N_BASELINE_CONTEXT;
  delete process.env.PI_N_VERIFIED_BASELINE;
  assert.throws(() => verifyRuntimeBaseline({ installationRoot: f.root, baseline: f.baseline }), /Cannot inspect Pi checkout/);
});

test('host-primed baseline stamps survive private temp changes and still reject fingerprint drift', t => {
  const f = runtimeFixture(t);
  const cache = join(f.root, 'runtime-cache');
  const context = `private-cache:${f.root}`;
  const probe = (session, cached, backendContext = context) => {
    const temp = join(f.root, session);
    mkdirSync(temp);
    const env = { ...process.env, TMPDIR: temp, TMP: temp, TEMP: temp,
      PI_N_RUNTIME_CACHE_DIR: cache, PI_N_BASELINE_CONTEXT: backendContext };
    delete env.PI_N_VERIFIED_BASELINE;
    if (cached) env.PI_N_TRUSTED_GIT = join(f.root, 'missing-git');
    const code = `import { verifyRuntimeBaseline } from ${JSON.stringify(pathToFileURL(join(realRoot, 'scripts/pi-baseline.mjs')).href)};
      console.log(JSON.stringify(verifyRuntimeBaseline({ installationRoot: ${JSON.stringify(f.root)}, baseline: ${JSON.stringify(f.baseline)} })));`;
    return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', code], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  };
  assert.deepEqual(probe('session-a', false), { verified: true, cached: false });
  const old = new Date(Date.now() - 3600000);
  for (const name of readdirSync(join(cache, 'baseline'))) utimesSync(join(cache, 'baseline', name), old, old);
  assert.deepEqual(probe('new-backend', false, `${context}:next`), { verified: true, cached: false });
  assert.deepEqual(probe('session-b', true), { verified: true, cached: true });
  f.write('pi/package-lock.json', '{"drift":true}\n');
  assert.throws(() => probe('session-c', true), /Command failed/);
});

test('bundled desktop manifest verification replaces .git and rejects drift, missing, or extra files', t => {
  const f = fixture(t);
  rmSync(join(f.pi, '.git'), { recursive: true, force: true });
  const manifest = buildBundledPiManifest(f.pi, f.baseline);
  f.write(`pi/${BUNDLED_PI_MANIFEST_FILE}`, `${JSON.stringify(manifest, null, 2)}\n`);

  // Clean bundled runtime passes without Git.
  f.verify();

  // Directory entries must reject links before traversing a linked tree.
  const link = join(f.pi, 'linked');
  symlinkSync(join(f.pi, 'packages'), link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(f.verify, /must not contain symbolic links: linked/);
  rmSync(link);

  // Modified file fails integrity check.
  f.write('pi/source.js', 'tampered\n');
  assert.throws(f.verify, /integrity mismatch/);
  f.write('pi/source.js', 'export {};\n');

  // Extra untracked file fails file list check.
  f.write('pi/extra.js', 'untracked\n');
  assert.throws(f.verify, /file list mismatch/);
  rmSync(join(f.pi, 'extra.js'));

  // Missing file fails file list check.
  rmSync(join(f.pi, 'source.js'));
  assert.throws(f.verify, /file list mismatch/);
  f.write('pi/source.js', 'export {};\n');

  // Mismatched forkCommit fails manifest check.
  f.write(`pi/${BUNDLED_PI_MANIFEST_FILE}`, `${JSON.stringify({ ...manifest, forkCommit: '0'.repeat(40) })}\n`);
  assert.throws(f.verify, /does not match engine\/pi-lock\.json/);
});

test('runtime-only dependency verification is restricted to trusted bundled installations and rejects dev/extra packages', t => {
  const f = fixture(t);
  const version = '1.5.0';
  f.write('pi/package.json', JSON.stringify({ devDependencies: { typescript: version, '@types/node': version } }));
  for (const name of corePackages) {
    const deps = name === 'coding-agent' ? { 'runtime-pkg': '1.0.0' } : {};
    const devDeps = name === 'coding-agent' ? { vitest: '4.0.0' } : {};
    f.write(
      `pi/packages/${name}/package.json`,
      JSON.stringify({ name: `@fixture/${name}`, version, dependencies: deps, devDependencies: devDeps }),
    );
  }
  const manifest = dependencyManifest(f.root);
  f.write('engine/pi-dependencies/package.json', JSON.stringify(manifest));
  const packages = { '': { dependencies: manifest.dependencies } };
  for (const [name, depVersion] of Object.entries(manifest.dependencies)) {
    packages[`node_modules/${name}`] = {
      version: depVersion,
      resolved: `https://registry.npmjs.org/${name}`,
      integrity: 'sha512-AAAA',
    };
  }
  // Transitive packages must be visited even when a peer points back to the root.
  packages['node_modules/runtime-pkg'].dependencies = { nested: '1.0.0' };
  packages['node_modules/nested'] = {
    version: '1.0.0', resolved: 'https://registry.npmjs.org/nested', integrity: 'sha512-AAAA',
    peerDependencies: { 'runtime-pkg': '1.0.0' },
  };
  f.write('pi/node_modules/nested/package.json', JSON.stringify({ name: 'nested', version: '1.0.0' }));
  const depLock = { name: manifest.name, version, lockfileVersion: 3, packages };
  f.write('engine/pi-dependencies/package-lock.json', JSON.stringify(depLock));

  const runtimeKeys = computeRuntimeDependencyKeys(f.root, depLock);
  assert.equal(runtimeKeys.has('node_modules/runtime-pkg'), true);
  assert.equal(runtimeKeys.has('node_modules/nested'), true);
  assert.equal(runtimeKeys.has('node_modules/typescript'), false);
  assert.equal(runtimeKeys.has('node_modules/vitest'), false);
  assert.equal(runtimeKeys.has('node_modules/@types/node'), false);

  // Convert fixture into a sealed bundled-desktop runtime without .git.
  rmSync(join(f.pi, '.git'), { recursive: true, force: true });
  for (const name of corePackages) {
    f.write(
      `pi/node_modules/@fixture/${name}/package.json`,
      JSON.stringify({
        name: `@fixture/${name}`,
        version,
        dependencies: name === 'coding-agent' ? { 'runtime-pkg': '1.0.0' } : {},
        devDependencies: name === 'coding-agent' ? { vitest: '4.0.0' } : {},
      }),
    );
  }
  f.write('pi/node_modules/runtime-pkg/package.json', JSON.stringify({ name: 'runtime-pkg', version: '1.0.0' }));
  f.write(
    'pi/node_modules/.pi-n-pi-dependencies.json',
    JSON.stringify({ ...dependencyProfileHashes(f.root), mode: PI_DEPENDENCIES_MODE_RUNTIME_ONLY }),
  );
  f.write(`pi/${BUNDLED_PI_MANIFEST_FILE}`, `${JSON.stringify(buildBundledPiManifest(f.pi, f.baseline), null, 2)}\n`);

  assert.equal(verifyPiDependencies(f.root), version);

  // Pruned dev-only packages must be rejected as extraneous in runtime-only bundles.
  f.write('pi/node_modules/typescript/package.json', JSON.stringify({ name: 'typescript', version }));
  assert.throws(() => verifyPiDependencies(f.root), /Extraneous Pi dependency: node_modules\/typescript/);
  rmSync(join(f.pi, 'node_modules/typescript'), { recursive: true, force: true });

  // Missing required runtime dependency must still fail.
  rmSync(join(f.pi, 'node_modules/runtime-pkg'), { recursive: true, force: true });
  assert.throws(() => verifyPiDependencies(f.root), /Installed Pi dependency mismatch: node_modules\/runtime-pkg/);
  f.write('pi/node_modules/runtime-pkg/package.json', JSON.stringify({ name: 'runtime-pkg', version: '1.0.0' }));

  // verifyRuntimeBaseline deduplicates scans on a .git-less bundled runtime and invalidates on manifest drift.
  const prevContext = process.env.PI_N_BASELINE_CONTEXT;
  const prevVerified = process.env.PI_N_VERIFIED_BASELINE;
  const prevGit = process.env.PI_N_TRUSTED_GIT;
  t.after(() => {
    if (prevContext === undefined) delete process.env.PI_N_BASELINE_CONTEXT;
    else process.env.PI_N_BASELINE_CONTEXT = prevContext;
    if (prevVerified === undefined) delete process.env.PI_N_VERIFIED_BASELINE;
    else process.env.PI_N_VERIFIED_BASELINE = prevVerified;
    if (prevGit === undefined) delete process.env.PI_N_TRUSTED_GIT;
    else process.env.PI_N_TRUSTED_GIT = prevGit;
  });

  process.env.PI_N_BASELINE_CONTEXT = `bundled-ctx-${Date.now()}`;
  delete process.env.PI_N_VERIFIED_BASELINE;
  process.env.PI_N_TRUSTED_GIT = join(f.root, 'missing-git-binary');

  const first = verifyRuntimeBaseline({ installationRoot: f.root, baseline: f.baseline });
  assert.deepEqual(first, { verified: true, cached: false });

  delete process.env.PI_N_VERIFIED_BASELINE;
  const second = verifyRuntimeBaseline({ installationRoot: f.root, baseline: f.baseline });
  assert.deepEqual(second, { verified: true, cached: true });

  // Manifest schema/hash drift must invalidate the cached fingerprint and fail closed.
  const manifestPath = join(f.pi, BUNDLED_PI_MANIFEST_FILE);
  const currentManifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  writeFileSync(manifestPath, `${JSON.stringify({ ...currentManifest, packageLockSha256: '0'.repeat(64) })}\n`);
  delete process.env.PI_N_VERIFIED_BASELINE;
  assert.throws(
    () => verifyRuntimeBaseline({ installationRoot: f.root, baseline: f.baseline }),
    /does not match engine\/pi-lock\.json/,
  );
});
