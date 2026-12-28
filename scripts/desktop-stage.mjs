// Stage the relocatable Pi/engine/frontend runtime, compiled backend binary,
// and matching pinned Node.js runtime into `src-tauri/resources/` for Tauri v2
// desktop bundling (macOS arm64/x64 and Windows x64).
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { BROWSER_API_MEDIA_TYPE } from '../src/services/apiContract.generated.ts';
import { declarations, privatePackages } from '../engine/extension-manifest.mjs';
import { checkMember, compareInventory, inventory, under, verifyFrontend } from './desktop-payload.mjs';
import { sha256File } from './sha256-file.mjs';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { acpPackages, bundledExtensionNames, verifyBundledExtensions } from './bundled-extensions.mjs';
import { toolchainEnv } from './cargo.mjs';
import { findCargoExecutable, root } from './ensure-deps.mjs';
import {
  buildBundledPiManifest,
  BUNDLED_PI_MANIFEST_FILE,
  lock as piBaselineLock,
  verifyBaseline,
} from './pi-baseline.mjs';
import {
  computeRuntimeDependencyKeys,
  corePackages,
  PI_DEPENDENCIES_MODE_RUNTIME_ONLY,
  verifyDependencyProfile,
  verifyPiDependencies,
} from './pi-dependencies.mjs';

export const PINNED_NODE_VERSION = '22.19.0';

export const DESKTOP_TARGETS = {
  'macos-arm64': {
    id: 'macos-arm64',
    platform: 'darwin',
    arch: 'arm64',
    rustTriple: 'aarch64-apple-darwin',
    backendBinary: 'pi-n',
    nodeRelPath: 'node/bin/node',
    nodeArchive: `node-v${PINNED_NODE_VERSION}-darwin-arm64.tar.gz`,
    nodeArchiveEntry: `node-v${PINNED_NODE_VERSION}-darwin-arm64/bin/node`,
    nodeSha256: 'c59006db713c770d6ec63ae16cb3edc11f49ee093b5c415d667bb4f436c6526d',
    bundleKind: 'dmg',
  },
  'macos-x64': {
    id: 'macos-x64',
    platform: 'darwin',
    arch: 'x64',
    rustTriple: 'x86_64-apple-darwin',
    backendBinary: 'pi-n',
    nodeRelPath: 'node/bin/node',
    nodeArchive: `node-v${PINNED_NODE_VERSION}-darwin-x64.tar.gz`,
    nodeArchiveEntry: `node-v${PINNED_NODE_VERSION}-darwin-x64/bin/node`,
    nodeSha256: '3cfed4795cd97277559763c5f56e711852d2cc2420bda1cea30c8aa9ac77ce0c',
    bundleKind: 'dmg',
  },
  'windows-x64': {
    id: 'windows-x64',
    platform: 'win32',
    arch: 'x64',
    rustTriple: 'x86_64-pc-windows-msvc',
    backendBinary: 'pi-n.exe',
    nodeRelPath: 'node/node.exe',
    nodeArchive: `node-v${PINNED_NODE_VERSION}-win-x64.zip`,
    nodeArchiveEntry: `node-v${PINNED_NODE_VERSION}-win-x64/node.exe`,
    nodeSha256: 'ea3fad0e67a991d8477d8c01344b56e69c676ccb733f065b22436994b1253f86',
    bundleKind: 'nsis',
  },
};

export function resolveDesktopTarget(spec, platform = process.platform, arch = process.arch) {
  if (!spec) {
    for (const target of Object.values(DESKTOP_TARGETS)) {
      if (target.platform === platform && target.arch === arch) return target;
    }
    throw new Error(
      `Unsupported host platform/arch for desktop bundling: ${platform}/${arch}. Supported targets: ${Object.keys(DESKTOP_TARGETS).join(', ')}.`,
    );
  }
  if (Object.hasOwn(DESKTOP_TARGETS, spec)) return DESKTOP_TARGETS[spec];
  const byTriple = Object.values(DESKTOP_TARGETS).find(target => target.rustTriple === spec);
  if (byTriple) return byTriple;
  throw new Error(
    `Unknown desktop target "${spec}". Supported targets: ${Object.keys(DESKTOP_TARGETS).join(', ')}.`,
  );
}

export function hostTargetMatches(target, platform = process.platform, arch = process.arch) {
  return target.platform === platform && target.arch === arch;
}

// Cargo's build target changes its output directory even on a native host.
// Pass the selected desktop triple explicitly when an environment override
// is present so the backend and the Tauri shell always use the same target.
export function usesExplicitTarget(target, env) {
  return !hostTargetMatches(target) || Boolean(env.CARGO_BUILD_TARGET?.trim());
}

export function acpBinary(target) {
  return target.platform === 'win32' ? 'pi-n-acp.exe' : 'pi-n-acp';
}

export function backendMediaType(binary, { env = {}, cwd = dirname(binary), version } = {}) {
  try {
    const api = JSON.parse(execFileSync(binary, ['--api-inventory'], {
      env: { SystemRoot: process.env.SystemRoot, ...env }, cwd,
      encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    }));
    if (!version || api.applicationVersion !== version) throw new Error('Backend release mismatch');
    return api.browserMediaType;
  } catch (cause) {
    throw new Error(`Cannot verify the API contract of ${binary}. Rebuild without --skip-build.`, { cause });
  }
}

// The extracted layout uses the same metadata/pin checks, never a fallback
// to dist/, a staged executable or a dependency outside the package.
export function verifyDesktopLayout(target, version, resourcesDir) {
  const runtimeDir = join(resourcesDir, 'runtime');
  const metadataPath = join(runtimeDir, '.pi-n-desktop-stage.json');
  if (!existsSync(metadataPath)) {
    throw new Error(
      `Desktop runtime is not staged for ${target.id} (missing ${metadataPath}). Run \`npm run desktop:stage -- --target ${target.id}\` before building.`,
    );
  }
  let metadata;
  try {
    metadata = JSON.parse(readFileSync(metadataPath, 'utf8'));
  } catch (error) {
    throw new Error(`Desktop stage metadata is unreadable (${metadataPath}): ${error.message}`);
  }
  if (metadata?.version !== version) {
    throw new Error(
      `Staged desktop runtime version ${metadata?.version ?? 'unknown'} does not match package.json version ${version}. Re-run \`npm run desktop:stage -- --target ${target.id}\`.`,
    );
  }
  if (metadata?.target !== target.id || metadata?.rustTriple !== target.rustTriple) {
    throw new Error(
      `Staged desktop runtime targets ${metadata?.target ?? 'unknown'} (${metadata?.rustTriple ?? 'unknown'}), expected ${target.id} (${target.rustTriple}). Re-run \`npm run desktop:stage -- --target ${target.id}\`.`,
    );
  }
  for (const required of [
    join(runtimeDir, 'engine', 'entrypoint.mjs'),
    join(runtimeDir, target.backendBinary),
    join(runtimeDir, acpBinary(target)),
    ...[...bundledExtensionNames, ...acpPackages].map(name =>
      join(runtimeDir, 'node_modules', name, 'package.json')),
    join(resourcesDir, target.nodeRelPath),
  ]) {
    if (!existsSync(required) || !statSync(required).isFile()) {
      throw new Error(
        `Staged desktop runtime is incomplete (missing ${required}). Re-run \`npm run desktop:stage -- --target ${target.id}\`.`,
      );
    }
  }
  // Reuse requires the same declaration and package pins even for two
  // builds with identical desktop and wire versions. Never run staged code.
  for (const file of ['engine/contracts/bundled-extensions.json', 'engine/extension-manifest.mjs',
    'engine/pi-lock.json', 'package.json', 'package-lock.json']) {
    if (!readFileSync(join(runtimeDir, file)).equals(readFileSync(join(root, file)))) {
      throw new Error(`Stale desktop runtime: ${file}. Re-run desktop:stage.`);
    }
  }
  verifyBundledExtensions(runtimeDir, { publicLauncher: true });
  // A lazy transport may not be touched by --version or --t3-config.
  // Validate the pinned packages' actual ESM exports even on a cross build.
  const nonempty = path => {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile() || !stat.size) throw new Error('Missing desktop implementation: ' + path);
  };
  for (const item of declarations) {
    nonempty(join(runtimeDir, item.npm ? 'node_modules/' + item.name : 'engine', item.entry));
  }
  for (const name of [...privatePackages, ...acpPackages]) {
    const dir = join(runtimeDir, 'node_modules', name);
    const { exports } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    if (!exports?.['.']) throw new Error('Missing desktop package exports: ' + name);
    for (const value of Object.values(exports)) {
      const entry = typeof value === 'string' ? value : value.import ?? value.default;
      if (typeof entry !== 'string' || entry.includes('*')) continue;
      const file = entry.replace(/^\.\//, '');
      checkMember(file);
      nonempty(join(dir, file));
    }
  }
  return metadata;
}

export function verifyStagedDesktopResources(
  target,
  version,
  { resourcesDir = join(root, 'src-tauri', 'resources'), frontendDir = join(root, 'dist'), probe = backendMediaType } = {},
) {
  const files = inventory(resourcesDir);
  const metadata = verifyDesktopLayout(target, version, resourcesDir);
  const frontend = inventory(frontendDir);
  verifyFrontend(frontendDir, frontend);
  const staged = under(files, 'runtime/dist/');
  verifyFrontend(join(resourcesDir, 'runtime/dist'), staged);
  compareInventory(frontend, staged, 'Staged frontend');
  if (hostTargetMatches(target) && probe(join(resourcesDir, 'runtime', target.backendBinary), { version }) !== BROWSER_API_MEDIA_TYPE) {
    throw new Error('Incompatible desktop backend API contract. Rebuild without --skip-build.');
  }
  return metadata;
}

export { sha256File };

export function assertMinimumNodeVersion(versionText, minMajor = 22, minMinor = 19) {
  const cleaned = versionText.trim().replace(/^v/i, '');
  const parts = cleaned.split('.').map(Number);
  const [major, minor] = parts;
  if (
    !Number.isInteger(major) ||
    !Number.isInteger(minor) ||
    major < minMajor ||
    (major === minMajor && minor < minMinor)
  ) {
    throw new Error(
      `Bundled Node.js must be >= ${minMajor}.${minMinor}.0 (found ${versionText.trim()}).`,
    );
  }
  return cleaned;
}

/**
 * Replace any symbolic links inside `directory` with concrete copies of their
 * targets so Tauri v2's `WalkDir`-based resource bundler preserves workspace
 * bindings (`pi/node_modules/@earendil-works/*`) instead of skipping directory
 * symlinks.
 */
export function dereferenceSymlinksInPlace(directory) {
  const visitedAncestors = new Set();
  const walk = current => {
    const physical = realpathSync.native(current);
    if (visitedAncestors.has(physical)) {
      throw new Error(`Cyclic directory detected while staging desktop resources: ${current}`);
    }
    visitedAncestors.add(physical);
    try {
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const fullPath = join(current, entry.name);
        if (entry.isSymbolicLink()) {
          let targetStat;
          try {
            targetStat = statSync(fullPath);
          } catch {
            // Remove dangling `.bin` symlinks that cannot be bundled.
            rmSync(fullPath, { force: true });
            continue;
          }
          const resolvedTarget = realpathSync.native(fullPath);
          if (targetStat.isDirectory()) {
            const tempCopy = `${fullPath}.pi-n-deref-${process.pid}`;
            rmSync(tempCopy, { recursive: true, force: true });
            cpSync(resolvedTarget, tempCopy, {
              recursive: true,
              dereference: true,
              // Node 22's native recursive cp mis-decodes Unicode Windows paths (EIO).
              filter: process.platform === 'win32' ? () => true : undefined,
            });
            rmSync(fullPath, { force: true });
            renameSync(tempCopy, fullPath);
            walk(fullPath);
          } else if (targetStat.isFile()) {
            const tempCopy = `${fullPath}.pi-n-deref-${process.pid}`;
            rmSync(tempCopy, { force: true });
            cpSync(resolvedTarget, tempCopy, { dereference: true });
            rmSync(fullPath, { force: true });
            renameSync(tempCopy, fullPath);
          } else {
            rmSync(fullPath, { force: true });
          }
        } else if (entry.isDirectory()) {
          walk(fullPath);
        }
      }
    } finally {
      visitedAncestors.delete(physical);
    }
  };
  walk(directory);
}

export function findRemainingSymlinks(directory) {
  const symlinks = [];
  const walk = current => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name);
      if (entry.isSymbolicLink()) {
        symlinks.push(fullPath);
      } else if (entry.isDirectory()) {
        walk(fullPath);
      }
    }
  };
  walk(directory);
  return symlinks;
}

/**
 * Tauri's resource bundler only emits files and skips empty directories.
 * Standalone cloned `.git/` metadata stores refs in `packed-refs`, leaving
 * `.git/refs/` empty, which causes Git to reject the directory as a repository
 * after bundling. Materializing a valid ref under `.git/refs/heads/` keeps
 * `.git/refs/` non-empty across macOS `.app` and Windows NSIS bundles while
 * leaving `HEAD` and `git status` untouched.
 */
export function ensureBundleableGitMetadata(piDir) {
  const gitDir = join(piDir, '.git');
  const headPath = join(gitDir, 'HEAD');
  if (!existsSync(headPath)) {
    throw new Error(`Staged Pi runtime is missing standalone .git/HEAD: ${headPath}`);
  }
  const head = readFileSync(headPath, 'utf8').trim();
  if (!/^[a-f0-9]{40}$/.test(head)) {
    throw new Error(`Expected detached commit SHA in ${headPath}, found: ${head}`);
  }
  const headsDir = join(gitDir, 'refs', 'heads');
  mkdirSync(headsDir, { recursive: true });
  writeFileSync(join(headsDir, 'pi-n-baseline'), `${head}\n`);
}

const NODE_MODULES_BLOAT_FILE = /(?:\.d\.[cm]?ts|\.map|\.(?:md|markdown))$/i;
const PRESERVED_LEGAL_FILE = /^(?:license|notice|copying)/i;

function isNonRuntimeFile(name) {
  return NODE_MODULES_BLOAT_FILE.test(name) && !PRESERVED_LEGAL_FILE.test(name);
}

// The pinned OpenAI and Anthropic SDKs ship both JS formats plus the TypeScript
// used to build them. Never apply this to Pi or extensions: they execute TS.
function runtimeDependencyFilter(srcPkg, pkgKey) {
  const nestedModules = resolve(srcPkg, 'node_modules');
  const sdkSource = pkgKey === 'node_modules/openai' || pkgKey === 'node_modules/@anthropic-ai/sdk'
    ? resolve(srcPkg, 'src') + sep
    : null;
  return candidate => {
    const path = resolve(candidate);
    if (path === nestedModules) return false; // copied separately from the lock
    const name = basename(path);
    if (isNonRuntimeFile(name)) return statSync(path).isDirectory();
    if (sdkSource && path.startsWith(sdkSource) && /\.[cm]?ts$/.test(name) && !PRESERVED_LEGAL_FILE.test(name)) {
      const compiled = join(srcPkg, path.slice(sdkSource.length).replace(/\.[cm]?ts$/, ''));
      if (existsSync(`${compiled}.js`) && existsSync(`${compiled}.mjs`)) return false;
    }
    return true;
  };
}

/**
 * Remove non-runtime type declarations, source maps, and Markdown docs from
 * staged `node_modules` directories while keeping runtime code, `package.json`,
 * and license/notice files intact.
 */
export function pruneNodeModulesBloat(directory) {
  let removedFiles = 0;
  let removedBytes = 0;
  const walk = current => {
    if (!existsSync(current)) return;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name);
      const meta = lstatSync(fullPath);
      if (meta.isSymbolicLink()) continue;
      if (meta.isDirectory()) {
        walk(fullPath);
        if (readdirSync(fullPath).length === 0) {
          rmSync(fullPath, { recursive: true, force: true });
        }
      } else if (meta.isFile() && isNonRuntimeFile(entry.name)) {
        removedFiles += 1;
        removedBytes += meta.size;
        rmSync(fullPath, { force: true });
      }
    }
  };
  walk(directory);
  return { removedFiles, removedBytes };
}

export function measureDirectory(directory) {
  let bytes = 0;
  let files = 0;
  const walk = current => {
    if (!existsSync(current)) return;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name);
      const meta = lstatSync(fullPath);
      if (meta.isDirectory()) {
        walk(fullPath);
      } else if (meta.isFile()) {
        bytes += meta.size;
        files += 1;
      }
    }
  };
  walk(directory);
  return { bytes, files };
}

const RUNTIME_SCRIPTS = [
  'pi-baseline.mjs',
  'pi-dependencies.mjs',
  'bundled-extensions.mjs',
  'cargo.mjs',
  'model-data-manifest.mjs',
  'prepare-native-runtime.mjs',
];

// Preserve each public TypeBox URL and share a single module graph across
// Pi, its virtual modules and plugins. Only the staged dependency is built;
// the Pi checkout, package manifest, license and user packages are untouched.
function stageTypeBox(source, destination) {
  // The release verifier imports this module on a clean checkout without
  // build dependencies. Only the packaging host needs esbuild.
  const { buildSync } = createRequire(import.meta.url)('esbuild');
  const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
  const entries = Object.values(manifest.exports).map(entry => {
    if (entry.import !== entry.default || !/^\.\/build\/(?:[a-z]+\/)?index\.mjs$/.test(entry.import)) {
      throw new Error('Review the TypeBox desktop entry points before staging this dependency');
    }
    return entry.import;
  });
  buildSync({
    absWorkingDir: resolve(source), entryPoints: entries, outbase: 'build', outdir: resolve(destination, 'build'),
    outExtension: { '.js': '.mjs' }, chunkNames: 'shared/[hash]', platform: 'node', target: 'node22',
    bundle: true, splitting: true, format: 'esm', keepNames: true, treeShaking: false, tsconfigRaw: {},
  });
}

// Use Node's portable walker for Unicode paths on Windows.
const portableCopyOptions = { recursive: true, dereference: true, filter: () => true };

// Stage the engine with everything it needs to prepare a private Graph runtime.
export function stageDesktopEngine(sourceRoot, stagedRuntime) {
  const excludedEngineDirs = new Set([
    resolve(sourceRoot, 'engine', 'pi-dependencies', 'node_modules'),
    resolve(sourceRoot, 'engine', 'model-data-local'),
  ]);
  cpSync(join(sourceRoot, 'engine'), join(stagedRuntime, 'engine'), {
    recursive: true,
    dereference: true,
    filter: candidate => !excludedEngineDirs.has(resolve(candidate)),
  });

  for (const name of [...bundledExtensionNames, ...acpPackages]) {
    const destPackage = join(stagedRuntime, 'node_modules', name);
    mkdirSync(dirname(destPackage), { recursive: true });
    cpSync(join(sourceRoot, 'node_modules', name), destPackage, portableCopyOptions);
  }
  pruneNodeModulesBloat(join(stagedRuntime, 'node_modules'));

  for (const name of ['package.json', 'package-lock.json']) {
    cpSync(join(sourceRoot, name), join(stagedRuntime, name));
  }
  mkdirSync(join(stagedRuntime, 'scripts'), { recursive: true });
  for (const script of RUNTIME_SCRIPTS) {
    cpSync(join(sourceRoot, 'scripts', script), join(stagedRuntime, 'scripts', script));
  }
}

/**
 * Stage a lean, production-only Pi runtime for desktop bundles:
 * - Omits `.git/`, `apps/`, non-core packages, `dist/`, `test/`, `examples/` and non-runtime docs
 * - Copies only runtime-reachable `pi/node_modules` dependencies (no devDependencies)
 * - Skips docs, declarations, maps and duplicate SDK sources before copying dependencies
 * - Materializes lightweight workspace binding stubs (`package.json` only) instead of
 *   duplicating `pi/packages/*` into `pi/node_modules/@earendil-works/*`
 * - Seals the resulting `pi/` tree with `.pi-n-bundled-manifest.json`
 */
export function stageLeanPiRuntime({
  sourceRoot = root,
  destinationPiDir,
  target,
  baseline = piBaselineLock,
} = {}) {
  const sourcePi = join(sourceRoot, 'pi');
  mkdirSync(destinationPiDir, { recursive: true });

  for (const requiredFile of ['package.json', 'package-lock.json', 'tsconfig.json', 'tsconfig.base.json']) {
    cpSync(join(sourcePi, requiredFile), join(destinationPiDir, requiredFile));
  }
  if (existsSync(join(sourcePi, 'LICENSE'))) {
    cpSync(join(sourcePi, 'LICENSE'), join(destinationPiDir, 'LICENSE'));
  }

  for (const pkgDir of corePackages) {
    const srcPkgRoot = join(sourcePi, 'packages', pkgDir);
    const destPkgRoot = join(destinationPiDir, 'packages', pkgDir);
    mkdirSync(destPkgRoot, { recursive: true });
    cpSync(join(srcPkgRoot, 'package.json'), join(destPkgRoot, 'package.json'));
    if (existsSync(join(srcPkgRoot, 'src'))) {
      cpSync(join(srcPkgRoot, 'src'), join(destPkgRoot, 'src'), portableCopyOptions);
    }
    if (existsSync(join(srcPkgRoot, 'THIRD_PARTY_NOTICES'))) {
      cpSync(
        join(srcPkgRoot, 'THIRD_PARTY_NOTICES'),
        join(destPkgRoot, 'THIRD_PARTY_NOTICES'),
        portableCopyOptions,
      );
    }
    // The native tool description and validation errors link to this local reference.
    if (pkgDir === 'coding-agent') {
      mkdirSync(join(destPkgRoot, 'docs'), { recursive: true });
      cpSync(join(srcPkgRoot, 'docs', 'codemode.md'), join(destPkgRoot, 'docs', 'codemode.md'));
    }
    if (pkgDir === 'ai') {
      const modelDataScript = join(srcPkgRoot, 'scripts', 'model-data.ts');
      if (existsSync(modelDataScript)) {
        const destScript = join(destPkgRoot, 'scripts', 'model-data.ts');
        mkdirSync(dirname(destScript), { recursive: true });
        cpSync(modelDataScript, destScript);
      }
    }
    if (pkgDir === 'tui' && target) {
      const targetPrebuild = join(
        srcPkgRoot,
        'native',
        target.platform,
        'prebuilds',
        `${target.platform}-${target.arch}`,
      );
      if (existsSync(targetPrebuild)) {
        const destPrebuild = join(
          destPkgRoot,
          'native',
          target.platform,
          'prebuilds',
          `${target.platform}-${target.arch}`,
        );
        mkdirSync(dirname(destPrebuild), { recursive: true });
        cpSync(targetPrebuild, destPrebuild, portableCopyOptions);
      }
    }
  }

  // Always hydrate reviewed model-data cleanly into packages/ai/src/providers/data
  // so personal git-ignored engine/model-data-local overlays never leak into bundles.
  const modelDataSource = join(sourceRoot, 'engine', 'model-data');
  const modelDataDest = join(destinationPiDir, 'packages', 'ai', 'src', 'providers', 'data');
  rmSync(modelDataDest, { recursive: true, force: true });
  mkdirSync(modelDataDest, { recursive: true });
  for (const name of Object.keys(baseline.modelData ?? {})) {
    cpSync(join(modelDataSource, name), join(modelDataDest, name));
  }

  // Copy only runtime-reachable dependencies from pi/node_modules (omitting devDependencies).
  const { lock: depLock, hashes: depHashes } = verifyDependencyProfile(sourceRoot);
  const runtimeKeys = computeRuntimeDependencyKeys(sourceRoot, depLock);
  const sortedRuntimeKeys = [...runtimeKeys].sort((a, b) => {
    const depthDiff = a.split('node_modules/').length - b.split('node_modules/').length;
    return depthDiff !== 0 ? depthDiff : a.localeCompare(b);
  });
  const destNodeModules = join(destinationPiDir, 'node_modules');
  mkdirSync(destNodeModules, { recursive: true });
  for (const pkgKey of sortedRuntimeKeys) {
    const srcPkg = join(sourcePi, pkgKey);
    const entry = depLock.packages[pkgKey];
    if (!existsSync(srcPkg)) {
      if (entry?.optional) continue;
      throw new Error(`Missing runtime Pi dependency while staging desktop bundle: ${pkgKey}`);
    }
    const destPkg = join(destinationPiDir, pkgKey);
    mkdirSync(dirname(destPkg), { recursive: true });
    if (pkgKey === 'node_modules/typebox') {
      // Hundreds of tiny ESM files on the critical path of every SDK
      // import, including the offline credential host.
      const include = runtimeDependencyFilter(srcPkg, pkgKey);
      const buildDir = resolve(srcPkg, 'build');
      cpSync(srcPkg, destPkg, { recursive: true, dereference: true,
        filter: path => resolve(path) !== buildDir && include(path) });
      stageTypeBox(srcPkg, destPkg);
      continue;
    }
    cpSync(srcPkg, destPkg, {
      recursive: true,
      dereference: true,
      filter: runtimeDependencyFilter(srcPkg, pkgKey),
    });
  }

  // Materialize lightweight workspace binding stubs (package.json only) so
  // pi/packages/* is never duplicated into pi/node_modules/@earendil-works/*.
  for (const pkgDir of corePackages) {
    const pkgJsonPath = join(destinationPiDir, 'packages', pkgDir, 'package.json');
    const pkgMeta = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
    const stubDir = join(destNodeModules, pkgMeta.name);
    mkdirSync(stubDir, { recursive: true });
    cpSync(pkgJsonPath, join(stubDir, 'package.json'));
  }

  writeFileSync(
    join(destNodeModules, '.pi-n-pi-dependencies.json'),
    `${JSON.stringify({ ...depHashes, mode: PI_DEPENDENCIES_MODE_RUNTIME_ONLY })}\n`,
  );

  dereferenceSymlinksInPlace(destinationPiDir);
  const remaining = findRemainingSymlinks(destinationPiDir);
  if (remaining.length > 0) {
    throw new Error(`Unexpected symlinks remain in staged Pi runtime: ${remaining.slice(0, 5).join(', ')}`);
  }

  const manifest = buildBundledPiManifest(destinationPiDir, baseline);
  writeFileSync(join(destinationPiDir, BUNDLED_PI_MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
  return {
    manifestFileCount: Object.keys(manifest.files).length,
    runtimeDependencyCount: runtimeKeys.size,
  };
}

export function probeEnvironment(base) {
  const home = join(base, 'home');
  const tmp = join(base, 'tmp');
  const cwd = join(base, 'project');
  for (const dir of [home, tmp, cwd]) mkdirSync(dir);
  const env = {
    SystemRoot: process.env.SystemRoot, PATH: '', HOME: home, USERPROFILE: home,
    APPDATA: home, LOCALAPPDATA: home, TEMP: tmp, TMP: tmp, TMPDIR: tmp,
    NODE_OPTIONS: '--no-global-search-paths', NODE_PATH: '',
    PI_N_DATA_DIR: join(base, 'data'), PI_N_NATIVE_RUNTIME_PARENT: join(base, 'private'),
    PI_N_RUNTIME_CACHE_DIR: join(base, 'cache'), PI_N_BASELINE_CONTEXT: 'desktop-smoke',
    PI_CODING_AGENT_DIR: join(home, 'agent'), PI_N_GLOBAL_PI_AGENT_DIR: join(home, 'global'),
    PI_N_ISOLATED_PI_MODELS: '1', PI_N_ISOLATED_PI_SEARCH: '1', PI_OFFLINE: '1',
  };
  return { env, cwd, encoding: 'utf8', timeout: 120000, windowsHide: true };
}

export function verifyStagedRuntimeWithNode(nodePath, stagedRuntime) {
  const probeDir = mkdtempSync(join(tmpdir(), 'pi-n-stage-probe-'));
  try {
    const options = probeEnvironment(probeDir);
    const run = (script, arg) => execFileSync(nodePath, [join(stagedRuntime, script), arg], options).trim();
    run('scripts/pi-baseline.mjs', 'verify');
    const cacheKey = run('scripts/prepare-native-runtime.mjs', '--cache-key');
    if (!/^[a-f0-9]{64}$/.test(cacheKey)) throw new Error('Unexpected staged runtime cache key: ' + cacheKey);
    const version = run('engine/entrypoint.mjs', '--version');
    if (version !== piBaselineLock.packageVersion) {
      throw new Error(`Staged engine reported version "${version}", expected "${piBaselineLock.packageVersion}"`);
    }
    return { cacheKey, version };
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
}

export function backendReleaseBinary(target, env = process.env, installationRoot = root) {
  const targetBase = env.CARGO_TARGET_DIR
    ? resolve(installationRoot, env.CARGO_TARGET_DIR)
    : join(installationRoot, 'backend', 'target');
  const triplePath = join(targetBase, target.rustTriple, 'release', target.backendBinary);
  const hostPath = join(targetBase, 'release', target.backendBinary);
  // Match buildBackendRelease. A previous explicit-target build may have
  // left a backend with an incompatible wire protocol in the other directory.
  return usesExplicitTarget(target, env) ? triplePath : hostPath;
}

function verifyDesktopSources() {
  verifyBundledExtensions(root, { publicLauncher: true });
  verifyBaseline({ installationRoot: root });
  verifyPiDependencies(root);
}

// Capture before invoking Tauri. A reused stage has no authority to vouch
// for itself: rebuild the expected data trees offline and compare every file
// before probing a binary. Cargo target selection is shared with the builder.
export function desktopBuildInputs(target, version, { env = process.env, fresh, explicitNodeBinary } = {}) {
  const resourcesDir = join(root, 'src-tauri/resources');
  const files = inventory(resourcesDir);
  const cargoDir = dirname(backendReleaseBinary(target, env));
  for (const name of [target.backendBinary, acpBinary(target)]) {
    if (sha256File(join(cargoDir, name)) !== files.get('runtime/' + name)) {
      throw new Error('Desktop resource differs from selected Cargo output: ' + name);
    }
  }
  if (fresh) {
    compareInventory(fresh, files, 'Desktop stage changed before packaging');
  } else {
    verifyDesktopSources();
    const temp = mkdtempSync(join(tmpdir(), 'pin-reuse-'));
    try {
      const runtime = join(temp, 'runtime');
      stageDesktopEngine(root, runtime);
      stageLeanPiRuntime({ destinationPiDir: join(runtime, 'pi'), target });
      const expected = inventory(temp);
      for (const [name, hash] of inventory(join(root, 'dist'))) expected.set('runtime/dist/' + name, hash);
      for (const name of [target.backendBinary, acpBinary(target), '.pi-n-desktop-stage.json']) {
        expected.set('runtime/' + name, files.get('runtime/' + name));
      }
      let node = explicitNodeBinary;
      if (!node) {
        const archive = join(root, '.tmp/desktop-node-cache', target.nodeArchive);
        if (sha256File(archive) !== target.nodeSha256) throw new Error('Unverified Node archive; restage before building');
        node = join(temp, target.nodeRelPath);
        extractNodeBinary(archive, target, node);
      }
      expected.set(target.nodeRelPath, sha256File(node));
      compareInventory(expected, files, 'Reused desktop stage');
      verifyStagedDesktopResources(target, version);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
  compareInventory(inventory(join(root, 'dist')), under(files, 'runtime/dist/'), 'Desktop build frontend');
  return files;
}

async function downloadFile(url, destination) {
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) {
    throw new Error(`Failed downloading ${url} (HTTP ${response.status} ${response.statusText})`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  mkdirSync(dirname(destination), { recursive: true });
  const temp = `${destination}.tmp-${process.pid}`;
  writeFileSync(temp, bytes);
  renameSync(temp, destination);
}

async function acquirePinnedNodeArchive(target, cacheDir) {
  const archivePath = join(cacheDir, target.nodeArchive);
  if (existsSync(archivePath) && sha256File(archivePath) === target.nodeSha256) {
    return archivePath;
  }
  const url = `https://nodejs.org/dist/v${PINNED_NODE_VERSION}/${target.nodeArchive}`;
  console.log(`[desktop:stage] Downloading Node.js v${PINNED_NODE_VERSION} (${target.id})...`);
  await downloadFile(url, archivePath);
  const actual = sha256File(archivePath);
  if (actual !== target.nodeSha256) {
    rmSync(archivePath, { force: true });
    throw new Error(
      `SHA-256 mismatch for ${target.nodeArchive}: expected ${target.nodeSha256}, got ${actual}`,
    );
  }
  return archivePath;
}

function extractNodeBinary(archivePath, target, destinationFile) {
  const extractDir = mkdtempSync(join(tmpdir(), 'pi-n-node-extract-'));
  const extracted = join(extractDir, target.nodeArchiveEntry);
  try {
    mkdirSync(dirname(destinationFile), { recursive: true });
    if (target.nodeArchive.endsWith('.tar.gz')) {
      execFileSync('tar', ['xzf', archivePath, '-C', extractDir, target.nodeArchiveEntry], {
        stdio: 'inherit',
      });
    } else if (target.nodeArchive.endsWith('.zip')) {
      if (process.platform === 'win32') {
        // Only node.exe is bundled. Don't extract thousands of npm files.
        mkdirSync(dirname(extracted), { recursive: true });
        execFileSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-Command',
            `$ErrorActionPreference = 'Stop'
             Add-Type -AssemblyName System.IO.Compression.FileSystem
             $zip = [IO.Compression.ZipFile]::OpenRead($env:PI_N_NODE_ZIP)
             try {
               $entry = $zip.GetEntry($env:PI_N_NODE_ENTRY)
               [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $env:PI_N_NODE_EXTRACT)
             } finally { $zip.Dispose() }`,
          ],
          {
            env: {
              ...process.env,
              PI_N_NODE_ZIP: archivePath,
              PI_N_NODE_ENTRY: target.nodeArchiveEntry,
              PI_N_NODE_EXTRACT: extracted,
            },
            stdio: 'inherit',
          },
        );
      } else {
        execFileSync('unzip', ['-q', archivePath, target.nodeArchiveEntry, '-d', extractDir], {
          stdio: 'inherit',
        });
      }
    } else {
      throw new Error(`Unsupported Node archive format: ${target.nodeArchive}`);
    }
    if (!existsSync(extracted)) {
      throw new Error(`Expected Node binary not found in archive: ${target.nodeArchiveEntry}`);
    }
    // Both directories are on the build host's temporary volume.
    renameSync(extracted, destinationFile);
    if (target.platform !== 'win32') {
      chmodSync(destinationFile, 0o755);
    }
  } finally {
    rmSync(extractDir, { recursive: true, force: true });
  }
}

async function stageBundledNode(target, resourcesDir, { explicitNodeBinary, cacheDir }) {
  const destinationFile = join(resourcesDir, target.nodeRelPath);
  mkdirSync(dirname(destinationFile), { recursive: true });

  if (explicitNodeBinary) {
    const resolved = resolve(explicitNodeBinary);
    if (!existsSync(resolved) || !statSync(resolved).isFile()) {
      throw new Error(`Configured Node binary does not exist: ${resolved}`);
    }
    cpSync(resolved, destinationFile);
    if (target.platform !== 'win32') chmodSync(destinationFile, 0o755);
  } else {
    const archivePath = await acquirePinnedNodeArchive(target, cacheDir);
    extractNodeBinary(archivePath, target, destinationFile);
  }

  let stagedNodeVersion = PINNED_NODE_VERSION;
  if (hostTargetMatches(target)) {
    const probe = execFileSync(
      destinationFile,
      ['-p', 'JSON.stringify({version: process.versions.node, platform: process.platform, arch: process.arch})'],
      { encoding: 'utf8', timeout: 15000, env: { SystemRoot: process.env.SystemRoot, PATH: '' } },
    ).trim();
    const parsed = JSON.parse(probe);
    stagedNodeVersion = assertMinimumNodeVersion(parsed.version);
    if (parsed.platform !== target.platform || parsed.arch !== target.arch) {
      throw new Error(
        `Staged Node binary platform/arch mismatch: expected ${target.platform}/${target.arch}, got ${parsed.platform}/${parsed.arch}`,
      );
    }
  } else if (process.platform === 'darwin' && target.platform === 'darwin') {
    const lipo = execFileSync('lipo', ['-info', destinationFile], { encoding: 'utf8' }).trim();
    const expectedArch = target.arch === 'arm64' ? 'arm64' : 'x86_64';
    if (!lipo.includes(expectedArch)) {
      throw new Error(`Staged macOS Node binary does not match ${expectedArch}: ${lipo}`);
    }
  }
  return { nodePath: destinationFile, nodeVersion: stagedNodeVersion };
}

const SENSITIVE_RELEASE_ENV_VARS = [
  'TAURI_SIGNING_PRIVATE_KEY',
  'TAURI_SIGNING_PRIVATE_KEY_PATH',
  'TAURI_SIGNING_PRIVATE_KEY_PASSWORD',
  'APPLE_CERTIFICATE',
  'APPLE_CERTIFICATE_PASSWORD',
  'APPLE_API_KEY_P8',
  'APPLE_PASSWORD',
  'WINDOWS_CERTIFICATE',
  'WINDOWS_CERTIFICATE_PASSWORD',
  'WINDOWS_SIGN_COMMAND',
];

function stripReleaseSecrets(env) {
  const sanitized = { ...env };
  for (const key of SENSITIVE_RELEASE_ENV_VARS) {
    delete sanitized[key];
  }
  return sanitized;
}

function buildFrontend(env) {
  console.log('[desktop:stage] Building frontend production bundle...');
  // Invoke via Node directly instead of npm.cmd so Windows Node 22+ never fails with EINVAL.
  if (env.npm_execpath && existsSync(env.npm_execpath)) {
    execFileSync(process.execPath, [env.npm_execpath, 'run', 'build'], {
      cwd: root,
      env,
      stdio: 'inherit',
    });
    return;
  }
  const tscBin = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
  const viteBin = join(root, 'node_modules', 'vite', 'bin', 'vite.js');
  execFileSync(process.execPath, [tscBin, '--noEmit'], { cwd: root, env, stdio: 'inherit' });
  execFileSync(process.execPath, [viteBin, 'build'], { cwd: root, env, stdio: 'inherit' });
}

function buildBackendRelease(target, env) {
  const cargo = findCargoExecutable(env) ?? 'cargo';
  const args = [
    'build',
    '--release',
    '--locked',
    '--manifest-path',
    'backend/Cargo.toml',
    '--bin',
    'pi-n',
    '--bin',
    'pi-n-acp',
  ];
  if (usesExplicitTarget(target, env)) {
    args.push('--target', target.rustTriple);
  }
  console.log(`[desktop:stage] Building release backend for ${target.rustTriple}...`);
  execFileSync(cargo, args, { cwd: root, env, stdio: 'inherit' });
}

export async function stageDesktopResources({
  targetSpec,
  skipBuild = false,
  explicitNodeBinary = process.env.PI_N_DESKTOP_NODE_BINARY || null,
  resourcesDir = join(root, 'src-tauri', 'resources'),
  cacheDir = join(root, '.tmp', 'desktop-node-cache'),
  env: baseEnv = process.env,
} = {}) {
  const target = resolveDesktopTarget(targetSpec);
  const env = toolchainEnv(stripReleaseSecrets(baseEnv));
  const appVersion = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;

  if (!skipBuild || !existsSync(join(root, 'dist', 'index.html'))) {
    buildFrontend(env);
  }
  if (!existsSync(join(root, 'dist', 'index.html'))) {
    throw new Error('Frontend build output dist/index.html is missing.');
  }

  const acpName = acpBinary(target);
  const backendBin = backendReleaseBinary(target, env, root);
  if (!skipBuild || !existsSync(backendBin) || !existsSync(join(dirname(backendBin), acpName))) {
    buildBackendRelease(target, env);
  }
  if (!existsSync(backendBin)) {
    throw new Error(`Compiled backend binary not found at ${backendBin}`);
  }

  verifyDesktopSources();

  const stagingTemp = mkdtempSync(join(tmpdir(), 'pi-n-desktop-stage-'));
  try {
    console.log('[desktop:stage] Staging lean production Pi/engine runtime...');
    const stagedRoot = join(stagingTemp, 'resources');
    const stagedRuntime = join(stagedRoot, 'runtime');
    mkdirSync(stagedRuntime, { recursive: true });

    stageDesktopEngine(root, stagedRuntime);

    stageLeanPiRuntime({
      sourceRoot: root,
      destinationPiDir: join(stagedRuntime, 'pi'),
      target,
      baseline: piBaselineLock,
    });

    // Stage frontend dist/ and backend executable inside the relocatable runtime root.
    cpSync(join(root, 'dist'), join(stagedRuntime, 'dist'), portableCopyOptions);
    for (const name of [target.backendBinary, acpName]) {
      const binary = join(stagedRuntime, name);
      cpSync(join(dirname(backendBin), name), binary);
      if (target.platform !== 'win32') chmodSync(binary, 0o755);
    }

    // Dereference any remaining symlinks so Tauri's WalkDir resource bundler
    // copies every file intact on macOS and Windows.
    dereferenceSymlinksInPlace(stagedRuntime);
    const remaining = findRemainingSymlinks(stagedRuntime);
    if (remaining.length > 0) {
      throw new Error(`Unexpected symlinks remain in staged runtime: ${remaining.slice(0, 5).join(', ')}`);
    }

    const { nodePath, nodeVersion } = await stageBundledNode(target, stagedRoot, {
      explicitNodeBinary,
      cacheDir,
    });

    writeFileSync(
      join(stagedRuntime, '.pi-n-desktop-stage.json'),
      `${JSON.stringify(
        {
          version: appVersion,
          target: target.id,
          rustTriple: target.rustTriple,
          nodeVersion,
          runtimeMode: 'bundled-desktop',
          dependencyMode: PI_DEPENDENCIES_MODE_RUNTIME_ONLY,
          stagedAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
    );

    verifyStagedDesktopResources(target, appVersion, { resourcesDir: stagedRoot });
    // Verify the relocated staged runtime using the bundled Node executable on host builds.
    if (hostTargetMatches(target)) {
      console.log('[desktop:stage] Verifying staged runtime with bundled Node...');
      verifyStagedRuntimeWithNode(nodePath, stagedRuntime);
      const launcher = join(stagedRuntime, acpName);
      const probe = JSON.parse(execFileSync(launcher, ['--t3-config'], {
        ...probeEnvironment(stagingTemp), timeout: 15000,
      })).providerInstances['pi-n'].config;
      if (resolve(probe.commandPath) !== realpathSync(launcher) || probe.commandArgs.length !== 0) {
        throw new Error('Staged ACP launcher did not resolve its own installation');
      }
    }

    const files = inventory(stagedRoot);
    const runtimeStats = measureDirectory(stagedRuntime);
    const nodeStats = measureDirectory(join(stagedRoot, 'node'));
    const formatMb = bytes => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

    // Replace src-tauri/resources cleanly.
    rmSync(resourcesDir, { recursive: true, force: true });
    mkdirSync(dirname(resourcesDir), { recursive: true });
    // A same-volume rename avoids copying and then deleting thousands of files.
    try {
      renameSync(stagedRoot, resourcesDir);
    } catch (error) {
      if (error.code !== 'EXDEV') throw error;
      cpSync(stagedRoot, resourcesDir, portableCopyOptions);
    }
    console.log(
      `[desktop:stage] Staged desktop resources for ${target.id} into ${resourcesDir} (runtime: ${formatMb(runtimeStats.bytes)} across ${runtimeStats.files} files, node: ${formatMb(nodeStats.bytes)})`,
    );
    return {
      target,
      files,
      resourcesDir,
      runtimeDir: join(resourcesDir, 'runtime'),
      nodePath: join(resourcesDir, target.nodeRelPath),
      backendPath: join(resourcesDir, 'runtime', target.backendBinary),
      nodeVersion,
    };
  } finally {
    rmSync(stagingTemp, { recursive: true, force: true });
  }
}

function parseCliArgs(argv) {
  const options = { targetSpec: null, skipBuild: false, explicitNodeBinary: process.env.PI_N_DESKTOP_NODE_BINARY || null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--target' && argv[i + 1]) {
      options.targetSpec = argv[++i];
    } else if (arg === '--skip-build') {
      options.skipBuild = true;
    } else if (arg === '--node-binary' && argv[i + 1]) {
      options.explicitNodeBinary = argv[++i];
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/desktop-stage.mjs [--target macos-arm64|macos-x64|windows-x64] [--skip-build] [--node-binary <path>]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  try {
    const options = parseCliArgs(process.argv.slice(2));
    await stageDesktopResources(options);
  } catch (error) {
    console.error(`[desktop:stage] ${error.message}`);
    process.exitCode = 1;
  }
}
