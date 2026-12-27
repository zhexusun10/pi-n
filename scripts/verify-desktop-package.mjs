#!/usr/bin/env node
// Verify the final installer and (on macOS) the actual updater archive. A
// receipt is trusted build evidence, NOT a signature: transfer it via CI,
// never accept one supplied by an untrusted package or publish it as a key.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BROWSER_API_MEDIA_TYPE } from '../src/services/apiContract.generated.ts';
import { checkExecutable, compareInventory, inventory, under, verifyEmbeddedFrontend, verifyFrontend } from './desktop-payload.mjs';
import { smokeDesktopRuntime } from './desktop-runtime-smoke.mjs';
import { acpBinary, assertMinimumNodeVersion, hostTargetMatches, resolveDesktopTarget, verifyDesktopLayout } from './desktop-stage.mjs';
import { unpackDesktopArtifact } from './desktop-unpack.mjs';
import { root } from './ensure-deps.mjs';
import { BUNDLED_PI_MANIFEST_FILE, verifyBaseline, verifyRootPiPins } from './pi-baseline.mjs';
import { PI_DEPENDENCIES_MODE_RUNTIME_ONLY, verifyPiDependencies } from './pi-dependencies.mjs';
import { assertVersionsSynced } from './release-version.mjs';
import { sha256File } from './sha256-file.mjs';

const product = JSON.parse(readFileSync(join(root, 'src-tauri/tauri.conf.json'))).productName;
const macResources = 'Contents/Resources/';

export function compareResourceTrees(expected, actual) {
  const resources = files => new Map([...files].filter(([name]) => /^(runtime|node)\//.test(name)));
  compareInventory(resources(expected), resources(actual), 'Desktop package');
}

// Tauri changes its bundle-type constant for NSIS and restores the Cargo
// executable afterwards. Compare PE code/data independently of Authenticode
// bookkeeping. No file is modified; the receipt binds ALL bytes, signatures
// included. Updater and platform signature verification stay separate.
function peImage(bytes) {
  const optional = bytes.readUInt32LE(60) + 24;
  const cert = optional + 112 + 4 * 8;
  const start = bytes.readUInt32LE(cert);
  const size = bytes.readUInt32LE(cert + 4);
  if (size && (start < cert + 8 || start + size !== bytes.length)) throw new Error('Invalid PE certificate bounds');
  const image = Buffer.from(bytes.subarray(0, size ? start : bytes.length));
  image.fill(0, optional + 64, optional + 68);
  image.fill(0, cert, cert + 8);
  return image;
}

export function checkNsisShell(cargo, delivered) {
  const expected = peImage(cargo);
  const marker = '__TAURI_BUNDLE_TYPE_VAR_UNK';
  const offset = expected.indexOf(marker);
  if (offset < 0) throw new Error('Missing Tauri bundle marker');
  expected.write('__TAURI_BUNDLE_TYPE_VAR_NSS', offset);
  if (!peImage(delivered).equals(expected)) throw new Error('NSIS shell differs from selected Tauri build');
}

export function inspectRuntime(resources, files, target, version) {
  const runtime = join(resources, 'runtime');
  verifyFrontend(join(runtime, 'dist'), under(files, 'runtime/dist/'));
  const metadata = verifyDesktopLayout(target, version, resources);
  assert.equal(metadata.runtimeMode, 'bundled-desktop');
  assert.equal(metadata.dependencyMode, PI_DEPENDENCIES_MODE_RUNTIME_ONLY);
  assert.match(metadata.nodeVersion, /^\d+\.\d+\.\d+$/);
  assertMinimumNodeVersion(metadata.nodeVersion);
  const node = checkExecutable(join(resources, target.nodeRelPath), target);
  assert.ok(node.includes(metadata.nodeVersion), 'Missing packaged Node version');
  const backend = checkExecutable(join(runtime, target.backendBinary), target);
  // The binary embeds the reviewed lock and independently computes its own
  // binding. Native smoke must still confirm the live contract and release.
  assert.ok(backend.includes(BROWSER_API_MEDIA_TYPE), 'Stale packaged backend API revision');
  const acp = checkExecutable(join(runtime, acpBinary(target)), target);
  assert.ok(acp.includes('engine/entrypoint.mjs'), 'Missing standalone ACP entry');
  assert.ok(!existsSync(join(runtime, 'pi/.git')) && files.has('runtime/pi/' + BUNDLED_PI_MANIFEST_FILE),
    'Expected sealed desktop Pi, not a source checkout');
  const { platform, arch } = target;
  checkExecutable(join(runtime, 'pi/packages/tui/native', platform, 'prebuilds', platform + '-' + arch, platform + '-platform.node'), target);
  verifyRootPiPins({ installationRoot: runtime });
  verifyBaseline({ installationRoot: runtime });
  verifyPiDependencies(runtime);
  return metadata;
}

function withExtraction(path, kind, verify) {
  const temp = mkdtempSync(join(tmpdir(), 'pin-pkg-'));
  try {
    // Node searches ancestor node_modules even when NODE_PATH is empty.
    for (let dir = realpathSync(temp); ; dir = dirname(dir)) {
      if (dir === realpathSync(root) || existsSync(join(dir, 'node_modules'))) {
        throw new Error('Use a clean system temporary directory outside all projects: ' + dir);
      }
      if (dirname(dir) === dir) break;
    }
    const app = unpackDesktopArtifact(path, join(temp, 'Pi 安装 # %'), kind, product);
    return verify(app, temp);
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
}

export function executionStatus(target, requireNative) {
  if (hostTargetMatches(target)) return 'native';
  if (requireNative) throw new Error('Native execution pending: run on ' + target.id);
  return 'pending';
}

function checkArtifact({ path, kind, target, version, build, receipt }) {
  const execution = executionStatus(target, !build);
  if (!lstatSync(path).isFile()) throw new Error('Expected a regular installer or updater');
  const sha256 = sha256File(path);
  if (receipt && receipt.sha256 !== sha256) throw new Error('Artifact differs from trusted desktop receipt: ' + path);
  return withExtraction(path, kind, (app, temp) => {
    const mac = target.platform === 'darwin';
    const tree = inventory(app);
    const treeSha256 = createHash('sha256').update(JSON.stringify([...tree])).digest('hex');
    if (receipt && receipt.treeSha256 !== treeSha256) throw new Error('Extracted desktop tree differs from receipt');
    const files = mac ? under(tree, macResources) : tree;
    const resources = mac ? join(app, macResources) : app;
    const shell = join(app, mac ? 'Contents/MacOS/pi-n-desktop' : 'pi-n-desktop.exe');
    const delivered = checkExecutable(shell, target);
    if (build) {
      if (mac) {
        compareInventory(build.signedApp, tree, 'Signed macOS app');
      } else {
        compareResourceTrees(build.inputs, tree);
        const cargo = checkExecutable(join(build.releaseDir, 'pi-n-desktop.exe'), target);
        checkNsisShell(cargo, delivered);
      }
      verifyEmbeddedFrontend(shell, join(build.releaseDir, 'build'), join(resources, 'runtime/dist'), under(files, 'runtime/dist/'));
    }
    const metadata = inspectRuntime(resources, files, target, version);
    console.log('[desktop:verify] ' + kind + ' ' + sha256 + ', ' + tree.size + ' files, ' + BROWSER_API_MEDIA_TYPE);
    if (execution === 'native') {
      smokeDesktopRuntime(target, resources, files, metadata, temp);
      compareInventory(tree, inventory(app), 'Runtime modified package');
    }
    if (sha256File(path) !== sha256) throw new Error('Desktop artifact changed during verification');
    return { kind, sha256, treeSha256 };
  });
}

export function verifyBuiltPackages({ target, version, installerPath, updaterPath, bundleDir, inputs, appPath, proofPath }) {
  const execution = executionStatus(target, false);
  const build = { inputs, releaseDir: dirname(bundleDir), signedApp: appPath && inventory(appPath) };
  const artifacts = [checkArtifact({ path: installerPath, kind: target.bundleKind, target, version, build })];
  if (updaterPath && updaterPath !== installerPath) {
    artifacts.push(checkArtifact({ path: updaterPath, kind: 'updater', target, version, build }));
  }
  const proof = proofPath || join(bundleDir, 'verification-' + artifacts[0].sha256 + '.json');
  const report = { target: target.id, version, mediaType: BROWSER_API_MEDIA_TYPE, execution, artifacts };
  const content = JSON.stringify(report, null, 2) + '\n';
  if (proofPath || !existsSync(proof)) writeFileSync(proof, content, { flag: 'wx', mode: 0o600 });
  else assert.equal(readFileSync(proof, 'utf8'), content);
  console.log('[desktop:verify] ' + target.id + ' native execution: ' + (execution === 'pending' ? 'PENDING' : 'completed') +
    '. Recheck on ' + target.id + ': node scripts/verify-desktop-package.mjs "' + proof + '" "' +
    [installerPath, updaterPath].filter((path, i) => path && (!i || path !== installerPath)).join('" "') + '"');
  return report;
}

export function recheckPackages(proof, paths) {
  const receipt = JSON.parse(readFileSync(proof, 'utf8'));
  const target = resolveDesktopTarget(receipt.target);
  const version = assertVersionsSynced(root);
  assert.equal(receipt.target, target.id);
  assert.equal(receipt.version, version);
  assert.equal(receipt.mediaType, BROWSER_API_MEDIA_TYPE);
  assert.deepEqual(receipt.artifacts.map(item => item.kind),
    target.platform === 'darwin' && paths.length === 2 ? ['dmg', 'updater'] : [target.bundleKind]);
  assert.equal(paths.length, receipt.artifacts.length);
  receipt.artifacts.forEach((item, i) =>
    checkArtifact({ path: paths[i], kind: item.kind, target, version, receipt: item }));
  console.log('[desktop:verify] Native recheck completed: ' + target.id);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length < 4) throw new Error('Usage: node scripts/verify-desktop-package.mjs <trusted-build-receipt.json> <installer> [updater.app.tar.gz]');
    recheckPackages(process.argv[2], process.argv.slice(3));
  } catch (error) {
    console.error('[desktop:verify] ' + error.message);
    process.exitCode = 1;
  }
}
