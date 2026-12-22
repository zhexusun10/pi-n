import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  analyzeModules, bindings, browserEdgeChanges, browserPortViolations, changeBreadth, deliverySites,
  piReferences, production, reachable, sourceFiles, sourceModules,
} from './architecture-metrics.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Scan standalone tests for boundary violations too, even though they are
// outside the production metrics. Reuse parsed references across guards.
let modules;
const allModules = () => modules ??= sourceModules({ includeNonProduction: true });

test('architecture boundaries keep domain code independent of HTTP, React views and shell source paths', () => {
  const violations = [];
  for (const file of sourceFiles('backend/src', ['.rs'])) {
    const name = file.slice('backend/src/'.length);
    // New role modules are domains by default. Only the server and
    // composition roots wire HTTP; standalone fixtures can run test servers.
    if (/^(?:(?:lib|main|server)\.rs$|(?:bin|server)\/)/.test(name)) continue;
    const domain = production(file);
    if (!domain && !/^(?:runtime|store|engine|model|api_contract|attachment_inputs|session_branch|hook_resources)\//.test(name)) continue;
    const source = readFileSync(join(root, file), 'utf8');
    if (/\b(?:crate|super)\s*::\s*server\b|\buse\s+(?:crate|super)::\{[^;]*\bserver\b/.test(source) ||
        (domain && /\btiny_http\s*::|\buse\s+tiny_http\b/.test(source))) violations.push(file);
  }
  for (const [name, imports] of allModules()) {
    if (!name.startsWith('src/services/')) continue;
    for (const { specifier, target } of imports) {
      if (/^src\/(?:app|components|features|hooks)\//.test(target)) violations.push(name + ' -> ' + specifier);
    }
  }
  for (const file of sourceFiles('src-tauri/src', ['.rs'])) {
    if (/\bpath\s*=\s*"[^"]*backend\/src\//.test(readFileSync(join(root, file), 'utf8'))) violations.push(file);
  }
  assert.deepEqual(violations, [], 'See docs/architecture/runtime.md before introducing a reverse dependency');
});

function assertBrowserBoundaries(files) {
  assert.deepEqual(browserPortViolations(files), []);
}

test('browser application and views cannot load transport through helpers', () => {
  assertBrowserBoundaries(allModules());
  const snapshot = new Map([
    ['src/features/planner/application/handler.ts', "export * from '@/lib/helper';"],
    ['src/lib/helper.ts', "const load = () => import('/src/services/runtime');"],
    ['src/services/runtime.ts', ''],
    ['src/services/apiClient.ts', ''],
  ]);
  const check = () => assertBrowserBoundaries(sourceModules({ snapshot }));
  assert.throws(check, /handler\.ts reaches src\/services\/runtime\.ts/);
  snapshot.set('src/lib/helper.ts', "export type * from '@/services/runtime';");
  check();
  snapshot.delete('src/features/planner/application/handler.ts');
  const selector = 'src/features/workbench/selectors/select.ts';
  snapshot.set(selector, "import '@/lib/helper';");
  snapshot.set('src/lib/helper.ts', "export * from '@/services/runtimeEvents.js';");
  assert.throws(check, /select\.ts reaches src\/services\/runtimeEvents/);
  snapshot.delete(selector);
  snapshot.set('src/components/View.tsx', "import '@/lib/helper';");
  snapshot.set('src/lib/helper.ts', "export { jsonRequest as send } from '@/services/apiClient';");
  assert.throws(check, /helper\.ts takes jsonRequest/);
  snapshot.set('src/lib/helper.ts', "const raw = () => import('@/services/apiClient');");
  assert.throws(check, /helper\.ts takes \*/);
  snapshot.set('src/services/apiErrors.ts', '');
  snapshot.set('src/lib/helper.ts', `
    import { ApiRequestError } from '@/services/apiErrors';
    import type { ApiRequestOptions } from '@/services/apiClient';
  `);
  check();
  snapshot.set('src/services/runtime.ts', "export * from './apiClient';");
  assert.throws(check, /runtime\.ts takes \*/);
});

test('browser HTTP and IPC capabilities are not view facts or service barrel exports', () => {
  const view = 'src/components/View.tsx';
  const barrel = 'src/services/index.ts';
  const check = (name, source) => assertBrowserBoundaries(sourceModules({ snapshot: new Map([
    ['src/services/desktopPlatform.ts', ''],
    ['src/services/apiBase.ts', ''],
    ['src/services/apiContract.generated.ts', ''],
    ['src/services/apiClient.ts', "import './apiBase';"],
    ['src/services/runtime.ts', "import { jsonRequest } from './apiClient';"],
    [name, source],
  ]) }));

  check(view, `
    import { isTauriDesktop as desktop, getDesktopTitlebarInset } from '@/services/desktopPlatform';
    import type { ApiCommand } from '@/services/apiContract.generated';
    export type * from '@/services/apiBase';
  `);
  check(barrel, "export { isTauriDesktop } from './desktopPlatform';");
  check('src/services/keepAwake.ts', `
    import { getTauriInvoke as invoke, isTauriDesktop as desktop } from './desktopPlatform';
    export { desktop };
  `);
  check('src/services/product.ts', "import { runtimeService } from './runtime';");
  check('src/services/planningStream.ts', "import type { postPlanningStream } from './apiClient';");

  for (const [entry, source] of [
    [view, "import { isTauriDesktop as desktop } from '@/services/apiBase';"],
    [view, "import { ApiRequestError, type ApiRequestOptions } from '@/services/apiClient';"],
    ['src/features/workspace/useWorkspaceBootstrap.ts', "import { resolveBackendBaseUrl } from '../../services/apiBase';"],
    ['src/lib/helper.ts', "import * as policies from '/src/services/apiContract.generated.ts?lazy';"],
    [barrel, "export { COMMAND_POLICIES as policies } from './apiContract.generated';"],
    [barrel, "const api = require('./apiBase');"],
    ['src/services/planningStream.ts', "import { postPlanningStream } from './apiClient';"],
    ['src/services/runtime.ts', "import { jsonRequest as raw } from './apiClient'; export { raw as send };"],
    ['src/services/runtime.ts', "export const client = await import('./apiClient');"],
    [view, "import { getTauriInvoke as invoke } from '@/services/desktopPlatform';"],
    [view, "import * as host from '@/services/desktopPlatform';"],
    [view, "const host = import('/src/services/desktopPlatform');"],
    [barrel, "export * from './desktopPlatform';"],
    [barrel, "import * as host from './desktopPlatform'; export const invoke = host.getTauriInvoke;"],
    [barrel, "export { getTauriInvoke as invoke } from './desktopPlatform';"],
    [barrel, "const {getTauriInvoke: raw} = await import('./desktopPlatform'); export {raw as call};"],
    [barrel, "import { getTauriInvoke as raw } from './desktopPlatform'; const get = raw; export { get as invoke };"],
  ]) {
    assert.throws(() => check(entry, source), /takes /, source);
  }
});

test('passive browser ports cannot load transport or React through a helper', () => {
  for (const name of ['apiErrors', 'desktopPlatform', 'keepAwake']) {
    const entry = 'src/services/' + name + '.ts';
    assert.ok(allModules().has(entry), 'Missing passive port: ' + entry);
    const snapshot = new Map([
      [entry, "export * from '@/lib/helper';"],
      ['src/lib/helper.ts', "import type { Component } from 'react'; export type * from '@/services/runtime';"],
    ]);
    const check = () => assertBrowserBoundaries(sourceModules({ snapshot }));
    check();
    for (const port of ['apiBase', 'apiClient', 'apiContract.generated', 'runtime', 'runtimeEvents', 'planningStream', 'sseFrames']) {
      snapshot.set('src/services/' + port + '.ts', '');
      snapshot.set('src/lib/helper.ts', "import('@/services/" + port + "');");
      assert.throws(check, /reaches src\/services\//, port);
    }
    for (const external of ['react', 'react-dom/client', 'react/jsx-runtime']) {
      snapshot.set('src/lib/helper.ts', "export * from '" + external + "';");
      assert.throws(check, /reaches react/, external);
    }
  }
});

test('upstream Pi SDK/CLI imports stay isolated inside the engine Pi compatibility bindings', () => {
  const violations = [];
  for (const [name, imports] of allModules()) {
    if (name.startsWith('engine/contracts/') && imports.length) {
      violations.push(name + ': shared transcript contracts must be dependency-free');
    }
    for (const { specifier, target } of imports) {
      if (name.startsWith('src/') && target.startsWith('engine/') && !target.startsWith('engine/contracts/')) {
        violations.push(name + ': frontend may only import shared contracts from engine (' + specifier + ')');
      }
      if (name.startsWith('engine/') && target.startsWith('src/')) {
        violations.push(name + ': engine must not import the frontend (' + specifier + ')');
      }
      if (!bindings.includes(name) && /(?:^|\/)(?:pi|@earendil-works)\//.test(target)) {
        violations.push(name + ': forbidden Pi import "' + specifier + '" (use a Pi compatibility binding)');
      }
    }
  }

  // Launcher arguments can embed a preload path without an import statement.
  const backend = sourceFiles('backend/src', ['.rs']);
  for (const name of [...allModules().keys(), ...backend]) {
    if (bindings.includes(name)) continue;
    const text = readFileSync(join(root, name), 'utf8');
    if (/['"`][^'"\n`]*pi\/packages\/[^'"\n`]*\/src\//.test(text) ||
        (name.endsWith('.rs') && /(?:from\s+|(?:import|require)\s*\(?\s*)['"][^'"]*(?:\/pi\/|@earendil-works\/)/.test(text))) {
      violations.push(name + ': worker launcher depends on an upstream Pi source path');
    }
  }
  assert.deepEqual(violations, []);
});

function assertPiLoads(files) {
  // Review actual defining modules, not a budget that trades one private
  // import for another. The provider must not load the coding-agent barrel.
  const shared = ['core/settings-manager', 'core/tools/path-utils'];
  const codingAgent = {
    'engine/pi-compat.ts': [...shared, 'index', 'cli/agent-dir-arg', 'cli/setup', 'core/keybindings',
      'core/extensions/jiti-loader', 'core/extensions/virtual-modules', 'core/mcp-servers',
      'core/nested-tool-calls', 'core/output-guard', 'core/session-export', 'core/usage-totals',
      'extensions/mcp/config', 'extensions/mcp/index', 'utils/paths'],
    'engine/pi-provider-compat.ts': [...shared, 'core/model-config', 'core/model-resolver',
      'core/model-runtime', 'core/prompt-templates', 'core/skills', 'utils/json'],
  };
  for (const { name, target, typeOnly } of piReferences(files)) {
    if (typeOnly) continue;
    // Public package roots, AI API entry points and codemode/source.
    if (/^pi\/packages\/(?:(?!coding-agent\/)[^/]+\/src\/index|ai\/src\/api\/[^/]+|codemode\/src\/source)\.ts$/.test(target)) continue;
    assert.ok(codingAgent[name]?.some(path => target === 'pi/packages/coding-agent/src/' + path + '.ts'),
      'Unreviewed Pi load: ' + name + ' -> ' + target);
  }
}

test('Pi runtime imports stay on public entry points or reviewed binding-specific modules', () => {
  assertPiLoads(allModules());
  const files = source => sourceModules({ snapshot: new Map([['engine/pi-provider-compat.ts', source]]) });
  assertPiLoads(files("export type * from '@earendil-works/pi-coding-agent';"));
  assert.throws(() => assertPiLoads(files("import('@earendil-works/pi-coding-agent');")), /Unreviewed Pi load/);
  assert.throws(() => assertPiLoads(files("export * from '../pi/packages/coding-agent/src/core/agent-session.ts';")),
    /Unreviewed Pi load/);
});

function assertRuntimeBoundaries({ edges, cycles }) {
  assert.deepEqual(cycles, [], 'Cyclic runtime components');
  for (const name of bindings) {
    assert.ok(edges.has(name), 'Missing compatibility binding: ' + name);
    for (const file of reachable(edges, name)) {
      if (!bindings.includes(file)) assert.match(file,
        /^engine\/(?:contracts\/|(?:agent-dir|path-identity|model-config-overlay|model-visibility)\.mjs$)/,
        'Pi binding reaches ' + file);
    }
  }
  for (const [name, dependencies] of edges) {
    if (dependencies.has('engine/session-queue.ts') || dependencies.has('engine/tool-execution.ts')) {
      assert.equal(name, 'engine/host-session.ts');
    }
    if (dependencies.has('engine/host-session.ts')) assert.equal(name, 'engine/pi-cli-services.ts');
  }
}

test('engine runtime dependencies and browser imports have no cycles and the Pi binding cannot load host policy', () => {
  assertRuntimeBoundaries(analyzeModules(allModules()));
});

test('tool observers and extension adapters cannot load the host tool pipeline', () => {
  const { edges } = analyzeModules(allModules());
  // Follow re-exports and literal lazy imports too. An extra intermediate
  // module must not turn an observer into an implicit session bootstrap.
  function closure(name) {
    const entry = 'engine/' + name + '.ts';
    assert.ok(edges.has(entry), 'Missing observer: ' + entry);
    return reachable(edges, entry);
  }

  const observations = ['engine/tool-scope.ts', 'engine/tool-call-identity.ts'];
  for (const [name, allowed] of [
    ['tool-scope', observations],
    ['tool-file-evidence', observations],
    ['tool-context', [...observations, 'engine/codemode-usage.ts', 'engine/tool-usage.ts']],
    ['steer-tools', ['engine/queue-access.ts']],
  ]) {
    for (const file of closure(name)) assert.ok(allowed.includes(file), name + ' reaches ' + file);
  }

  // The permitted modules also export mutators. Observers need only
  // a predicate or evidence, never queue editors or loop control.
  for (const [name, allowed] of [
    ['steer-tools', ['someUnreadSteer']],
    ['tool-file-evidence', ['toolObservation', 'toolRpcUI']],
  ]) {
    for (const { target, typeOnly, names } of allModules().get('engine/' + name + '.ts')) {
      if (typeOnly || !target.startsWith('engine/')) continue;
      assert.ok(names?.every(key => allowed.includes(key)), name + ' takes ' + (names ?? '*') + ' from ' + target);
    }
  }

  // Adapters may use Pi and the scheduler, but policy and lifetime hooks
  // come only from the host. Reading quiet stops needs no scheduler either.
  const hooks = ['host-session', 'session-queue', 'session-startup', 'retry-policy', 'tool-execution',
    'tool-result-policy', 'nested-execution'];
  function exclude(name, policies) {
    const dependencies = closure(name);
    for (const policy of policies) {
      assert.ok(!dependencies.has('engine/' + policy + '.ts'), name + ' reaches ' + policy);
    }
  }
  for (const name of ['global-extensions', 'session-jobs', 'bash-timeout', 'codemode-background']) exclude(name, hooks);
  for (const name of ['prompt-extension', 'tool-registry', 'session-owner', 'rpc-extensions', 'nested-execution']) {
    exclude(name, [...hooks, 'session-jobs', 'foreground-jobs']);
  }
});

test('Pi binding guard follows lazy dependencies through an allowed helper', () => {
  const snapshot = new Map([
    ['engine/pi-compat.ts', "import './agent-dir.mjs';"],
    ['engine/pi-provider-compat.ts', ''],
    ['engine/agent-dir.mjs', "const load = () => import('./host-policy.ts');"],
    ['engine/host-policy.ts', ''],
  ]);
  assert.throws(() => assertRuntimeBoundaries(analyzeModules(sourceModules({ snapshot }))),
    /Pi binding reaches engine\/host-policy\.ts/);
});

test('type-only barrels cross source boundaries but do not close runtime cycles', () => {
  const snapshot = new Map([
    ['src/types.ts', `
      import type { Item } from '@/view';
      export type * from './view';
      export type { Item as Alias } from './view';
      type View = typeof import('./view');
    `],
    ['src/view.tsx', `
      import './types';
      import { type A } from './inline';
      export { type B } from './barrel';
    `],
    ['src/inline.ts', ''],
    ['src/barrel.ts', ''],
    ['src/ambient.d.ts', "export * from './view';"],
  ]);
  const files = sourceModules({ snapshot });
  assert.deepEqual(files.get('src/types.ts').map(ref => ref.typeOnly), [true, true, true, true]);
  const { edges, cycles } = analyzeModules(files);
  assert.deepEqual(edges.get('src/types.ts'), new Set());
  assert.deepEqual(edges.get('src/ambient.d.ts'), new Set());
  // Under Node stripping, each inline-only declaration still loads its target.
  assert.deepEqual(edges.get('src/view.tsx'), new Set(['src/types.ts', 'src/inline.ts', 'src/barrel.ts']));
  assert.deepEqual(cycles, []);
});

test('runtime graph separates binding consumers from dependencies and counts cyclic components, not paths', () => {
  const snapshot = new Map([
    ['engine/pi-compat.ts', "import './leaf'; export type * from './top';"],
    ['engine/leaf.ts', "import './util';"],
    ['engine/util.ts', ''],
    ['engine/a.ts', "export * from './pi-compat.ts'; import('./pi-compat.ts?lazy'); import './b';"],
    ['engine/b.ts', "require('./a');"],
    ['engine/top.ts', "import './b'; import type { T } from './pi-compat';"],
    ['engine/extra.test.ts', "import './pi-compat';"],
    ['engine/contracts/shared.ts', ''],
    ['src/view.tsx', "import(`@/panel`); import '/engine/contracts/shared';"],
    ['src/panel/index.ts', "export * from '../view'; import './index'; import '../wire.generated';"],
    ['src/wire.generated.ts', ''],
    ['src/loop.ts', "import './loop';"],
  ]);
  const analysis = analyzeModules(sourceModules({ snapshot }));
  const { runtime, runtimeConsumers, localRuntime } = analysis.metrics;
  assert.deepEqual(runtime['pi-compat'], { direct: 1, reachable: 2 });
  assert.deepEqual(runtimeConsumers['pi-compat'], { direct: 1, reachable: 3 });
  assert.deepEqual(localRuntime, {
    engine: { edges: 6, cyclicComponents: 1 },
    browser: { edges: 6, cyclicComponents: 2 },
  });
  assert.deepEqual(analysis.cycles.sort(), [
    ['engine/a.ts', 'engine/b.ts'], ['src/loop.ts'], ['src/panel/index.ts', 'src/view.tsx'],
  ]);
  assert.throws(() => assertRuntimeBoundaries(analysis), /Cyclic runtime components/);
});

test('browser port breadth counts distinct consumers across sibling ports and follows local dependencies', () => {
  const snapshot = new Map([
    ['src/services/desktopPlatform.ts', ''],
    ['src/services/apiBase.ts', "import { isTauriDesktop } from './desktopPlatform';"],
    ['src/services/apiClient.ts', "import './apiBase';"],
    ['src/services/runtime.ts', "import './apiBase'; import './apiClient';"],
    ['src/view.tsx', `
      import '@/services/runtime';
      import('/src/services/runtime?lazy');
      import { isTauriDesktop } from '@/services/desktopPlatform';
    `],
    ['src/outer.ts', "export * from './view';"],
    ['src/services/apiErrors.ts', "import '/engine/contracts/shared';"],
    ['engine/contracts/shared.ts', ''],
    ['src/services/runNavigation.ts', "import './apiErrors'; import type { runtimeService } from './runtime';"],
    ['src/view.test.ts', "import '@/services/apiBase';"],
  ]);
  const before = analyzeModules(sourceModules({ snapshot }));
  const { browserPorts } = before.metrics;
  assert.deepEqual(browserPorts.consumers.apiBase, { direct: 2, reachable: 4 });
  assert.deepEqual(browserPorts.consumers.runtime, { direct: 1, reachable: 2 });
  assert.equal(browserPorts.consumers.planningStream, null);
  assert.deepEqual(browserPorts.unions.transport, { direct: 3, reachable: 4 });
  assert.deepEqual(browserPorts.unions.all, { direct: 5, reachable: 6 });
  assert.deepEqual(browserPorts.dependencies.runNavigation, { direct: 1, reachable: 2 });
  assert.equal(browserPorts.violations, 0);
  snapshot.set('src/view.tsx', "import './services/apiBase'; import { isTauriDesktop } from './services/desktopPlatform';");
  const after = analyzeModules(sourceModules({ snapshot }));
  assert.equal(after.metrics.browserPorts.violations, 1);
  assert.deepEqual(browserEdgeChanges(before.edges, after.edges), {
    added: [['src/view.tsx', 'src/services/apiBase.ts']],
    removed: [['src/view.tsx', 'src/services/runtime.ts']],
  });
});

test('change breadth unions tracked and new source without counting test or generated files', () => {
  const tracked = ['engine/a.ts', 'backend/src/b.rs', 'backend/src/b_tests.rs', 'src/api.generated.ts'];
  const untracked = ['engine/a.ts', 'src/new view.tsx', 'src/view.test.ts', 'engine/model-data-local/x.ts'];
  assert.deepEqual(changeBreadth(tracked, untracked), { files: 3, engine: 1, frontend: 1, backend: 1 });
});

test('only the delivery authority constructs steer status events and withdrawal references', () => {
  const { constructions, withdrawals, outsideAuthority } = deliverySites();
  assert.deepEqual(outsideAuthority, []);
  // A sequence-only withdrawal hides input even without a status. Both
  // signals have to come from the same decision, not from control handlers.
  for (const sites of [constructions, withdrawals]) {
    assert.deepEqual(new Set(sites), new Set(['backend/src/model/delivery.rs']));
  }
});

test('delivery metrics distinguish constructors from reads and inline tests', () => {
  const source = `
    #[cfg(test)]
    mod tests {
        events.push(EventKind::NodeSteerStatus { status, error });
    }
    match kind {
        EventKind::NodeSteerStatus { status, .. } => {}
        EventKind::PlannerSteerStatus { status, error } if ok => {}
    }
    if let EventKind::NodeSteerStatus { status, error } = kind {}
    // runtime.emit(EventKind::NodeSteerStatus { status, error });
    let event = EventKind::PlannerSteerStatus { status, error };
    let hidden = Self::SteersWithdrawn { execution_id, message_sequences };
    runtime.emit(
        EventKind::NodeSteerStatus { status, error }
    );
  `;
  const file = 'backend/src/consumer.rs';
  const sites = deliverySites(new Map([[file, source], ['backend/src/consumer_tests.rs', source]]));
  assert.deepEqual(sites.outsideAuthority, [file, file]);
  assert.deepEqual(sites.withdrawals, [file]);
});

test('local model overrides and credential/secret files are git-ignored and never tracked', () => {
  const gitignore = readFileSync(join(root, '.gitignore'), 'utf8');
  for (const required of ['engine/model-data-local/', '.env*', '!.env.example', '*.key', '*.p12', '*.pfx', '.pi-n/']) {
    assert.ok(
      gitignore.split(/\r?\n/).some(line => line.trim() === required),
      `.gitignore must contain "${required}"`,
    );
  }

  const tracked = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' })
    .split(/\r?\n/)
    .filter(Boolean);

  const forbidden = [
    /^engine\/model-data-local\//,
    /(^|\/)\.env(\.local)?$/,
    /(^|\/)auth\.json$/,
    /(^|\/)better-web-search-auth\.json$/,
    /\.(key|p12|pfx|p8)$/,
  ];

  const leaks = tracked.filter(file =>
    !file.endsWith('.env.example') && forbidden.some(pattern => pattern.test(file)),
  );
  assert.deepEqual(leaks, [], `Tracked secret or local override files found: ${leaks.join(', ')}`);
});

test('backend production defaults exclude fixture/acceptance features and gate fixture command injection', () => {
  const cargoToml = readFileSync(join(root, 'backend/Cargo.toml'), 'utf8');
  const featuresSection = cargoToml.match(/\[features\][\s\S]*?(?=\n\[|$)/)?.[0] ?? '';
  assert.match(featuresSection, /^\s*default\s*=\s*\[\s*\]/m,
    'backend/Cargo.toml [features] must keep default = [] (never enable fixture or acceptance by default)');

  const modelRs = readFileSync(join(root, 'backend/src/model.rs'), 'utf8');
  for (const field of ['pub pi_command:', 'pub pi_args:']) {
    const idx = modelRs.indexOf(field);
    assert.notEqual(idx, -1, `Expected ${field} in backend/src/model.rs`);
    const preceding = modelRs.slice(Math.max(0, idx - 120), idx);
    assert.match(preceding, /#\[cfg\(feature\s*=\s*"fixture"\)\]/,
      `${field} in backend/src/model.rs must be gated behind #[cfg(feature = "fixture")]`);
  }
});

test('package.json, src-tauri/tauri.conf.json, and src-tauri/Cargo.toml versions stay synchronized', () => {
  const pkgVersion = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  const tauriConfVersion = JSON.parse(readFileSync(join(root, 'src-tauri/tauri.conf.json'), 'utf8')).version;
  const tauriCargo = readFileSync(join(root, 'src-tauri/Cargo.toml'), 'utf8');
  const tauriCargoVersion = tauriCargo.match(/^\s*version\s*=\s*"([^"]+)"/m)?.[1];

  assert.ok(pkgVersion, 'package.json version must be non-empty');
  assert.equal(tauriConfVersion, pkgVersion, 'src-tauri/tauri.conf.json version must match package.json');
  assert.equal(tauriCargoVersion, pkgVersion, 'src-tauri/Cargo.toml version must match package.json');
});

test('generated TypeScript API contract exists and CI enforces npm run api:check', () => {
  const generatedPath = join(root, 'src/services/apiContract.generated.ts');
  assert.ok(existsSync(generatedPath), 'src/services/apiContract.generated.ts must exist');
  const generated = readFileSync(generatedPath, 'utf8');
  assert.match(generated, /export_api|generated/i);

  const ciWorkflow = readFileSync(join(root, '.github/workflows/planner-source.yml'), 'utf8');
  assert.match(ciWorkflow, /\bnpm run api:check\b/,
    '.github/workflows/planner-source.yml must run `npm run api:check` to keep Rust and TS wire contracts aligned');
});

test('UI contracts: Sidebar cards/controls and overview chips omit native title tooltips; modals use shared focus and motion', () => {
  const sidebar = readFileSync(join(root, 'src/components/layout/Sidebar.tsx'), 'utf8');
  // Native HTML elements (<button>, <a>, <div>, <span>, <aside>, <li>) in Sidebar must not carry title= hover bubbles.
  const htmlElementTitleRegex = /<(?:button|a|div|span|aside|li)\b[^>]*\btitle\s*=/g;
  const sidebarMatches = [...sidebar.matchAll(htmlElementTitleRegex)].map(m => m[0].slice(0, 80));
  assert.deepEqual(sidebarMatches, [],
    `Sidebar native elements must not add hover title= tooltips: ${sidebarMatches.join('; ')}`);

  const overview = readFileSync(join(root, 'src/components/views/workbench/ExecutionOverview.tsx'), 'utf8');
  const chipBlock = overview.match(/const renderSummaryNodeChip[\s\S]*?^\s*\};/m)?.[0] ?? '';
  assert.ok(chipBlock.includes('className="node-chip"'), 'Expected renderSummaryNodeChip in ExecutionOverview.tsx');
  assert.doesNotMatch(chipBlock, /\btitle\s*=/,
    'ExecutionOverview node chips must not add hover title= tooltips');

  const componentsJson = JSON.parse(readFileSync(join(root, 'components.json'), 'utf8'));
  assert.equal(componentsJson.aliases?.ui, '@/components/ui');

  const modalDir = join(root, 'src/components/modals');
  for (const file of readdirSync(modalDir).filter(f => f.endsWith('Modal.tsx'))) {
    const content = readFileSync(join(modalDir, file), 'utf8');
    assert.match(content, /\buseDialogFocus\b/, `src/components/modals/${file} must use useDialogFocus`);
  }
  for (const file of ['SettingsModal.tsx', 'EditorModal.tsx', 'SearchModal.tsx', 'ScopedModelsModal.tsx']) {
    const content = readFileSync(join(modalDir, file), 'utf8');
    assert.match(content, /\blargeDialogMotion\b/, `src/components/modals/${file} must use largeDialogMotion`);
    assert.match(content, /\bdialogVeilMotion\b/, `src/components/modals/${file} must use dialogVeilMotion`);
  }
});

test('every local relative markdown link across tracked documentation resolves to an existing path', () => {
  const trackedMd = execFileSync('git', ['ls-files', '*.md'], { cwd: root, encoding: 'utf8' })
    .split(/\r?\n/)
    .filter(f => f && f !== 'CHANGELOG.md' && !f.startsWith('pi/'));

  const broken = [];
  const linkPattern = /(?:\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)|href="([^"]+)")/g;

  for (const file of trackedMd) {
    const fullPath = join(root, file);
    if (!existsSync(fullPath)) continue;
    const raw = readFileSync(fullPath, 'utf8');
    // Strip fenced code blocks so code examples aren't treated as doc links.
    const text = raw.replace(/^```[\s\S]*?^```/gm, '');
    for (const match of text.matchAll(linkPattern)) {
      const target = match[1] || match[2];
      if (!target) continue;
      if (/^(?:https?:|mailto:|data:|#)/i.test(target)) continue;
      const [filePart] = target.split('#');
      if (!filePart) continue;
      const resolved = resolve(dirname(fullPath), decodeURIComponent(filePart));
      if (!existsSync(resolved) || (!statSync(resolved).isFile() && !statSync(resolved).isDirectory())) {
        broken.push(`${file} -> ${target}`);
      }
    }
  }

  assert.deepEqual(broken, [], `Broken relative markdown links:\n${broken.join('\n')}`);
});

test('Planner feedback-disabled warning suppression stays aligned across Rust RPC and TypeScript extension', () => {
  const rpc = readFileSync(join(root, 'backend/src/server/planner_rpc.rs'), 'utf8');
  const plannerTs = readFileSync(join(root, 'backend/resources/planner.ts'), 'utf8');

  const rpcFilter = rpc.match(/\.mutation_warnings[\s\S]*?\.filter\(([\s\S]*?)\)\s*\.map\(/)?.[1];
  const tsFilter = plannerTs.match(/\.mutationWarnings[\s\S]*?\.filter\(([\s\S]*?)\)\s*\.map\(/)?.[1];

  assert.ok(rpcFilter, 'Expected mutation_warnings filter in backend/src/server/planner_rpc.rs');
  assert.ok(tsFilter, 'Expected mutationWarnings filter in backend/resources/planner.ts');

  const extractCodes = block => [...new Set([...block.matchAll(/\bW\d{3}\b/g)].map(m => m[0]))].sort();
  assert.deepEqual(
    extractCodes(tsFilter),
    extractCodes(rpcFilter),
    'Filtered advisory warning codes must match between backend/src/server/planner_rpc.rs and backend/resources/planner.ts',
  );
});
