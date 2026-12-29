import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  analyzeModules, bindings, browserEdgeChanges, browserPortViolations, changeBreadth, deliverySites,
  piReferences, production, reachable, replayImports, sourceFiles, sourceModules,
} from './architecture-metrics.mjs';
import { changeKind, rustTestLines, workspaceChanges } from './architecture-churn.mjs';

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

test('graph compilation and source capture have no reverse dependency on Run orchestration', () => {
  for (const file of sourceFiles('backend/src', ['.rs'])) {
    if (!production(file)) continue;
    const name = file.slice('backend/src/'.length);
    if (!/^(?:compiler|engine|graph_merge|source_capture|source_error|workspace)(?:\/|\.rs$)/.test(name)) continue;
    const source = readFileSync(join(root, file), 'utf8');
    const excludes = /^(?:compiler|source_capture|source_error)[./]/.test(name)
      ? ['engine', 'graph_merge', 'model', 'runtime', 'store', 'workspace']
      : ['runtime'];
    for (const layer of excludes) {
      const reference = new RegExp(String.raw`\b(?:crate|super)\s*::\s*${layer}\b|\buse\s+(?:crate|super)::\{[^;]*\b${layer}\b`);
      assert.doesNotMatch(source, reference, file + ' imports ' + layer);
    }
  }
});

test('Run replay depends on data contracts and graph/path rules, not storage, host admission or a catalog', () => {
  const imports = replayImports();
  const leaves = ['attachment_mentions', 'compiler', 'environment_contract', 'path_identity', 'session_metadata'];
  for (const leaf of leaves) assert.deepEqual(imports[leaf], [], leaf + ' reaches another backend subsystem');
  assert.deepEqual(imports.transcript, ['session_metadata']);
  assert.deepEqual(imports.execution_contract, ['session_metadata', 'transcript']);
  assert.deepEqual(imports.model.filter(name => !leaves.includes(name) && name !== 'transcript'), []);
  // Detect newly introduced dependencies in grouped imports and skip inline
  // test setup, including tests that exercise the browser projection.
  const example = new Map([['backend/src/model/metrics.rs', `
    use crate::{model::{A, B}, native::host, store};
    fn fold() { crate::model_window::context_window("test"); }
    #[cfg(test)]
    mod tests {
        use crate::snapshot_view::*;
    }
  `]]);
  assert.deepEqual(replayImports(example).model, ['model_window', 'native', 'store']);
});

test('Run permissions and borrowed engine requests stay independent of live services', () => {
  const allowed = {
    capabilities: new Set(['model', 'path_identity']),
    'engine/request': new Set(['model', 'execution_contract']),
  };
  function violations(snapshot) {
    const imports = replayImports(snapshot);
    return Object.entries(allowed).flatMap(([layer, grants]) =>
      imports[layer].filter(name => !grants.has(name)).map(name => layer + ' -> ' + name));
  }
  assert.deepEqual(violations(), []);
  assert.deepEqual(violations(new Map([
    ['backend/src/capabilities.rs', 'use crate::{model::Snapshot, runtime::Runtime};'],
    ['backend/src/engine/request.rs', 'use crate::store::Store;'],
  ])), ['capabilities -> runtime', 'engine/request -> store']);
});

test('scheduling decisions depend only on replayable inputs and graph rules', () => {
  const allowed = new Set(['model', 'compiler']);
  const violations = snapshot => replayImports(snapshot).scheduler.filter(name => !allowed.has(name));
  assert.deepEqual(violations(), []);
  assert.deepEqual(violations(new Map([['backend/src/scheduler/policy.rs', `
    use crate::{compiler::Index, model::Snapshot, store::Store};
    fn select() { crate::runtime::start(); }
  `]])), ['runtime', 'store']);
});

function assertBrowserBoundaries(files) {
  assert.deepEqual(browserPortViolations(files), []);
}

test('conversation actions, edits and Planner recovery use injected ports, not the runtime facade', () => {
  const { edges } = analyzeModules(allModules());
  for (const path of ['features/conversation/useMessageActions', 'hooks/useConversationEdits',
    'features/planner/usePlannerSession', 'hooks/useStartupPlannerRecovery', 'services/conversationCommands',
    'features/planner/useGraphActions', 'hooks/usePlannerLifecycle', 'services/completionNotifications',
    'hooks/useRunForeground', 'features/conversation/useRunReceipts',
    'features/conversation/application/foreground', 'features/conversation/application/runPublication']) {
    const entry = 'src/' + path + '.ts';
    const dependencies = reachable(edges, entry);
    assert.deepEqual([...dependencies].filter(file => file.startsWith('src/services/backend/')), [], entry);
    for (const service of ['runtime', 'apiClient', 'apiBase', 'planningStream', 'planningTransport']) {
      assert.ok(!dependencies.has('src/services/' + service + '.ts'), entry + ' reaches ' + service);
    }
  }
});

test('typed backend adapters keep unrelated features out of their dependency closures', () => {
  const { edges } = analyzeModules(allModules());
  const service = name => 'src/services/' + name + '.ts';
  assert.ok(!edges.has(service('runtime')), 'Do not restore an aggregate service facade');
  for (const entry of edges.keys()) {
    if (!entry.startsWith('src/services/backend/')) continue;
    const loaded = reachable(edges, entry);
    for (const [owner, dependencies] of [
      ['planner', ['planningTransport', 'planningStream', 'sseFrames']],
      ['conversation', ['conversationCommands', 'runControls']],
      ['retention', ['transcriptCache']],
    ]) {
      if (entry === service('backend/' + owner)) continue;
      for (const dependency of dependencies) {
        assert.ok(!loaded.has(service(dependency)), entry + ' reaches ' + dependency);
      }
    }
  }
  for (const name of ['ambient', 'attachments', 'catalog', 'connection', 'files', 'images', 'repositories', 'transcripts']) {
    const entry = service('backend/' + name);
    assert.ok(!reachable(edges, entry).has(service('snapshotDelta')), entry + ' loads snapshot policy');
  }
});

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
  check('src/services/planningStream.ts', "import type { postPlanningStream } from './planningTransport';");
  check('src/services/backend/planner.ts', "import { postPlanningStream } from '../planningTransport';");
  check('src/services/backend/files.ts', "import { metadata } from './metadata';");

  for (const [entry, source] of [
    [view, "import { isTauriDesktop as desktop } from '@/services/apiBase';"],
    [view, "import { ApiRequestError, type ApiRequestOptions } from '@/services/apiClient';"],
    ['src/features/workspace/useWorkspaceBootstrap.ts', "import { resolveBackendBaseUrl } from '../../services/apiBase';"],
    ['src/lib/helper.ts', "import * as policies from '/src/services/apiContract.generated.ts?lazy';"],
    [barrel, "export { COMMAND_CONTRACTS as policies } from './apiContract.generated';"],
    [barrel, "const api = require('./apiBase');"],
    [view, "import { request } from '@/services/backend/request';"],
    [barrel, "export * from './backend/metadata';"],
    [barrel, "export { fileApi } from './backend/files';"],
    ['src/services/backend/catalog.ts', "import { fetchApi } from '../apiBase';"],
    ['src/services/backend/images.ts', "import { jsonRequest } from '../apiClient';"],
    ['src/services/backend/images.ts', "import { fetchApi } from '../apiBase';"],
    ['src/services/backend/files.ts', "import { sendApiJson } from '../apiClient';"],
    ['src/services/providerAuth.ts', "import { sendApiJson } from './apiClient';"],
    ['src/services/backend/files.ts', "import { apiOperation } from '../apiClient';"],
    ['src/services/backend/files.ts', "import { sendMetadata } from './metadata';"],
    ['src/services/backend/planner.ts', "export { postPlanningStream } from '../planningTransport';"],
    ['src/services/backend/files.ts', "export { metadata } from './metadata';"],
    ['src/services/backend/files.ts', "import { jsonRequest } from '../apiClient';"],
    ['src/services/planningStream.ts', "import { postPlanningStream } from './planningTransport';"],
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
  for (const name of ['apiErrors', 'desktopPlatform', 'keepAwake', 'runControls', 'snapshotOrdering', 'providerUsage', 'scrollLifecycle']) {
    const entry = 'src/services/' + name + '.ts';
    assert.ok(allModules().has(entry), 'Missing passive port: ' + entry);
    const snapshot = new Map([
      [entry, "export * from '@/lib/helper';"],
      ['src/lib/helper.ts', "import type { Component } from 'react'; export type * from '@/services/runtime';"],
    ]);
    const check = () => assertBrowserBoundaries(sourceModules({ snapshot }));
    check();
    for (const port of ['apiBase', 'apiClient', 'apiContract.generated', 'runtime', 'runtimeEvents', 'planningStream',
      'planningTransport', 'backend/runs', 'sseFrames']) {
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
    for (const { specifier, target } of imports) {
      // Shared contracts may only read their own literal data leaves.
      const data = name === 'engine/contracts/run-decision.ts' && target === 'engine/contracts/run-vocabulary.generated.ts' ||
        name === 'engine/contracts/command-actions.ts' && target === 'engine/contracts/bundled-extensions.json';
      if (name.startsWith('engine/contracts/') && !data) {
        violations.push(name + ': shared contracts must be dependency-free (' + specifier + ')');
      }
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
  const codingAgent = {
    'engine/pi-compat.ts': ['index', 'core/extensions/jiti-loader', 'core/extensions/virtual-modules',
      'core/footer-data-provider', 'core/keybindings', 'core/mcp-servers', 'core/nested-tool-calls', 'core/output-guard', 'extensions/mcp/config',
      'extensions/mcp/index'],
    'engine/pi-provider-compat.ts': ['core/settings-manager', 'core/model-config', 'core/model-resolver',
      'core/model-runtime', 'core/prompt-templates', 'core/skills'],
    'engine/pi-storage-compat.ts': ['utils/paths'],
    'engine/pi-output-compat.ts': ['utils/output-files'],
    'engine/pi-cli-compat.ts': ['index', 'cli/agent-dir-arg', 'cli/setup', 'core/keybindings', 'core/settings-manager'],
    'engine/pi-transcript-compat.ts': ['core/session-manager', 'core/session-export'],
    'engine/pi-history-compat.ts': ['core/session-manager'],
  };
  for (const { name, target, typeOnly } of piReferences(files)) {
    if (typeOnly) continue;
    if (name === 'engine/pi-compat.ts' &&
        /^pi\/packages\/(?:(?:schema|ai|mcp|tui)\/src\/index|ai\/src\/api\/[^/]+|codemode\/src\/source)\.ts$/.test(target)) continue;
    if (name === 'engine/pi-session-compat.ts' && target === 'pi/packages/agent/src/index.ts') continue;
    if (name === 'engine/pi-provider-compat.ts' && target === 'pi/packages/ai/src/index.ts') continue;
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

// Grant individual operations, not a whole binding. In particular ACP
// history cannot link the CLI, and extensions cannot install session hooks.
function assertHostCapabilities(files) {
  const grants = {
    'engine/pi-session-compat': {
      'engine/host-session.ts': ['bindPiQueue', 'interceptLoadout', 'piNestedTools'],
    },
    'engine/pi-cli-compat': {
      'engine/entrypoint.mjs': ['resolvePiCliInput'],
      'engine/global-extensions.ts': ['resolvePiCliInput', 'resolveInstalledPackages', 'assertCurrentPiDirectories'],
      'engine/pi-cli-services.ts': ['resolvePiCliInput', 'assertCurrentPiDirectories', 'createCliSettings', 'linkPiCli'],
    },
    'engine/pi-transcript-compat': {
      'engine/acp/agent.mjs': ['findAcpTranscript', 'listAcpTranscripts', 'readAcpTranscript'],
      'engine/acp/v2.mjs': ['readAcpTranscript'],
      'engine/a2a/runner.mjs': ['findAcpTranscript'],
      'engine/entrypoint.mjs': ['exportPiSessionBranch'],
      'engine/pi-cli-compat.ts': ['isPiSessionFile'],
      'engine/pi-history-compat.ts': ['checkPiSessionFile', 'assertCurrentSessionHeader', 'readPiSnapshot',
        'PI_N_SESSION_FORMAT', 'PI_SESSION_VERSION'],
    },
    'engine/pi-history-compat': {
      'engine/acp/agent.mjs': ['forkAcpTranscript'],
      'engine/acp/compile.mjs': ['openAcpTranscriptWriter'],
      'engine/pi-cli-compat.ts': ['getHostSessionManager'],
      'engine/pi-cli-services.ts': ['claimDraft', 'getHostSessionManager', 'retireSessionWriter'],
      'engine/pi-session-compat.ts': ['stageCustomTurn'],
    },
    'engine/pi-host-urls': {
      'engine/pi-history-compat.ts': ['hostSessions'],
      'engine/pi-cli-compat.ts': ['cliLinks', 'hostPackages'],
    },
    'engine/pi-provider-compat': {
      'engine/provider-host.ts': ['createProviderRuntime', 'getProviderDeviceId', 'getModelThinkingCapabilities'],
      'engine/headless/catalog.mjs': ['acpDiscovery', 'getModelThinkingCapabilities'],
      'engine/pi-cli-services.ts': ['createPiNModelRuntime', 'createProviderRuntime'],
    },
    'engine/pi-storage-compat': {
      'engine/acp/content.mjs': ['resolveToCwd'],
      'engine/tool-registry.ts': ['normalizePath'],
      'engine/workspace-tools.ts': ['resolveToCwd'],
      'engine/global-extensions.ts': ['assertCurrentPiSettings'],
      'engine/pi-history-compat.ts': ['resolveToCwd'],
      'engine/pi-transcript-compat.ts': ['resolveToCwd', 'pathsEqual'],
      'engine/pi-provider-compat.ts': ['guardPiSettingsStorage'],
      'engine/pi-cli-compat.ts': ['assertCurrentPiSettings', 'guardPiSettingsStorage', 'resolveToCwd'],
    },
  };
  for (const [file, refs] of files) {
    for (const { target, names, lazyNames, typeOnly, reExport, forwarded } of refs) {
      const owners = grants[target.replace(/\.[cm]?[jt]sx?$/, '')];
      if (!owners || typeOnly) continue;
      const used = names ?? lazyNames;
      assert.ok(!reExport && !forwarded && used?.length && used.every(key => owners[file]?.includes(key)),
        file + ' takes or forwards ' + (used ?? '*') + ' from ' + target);
    }
  }
}

test('host-only capabilities stay with their owners, including destructured lazy imports', () => {
  assertHostCapabilities(allModules());
  const check = (file, source) => assertHostCapabilities(sourceModules({ snapshot: new Map([[file, source]]) }));
  const acp = 'engine/acp/agent.mjs';
  check(acp, "const { readAcpTranscript: read } = await import('../pi-transcript-compat.ts');");
  check('engine/session-owner.ts', "import type { bindPiQueue } from './pi-session-compat.ts';");
  for (const source of [
    "const { getHostSessionManager: sessions } = await import('../pi-history-compat.ts');",
    "const { openAcpTranscriptWriter } = await import('../pi-history-compat.ts');",
    "const { readPiSnapshot } = await import('../pi-transcript-compat.ts');",
    "const { claimDraft: claim } = await import('../pi-history-compat.ts');",
    "const { stageCustomTurn: stamp } = await import('../pi-history-compat.ts');",
    "const { forkAcpTranscript, ...all } = await import('../pi-history-compat.ts');",
    "const all = await import('../pi-history-compat.ts');",
    "export { forkAcpTranscript } from '../pi-history-compat.ts';",
    "const { forkAcpTranscript: fork } = await import('../pi-history-compat.ts'); export { fork };",
  ]) assert.throws(() => check(acp, source), /takes or forwards/);
  assert.throws(() => check('engine/global-extensions.ts', "import { getHostPackageManager } from './pi-cli-compat.ts';"),
    /takes or forwards/);
  assert.throws(() => check('engine/pi-compat.ts', "export * from './pi-session-compat.ts';"), /takes or forwards/);
  assert.throws(() => check('engine/session-queue.ts', "import { bindPiQueue } from './pi-session-compat';"), /takes or forwards/);
});

function assertRuntimeBoundaries({ edges, cycles }) {
  assert.deepEqual(cycles, [], 'Cyclic runtime components');
  for (const name of bindings) {
    assert.ok(edges.has(name), 'Missing compatibility binding: ' + name);
    for (const file of reachable(edges, name)) {
      if (name === 'engine/pi-transcript-compat.ts') assert.ok(
        file === 'engine/pi-storage-compat.ts' || file === 'engine/contracts/execution.generated.ts',
        'Transcript queries must not load writable sessions or other host policies');
      if (file === 'engine/pi-compat.ts') assert.equal(name, 'engine/pi-session-compat.ts', name + ' reaches the SDK barrel');
      if (!bindings.includes(file)) assert.match(file,
        // Pure fs/path helpers reachable from Pi bindings must stay host-policy free.
        /^engine\/(?:contracts\/|atomic-file\.mjs$|(?:agent-dir|path-identity|model-config-overlay|model-visibility|model-context)\.mjs$)/,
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

  assert.deepEqual([...closure('execution-host')], ['engine/contracts/execution.generated.ts'],
    'execution policy cannot import a Pi class, loader or process owner');
  const observations = ['engine/tool-scope.ts', 'engine/tool-call-identity.ts', 'engine/session-transport.ts'];
  for (const file of observations) {
    for (const ref of allModules().get(file)) {
      if (!ref.typeOnly && ref.target === 'engine/session-transport.ts') {
        assert.deepEqual(ref.names, ['usesRpc'], file + ' may observe transport but never bind it');
      }
    }
  }
  for (const [name, allowed] of [
    ['tool-scope', observations],
    ['tool-file-evidence', [...observations, 'engine/contracts/execution.generated.ts']],
    ['nested-execution', [...observations, 'engine/tool-usage.ts']],
    ['tool-context', [...observations, 'engine/codemode-usage.ts', 'engine/tool-usage.ts']],
    ['steer-tools', ['engine/queue-access.ts', 'engine/contracts/execution.generated.ts']],
  ]) {
    for (const file of closure(name)) assert.ok(allowed.includes(file), name + ' reaches ' + file);
  }

  // The permitted modules also export mutators. Observers need only
  // a predicate or evidence, never queue editors or loop control.
  for (const [name, allowed] of [
    ['steer-tools', ['someUnreadSteer']],
    ['tool-file-evidence', ['toolObservation', 'toolRpcUI', 'EXECUTION', 'FileObservation']],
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
  for (const name of ['global-extensions', 'session-jobs', 'bash-timeout', 'bash-jobs', 'codemode-background']) exclude(name, hooks);
  const sdk = bindings.map(path => path.slice('engine/'.length, -3));
  exclude('tool-execution', sdk);
  // Job ownership must not bootstrap the SDK, a tool adapter or the timeout
  // plugin. Even a type-only import of its registry couples dispatch to its ABI.
  exclude('session-jobs', [...sdk, 'bash-timeout', 'bash-jobs', 'bash-capture', 'codemode-background']);
  for (const [file, imports] of allModules()) {
    if (!file.startsWith('engine/') || file === 'engine/bash-timeout.ts' || file === 'engine/bash-timeout-session.ts') continue;
    for (const { target } of imports) {
      assert.doesNotMatch(target, /(?:^|\/)pi-simple-timeout\//, file + ' takes a timeout plugin dependency');
      if (file.startsWith('engine/codemode-') || ['engine/session-jobs.ts', 'engine/foreground-jobs.ts', 'engine/job-events.ts'].includes(file)) {
        assert.doesNotMatch(target, /^engine\/bash-(?:timeout|jobs)(?:\.|$)/, file + ' depends on the Bash adapter');
      }
    }
  }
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

test('Git-only graphs count generated imports without resolving Pi aliases or pretending to type-check', () => {
  const snapshot = new Map([
    ['src/page.ts', "import './api.generated'; import type { X } from './other';"],
    ['src/api.generated.ts', 'export const version = 1;'],
    ['src/other.ts', "import './page';"],
    ['engine/a.ts', "import '@earendil-works/pi-ai';"],
  ]);
  const { metrics, edges } = analyzeModules(sourceModules({ snapshot }), { includePi: false });
  assert.deepEqual(edges.get('src/page.ts'), new Set(['src/api.generated.ts']));
  assert.deepEqual(edges.get('src/other.ts'), new Set(['src/page.ts']));
  assert.deepEqual(metrics.localRuntime.browser, { edges: 2, cyclicComponents: 0 });
  assert.equal('piImports' in metrics, false);
});

test('change metrics keep packaging, tests, lockfiles and generated modules distinct', () => {
  for (const script of ['package-release', 'desktop-signing', 'desktop-updater-manifest', 'prepare-native-runtime',
    'desktop-payload', 'desktop-unpack', 'desktop-runtime-smoke', 'verify-desktop-package']) {
    assert.deepEqual(changeKind('scripts/' + script + '.mjs'), ['packaging', 'production']);
  }
  for (const path of ['scripts/desktop-dev.mjs', 'scripts/probe-release-perf.mjs', 'scripts/architecture-metrics.mjs',
    'src-tauri\\resources\\runtime\\engine\\x.ts', 'crates/host/target-debug/scratch.rs', 'engine/model-data/a.ts']) {
    assert.equal(changeKind(path), undefined);
  }
  assert.deepEqual(changeKind('src-tauri\\nsis\\hooks.nsh'), ['desktop', 'production']);
  assert.deepEqual(changeKind('src-tauri/objc/window.m'), ['desktop', 'production']);
  assert.deepEqual(changeKind('src-tauri/tests/native.rs'), ['desktop', 'standaloneTests']);
  assert.deepEqual(changeKind('backend/src/x_tests.rs'), ['backend', 'standaloneTests']);
  assert.deepEqual(changeKind('backend/src/store/performance.rs'), ['backend', 'standaloneTests']);
  assert.deepEqual(changeKind('engine/pi-lock.json'), ['engine', 'locks']);
  assert.deepEqual(changeKind('engine/contracts/bundled-extensions.json'), ['engine', 'production']);
  assert.deepEqual(changeKind('scripts/native-acceptance/observe.ps1'), ['scripts', 'standaloneTests']);
  assert.deepEqual(changeKind('scripts/fixtures/entry-results.json'), ['scripts', 'standaloneTests']);
  assert.deepEqual(changeKind('src/services/apiContract.generated.ts'), ['frontend', 'generated']);
  assert.deepEqual(changeBreadth(['src\\view.ts', 'src/view.ts']), { files: 1, engine: 0, frontend: 1, backend: 0 });
});

test('inline Rust test lines end before production and ignore cfg lookalikes and quoted braces', () => {
  const lines = [
    'let text = r#"', '#[cfg(test)]', 'mod fake { }', '"#;',
    '#[cfg(all(test, windows))]', '#[path = "only.rs"]', 'mod only;',
    '#[cfg(test)]', 'mod cases {', '    fn nested() { let s = "}"; } // }', '}',
    '#[cfg(any(test, windows))]', 'fn shared() {}', '#[test]', 'fn check() {}', 'fn live() {}',
  ];
  assert.deepEqual([...rustTestLines(lines.join('\r\n'))], [5, 6, 7, 8, 9, 10, 11, 14, 15]);
});

test('Git churn uses the requested tree, both Rust sides and exact moves including untracked files', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-n-metrics-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' });
  const put = (file, text) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), text);
  };
  git('init', '-q');
  const mixed = 'src-tauri/src/窗口 with spaces.rs';
  const only = 'backend/src/only.rs';
  const moved = process.platform === 'win32' ? 'src/new name.ts' : 'src/new\tname\n.ts';
  put(mixed, '#[cfg(test)]\nmod tests {\n    old();\n}\nfn live() {}\n');
  put(only, 'fn keep() {}\n#[test]\nfn old() {}');
  put('src/old name.ts', 'moved\nunchanged');
  put('engine/gone.ts', 'a\nb');
  put('engine/eol.ts', 'same\n');
  git('add', 'src', 'src-tauri', 'backend', 'engine');
  const base = git('write-tree').trim();
  put('scripts/desktop-stage.mjs', 'stage();\n');
  git('add', 'scripts/desktop-stage.mjs');
  put(mixed, '#[cfg(test)]\r\nmod tests {\r\n    one();\r\n    two();\r\n}\r\nfn changed() {}\r\n');
  put(only, 'fn keep() {}\n#[test]\nfn updated() {}');
  rmSync(join(cwd, 'engine/gone.ts'));
  rmSync(join(cwd, 'src/old name.ts'));
  put(moved, 'moved\r\nunchanged');
  put('engine/eol.ts', 'same\r\n');
  put('crates/host/src/new.rs', 'fn new() {}\r\n#[cfg(test)]\r\nmod cases {}');
  put('scripts/desktop-build.test.mjs', 'a\r\nb\r\n');
  put('backend/src/cases_tests/unit.rs', 'test');
  put('src/api.generated.ts', 'export {};\n');
  put('crates/host/Cargo.lock', 'one\ntwo\n');
  for (const dir of ['src-tauri/resources', 'src-tauri/gen', 'backend/target-profile', 'crates/host/target',
    'scripts/node_modules', 'engine/dist', 'engine/model-data-local', 'outside']) put(dir + '/ignored.ts', 'ignored');
  const { churn, untracked } = workspaceChanges(cwd, base);
  assert.ok(!untracked.some(path => path.endsWith('/ignored.ts')));
  const count = (files, added, deleted) => ({ files, added, deleted, net: added - deleted });
  assert.deepEqual(churn.total, count(10, 14, 5));
  assert.deepEqual(churn.production, count(4, 3, 3));
  assert.deepEqual(churn.newProduction, count(2, 2, 0));
  assert.deepEqual(churn.existingProduction, count(2, 1, 3));
  assert.deepEqual(churn.tests, count(5, 8, 2));
  assert.deepEqual(churn.standaloneTests, count(2, 3, 0));
  assert.deepEqual(churn.inlineRustTests, count(3, 5, 2));
  assert.deepEqual(churn.generated, count(1, 1, 0));
  assert.deepEqual(churn.locks, count(1, 2, 0));
  assert.deepEqual(churn.pureRenames, count(1, 0, 0));
  assert.deepEqual(churn.untracked, count(6, 9, 0));
  assert.deepEqual(churn.byArea.desktop.production, count(1, 1, 1));
  assert.deepEqual(churn.byArea.backend.production, count(0, 0, 0));
  assert.deepEqual(churn.byArea.packaging.total, count(1, 1, 0));
  const filtered = workspaceChanges(cwd, base, ['src-tauri\\src\\窗口 with spaces.rs']).churn;
  assert.equal(filtered.excludedPaths, 1);
  assert.deepEqual(filtered.total, count(9, 11, 3));
  git('add', '--', 'src/old name.ts', moved);
  put('src/copy.ts', 'moved\nunchanged');
  const staged = workspaceChanges(cwd, base).churn;
  assert.deepEqual(staged.pureRenames, count(1, 0, 0));
  assert.deepEqual(staged.total, count(11, 16, 5));
  put('src/invalid.ts', 'binary\0input');
  assert.ok(workspaceChanges(cwd, base).churn.unavailable);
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
  for (const path of ['src/services/apiContract.generated.ts', 'src/lib/runPhases.generated.ts', 'src/lib/transcriptLimits.generated.ts', 'engine/contracts/execution.generated.ts']) {
    assert.match(readFileSync(join(root, path), 'utf8'), /export_api|generated/i);
    // The Rust exporter compares generated files byte for byte, including on Windows.
    const eol = execFileSync('git', ['check-attr', 'eol', '--', path], { cwd: root, encoding: 'utf8' });
    assert.equal(eol.trim(), `${path}: eol: lf`);
  }

  const host = readFileSync(join(root, 'execution-contract.lock'), 'utf8').trim();
  const execution = readFileSync(join(root, 'engine/contracts/execution.generated.ts'), 'utf8');
  assert.ok(execution.includes('export const HOST_BINDING = ' + JSON.stringify(host) + ';'));
  const reviewed = readFileSync(join(root, 'api-contract.lock'), 'utf8').trim();
  const generated = readFileSync(join(root, 'src/services/apiContract.generated.ts'), 'utf8');
  assert.match(reviewed, /^application\/vnd\.pi-n\.v1\.[0-9a-f]{64}\+json$/);
  assert.ok(generated.includes('export const BROWSER_API_MEDIA_TYPE = ' + JSON.stringify(reviewed) + ';'));
  const ciWorkflow = readFileSync(join(root, '.github/workflows/planner-source.yml'), 'utf8');
  assert.match(ciWorkflow, /\bnpm run api:check\b/,
    '.github/workflows/planner-source.yml must run `npm run api:check` to keep Rust and TS wire contracts aligned');
});

test('UI contracts: Sidebar cards/controls omit native title tooltips; modals use shared focus and motion', () => {
  const sidebar = readFileSync(join(root, 'src/components/layout/Sidebar.tsx'), 'utf8');
  // Native HTML elements (<button>, <a>, <div>, <span>, <aside>, <li>) in Sidebar must not carry title= hover bubbles.
  const htmlElementTitleRegex = /<(?:button|a|div|span|aside|li)\b[^>]*\btitle\s*=/g;
  const sidebarMatches = [...sidebar.matchAll(htmlElementTitleRegex)].map(m => m[0].slice(0, 80));
  assert.deepEqual(sidebarMatches, [],
    `Sidebar native elements must not add hover title= tooltips: ${sidebarMatches.join('; ')}`);


  const componentsJson = JSON.parse(readFileSync(join(root, 'components.json'), 'utf8'));
  assert.equal(componentsJson.aliases?.ui, '@/components/ui');

  const modalDir = join(root, 'src/components/modals');
  const confirmations = new Set(['ConfirmModal.tsx', 'UpgradeNotice.tsx']);
  for (const file of confirmations) {
    const content = readFileSync(join(modalDir, file), 'utf8');
    assert.match(content, /<ConfirmSurface\b/, `${file} must delegate focus to ConfirmSurface`);
  }
  const focusOwners = readdirSync(modalDir).filter(f => f.endsWith('Modal.tsx') && !confirmations.has(f));
  for (const file of [...focusOwners, 'ConfirmSurface.tsx']) {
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

test('Planner RPC and file edits share Rust patch, compile and advisory policy', () => {
  const rpc = readFileSync(join(root, 'backend/src/server/planner_rpc.rs'), 'utf8');
  const plannerTs = readFileSync(join(root, 'backend/resources/planner.ts'), 'utf8');
  const edit = readFileSync(join(root, 'backend/src/compiler/edit.rs'), 'utf8');
  const cli = readFileSync(join(root, 'backend/src/main.rs'), 'utf8');

  assert.match(plannerTs, /\["--edit-graph"\]/);
  assert.match(cli, /"--edit-graph"\s*=>\s*pi_n::compiler::edit_graph_json/);
  assert.match(edit, /fn edit_graph_json[\s\S]*?request\.prepare\(\)/);
  assert.match(rpc, /compiler::EditRequest\s*\{[\s\S]*?request\.prepare\(\)/);
  assert.match(edit, /apply_graph_patch\([\s\S]*?compile_with_context\(/);
  const policy = edit.match(/\.mutation_warnings[\s\S]*?\.filter\(([\s\S]*?)\)\s*\.map\(/)?.[1];
  assert.ok(policy, 'Rust must filter mutation warnings for both transports');
  assert.deepEqual([...policy.matchAll(/\bW\d{3}\b/g)].map(m => m[0]).sort(), ['W302', 'W303']);
  assert.doesNotMatch(rpc, /\.mutation_warnings|apply_graph_patch\(|compile_with_context\(/);
  assert.doesNotMatch(plannerTs, /\b(?:duplicateTargets|applyNode|applyEdge|pruneRedundantEdges|dependencyDagOutgoing|shortestDependencyPath|mutationWarnings|W302|W303)\b/);
});
