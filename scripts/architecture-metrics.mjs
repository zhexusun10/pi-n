// npm run --silent architecture:metrics -- [--compare REV] [--feature REV[,REV...]]
// One --feature per reviewed set of commits. Without --compare, --feature
// shows change breadth versus HEAD. With no options, Git is not needed.
// Tests share the same walkers. Never check out or execute historical code.
// --graph REV --graph REV compares local imports only (no working tree or Pi types).
import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import ts from 'typescript';
import { git as runGit, readBlobs, workspaceChanges } from './architecture-churn.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const rel = file => relative(root, file).replaceAll('\\', '/');
export const bindings = [
  'engine/pi-compat.ts', 'engine/pi-provider-compat.ts', 'engine/pi-storage-compat.ts', 'engine/pi-session-compat.ts',
  'engine/pi-transcript-compat.ts', 'engine/pi-history-compat.ts', 'engine/pi-cli-compat.ts', 'engine/pi-host-urls.ts',
  'engine/pi-output-compat.ts',
];
const moduleRoots = ['engine', 'src'];
const localPath = file => moduleRoots.some(dir => file === dir || file.startsWith(dir + '/'));
const roots = [...moduleRoots, 'backend/src'];
export const extensions = ['.ts', '.mts', '.tsx', '.mjs', '.js', '.cjs', '.cts'];
const vendor = /\/(?:pi-dependencies|model-data(?:-local)?|node_modules)\//;
const nonProduction = /\/dist\/|\/(?:tests?|__tests__)[./]|_tests[./]|\.(?:test|spec)\./;

export function* sourceFiles(dir, suffixes, excludeDirs) {
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const file = dir + '/' + entry.name;
    if (entry.isDirectory() && !excludeDirs?.test(file + '/')) yield* sourceFiles(file, suffixes, excludeDirs);
    if (entry.isFile() && suffixes.some(ext => file.endsWith(ext))) yield file;
  }
}

// Executable generated modules (notably the API contract) are real graph
// vertices, even though generated artifacts do not contribute to change breadth.
function localModule(file, includeNonProduction = false) {
  return localPath(file) && !vendor.test(file) && (includeNonProduction || !nonProduction.test(file)) &&
    extensions.some(ext => file.endsWith(ext));
}

export function sourceModules({ snapshot, program, includeNonProduction } = {}) {
  const modules = new Map();
  const paths = snapshot?.keys() ?? moduleRoots.flatMap(dir => [...sourceFiles(dir, extensions, vendor)]);
  for (const name of paths) {
    if (!localModule(name, includeNonProduction)) continue;
    const file = join(root, name);
    const source = program?.getSourceFile(file) ?? ts.createSourceFile(file,
      snapshot ? snapshot.get(name) : readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
    modules.set(name, references(source));
  }
  return modules;
}

function loaderCall(node) {
  return node.expression.kind === ts.SyntaxKind.ImportKeyword ||
    (ts.isIdentifier(node.expression) && node.expression.text === 'require');
}

// "import { x as y } ...; export { y as z }" forwards the same capability
// as "export { x as z } from ...", without adding a second graph edge.
function forwardedLocals(source) {
  const names = new Set(), loads = new Set(), aliases = new Map();
  function expose(value) {
    if (!value) return;
    if (ts.isIdentifier(value)) names.add(value.text);
    else if (ts.isCallExpression(value) && loaderCall(value)) loads.add(value);
    else if (ts.isAwaitExpression(value) || ts.isParenthesizedExpression(value) ||
             ts.isAsExpression(value) || ts.isSatisfiesExpression(value) || ts.isNonNullExpression(value) ||
             ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value)) expose(value.expression);
  }
  for (const node of source.statements) {
    if (ts.isExportDeclaration(node) && !node.moduleSpecifier && !node.isTypeOnly) {
      for (const item of node.exportClause?.elements ?? []) {
        if (!item.isTypeOnly) names.add((item.propertyName ?? item.name).text);
      }
    } else if (ts.isExportAssignment(node)) {
      expose(node.expression);
    } else if (ts.isVariableStatement(node)) {
      const exported = node.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword);
      for (const { name, initializer } of node.declarationList.declarations) {
        if (exported) expose(initializer);
        else if (ts.isIdentifier(name)) aliases.set(name.text, initializer);
        else if (ts.isObjectBindingPattern(name)) {
          for (const item of name.elements) if (ts.isIdentifier(item.name)) aliases.set(item.name.text, initializer);
        }
      }
    }
  }
  // Follow simple top-level aliases, not data flow through function bodies.
  for (const name of names) expose(aliases.get(name));
  return { names, loads };
}

// Match source dependencies as TypeScript parses them. A type-only reference
// still crosses a package boundary, but cannot start a runtime cycle.
export function references(source, onComputedImport) {
  const result = [];
  const local = forwardedLocals(source);
  const destructured = new Map();
  function add(literal, typeOnly = false, { names, reExport = false, forwarded, lazyNames, dynamic, sideEffect } = {}) {
    if (!literal || !ts.isStringLiteralLike(literal)) return;
    const specifier = literal.text;
    const path = specifier.split(/[?#]/, 1)[0];
    const target = path.startsWith('.') ? rel(resolve(dirname(source.fileName), path))
      : path.startsWith('@/') ? rel(resolve(root, 'src', path.slice(2)))
      : path.startsWith('/') ? rel(resolve(root, '.' + path)) : path;
    const ref = { specifier, target, typeOnly: source.isDeclarationFile || typeOnly, names, reExport };
    if (forwarded?.length) ref.forwarded = forwarded;
    if (lazyNames) ref.lazyNames = lazyNames;
    if (dynamic) ref.dynamic = true;
    if (sideEffect) ref.sideEffect = true;
    result.push(ref);
  }
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      // Node erases whole import/export type declarations, but stripping
      // inline type specifiers leaves import {} / export {} from (a load).
      // Keep the original names for capability checks. A namespace,
      // default, wildcard or loader call is not a named-only dependency.
      const list = node.importClause?.namedBindings ?? node.exportClause;
      const items = list?.elements?.filter(item => !item.isTypeOnly);
      const original = item => (item.propertyName ?? item.name).text;
      const names = node.importClause?.name ? undefined : items?.map(original);
      const forwarded = local.names.has(node.importClause?.name?.text) || local.names.has(list?.name?.text)
        ? ['*'] : items?.filter(item => local.names.has(item.name.text)).map(original);
      add(node.moduleSpecifier, (node.importClause ?? node).isTypeOnly, {
        names, reExport: ts.isExportDeclaration(node), forwarded,
        sideEffect: ts.isImportDeclaration(node) && !node.importClause,
      });
    } else if (ts.isImportTypeNode(node)) {
      add(node.argument.literal, true);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const exported = local.names.has(node.name.text) || node.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword);
      add(node.moduleReference.expression, node.isTypeOnly, { forwarded: exported ? ['*'] : undefined });
    } else if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) &&
               node.initializer && ts.isAwaitExpression(node.initializer)) {
      // Cold host entrypoints use const { capability } = await import(...).
      // Keep these separate from static grants, and reject rest/computed keys.
      const fields = node.name.elements;
      if (fields.every(field => !field.dotDotDotToken && ts.isIdentifier(field.propertyName ?? field.name))) {
        destructured.set(node.initializer.expression, fields.map(field => (field.propertyName ?? field.name).text));
      }
    } else if (ts.isCallExpression(node) && loaderCall(node)) {
      const [specifier] = node.arguments;
      if (specifier && !ts.isStringLiteralLike(specifier)) onComputedImport?.(node);
      add(specifier, false, { dynamic: true, forwarded: local.loads.has(node) ? ['*'] : undefined,
        lazyNames: destructured.get(node) });
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return result;
}

export function runtimeGraph(files) {
  const edges = new Map();
  const suffixes = ['', ...extensions, ...extensions.map(ext => '/index' + ext)];
  for (const [name, imports] of files) {
    const dependencies = new Set();
    for (const { target, typeOnly } of imports) {
      if (typeOnly || !localPath(target)) continue;
      const suffix = suffixes.find(s => files.has(target + s));
      if (suffix !== undefined) dependencies.add(target + suffix);
    }
    edges.set(name, dependencies);
  }
  return edges;
}

export function reachable(edges, entry, include = () => true) {
  const reached = new Set([entry]);
  for (const file of reached) {
    for (const next of edges.get(file)) if (include(next)) reached.add(next);
  }
  reached.delete(entry);
  return reached;
}

const service = name => 'src/services/' + name + '.ts';
const http = ['apiBase', 'apiClient'];
const streams = ['runtime', 'runtimeEvents', 'planningStream', 'planningTransport'];
// These are the only backend adapter imports of raw HTTP or the two
// generic request helpers. A catalog needs the connection lifetime, not
// the ability to POST; a file reader must not bypass the metadata path.
const adapterCapabilities = {
  ambient: ['metadata'],
  attachments: ['metadata'],
  catalog: ['getApiTransportSignal', 'metadata'],
  connection: ['getBackendInstance', 'getDesktopBackendState', 'resolveBackendBaseUrl', 'subscribeDesktopBackendState', 'subscribeProtocolMismatch'],
  conversation: ['request', 'metadata'],
  files: ['metadata'],
  graph: ['request'],
  history: ['getApiTransportSignal', 'jsonRequest', 'currentHistoryRevision', 'request'],
  images: ['apiOperation', 'retryLookupRead'],
  metadata: ['sendApiJson'],
  planner: ['postPlanningStream', 'beginSnapshotWrite', 'request'],
  privateStream: ['apiOperation'],
  repositories: ['metadata'],
  request: ['sendMetadata', 'requestContract'],
  retention: ['request'],
  runs: ['request'],
  settings: ['resolveBackendBaseUrl', 'waitForRetry', 'request'],
  transcripts: ['metadata'],
};
const adapters = Object.keys(adapterCapabilities).map(name => 'backend/' + name);
const grants = new Map(Object.entries(adapterCapabilities).map(([name, imports]) =>
  [service('backend/' + name), new Set(imports)]));
const transport = [...http, ...streams, ...adapters];
const passive = ['apiErrors', 'desktopPlatform'];

// Check the last hop, including helpers, barrels and lazy loads. Product
// services may call typed backend adapters. planningStream receives its POST by injection;
// it does not need access to raw requests or command policies.
export function browserPortViolations(files, edges = runtimeGraph(files)) {
  const violations = [];
  // Keep the former runtime path measurable on historical snapshots.
  const ports = new Set(['apiClient', 'runtime', 'runtimeEvents', 'providerAuth', 'webTerminal',
    'a2aSettings', 'acpSettings', 'radiusSettings', 'webSearchSettings', 'piExtensions', 'planningTransport'].map(service));
  const raw = new Set([...http, 'apiPolicy', 'apiContract.generated']);
  const internal = new Set(['backend/metadata', 'backend/request', 'planningTransport']);
  const active = new Set([...raw, ...streams, 'sseFrames']);
  // View state machines receive effects from callers. Keep them usable in
  // contract tests without bootstrapping a window or opening a connection.
  const passivePaths = new Set([...passive, 'keepAwake', 'runControls', 'snapshotOrdering',
    'providerUsage', 'scrollLifecycle'].map(service));
  const serviceName = target => /^src\/services\/((?:backend\/)?[^/]+?)(?:\.[cm]?[jt]sx?)?$/.exec(target)?.[1];
  for (const [entry, imports] of files) {
    if (!entry.startsWith('src/')) continue;
    const isPassive = passivePaths.has(entry);
    if (isPassive || /^src\/features\/[^/]+\/(?:application|domain|selectors)\//.test(entry)) {
      // Check references at every reachable hop, including the root. React
      // subpaths and explicit .js spellings need not be local graph vertices.
      for (const file of [entry, ...reachable(edges, entry)]) {
        for (const { target, typeOnly } of files.get(file)) {
          if (typeOnly) continue;
          const name = serviceName(target);
          if (active.has(name) || name?.startsWith('backend/')) violations.push(entry + ' reaches ' + service(name) + ' via ' + file);
          if (isPassive && /^react(?:-dom)?(?:\/|$)/.test(target)) {
            violations.push(entry + ' reaches ' + target + ' via ' + file);
          }
        }
      }
    }
    for (const { target, typeOnly, names, reExport, forwarded, sideEffect } of imports) {
      if (typeOnly) continue;
      const name = serviceName(target);
      // A namespace or lazy load of desktopPlatform carries the IPC getter too.
      const invoke = names ? names.includes('getTauriInvoke') : name === 'desktopPlatform';
      const forwardsInvoke = reExport || forwarded?.includes('getTauriInvoke') || forwarded?.includes('*');
      const forwards = reExport || forwarded?.length;
      const granted = names?.length && names.every(key => grants.get(entry)?.has(key));
      const policyTable = entry === service('apiPolicy') && name === 'apiContract.generated';
      const rawJson = name === 'apiClient' && !sideEffect && (!names || names.includes('sendApiJson'));
      if ((rawJson && !granted) ||
          (raw.has(name) && ((!ports.has(entry) && !granted && !policyTable) || forwards)) ||
          (internal.has(name) && (!granted || forwards)) ||
          (name?.startsWith('backend/') && forwards) ||
          (invoke && (!entry.startsWith('src/services/') || forwardsInvoke))) {
        violations.push(entry + ' takes ' + (names ?? '*') + ' from ' + target);
      }
    }
  }
  return violations;
}

function browserPorts(files, edges, consumers) {
  // Union the sets, not their sizes. A sibling importing another port
  // remains a real consumer, even if both ports are in the same group.
  function breadth(graph, names, include = () => true) {
    const roots = names.map(service).filter(file => graph.has(file));
    if (!roots.length) return null; // Absent historically, not an unused module.
    const direct = new Set(), all = new Set();
    for (const root of roots) {
      for (const file of graph.get(root)) if (file !== root && include(file)) direct.add(file);
      for (const file of reachable(graph, root, include)) all.add(file);
    }
    return { direct: direct.size, reachable: all.size };
  }
  const all = [...transport, ...passive];
  const incoming = names => breadth(consumers, names, file => file.startsWith('src/'));
  const groups = {
    http, streams, adapters, transport, passive, all,
    baseAndPlatform: ['apiBase', 'desktopPlatform'], clientAndErrors: ['apiClient', 'apiErrors'],
    runtimeAndPlanning: ['runtime', 'planningStream', 'planningTransport', ...adapters],
  };
  const readers = ['runNavigation', 'transcriptRetry', 'runtime', ...adapters, ...passive];
  return {
    consumers: Object.fromEntries(all.map(name => [name, incoming([name])])),
    unions: Object.fromEntries(Object.entries(groups).map(([key, names]) => [key, incoming(names)])),
    dependencies: Object.fromEntries(readers.map(name => [name, breadth(edges, [name])])),
    violations: browserPortViolations(files, edges).length,
  };
}

// Diff resolved importer/target pairs, not totals. Replacing one dependency
// with another is both an addition and a removal even when breadth is flat.
export function browserEdgeChanges(before, after) {
  function onlyIn(graph, other) {
    const pairs = [];
    for (const [file, targets] of graph) {
      if (!file.startsWith('src/')) continue;
      for (const target of targets) if (!other.get(file)?.has(target)) pairs.push([file, target]);
    }
    return pairs;
  }
  return { added: onlyIn(after, before), removed: onlyIn(before, after) };
}

function bindingBreadth(edges) {
  const result = {};
  for (const binding of bindings) {
    if (!edges.has(binding)) continue;
    const otherEngine = file => file !== binding && file.startsWith('engine/');
    result[basename(binding, '.ts')] = {
      direct: [...edges.get(binding)].filter(otherEngine).length,
      reachable: reachable(edges, binding, otherEngine).size,
    };
  }
  return result;
}

// Kosaraju's two passes use the same reverse index as consumer breadth.
// Count one component, not every path around it; a self-loop also counts.
function cyclicComponents(edges, consumers) {
  const seen = new Set(), order = [], cycles = [];
  function visit(graph, file, group) {
    if (seen.has(file)) return;
    seen.add(file);
    for (const next of graph.get(file)) visit(graph, next, group);
    group.push(file);
  }
  for (const file of edges.keys()) visit(edges, file, order);
  seen.clear();
  for (const file of order.reverse()) {
    if (seen.has(file)) continue;
    const group = [];
    visit(consumers, file, group);
    if (group.length > 1 || edges.get(file).has(file)) cycles.push(group.sort());
  }
  return cycles;
}

export function* piReferences(files) {
  // Resolve compiler aliases only against the pin, never the working
  // engine, npm packages or a package.json from a different snapshot.
  const pinned = {
    fileExists: file => rel(file).startsWith('pi/packages/') && ts.sys.fileExists(file),
    readFile: () => undefined,
  };
  for (const [name, imports] of files) {
    for (let { target, typeOnly } of imports) {
      if (target.startsWith('@earendil-works/')) {
        const { resolvedModule } = ts.resolveModuleName(target, join(root, name), engineConfig().options, pinned);
        if (resolvedModule) target = rel(resolvedModule.resolvedFileName);
      }
      if (target.startsWith('pi/packages/')) yield { name, target, typeOnly };
    }
  }
}

function piImports(files) {
  const targets = new Set(), runtime = new Set();
  for (const { target, typeOnly } of piReferences(files)) {
    targets.add(target);
    if (!typeOnly) runtime.add(target);
  }
  const nonRoot = paths => [...paths].filter(path => !/^pi\/packages\/[^/]+\/src\/index\.ts$/.test(path)).length;
  return {
    targets: targets.size, nonRootTargets: nonRoot(targets),
    runtimeTargets: runtime.size, runtimeNonRootTargets: nonRoot(runtime),
  };
}

export function analyzeModules(files, { includePi = true } = {}) {
  const edges = runtimeGraph(files);
  const consumers = new Map();
  for (const name of edges.keys()) consumers.set(name, new Set());
  for (const [file, targets] of edges) for (const target of targets) consumers.get(target).add(file);
  const cycles = cyclicComponents(edges, consumers);
  function local(prefix) {
    let count = 0;
    for (const [file, targets] of edges) if (file.startsWith(prefix)) count += targets.size;
    const cyclicComponents = cycles.filter(group => group.some(file => file.startsWith(prefix))).length;
    return { edges: count, cyclicComponents };
  }
  return {
    edges, cycles,
    metrics: {
      runtime: bindingBreadth(edges), runtimeConsumers: bindingBreadth(consumers),
      localRuntime: { engine: local('engine/'), browser: local('src/') },
      browserPorts: browserPorts(files, edges, consumers),
      ...(includePi ? { piImports: piImports(files) } : {}),
    },
  };
}

export function reportDiagnostics(diagnostics) {
  if (diagnostics.length) throw new Error(ts.formatDiagnostics(diagnostics, {
    getNewLine: () => '\n', getCurrentDirectory: () => root, getCanonicalFileName: name => name,
  }));
}

let config;
function engineConfig() {
  config ??= ts.getParsedCommandLineOfConfigFile(join(root, 'tsconfig.engine.json'), {}, {
    ...ts.sys, onUnRecoverableConfigFileDiagnostic: error => reportDiagnostics([error]),
  });
  reportDiagnostics(config.errors);
  return config;
}

export function engineProgram(snapshot) {
  const { fileNames, options } = engineConfig();
  if (!snapshot) return ts.createProgram(fileNames, options);

  // Both local roots are virtual. Neither module nor directory resolution
  // may fall through to newer working files. Pi and compiler settings stay pinned.
  const host = ts.createCompilerHost(options);
  const local = file => localPath(rel(file));
  const files = fileNames.filter(file => !local(file));
  const directories = new Set();
  for (const path of snapshot.keys()) {
    if (!localModule(path)) continue;
    if (path.startsWith('engine/')) files.push(join(root, path));
    for (let dir = dirname(path); dir !== '.'; dir = dirname(dir)) directories.add(dir);
  }
  host.directoryExists = dir => local(dir) ? directories.has(rel(dir)) : ts.sys.directoryExists(dir);
  host.fileExists = file => local(file) ? snapshot.has(rel(file)) : ts.sys.fileExists(file);
  host.readFile = file => local(file) ? snapshot.get(rel(file)) : ts.sys.readFile(file);
  return ts.createProgram(files, options, host);
}

// TypeScript accepts session['privateMethod'] even under strict mode. Use
// the declaring class, including when the receiver or key is an alias.
// The reasons for these exceptions live in docs/architecture/runtime.md.
const displayQueue = ['AgentSession._steeringMessages', 'AgentSession._followUpMessages'];
const queueBinding = 'engine/pi-session-compat.ts#bindPiQueue';
// A reviewed member is not a file-wide grant. E.g. a nested tool may
// publish an event, but may not start a run or alter a display label.
const reviewed = {
  [queueBinding]: ['Agent.createLoopConfig', 'AgentSession._startRun', 'AgentSession._queueSteer',
    'AgentSession._queueFollowUp', 'AgentSession._emit', ...displayQueue],
  'engine/pi-session-compat.ts#piNestedTools': ['AgentSession._emit'],
  'engine/pi-session-compat.ts#interceptLoadout': ['AgentSession._preparePromptAndToolLoadout'],
  'engine/pi-cli-compat.ts#createHostPackageManager': ['DefaultPackageManager.getLegacyGlobalNpmInstallPath'],
  'engine/pi-history-compat.ts#bindSessionFiles': ['SessionManager._setSessionFile', 'SessionManager._loadEntries',
    'SessionManager._rewriteFile'],
};

// Overriding a hook on our own subclass grants neither a write to a Pi
// instance nor an extracted reference to the protected implementation.
const reviewedInheritance = {
  'engine/virtual-terminal.ts#createSessionScreen': [
    'override:TuiBase.start', 'override:TuiMainScreen.doRender',
    'super:TuiMainScreen.resetRenderState', 'super:TuiMainScreen.doRender',
  ],
};

// Public APIs are safe to call, not automatically safe to replace. Keep one
// grant per declaration and installing operation, including function-valued
// properties, temporary guards and callbacks on the Agent's loop config.
const reviewedOverrides = {
  'engine/host-session.ts#bindHostSession': ['AgentSession.bindExtensions', 'AgentSession.reload',
    'AgentSession.subscribe', 'AgentSession.dispose'],
  [queueBinding]: ['AgentLoopConfig.prepareNextTurn', 'AgentLoopConfig.getSteeringMessages',
    'AgentLoopConfig.getFollowUpMessages', 'Agent.clearSteeringQueue', 'Agent.clearFollowUpQueue',
    'Agent.steer', 'Agent.followUp', 'AgentSession.clearQueue', 'Agent.prompt', 'Agent.continue',
    'AgentSession.prompt', 'AgentSession.steer', 'AgentSession.followUp', 'AgentSession.sendCustomMessage'],
  'engine/session-queue.ts#bindSessionQueue': ['PromptOptions.preflightResult'],
  'engine/pi-session-compat.ts#piNestedTools': ['ExtensionRunner.createToolContext'],
  'engine/tool-execution.ts#bindRunner': ['ExtensionRunner.emit', 'ExtensionRunner.emitMessageEnd'],
  'engine/tool-result-policy.ts#bindToolResults': ['ExtensionRunner.emitToolResult', 'Agent.prepareRequest', 'Agent.afterToolCall'],
  'engine/steer-tools.ts#bindSteerTools': ['Agent.beforeToolCall'],
  'engine/tool-registry.ts#bindDiscoveryLoadout': ['ExtensionActions.getActiveTools', 'ExtensionActions.setActiveTools',
    'ExtensionActions.refreshTools'],
  'engine/rpc-extensions.ts#composerCommandsExtension': ['ExtensionUIContext.custom'],
  'engine/command-drafts.ts#deferPlanner': ['InlineExtension.factory', 'ResourceLoader.getSystemPrompt'],
  'engine/command-drafts.ts#runBetweenAttempts': ['AgentSession.prompt'],
  'engine/pi-cli-compat.ts#createCliSettings': ['SettingsManager.setProjectTrusted'],
  'engine/pi-cli-services.ts#createAgentSessionServices': ['ResourceLoader.reload'],
  'engine/pi-cli-services.ts#runPiCommandCli': ['SessionManager.appendMessage', 'SessionManager.getSessionFile',
    'SessionManager.getSessionDir', 'ModelRuntime.stream', 'ModelRuntime.streamSimple', 'ModelRuntime.classify',
    'ModelRuntime.generateImages', 'AgentSession.sendCustomMessage', 'AgentSession.prompt'],
  'engine/pi-history-compat.ts#bindSessionFiles': ['SessionManager.open', 'SessionManager.newSession',
    'SessionManager.createBranchedSession', 'SessionManager.forkFrom', 'SessionManager._persist'],
  'engine/retry-policy.ts#install': ['SettingsManager.getRetryEnabled', 'SettingsManager.getRetrySettings',
    'SettingsManager.getProviderRetrySettings', 'SettingsManager.getSettings'],
  'engine/pi-provider-compat.ts#createPiNModelRuntime': ['ModelRuntime.streamSimple', 'ModelRuntime.getModel',
    'ModelRuntime.getModelOfType', 'ModelRuntime.getModels', 'ModelRuntime.getModelsOfType', 'ModelRuntime.getPhysicalModel',
    'ModelRuntime.getAvailable', 'ModelRuntime.getAvailableSnapshot', 'ModelRuntime.getAvailableOfType',
    'ModelRuntime.getAllModels', 'ModelRuntime.getAllAvailable'],
};
const piGrants = table => new Set(Object.entries(table).flatMap(([owner, keys]) => keys.map(key => `${owner} ${key}`)));

const declaredByPi = decl => rel(decl.getSourceFile().fileName).startsWith('pi/packages/');

function isSession(type) {
  if (type.isUnionOrIntersection()) return type.types.some(isSession);
  const symbol = type.getSymbol();
  return symbol?.name === 'AgentSession' && symbol.declarations?.some(declaredByPi);
}

// Taking a bound method gives the caller the same authority as calling it.
// AgentSession.steer/followUp are submissions; only Agent edits the raw lanes.
const physicalQueue = new Set([
  'Agent.steer', 'Agent.followUp', 'Agent.clearSteeringQueue', 'Agent.clearFollowUpQueue',
  'Agent.clearAllQueues', 'Agent.peekQueuedMessages', 'AgentSession.clearQueue',
  'AgentSession.getSteeringMessages', 'AgentSession.getFollowUpMessages',
]);

function operation(node) {
  const owner = ts.findAncestor(node, parent => {
    if (ts.isFunctionDeclaration(parent)) return ts.isSourceFile(parent.parent);
    if (!ts.isVariableDeclaration(parent)) return false;
    const statement = parent.parent.parent;
    return ts.isVariableStatement(statement) && ts.isSourceFile(statement.parent);
  });
  return owner && rel(owner.getSourceFile().fileName) + '#' + owner.name?.text;
}

function auditPiMembers(grants) {
  const members = new Set(), violations = [], unused = piGrants(grants);
  function record(node, member, access = 'typed') {
    const binding = operation(node);
    members.add(member);
    if (access !== 'unchecked' && grants[binding]?.includes(member)) {
      // Restoring a descriptor is a dependency, not a typed use that
      // justifies an exception on its own.
      if (access === 'typed') unused.delete(binding + ' ' + member);
      return;
    }
    const file = node.getSourceFile();
    const { line } = file.getLineAndCharacterOfPosition(node.getStart());
    violations.push(`${rel(file.fileName)}:${line + 1} ${member}` + (access === 'unchecked' ? ' (unchecked write)' : ''));
  }
  return { record, violations, get members() { return [...members].sort(); }, get unused() { return [...unused]; } };
}

export function inspectEngine(program) {
  const checker = program.getTypeChecker();
  const sites = {
    managerToSession: [], sessionBind: [], sessionReload: [], sessionDispose: [],
    steeringMode: [], followUpMode: [], setActiveTools: [], selectedTools: [],
  };
  const computedImports = [], queueAccess = [], queueInstalls = [];
  const privateAccess = auditPiMembers(reviewed);
  const inheritance = auditPiMembers(reviewedInheritance);
  const overrides = auditPiMembers(reviewedOverrides);
  for (const file of program.getSourceFiles()) {
    const path = rel(file.fileName);
    if (!path.startsWith('engine/')) continue;
    function check(node, receiver, key, access = 'typed', installing = false) {
      const type = checker.getNonNullableType(checker.getTypeAtLocation(receiver));
      const { parent } = node;
      const op = ts.isBinaryExpression(parent) && parent.left === node ? parent.operatorToken.kind : ts.SyntaxKind.Unknown;
      const write = access === 'write' || access === 'unchecked' || ts.isDeleteExpression(parent) ||
        (op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment);
      if (write) {
        if (key === 'dispose' && isSession(type)) sites.sessionDispose.push(path);
        if (key === 'reload' && isSession(type)) sites.sessionReload.push(path);
        if (key === 'bindExtensions' && isSession(type)) sites.sessionBind.push(path);
        if (key === 'steeringMode' || key === 'followUpMode' || key === 'selectedTools') sites[key].push(path);
      }
      for (const item of type.isUnion() ? type.types : [type]) {
        const symbol = item.getProperty(key);
        for (const decl of symbol?.declarations ?? []) {
          const owner = decl.parent.name?.text ?? (ts.isTypeLiteralNode(decl.parent)
            ? ts.findAncestor(decl, ts.isTypeAliasDeclaration)?.name.text : undefined);
          const member = `${owner}.${key}`;
          if (access === 'override') {
            if (declaredByPi(decl)) inheritance.record(node, 'override:' + member);
            continue;
          }
          const display = displayQueue.includes(member) && operation(node) !== queueBinding;
          if ((display || physicalQueue.has(member)) && !ts.isIndexedAccessTypeNode(node) && declaredByPi(decl)) {
            // The adapter may install the typed policy with overrideMethods.
            // Reading or calling a raw lane remains a distinct, audited operation.
            if (installing) queueInstalls.push([operation(node), member]);
            else queueAccess.push([path, member]);
          }
          const flags = ts.getCombinedModifierFlags(decl);
          if (!(flags & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected))) {
            if (!write || !declaredByPi(decl)) continue;
            const property = checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(symbol, node));
            if (!property.getCallSignatures().length) continue;
            overrides.record(node, member);
            continue;
          }
          if (!declaredByPi(decl)) continue;
          if ((flags & ts.ModifierFlags.Protected) && ts.isMethodDeclaration(decl) &&
              receiver.kind === ts.SyntaxKind.SuperKeyword && ts.isCallExpression(parent) && parent.expression === node) {
            inheritance.record(node, 'super:' + member);
          } else {
            privateAccess.record(node, member, access);
          }
        }
      }
    }
    function keyed(node, receiver, argument, access) {
      const index = checker.getTypeAtLocation(argument);
      for (const key of index.isUnion() ? index.types : [index]) {
        if (key.isStringLiteral()) check(node, receiver, key.value, access);
      }
    }
    function visit(node) {
      if (ts.isClassLike(node)) {
        // Resolve the inherited declaration, not the local override. A
        // subclass can replace a hook without ever calling super.
        const base = node.heritageClauses?.find(c => c.token === ts.SyntaxKind.ExtendsKeyword)?.types[0];
        if (base) for (const member of node.members) {
          if (!member.name || (ts.getCombinedModifierFlags(member) & ts.ModifierFlags.Static)) continue;
          if (ts.isComputedPropertyName(member.name)) keyed(member, base, member.name.expression, 'override');
          else if (member.name.text) check(member, base, member.name.text, 'override');
        }
      } else if (ts.isElementAccessExpression(node) || ts.isIndexedAccessTypeNode(node)) {
        keyed(node, node.expression ?? node.objectType, node.argumentExpression ?? node.indexType);
      } else if (ts.isPropertyAccessExpression(node)) {
        check(node, node.expression, node.name.text);
      } else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && !node.dotDotDotToken) {
        const key = node.propertyName ?? node.name;
        if (ts.isComputedPropertyName(key)) keyed(node, node.parent, key.expression);
        else if (key.text) check(node, node.parent, key.text);
      } else if (ts.isCallExpression(node)) {
        if (loaderCall(node) && node.arguments[0] && !ts.isStringLiteralLike(node.arguments[0])) {
          computedImports.push([path, node.arguments[0].getText(file)]);
        }
        const method = checker.getResolvedSignature(node)?.declaration;
        const name = method?.name?.text ?? node.expression.name?.text ??
          node.expression.text ?? node.expression.argumentExpression?.text;
        // Only the queue adapter may invoke the injected operation or
        // apply a returned display patch.
        if (method?.body && operation(method) === queueBinding) queueAccess.push([path, name]);
        // Count calls, not the installation/removal of a setter hook.
        if (name === 'setActiveTools' || name === 'setActiveToolsByName' ||
            method?.parent.name?.text === 'SetActiveToolsHandler') {
          sites.setActiveTools.push(path);
        }
        if (name === 'setSteeringMode') sites.steeringMode.push(path);
        if (name === 'setFollowUpMode') sites.followUpMode.push(path);
        // Count recipients, not the owner's map access or identity check on
        // release, narrow returns or helpers given an existing full session.
        const [target, key] = node.arguments;
        if (target && path !== 'engine/session-owner.ts' && isSession(checker.getTypeAtLocation(node)) &&
            !isSession(checker.getTypeAtLocation(target))) sites.managerToSession.push(path);
        if (method && ts.isModuleBlock(method.parent) && method.parent.parent.name.text === 'Reflect' && key &&
            ['get', 'set', 'deleteProperty', 'defineProperty', 'getOwnPropertyDescriptor'].includes(name)) {
          keyed(node, target, key, name === 'set' ? 'unchecked' : name.startsWith('get') ? 'read' : 'write');
        }
        const object = method?.parent.name?.text === 'ObjectConstructor';
        if (object && key && name === 'defineProperty') keyed(node, target, key, 'write');
        if (object && key && name === 'getOwnPropertyDescriptor') keyed(node, target, key, 'read');
        // Inspect temporary guards at the typed call site, not inside the
        // generic installer where the receiver and keys have been erased.
        // --compare must count the same overrides before and after the
        // installer moved. Recognizing a write grants no permission for it.
        const temporary = name === 'overrideMethods' && method &&
          /^engine\/(?:contracts\/)?instance-methods\.ts$/.test(rel(method.getSourceFile().fileName));
        if (temporary || (object && (name === 'assign' || name === 'defineProperties'))) {
          for (const source of node.arguments.slice(1)) {
            for (const prop of checker.getTypeAtLocation(source).getProperties()) check(node, target, prop.name, 'unchecked', temporary);
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(file);
  }
  return { sites, computedImports, queueAccess, queueInstalls,
    members: privateAccess.members, violations: privateAccess.violations, unused: privateAccess.unused,
    inheritance: inheritance.members, inheritanceViolations: inheritance.violations, unusedInheritance: inheritance.unused,
    overrides: overrides.members, overrideViolations: overrides.violations, unusedOverrides: overrides.unused };
}

// Same three source roots as the audit. Exclude standalone tests, generated
// files and vendor/catalog data; inline tests still contribute to file churn.
export function production(file) {
  if (!roots.some(dir => file.startsWith(dir + '/'))) return false;
  if (vendor.test(file) || nonProduction.test(file) || file.includes('generated')) return false;
  return extensions.some(ext => file.endsWith(ext)) || /\.(?:rs|css)$/.test(file);
}

const deliverySource = file => file.startsWith('backend/src/') && file.endsWith('.rs') && production(file);

function productionRust(code) {
  return code.replace(/^([ \t]*)#\[cfg\(test\)\]\s*[^;{]*\{[\s\S]*?^\1\}/gm, '')
    .replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"/g, '');
}

// Direct crate-root references, not an attempt to resolve Rust names or
// #[path] aliases. Track both the model and the leaves it is allowed to use.
export function replayImports(snapshot) {
  const result = {};
  const files = snapshot?.keys() ?? sourceFiles('backend/src', ['.rs']);
  for (const file of files) {
    if (!deliverySource(file)) continue;
    const layer = /^backend\/src\/(model|capabilities|scheduler|compiler|environment_contract|attachment_mentions|path_identity|execution_contract|session_metadata|transcript|engine\/request)(?:\/|\.rs$)/.exec(file)?.[1];
    if (!layer) continue;
    const targets = result[layer] ??= new Set();
    const code = productionRust(snapshot ? snapshot.get(file) : readFileSync(join(root, file), 'utf8'));
    for (const [, path] of code.matchAll(/\bcrate\s*::\s*(\w+|\*|\{[^;]+\})/g)) {
      let group = path.startsWith('{') ? path.slice(1, -1) : path;
      // Ignore nested names in use crate::{model::{A, B}, other::C}.
      while (/\{[^{}]*\}/.test(group)) group = group.replace(/\{[^{}]*\}/g, '');
      for (const member of group.split(',')) {
        const name = member.trim().match(/^\w+|^\*/)?.[0];
        if (name && name !== layer) targets.add(name);
      }
    }
  }
  return Object.fromEntries(Object.entries(result).map(([layer, names]) => [layer, [...names].sort()]));
}

export function deliverySites(snapshot) {
  const constructions = [], withdrawals = [];
  const files = snapshot?.keys() ?? sourceFiles('backend/src', ['.rs']);
  for (const file of files) {
    if (!deliverySource(file)) continue;
    const code = snapshot ? snapshot.get(file) : readFileSync(join(root, file), 'utf8');
    // Rustfmt-shaped test items can precede production code. Exclude patterns
    // (match guards/arms, let bindings and ..) rather than just counting emits.
    const source = productionRust(code);
    const event = /\b(?:EventKind|Self)\s*::\s*((?:Planner|Node)SteerStatus|SteersWithdrawn)\s*\{([^{}]*)\}(?!\s*(?:if\b|=|\|))/g;
    for (const [, kind, fields] of source.matchAll(event)) {
      if (fields.includes('..')) continue;
      (kind === 'SteersWithdrawn' ? withdrawals : constructions).push(file);
    }
  }
  return { constructions, withdrawals, outsideAuthority: constructions.filter(file => file !== 'backend/src/model/delivery.rs') };
}

function counts(groups) {
  return Object.fromEntries(Object.entries(groups).map(([key, files]) =>
    [key, { sites: files.length, files: new Set(files).size }]));
}

function measure(snapshot) {
  const program = engineProgram(snapshot);
  const { members, violations, sites, inheritance, inheritanceViolations, overrides, overrideViolations } = inspectEngine(program);
  const { metrics, edges } = analyzeModules(sourceModules({ snapshot, program }));
  return {
    edges,
    report: {
      privatePi: { count: members.length, members, violations: violations.length },
      piInheritance: { count: inheritance.length, members: inheritance, violations: inheritanceViolations.length },
      publicPiOverrides: { count: overrides.length, members: overrides, violations: overrideViolations.length },
      ...metrics, engine: counts(sites), delivery: counts(deliverySites(snapshot)), replayImports: replayImports(snapshot),
    },
  };
}

const git = (...args) => runGit(root, args).toString().trimEnd();
const commit = ref => git('rev-parse', '--verify', '--end-of-options', ref + '^{commit}');

export function sourcesAt(rev) {
  return readBlobs(root, rev, roots, file => localModule(file) || deliverySource(file));
}

function graphAt(ref) {
  const revision = commit(ref);
  const snapshot = readBlobs(root, revision, moduleRoots, file => localModule(file));
  const { metrics, edges } = analyzeModules(sourceModules({ snapshot }), { includePi: false });
  return { edges, report: { revision, pi: git('rev-parse', revision + ':pi'), ...metrics } };
}

function edgeCounts(before, after) {
  const { added, removed } = browserEdgeChanges(before, after);
  return { added: added.length, removed: removed.length };
}

export function changeBreadth(...groups) {
  const files = [...new Set(groups.flat().map(file => file.replaceAll('\\', '/')).filter(production))];
  const count = dir => files.filter(file => file.startsWith(dir + '/')).length;
  return { files: files.length, engine: count('engine'), frontend: count('src'), backend: count('backend/src') };
}

function comparison({ compare, feature, 'exclude-path': exclude }) {
  const base = commit(compare ?? 'HEAD');
  const { tracked, untracked, churn } = workspaceChanges(root, base, exclude);
  const names = (...args) => git(...args, '-z', '--', ...roots).split('\0');
  const features = feature.map(group => {
    const commits = group.split(',').map(commit);
    const paths = names('show', '--format=', '--no-renames', '--name-only', '--diff-merges=first-parent', ...commits);
    return { commits, touched: changeBreadth(paths) };
  });
  return { base, changed: changeBreadth(tracked, untracked), untracked: changeBreadth(untracked), features, churn };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();

function main() {
  try {
    const { values } = parseArgs({ options: {
      compare: { type: 'string' }, feature: { type: 'string', multiple: true, default: [] },
      graph: { type: 'string', multiple: true, default: [] },
      'exclude-path': { type: 'string', multiple: true, default: [] },
    } });
    if (values.graph.length) {
      if (values.graph.length !== 2 || values.compare || values.feature.length || values['exclude-path'].length) {
        throw new Error('Expected two graph revisions');
      }
      const [before, after] = values.graph.map(graphAt);
      console.log(JSON.stringify({
        schemaVersion: 1, graphs: [before.report, after.report], browserEdges: edgeCounts(before.edges, after.edges),
        caveats: ['Git blobs only. Static local JS/TS pairs under current guard rules; no Pi resolution, type checks or execution.'],
      }, null, 2));
      return;
    }
    if (values['exclude-path'].length && !values.compare) throw new Error('Expected --compare');
    const { report: workingTree, edges } = measure();
    const result = {
      schemaVersion: 1,
      workingTree,
      caveats: [
        'Static sites, not executions or policy owners. Dynamic keys and indirect writes can escape detection.',
        'publicPiOverrides counts distinct public Pi methods and callable properties written through typed receivers, not public API calls.',
        'runtime follows binding dependencies; runtimeConsumers follows importers. Both count other engine modules; reachable includes direct.',
        'browserPorts counts src consumers or outgoing local dependencies; reachable includes direct. Unions retain sibling consumers. Null means no matching module. Violations use the browser port guard on production modules.',
        'Imports, re-exports and literal import()/require() calls only. Resolve @/ under src and ignore query/hash; computed paths are not inferred.',
        'Local edges are distinct JS/TS module pairs by importer, including generated modules and shared contracts. Cyclic components include self-loops and count in each participating root.',
        'Whole import/export type declarations and import types are erased. Inline type specifiers can leave a load under Node stripping; this is not a bundled graph.',
        'piImports counts distinct targets into pi/packages including type references; runtimeTargets excludes type-only targets. Only <package>/src/index.ts is a root. A subpath need not be private.',
        'Manager lookup proxy: calls outside the owner returning a full Pi AgentSession from a non-session input.',
        'Rust status literals and replayImports are source patterns, not a Rust parse. Only explicit crate:: paths are counted; review macros, aliases and inline tests.',
        'Git change breadth counts distinct source paths including inline tests, not standalone tests or generated files. Renames count both paths. Feature commits use first-parent diffs.',
        'git.churn compares the same Git object to scoped worktree text including non-ignored untracked files. --exclude-path removes exact relative paths from churn only, not legacy breadth or graphs.',
        'Churn covers src, engine, backend source, src-tauri, crates/host, reviewed packaging scripts, release workflow and test sources. Only touched areas appear. It is not a whole-repository diff.',
        'Production excludes tests, generated code, configuration and locks. Deleted modules are existing. Exact moves count once with zero lines; edited moves count both paths. CRLF is normalized.',
        'Rust test lines use test-only item patterns on each side, not macro expansion. Mixed files count once in each affected group, once overall. Untracked and byArea are overlapping views.',
        'git.browserEdges compares actual local runtime pairs from src, including generated code, with the requested baseline.',
        'Historical sources use current compiler settings and review rules. Different Pi pin: baselineGraph is local imports only, not Pi types. Run boundary tests separately for type errors.',
        'Logical duplication requires review. Recurrence requires a verified pass then failure of the same invariant; neither is inferred.',
      ],
    };
    if (values.compare || values.feature.length) {
      let snapshot;
      try {
        result.git = comparison(values);
        if (values.compare) {
          const { base } = result.git;
          if (git('rev-parse', base + ':pi') === git('-C', 'pi', 'rev-parse', 'HEAD')) snapshot = sourcesAt(base);
          else {
            result.git.baseline = { unavailable: 'Different Pi revision' };
            const graph = graphAt(base);
            result.git.baselineGraph = graph.report;
            result.git.browserEdges = edgeCounts(graph.edges, edges);
          }
        }
      } catch {
        result.git = { unavailable: 'Git, requested history or comparison sources unavailable' };
      }
      if (snapshot) {
        const baseline = measure(snapshot);
        result.git.baseline = baseline.report;
        result.git.browserEdges = edgeCounts(baseline.edges, edges);
      }
    }
    console.log(JSON.stringify(result, null, 2));
  } catch {
    // Never print Git stderr, user-provided references, local paths or source.
    console.log(JSON.stringify({ error: 'Check the pinned sources and arguments: [--compare REV [--exclude-path FILE]] [--feature REV[,REV...]] or --graph REV --graph REV' }));
    process.exitCode = 1;
  }
}
