// Execute only after static admission of the entire extracted package. This
// smoke has no PATH Node, development cwd, inherited agent data or build keys.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { declarations } from '../engine/extension-manifest.mjs';
import { BROWSER_API_MEDIA_TYPE } from '../src/services/apiContract.generated.ts';
import { bundledExtensionNames } from './bundled-extensions.mjs';
import { compareInventory, inventory, under } from './desktop-payload.mjs';
import { acpBinary, backendMediaType, hostTargetMatches, probeEnvironment } from './desktop-stage.mjs';
import { lock } from './pi-baseline.mjs';

// Compare every private file, including SDK implementation bytes deliberately
// outside the backend cache key. Never execute a candidate to calculate its key.
export function admitPrivateCopy(replies, publicFiles, prepared) {
  const [source, candidate] = replies;
  assert.equal(replies.length, 2);
  assert.equal(source.ok, true);
  assert.match(source.key, /^[a-f0-9]{64}$/);
  assert.equal(candidate.ok, true, candidate.error);
  assert.equal(candidate.key, source.key, 'Stale private desktop cache key');
  const prefixes = ['pi/', 'scripts/', 'engine/', ...bundledExtensionNames.map(name => 'node_modules/' + name + '/')];
  const expected = new Map([...publicFiles].filter(([name]) =>
    ['package.json', 'package-lock.json'].includes(name) || prefixes.some(prefix => name.startsWith(prefix))));
  compareInventory(expected, inventory(prepared), 'Private desktop cache');
  return source.key;
}

export function smokeDesktopRuntime(target, resources, files, metadata, base) {
  if (!hostTargetMatches(target)) throw new Error('Native desktop smoke requires ' + target.id);
  const options = probeEnvironment(base);
  const { env } = options;
  // Discovery requires a visible model; never authenticate or send a prompt.
  mkdirSync(env.PI_CODING_AGENT_DIR);
  writeFileSync(join(env.PI_CODING_AGENT_DIR, 'models.json'), JSON.stringify({ providers: { fixture: {
    baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-completions', apiKey: 'fixture', models: [{ id: 'offline' }],
  } } }));
  writeFileSync(join(env.PI_CODING_AGENT_DIR, 'acp.json'), '{"enabled":true}');
  const runtime = realpathSync(join(resources, 'runtime'));
  const node = join(resources, target.nodeRelPath);
  const launcher = join(runtime, acpBinary(target));
  const run = (exe, args, extra) => execFileSync(exe, args, { ...options, ...extra }).trim();
  const script = (dir, entry, ...args) => run(node, [join(dir, entry), ...args]);
  const cli = 'engine/entrypoint.mjs';
  const prepare = join(runtime, 'scripts/prepare-native-runtime.mjs');
  assert.equal(backendMediaType(join(runtime, target.backendBinary), { ...options, version: metadata.version }), BROWSER_API_MEDIA_TYPE,
    'Packaged backend API contract mismatch');
  const identity = JSON.parse(run(node, ['-p', 'JSON.stringify([process.versions.node,process.platform,process.arch])']));
  assert.deepEqual(identity, [metadata.nodeVersion, target.platform, target.arch]);

  const prepared = realpathSync(run(node, [prepare]));
  assert.equal(dirname(prepared), realpathSync(options.env.PI_N_NATIVE_RUNTIME_PARENT));
  const key = run(node, [prepare, '--cache-key']);
  for (const phase of ['cold', 'warm']) {
    const replies = run(node, [prepare, '--cache-key-session'], {
      input: JSON.stringify({ verify: prepared }) + '\n',
    }).split(/\r?\n/).map(line => JSON.parse(line));
    const current = admitPrivateCopy(replies, under(files, 'runtime/'), prepared);
    assert.equal(current, key, 'Private desktop key changed between launches');

    // Observe a real cache miss then hit on each root. Load the lazy SDKs
    // through the same public/private split as the installed launchers.
    for (const dir of [runtime, prepared]) {
      const probe = JSON.parse(run(node, ['--input-type=module', '-e', `
        import { verifyRuntimeBaseline } from './scripts/pi-baseline.mjs';
        const { cached } = verifyRuntimeBaseline();
        await import('./engine/a2a/client.mjs');
        if (process.argv[1]) {
          // Client discovery never loads the server's SDK exports or native
          // SQLite. Probe both with the bundled Node, without opening a port.
          await import('./engine/a2a/server.mjs');
          const { TaskStore } = await import('./engine/a2a/store.mjs');
          const store = new TaskStore(':memory:');
          store.close();
        }
        const commands = process.argv[1]
          ? (await (await import('./engine/headless/catalog.mjs')).discover(process.argv[1], false)).commands
          : [];
        console.log(JSON.stringify({ cached, names: commands.map(item => item.name) }));
      `, dir === runtime ? options.cwd : ''], { cwd: dir }));
      assert.equal(probe.cached, phase === 'warm', 'Unexpected ' + phase + ' baseline state: ' + dir);
      if (dir === runtime) {
        for (const item of declarations) {
          const enabled = item.defaultEnabled && (item.roles.includes('*') || item.roles.includes('direct'));
          for (const name of item.commands) assert.equal(probe.names.includes(name), enabled, name);
        }
      }
      assert.equal(script(dir, cli, '--version'), lock.packageVersion);
    }
    const provider = JSON.parse(run(launcher, ['--t3-config'])).providerInstances['pi-n'];
    assert.deepEqual(provider, JSON.parse(script(runtime, cli, 'acp', '--t3-config')).providerInstances['pi-n']);
    assert.equal(provider.config.commandPath, realpathSync(launcher));
    assert.deepEqual(provider.config.commandArgs, []);
    const hello = JSON.parse(run(launcher, [], { input: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} },
    }) + '\n' }));
    assert.equal(hello.id, 1);
    assert.equal(hello.result.protocolVersion, 1);
    assert.equal(hello.result.agentInfo.name, 'pi-n');
    assert.equal(hello.result.agentInfo.version, metadata.version);
    const catalog = JSON.parse(run(node, [join(runtime, 'engine/extensions-host.ts')], {
      input: JSON.stringify({ version: 1, operation: 'catalog' }),
    })).result.extensions;
    for (const item of declarations) {
      const rows = catalog.filter(row => row.id === item.id);
      assert.equal(rows.length, 1, item.id);
      assert.equal(rows[0].bundled, true);
      assert.equal(rows[0].enabled, item.defaultEnabled, item.id);
      assert.equal(rows[0].path, join(runtime, item.npm ? 'node_modules/' + item.name : 'engine', item.entry));
    }
    console.log('[desktop:verify] ' + phase + ' Pi ' + lock.packageVersion + ', Node ' + identity.join('/') +
      ', ACP, ' + declarations.length + ' extensions, private key ' + key);
  }
}
