// npm run --silent architecture:metrics -- [--compare REV] [--feature REV[,REV...]]
// Audit: --compare 6c4890da --feature 88c9f112,4453306a,6c4890da
//   --feature afae43e6,a7e93157 --feature 62891fa8,338b486a
// One --feature per reviewed set of commits. Without --compare, --feature
// shows change breadth versus HEAD. With no options, Git is not needed.
// Tests share the same walkers. Never check out or execute historical code.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
const rel = file => relative(root, file).replaceAll('\\', '/');
export const bindings = ['engine/pi-compat.ts', 'engine/pi-provider-compat.ts'];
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

// Match source dependencies as TypeScript parses them. A type-only reference
// still crosses a package boundary, but cannot start a runtime cycle.
export function references(source) {
  const result = [];
  function add(literal, typeOnly = false) {
    if (!literal || !ts.isStringLiteralLike(literal)) return;
    const specifier = literal.text;
    const path = specifier.split(/[?#]/, 1)[0];
    const target = path.startsWith('.') ? rel(resolve(dirname(source.fileName), path))
      : path.startsWith('@/') ? rel(resolve(root, 'src', path.slice(2)))
      : path.startsWith('/') ? rel(resolve(root, '.' + path)) : path;
    result.push({ specifier, target, typeOnly: source.isDeclarationFile || typeOnly });
  }
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      // Node erases whole import/export type declarations, but stripping
      // inline type specifiers leaves import {} / export {} from (a load).
      add(node.moduleSpecifier, (node.importClause ?? node).isTypeOnly);
    } else if (ts.isImportTypeNode(node)) {
      add(node.argument.literal, true);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      add(node.moduleReference.expression, node.isTypeOnly);
    } else if (ts.isCallExpression(node) && loaderCall(node)) {
      add(node.arguments[0]);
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

function piImports(files) {
  const targets = new Set(), runtime = new Set();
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
      if (!target.startsWith('pi/packages/')) continue;
      targets.add(target);
      if (!typeOnly) runtime.add(target);
    }
  }
  const nonRoot = paths => [...paths].filter(path => !/^pi\/packages\/[^/]+\/src\/index\.ts$/.test(path)).length;
  return {
    targets: targets.size, nonRootTargets: nonRoot(targets),
    runtimeTargets: runtime.size, runtimeNonRootTargets: nonRoot(runtime),
  };
}

export function analyzeModules(files) {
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
      piImports: piImports(files),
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
const reviewed = {
  Agent: ['createLoopConfig'],
  AgentSession: ['_preparePromptAndToolLoadout', '_emit', '_startRun', '_queueSteer', '_queueFollowUp',
    '_steeringMessages', '_followUpMessages', '_emitQueueUpdate'],
  DefaultPackageManager: ['getLegacyGlobalNpmInstallPath'],
  SessionManager: ['_setSessionFile', '_loadEntries', '_rewriteFile', 'customSessionDir', 'sessionDir', 'sessionFile', 'persist'],
};

const declaredByPi = decl => rel(decl.getSourceFile().fileName).startsWith('pi/packages/');

function isSession(type) {
  if (type.isUnionOrIntersection()) return type.types.some(isSession);
  const symbol = type.getSymbol();
  return symbol?.name === 'AgentSession' && symbol.declarations?.some(declaredByPi);
}

export function inspectEngine(program) {
  const checker = program.getTypeChecker();
  const sites = {
    managerToSession: [], sessionBind: [], sessionReload: [], sessionDispose: [],
    steeringMode: [], followUpMode: [], setActiveTools: [], selectedTools: [],
  };
  const members = new Set();
  const violations = [], computedImports = [];
  const unused = new Set(Object.entries(reviewed).flatMap(([owner, keys]) => keys.map(key => `${owner}.${key}`)));
  for (const file of program.getSourceFiles()) {
    const path = rel(file.fileName);
    if (!path.startsWith('engine/')) continue;
    function check(node, receiver, key, unchecked = false) {
      const type = checker.getNonNullableType(checker.getTypeAtLocation(receiver));
      const { parent } = node;
      const op = ts.isBinaryExpression(parent) && parent.left === node ? parent.operatorToken.kind : ts.SyntaxKind.Unknown;
      if (ts.isCallExpression(node) || (op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment)) {
        if (key === 'dispose' && isSession(type)) sites.sessionDispose.push(path);
        if (key === 'reload' && isSession(type)) sites.sessionReload.push(path);
        if (key === 'bindExtensions' && isSession(type)) sites.sessionBind.push(path);
        if (key === 'steeringMode' || key === 'followUpMode' || key === 'selectedTools') sites[key].push(path);
      }
      for (const item of type.isUnion() ? type.types : [type]) {
        const symbol = item.getProperty(key);
        for (const decl of symbol?.declarations ?? []) {
          if (!(ts.getCombinedModifierFlags(decl) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected))) continue;
          if (!declaredByPi(decl)) continue;
          const owner = decl.parent.name?.text;
          members.add(`${owner}.${key}`);
          if (!unchecked && path === 'engine/pi-compat.ts' && reviewed[owner]?.includes(key)) {
            // Restoring a descriptor is a dependency, not a typed use that
            // justifies an exception on its own.
            if (!ts.isCallExpression(node)) unused.delete(`${owner}.${key}`);
            continue;
          }
          const { line } = file.getLineAndCharacterOfPosition(node.getStart());
          violations.push(`${path}:${line + 1} ${owner}.${key}` + (unchecked ? ' (unchecked write)' : ''));
        }
      }
    }
    function keyed(node, receiver, argument) {
      const index = checker.getTypeAtLocation(argument);
      for (const key of index.isUnion() ? index.types : [index]) {
        if (key.isStringLiteral()) check(node, receiver, key.value);
      }
    }
    function visit(node) {
      if (ts.isElementAccessExpression(node) || ts.isIndexedAccessTypeNode(node)) {
        keyed(node, node.expression ?? node.objectType, node.argumentExpression ?? node.indexType);
      } else if (ts.isPropertyAccessExpression(node)) {
        check(node, node.expression, node.name.text);
      } else if (ts.isCallExpression(node)) {
        if (loaderCall(node) && node.arguments[0] && !ts.isStringLiteralLike(node.arguments[0])) {
          computedImports.push([path, node.arguments[0].getText(file)]);
        }
        const method = checker.getResolvedSignature(node)?.declaration;
        const name = method?.name?.text ?? node.expression.name?.text ??
          node.expression.text ?? node.expression.argumentExpression?.text;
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
        if (method?.parent.name?.text === 'ObjectConstructor') {
          if (name === 'defineProperty' && key) keyed(node, target, key);
          // Object.assign silently adds a new field when a pinned field is renamed.
          if (name === 'assign') {
            for (const source of node.arguments.slice(1)) {
              for (const prop of checker.getTypeAtLocation(source).getProperties()) check(node, target, prop.name, true);
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(file);
  }
  return { sites, members: [...members].sort(), violations, unused: [...unused], computedImports };
}

// Same three source roots as the audit. Exclude standalone tests, generated
// files and vendor/catalog data; inline tests still contribute to file churn.
function production(file) {
  if (!roots.some(dir => file.startsWith(dir + '/'))) return false;
  if (vendor.test(file) || nonProduction.test(file) || file.includes('generated')) return false;
  return extensions.some(ext => file.endsWith(ext)) || /\.(?:rs|css)$/.test(file);
}

const deliverySource = file => file.startsWith('backend/src/') && file.endsWith('.rs') && production(file);

export function deliverySites(snapshot) {
  const constructions = [], withdrawals = [];
  const files = snapshot?.keys() ?? sourceFiles('backend/src', ['.rs']);
  for (const file of files) {
    if (!deliverySource(file)) continue;
    const code = snapshot ? snapshot.get(file) : readFileSync(join(root, file), 'utf8');
    // Rustfmt-shaped test items can precede production code. Exclude patterns
    // (match guards/arms, let bindings and ..) rather than just counting emits.
    const source = code.replace(/^([ \t]*)#\[cfg\(test\)\]\s*[^;{]*\{[\s\S]*?^\1\}/gm, '')
      .replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"/g, '');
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
  const { members, violations, sites } = inspectEngine(program);
  const { metrics } = analyzeModules(sourceModules({ snapshot, program }));
  return {
    privatePi: { count: members.length, members, violations: violations.length },
    ...metrics, engine: counts(sites), delivery: counts(deliverySites(snapshot)),
  };
}

function runGit(args, input) {
  return execFileSync('git', args, {
    cwd: root, input, stdio: 'pipe', maxBuffer: 32 << 20,
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' },
  });
}
const git = (...args) => runGit(args).toString().trimEnd();
const commit = ref => git('rev-parse', '--verify', '--end-of-options', ref + '^{commit}');

// Read only source blobs. Batch by object ID, not revision:path strings, so
// whitespace in filenames and UTF-8 byte lengths don't affect framing.
function sourcesAt(rev) {
  const blobs = git('ls-tree', '-rz', rev, '--', ...roots).split('\0')
    .map(row => row.match(/^100\d+ blob (\w+)\t(.+)$/s))
    .filter(row => row && (localModule(row[2]) || deliverySource(row[2])));
  const data = runGit(['cat-file', '--batch'], blobs.map(row => row[1] + '\n').join(''));
  let offset = 0;
  const sources = new Map();
  for (const [, , path] of blobs) {
    const start = data.indexOf(10, offset) + 1;
    const size = Number(data.toString('ascii', offset, start - 1).split(' ')[2]);
    if (!Number.isSafeInteger(size)) throw new Error('Missing source blob');
    sources.set(path, data.toString('utf8', start, start + size));
    offset = start + size + 1;
  }
  return sources;
}

export function changeBreadth(...groups) {
  const files = [...new Set(groups.flat().filter(production))];
  const count = dir => files.filter(file => file.startsWith(dir + '/')).length;
  return { files: files.length, engine: count('engine'), frontend: count('src'), backend: count('backend/src') };
}

function comparison({ compare, feature }) {
  const base = commit(compare ?? 'HEAD');
  const names = (...args) => git(...args, '-z', '--', ...roots).split('\0');
  const tracked = names('diff', '--no-renames', '--name-only', base);
  const untracked = names('ls-files', '--others', '--exclude-standard');
  const features = feature.map(group => {
    const commits = group.split(',').map(commit);
    const paths = names('show', '--format=', '--no-renames', '--name-only', '--diff-merges=first-parent', ...commits);
    return { commits, touched: changeBreadth(paths) };
  });
  return { base, changed: changeBreadth(tracked, untracked), untracked: changeBreadth(untracked), features };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: {
      compare: { type: 'string' }, feature: { type: 'string', multiple: true, default: [] },
    } });
    const result = {
      schemaVersion: 1,
      workingTree: measure(),
      caveats: [
        'Static sites, not executions or policy owners. Dynamic keys and indirect writes can escape detection.',
        'runtime follows binding dependencies; runtimeConsumers follows importers. Both count other engine modules; reachable includes direct.',
        'Imports, re-exports and literal import()/require() calls only. Resolve @/ under src and ignore query/hash; computed paths are not inferred.',
        'Local edges are distinct JS/TS module pairs by importer, including generated modules and shared contracts. Cyclic components include self-loops and count in each participating root.',
        'Whole import/export type declarations and import types are erased. Inline type specifiers can leave a load under Node stripping; this is not a bundled graph.',
        'piImports counts distinct targets into pi/packages including type references; runtimeTargets excludes type-only targets. Only <package>/src/index.ts is a root. A subpath need not be private.',
        'Manager lookup proxy: calls outside the owner returning a full Pi AgentSession from a non-session input.',
        'Rust status literals are candidates, not a Rust parse. Review unusual patterns, macros and inline tests.',
        'Git counts distinct source paths including inline tests, not standalone tests or generated files. Renames count both paths. Feature commits use first-parent diffs.',
        'Historical sources use current compiler settings, pinned Pi and review rules. Run boundary tests separately for type errors.',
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
          else result.git.baseline = { unavailable: 'Different Pi revision' };
        }
      } catch {
        result.git = { unavailable: 'Git, requested history or comparison sources unavailable' };
      }
      if (snapshot) result.git.baseline = measure(snapshot);
    }
    console.log(JSON.stringify(result, null, 2));
  } catch {
    // Never print Git stderr, user-provided references, local paths or source.
    console.log(JSON.stringify({ error: 'Check the pinned sources and arguments: [--compare REV] [--feature REV[,REV...]]' }));
    process.exitCode = 1;
  }
}
