// Source churn is not graph breadth. Never enumerate the repository root,
// follow symlinks or return path lists in the public metrics JSON.
import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const areas = {
  src: 'frontend', engine: 'engine', backend: 'backend', 'src-tauri': 'desktop',
  'crates/host': 'host', scripts: 'scripts',
};
const roots = [...Object.keys(areas), 'package.json', 'package-lock.json', '.github/workflows/release.yml'];
const outputs = ['dist', 'build', 'node_modules', 'desktop-dist', 'model-data', 'model-data-local', '.tmp', '.pi-n'];
const excluded = ['src-tauri/resources', 'src-tauri/gen', 'backend/resources'];
const ignore = [...outputs, 'target*'];
const scope = [...roots, ...ignore.map(name => ':(exclude,glob)**/' + name + '/**'),
  ...excluded.map(dir => ':(exclude)' + dir)];

// Release workflow, desktop build/stage and the helpers shipped with the
// native runtime. Not every desktop-*, check, probe or developer tool ships.
const packaging = new Set([
  'desktop-build', 'desktop-stage', 'desktop-sign-macos', 'desktop-signing', 'desktop-updater-manifest',
  'verify-desktop-stage', 'package-release', 'prepare-native-runtime', 'release-version', 'sha256-file',
  'tauri-cli', 'build-pi', 'pi-build-state', 'cargo', 'ensure-deps', 'bundled-extensions',
  'model-data-manifest', 'pi-baseline', 'pi-dependencies',
  'desktop-payload', 'desktop-unpack', 'desktop-runtime-smoke', 'verify-desktop-package',
].map(name => 'scripts/' + name + '.mjs'));

// Out-of-line Rust tests without a test/bench suffix. Their cfg gates live
// on mod declarations in the parent files, not in the changed blobs.
const testModules = new Set([
  'backend/src/engine/tool_outcome_contract.rs', 'backend/src/server/planning_turn/fixture_calls.rs',
  'backend/src/store/performance.rs', 'backend/src/workspace_view/storage_probe.rs',
  'backend/src/python_test_support.rs', 'backend/src/server/planner_test_server.rs',
]);

export function changeKind(path) {
  const file = path.replaceAll('\\', '/');
  if (file === '.github/workflows/release.yml' || packaging.has(file)) return ['packaging', 'production'];
  if (/^package(-lock)?\.json$/.test(file)) return ['root', file.includes('-lock') ? 'locks' : 'configuration'];
  const root = Object.keys(areas).find(dir => file.startsWith(dir + '/'));
  if (!root || excluded.some(dir => file.startsWith(dir + '/')) ||
      file.split('/').slice(0, -1).some(dir => outputs.includes(dir) || dir.startsWith('target'))) return;
  const area = areas[root];
  if (/\/(?:Cargo\.lock|package-lock\.json|pi-lock\.json)$/.test(file)) return [area, 'locks'];
  if (file.startsWith('engine/pi-dependencies/')) return;
  if (/\/(?:Cargo\.toml|tauri(?:\.windows)?\.conf\.json)$|^src-tauri\/(?:(?:capabilities|permissions)\/.*|[^/]+\.plist)$/.test(file)) {
    return [area, 'configuration'];
  }
  // The manifest replaces executable registration code, not a generated asset.
  if (file === 'engine/contracts/bundled-extensions.json') return [area, 'production'];
  if (file.startsWith('scripts/fixtures/') && file.endsWith('.json')) return [area, 'standaloneTests'];
  if (!/\.(?:[cm]?[jt]sx?|css|rs|m|mm|h|nsh|ps1|py|sh)$/.test(file)) return;
  if (/[./]generated[./]/.test(file)) return [area, 'generated'];
  if (testModules.has(file) || file.startsWith('scripts/native-acceptance/') ||
      /\/(?:__tests__|fixtures?|tests?|[^/]+_(?:tests?|bench)|bench)[./]|\.(?:test|spec)\./.test(file) ||
      /^scripts\/(?:smoke-release|test-suites|run-ui-tests)\.mjs$/.test(file)) return [area, 'standaloneTests'];
  if (area !== 'scripts' && !file.startsWith('backend/examples/')) return [area, 'production'];
}

const options = cwd => ({
  cwd, stdio: 'pipe', maxBuffer: 32 << 20,
  env: { ...process.env, GIT_CEILING_DIRECTORIES: resolve(cwd, '..'), GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' },
});

export function git(cwd, args, input) {
  return execFileSync('git', args, { ...options(cwd), input });
}

// Read regular blobs by object ID. Paths are NUL-delimited, blob lengths
// are bytes, not JS string lengths. Never execute a historical script.
export function readBlobs(cwd, rev, dirs, include) {
  const blobs = git(cwd, ['ls-tree', '-rz', rev, '--', ...dirs]).toString().split('\0')
    .map(row => row.match(/^100\d+ blob (\w+)\t(.+)$/s))
    .filter(row => row && include(row[2]));
  const sources = new Map();
  if (!blobs.length) return sources;
  const data = git(cwd, ['cat-file', '--batch'], blobs.map(row => row[1] + '\n').join(''));
  let offset = 0;
  for (const [, id, path] of blobs) {
    const start = data.indexOf(10, offset) + 1;
    const [oid, kind, bytes] = data.toString('ascii', offset, start - 1).split(' ');
    const size = Number(bytes);
    if (id !== oid || kind !== 'blob' || !Number.isSafeInteger(size) || data[start + size] !== 10) {
      throw new Error('Missing source blob');
    }
    sources.set(path, data.toString('utf8', start, start + size));
    offset = start + size + 1;
  }
  return sources;
}

// Rustfmt-shaped test-only items. Mask comments, raw/ordinary strings and
// chars before balancing delimiters. Never infer that all(test, ...) means
// the same as any(test, ...), or that production ends at the first test.
export function rustTestLines(code) {
  const masked = code.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|r(#{0,255})"[\s\S]*?"\1|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\\n])'/g,
    text => text.replace(/[^\n]/g, ' '));
  const lines = masked.split('\n'), tests = new Set();
  let attributes, test = false, depth = 0;
  for (const [i, line] of lines.entries()) {
    if (!depth && /^\s*#\s*\[/.test(line)) {
      attributes ??= i;
      test ||= /^\s*#\s*\[\s*(?:(?:\w+::)?test\b|cfg\s*\(\s*(?:test\s*\)|all\s*\(\s*test\b))/.test(line);
      if (!line.includes(']') || !line.split(']').at(-1).trim()) continue;
    }
    if (!test) {
      if (line.trim()) attributes = undefined;
      continue;
    }
    if (attributes !== undefined) {
      for (let n = attributes; n < i; n++) tests.add(n + 1);
      attributes = undefined;
    }
    tests.add(i + 1);
    for (const char of line) {
      if ('([{'.includes(char)) depth++;
      if (')]}'.includes(char)) depth--;
      if (!depth && ';},'.includes(char)) {
        test = false;
        break;
      }
    }
  }
  return tests;
}

const empty = () => ({ files: 0, added: 0, deleted: 0, net: 0 });
function add(group, added, deleted) {
  group.files++;
  group.added += added;
  group.deleted += deleted;
  group.net += added - deleted;
}

// Git's own zero-context edit ranges, not a diff of stripped code (which
// can realign identical braces). Attribute deletions on the old side and
// additions on the new side, including edits far below an unchanged cfg.
function ranges(cwd, file, before, after) {
  const lines = code => code ? code.split('\n').length - Number(code.endsWith('\n')) : 0;
  if (before === undefined || after === undefined) return [[1, lines(before), 1, lines(after)]];
  const args = ['diff', '--no-index', '--no-ext-diff', '--no-textconv', '--no-color',
    '--ignore-cr-at-eol', '--unified=0', '--inter-hunk-context=0', '--diff-algorithm=myers', '--', '-', file];
  const diff = spawnSync('git', args, { ...options(cwd), input: before });
  const hunks = [...diff.stdout.toString().matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)]
    .map(([, a, b = 1, c, d = 1]) => [+a, +b, +c, +d]);
  if (diff.status !== 1 || !hunks.length || workingFile(cwd, file) !== after) {
    throw new Error('Unreadable or changing source diff');
  }
  return hunks;
}

function workingFile(cwd, file) {
  let path = cwd, entry;
  for (const part of file.split('/')) {
    path = join(path, part);
    entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry || entry.isSymbolicLink()) return;
  }
  if (entry.isFile()) return readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
}

export function workspaceChanges(cwd, base, exclude = []) {
  const names = (...args) => git(cwd, [...args, '-z', '--', ...scope]).toString().split('\0').filter(Boolean);
  const tracked = names('diff', '--name-only', '--no-renames', '--no-ext-diff', '--no-textconv', base);
  const untracked = names('ls-files', '--others', '--exclude-standard', ...ignore.map(name => '--exclude=' + name + '/'));
  const ignored = new Set(exclude.map(file => file.replaceAll('\\', '/')));
  const paths = new Set([...tracked, ...untracked].filter(file => changeKind(file)));
  const candidates = paths.size;
  for (const file of ignored) paths.delete(file);
  try {
    const churn = measureChanges(cwd, base, paths, new Set(untracked));
    churn.excludedPaths = candidates - paths.size;
    return { tracked, untracked, churn };
  } catch {
    // Never lose the original baseline or report a partial total.
    return { tracked, untracked, churn: { unavailable: 'Cannot measure all source changes; check for binary or changing files' } };
  }
}

function measureChanges(cwd, base, paths, pending) {
  const blobs = readBlobs(cwd, base, roots, file => paths.has(file));
  const changes = [], removed = new Map();
  for (const file of paths) {
    const before = blobs.get(file)?.replaceAll('\r\n', '\n'), after = workingFile(cwd, file);
    if (before === after) continue;
    if (before?.includes('\0') || after?.includes('\0')) throw new Error('Unexpected binary source');
    const change = { file, before, after };
    changes.push(change);
    if (after === undefined) {
      if (!removed.has(before)) removed.set(before, []);
      removed.get(before).push(change);
    }
  }
  // Pair exact moves one-to-one, including unstaged mv. Copies and
  // similarity guesses are not pure renames.
  for (const change of changes) {
    if (change.before !== undefined) continue;
    const old = removed.get(change.after)?.pop();
    if (old) {
      old.paired = true;
      change.rename = true;
    }
  }
  const churn = {
    total: empty(), production: empty(), newProduction: empty(), existingProduction: empty(),
    tests: empty(), standaloneTests: empty(), inlineRustTests: empty(), generated: empty(),
    locks: empty(), configuration: empty(), pureRenames: empty(), untracked: empty(), byArea: {},
  };
  for (const { file, before, after, paired, rename } of changes) {
    if (paired) continue;
    const [area, kind] = changeKind(file);
    const group = churn.byArea[area] ??= { total: empty(), production: empty(), tests: empty() };
    const inline = code => !rename && kind === 'production' && file.endsWith('.rs') ? rustTestLines(code ?? '') : new Set();
    const old = inline(before), next = inline(after);
    let added = 0, deleted = 0, testAdded = 0, testDeleted = 0;
    for (const [a, b, c, d] of rename ? [] : ranges(cwd, file, before, after)) {
      deleted += b;
      added += d;
      for (let i = a; i < a + b; i++) if (old.has(i)) testDeleted++;
      for (let i = c; i < c + d; i++) if (next.has(i)) testAdded++;
    }
    add(churn.total, added, deleted);
    add(group.total, added, deleted);
    if (pending.has(file)) add(churn.untracked, added, deleted);
    if (rename) {
      add(churn.pureRenames, 0, 0);
      continue;
    }
    if (kind !== 'production') {
      add(churn[kind], added, deleted);
      if (kind !== 'standaloneTests') continue;
      testAdded = added;
      testDeleted = deleted;
    } else {
      if (added !== testAdded || deleted !== testDeleted || !(added || deleted)) {
        const age = before === undefined ? churn.newProduction : churn.existingProduction;
        for (const entry of [age, churn.production, group.production]) add(entry, added - testAdded, deleted - testDeleted);
      }
      if (!testAdded && !testDeleted) continue;
      add(churn.inlineRustTests, testAdded, testDeleted);
    }
    add(churn.tests, testAdded, testDeleted);
    add(group.tests, testAdded, testDeleted);
  }
  return churn;
}
