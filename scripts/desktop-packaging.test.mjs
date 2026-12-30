import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { root } from './ensure-deps.mjs';
import { BROWSER_API_MEDIA_TYPE } from '../src/services/apiContract.generated.ts';
import { findMacosCompatibilitySdk, macosDesktopToolchainEnv } from './cargo.mjs';
import {
  assertVersionsSynced,
  desktopArtifactNames,
  exportDesktopArtifacts,
  locateWindowsNsisInstaller,
  MACOS_DMG_FORMAT,
  runHdiutilCreateWithRetry,
  tauriTargetBundleDir,
} from './desktop-build.mjs';
import {
  entitlementsForBinary,
  findMachOBinaries,
  isMachOBuffer,
  resealBundledPiManifest,
} from './desktop-sign-macos.mjs';
import {
  assertMinimumNodeVersion,
  backendReleaseBinary,
  dereferenceSymlinksInPlace,
  DESKTOP_TARGETS,
  ensureBundleableGitMetadata,
  findRemainingSymlinks,
  hostTargetMatches,
  PINNED_NODE_VERSION,
  pruneNodeModulesBloat,
  resolveDesktopTarget,
  sha256File,
  stageBundledNode,
  stageDesktopEngine,
  stageLeanPiRuntime,
  verifyStagedDesktopResources,
} from './desktop-stage.mjs';
import { BUNDLED_PI_MANIFEST_FILE, lock as piBaselineLock, verifyBaseline } from './pi-baseline.mjs';
import { corePackages, verifyPiDependencies } from './pi-dependencies.mjs';
import { buildDesktopIconSvg, REQUIRED_DESKTOP_ICONS } from './desktop-icons.mjs';
import { brotliCompressSync, inflateSync } from 'node:zlib';
import { checkExecutable, inventory, verifyEmbeddedFrontend, verifyFrontend } from './desktop-payload.mjs';
import { admitPrivateCopy, smokeDesktopRuntime } from './desktop-runtime-smoke.mjs';
import { checkUpdaterMembers, nsisMembers } from './desktop-unpack.mjs';
import { compareResourceTrees, executionStatus, inspectRuntime, recheckPackages } from './verify-desktop-package.mjs';

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-n-desktop-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('Tauri v2 config enforces least privilege, synced versions, and .dmg / NSIS bundles', () => {
  const version = assertVersionsSynced(root);
  assert.match(version, /^\d+\.\d+\.\d+/);

  const conf = JSON.parse(readFileSync(join(root, 'src-tauri', 'tauri.conf.json'), 'utf8'));
  assert.equal(conf.productName, 'Pi^n');
  assert.equal(conf.identifier, 'io.github.zhexusun10.pi-n');
  assert.equal(conf.app.withGlobalTauri, false);
  const mainWindow = conf.app.windows.find(win => win.label === 'main');
  assert.ok(mainWindow, 'main window must be configured');
  assert.equal(mainWindow.title, 'Pi^n');
  assert.equal(mainWindow.titleBarStyle, 'Overlay');
  assert.equal(mainWindow.hiddenTitle, true);
  assert.equal(mainWindow.dragDropEnabled, true, 'native drops provide the original project paths');
  assert.equal(conf.build.devUrl, 'http://127.0.0.1:1420');
  assert.equal(conf.build.frontendDist, '../dist');

  // Verify the macOS overlay titlebar keys and enum value against the installed Tauri v2 schema.
  const schema = JSON.parse(
    readFileSync(join(root, 'node_modules', '@tauri-apps', 'cli', 'config.schema.json'), 'utf8'),
  );
  const windowProps = schema.definitions.WindowConfig.properties;
  assert.ok(windowProps.titleBarStyle, 'WindowConfig schema must define titleBarStyle');
  assert.equal(windowProps.hiddenTitle.type, 'boolean');
  assert.equal(windowProps.dragDropEnabled.type, 'boolean');
  const titleBarStyles = schema.definitions.TitleBarStyle.oneOf.flatMap(entry => entry.enum ?? []);
  assert.ok(
    titleBarStyles.includes(mainWindow.titleBarStyle),
    `Expected titleBarStyle "${mainWindow.titleBarStyle}" in schema enum [${titleBarStyles.join(', ')}]`,
  );
  // Tauri replaces arrays when merging the platform config: retain the main
  // window's geometry while creating Windows borderless and initially hidden.
  const windowsConf = JSON.parse(readFileSync(join(root, 'src-tauri', 'tauri.windows.conf.json'), 'utf8'));
  assert.equal(windowsConf.app.windows.length, 1);
  const windowsWindow = windowsConf.app.windows[0];
  for (const key of ['label', 'title', 'width', 'height', 'minWidth', 'minHeight', 'resizable', 'fullscreen', 'dragDropEnabled']) {
    assert.equal(windowsWindow[key], mainWindow[key], `Windows window must retain ${key}`);
  }
  assert.equal(windowsWindow.decorations, false);
  assert.equal(windowsWindow.theme, undefined, 'Windows must not force a theme before the saved preference loads');
  assert.equal(windowsWindow.visible, false);
  const args = windowsWindow.additionalBrowserArgs.split(' ');
  // additionalBrowserArgs replaces Wry's defaults, including autoplay
  // for completion alerts when the app has been started in the tray.
  assert.ok(args.includes('--autoplay-policy=no-user-gesture-required'));
  assert.ok(args.includes('--disable-gpu-rasterization'));
  assert.ok(!args.includes('--disable-gpu') && !args.includes('--disable-gpu-compositing'));
  assert.equal(windowsWindow.preventOverflow, true);
  assert.equal(windowsWindow.center, true);
  assert.equal(windowsWindow.backgroundColor, '#FFFFFF');
  assert.equal(windowProps.visible.type, 'boolean');
  assert.equal(windowProps.decorations.type, 'boolean');
  assert.ok(windowProps.backgroundColor);
  assert.notEqual(mainWindow.visible, false, 'macOS keeps its native startup visibility');
  assert.ok(conf.app.security.csp.includes('http://127.0.0.1:*'));
  assert.match(conf.app.security.csp, /connect-src[^;]*\bdata:/);
  assert.match(conf.app.security.csp, /connect-src[^;]*\bblob:/);
  assert.deepEqual(conf.bundle.targets, ['app', 'dmg', 'nsis']);
  assert.equal(conf.bundle.resources['resources/runtime'], 'runtime');
  assert.equal(conf.bundle.resources['resources/node'], 'node');
  assert.equal(conf.bundle.macOS.hardenedRuntime, true);
  assert.equal(conf.bundle.macOS.infoPlist, 'Info.plist');
  const macosInfoPlist = readFileSync(join(root, 'src-tauri', 'Info.plist'), 'utf8');
  assert.match(macosInfoPlist, /<key>UIDesignRequiresCompatibility<\/key>\s*<true\/>/);
  assert.match(macosInfoPlist, /<key>CFBundleAllowMixedLocalizations<\/key>\s*<true\/>/);
  assert.match(macosInfoPlist, /<key>CFBundleLocalizations<\/key>[\s\S]*<string>zh_CN<\/string>/);
  assert.equal(conf.bundle.macOS.entitlements, 'Entitlements.plist');
  for (const device of ['Microphone', 'Camera', 'AppleEvents']) {
    assert.match(macosInfoPlist, new RegExp('<key>NS' + device + 'UsageDescription</key>\\s*<string>[^<]+</string>'));
  }
  for (const file of [conf.bundle.macOS.entitlements, 'NodeEntitlements.plist']) {
    const entitlements = readFileSync(join(root, 'src-tauri', file), 'utf8');
    for (const key of ['device.audio-input', 'device.camera', 'automation.apple-events']) {
      assert.ok(entitlements.replace(/\s+/g, '').includes('<key>com.apple.security.' + key + '</key><true/>'), file + ': ' + key);
    }
  }
  assert.equal(conf.bundle.windows.nsis.installMode, 'currentUser');
  assert.equal(conf.bundle.windows.nsis.installerHooks, 'nsis/hooks.nsh');
  const nsisHooks = readFileSync(join(root, 'src-tauri', 'nsis', 'hooks.nsh'), 'utf8');
  assert.match(nsisHooks, /!macro\s+NSIS_HOOK_PREINSTALL[\s\S]*RMDir\s+\/r\s+"\$INSTDIR\\runtime"/);
  assert.match(nsisHooks, /!macro\s+NSIS_HOOK_PREINSTALL[\s\S]*RMDir\s+\/r\s+"\$INSTDIR\\node"/);
  assert.match(nsisHooks, /!macro\s+NSIS_HOOK_POSTINSTALL[\s\S]*SHChangeNotify/);
  const tauriCargoToml = readFileSync(join(root, 'src-tauri', 'Cargo.toml'), 'utf8');
  assert.match(tauriCargoToml, /^tauri\s*=\s*\{[^}]*features\s*=\s*\[[^\]]*"tray-icon"/m);
  assert.match(tauriCargoToml, /^tauri-plugin-single-instance\s*=\s*"2"/m);
  // Base config keeps createUpdaterArtifacts off so unsigned local/CI builds succeed without a private key.
  assert.equal(conf.bundle.createUpdaterArtifacts, false);
  assert.deepEqual(conf.plugins?.updater?.endpoints, [
    'https://github.com/zhexusun10/pi-n/releases/latest/download/latest.json',
  ]);
  assert.equal(typeof conf.plugins?.updater?.pubkey, 'string');
  assert.doesNotMatch(conf.plugins.updater.pubkey, /PRIVATE KEY|encrypted secret key/i);
  assert.equal(conf.plugins?.updater?.requireSignedVersion, true);
  assert.equal(conf.plugins?.updater?.windows?.installMode, 'passive');
});

test('Tauri v2 capability grants least-privilege backend_url, autostart, updater, and restart permissions on the main window', () => {
  const capability = JSON.parse(
    readFileSync(join(root, 'src-tauri', 'capabilities', 'default.json'), 'utf8'),
  );
  assert.equal(capability.local, true);
  assert.deepEqual(capability.windows, ['main']);
  assert.deepEqual(capability.permissions, [
    'allow-backend-url',
    'allow-keep-awake',
    'allow-git-bootstrap',
    'allow-open-external-url',
    'allow-desktop-folder-picker',
    'allow-desktop-drop',
    'allow-desktop-image',
    'allow-conversation-export',
    'allow-desktop-notification',
    'allow-desktop-terminal',
    'core:app:allow-version',
    'core:event:allow-listen',
    'core:event:allow-unlisten',
    'core:resources:allow-close',
    'autostart:default',
    'updater:default',
    'process:allow-restart',
  ]);
  for (const perm of capability.permissions) {
    assert.doesNotMatch(perm, /^(?:fs|shell|opener|dialog):/i, `unexpected broad permission: ${perm}`);
  }

  const permission = readFileSync(
    join(root, 'src-tauri', 'permissions', 'allow-backend-url.toml'),
    'utf8',
  );
  assert.match(permission, /identifier\s*=\s*"allow-backend-url"/);
  assert.match(permission, /commands\.allow\s*=\s*\["backend_url"\]/);

  const keepAwakePermission = readFileSync(
    join(root, 'src-tauri', 'permissions', 'allow-keep-awake.toml'), 'utf8',
  );
  assert.match(keepAwakePermission, /commands\.allow\s*=\s*\["keep_awake_status",\s*"set_keep_awake"\]/);

  const gitBootstrapPermission = readFileSync(
    join(root, 'src-tauri', 'permissions', 'allow-git-bootstrap.toml'),
    'utf8',
  );
  assert.match(gitBootstrapPermission, /identifier\s*=\s*"allow-git-bootstrap"/);
  assert.match(
    gitBootstrapPermission,
    /commands\.allow\s*=\s*\["git_bootstrap_status",\s*"retry_git_bootstrap"\]/,
  );

  const openExternalPermission = readFileSync(
    join(root, 'src-tauri', 'permissions', 'allow-open-external-url.toml'),
    'utf8',
  );
  assert.match(openExternalPermission, /identifier\s*=\s*"allow-open-external-url"/);
  assert.match(
    openExternalPermission,
    /commands\.allow\s*=\s*\["open_external_url"\]/,
  );

  const desktopFolderPickerPermission = readFileSync(
    join(root, 'src-tauri', 'permissions', 'allow-desktop-folder-picker.toml'),
    'utf8',
  );
  assert.match(desktopFolderPickerPermission, /identifier\s*=\s*"allow-desktop-folder-picker"/);
  assert.match(
    desktopFolderPickerPermission,
    /commands\.allow\s*=\s*\["pick_desktop_folder"\]/,
  );

  const desktopImagePermission = readFileSync(
    join(root, 'src-tauri', 'permissions', 'allow-desktop-image.toml'),
    'utf8',
  );
  assert.match(desktopImagePermission, /identifier\s*=\s*"allow-desktop-image"/);
  assert.match(
    desktopImagePermission,
    /commands\.allow\s*=\s*\["save_desktop_image",\s*"open_desktop_image"\]/,
  );

  const terminalPermission = readFileSync(
    join(root, 'src-tauri', 'permissions', 'allow-desktop-terminal.toml'),
    'utf8',
  );
  assert.match(terminalPermission, /identifier\s*=\s*"allow-desktop-terminal"/);
  assert.match(
    terminalPermission,
    /commands\.allow\s*=\s*\[\s*"terminal_create",\s*"terminal_ack",\s*"terminal_write",\s*"terminal_resize",\s*"terminal_kill",?\s*\]/,
  );

  const notificationPermission = readFileSync(
    join(root, 'src-tauri', 'permissions', 'allow-desktop-notification.toml'),
    'utf8',
  );
  assert.match(notificationPermission, /identifier\s*=\s*"allow-desktop-notification"/);
  for (const command of [
    'send_desktop_notification',
    'desktop_notification_permission_status',
    'request_desktop_notification_permission',
    'open_desktop_notification_settings',
    'take_pending_notification_click',
  ]) {
    assert.match(notificationPermission, new RegExp(`"${command}"`));
  }

  const macosWindowCap = JSON.parse(
    readFileSync(join(root, 'src-tauri', 'capabilities', 'macos-window.json'), 'utf8'),
  );
  assert.equal(macosWindowCap.local, true);
  assert.deepEqual(macosWindowCap.platforms, ['macOS']);
  assert.deepEqual(macosWindowCap.windows, ['main']);
  assert.deepEqual(macosWindowCap.permissions, [
    'core:window:allow-set-badge-count',
    'core:window:allow-set-background-color',
    'core:webview:allow-set-webview-background-color',
    'core:window:allow-start-dragging',
    'core:window:allow-internal-toggle-maximize',
    'core:window:allow-is-fullscreen',
  ]);

  const windowsWindowCap = JSON.parse(
    readFileSync(join(root, 'src-tauri', 'capabilities', 'windows-window.json'), 'utf8'),
  );
  assert.equal(windowsWindowCap.local, true);
  assert.deepEqual(windowsWindowCap.platforms, ['windows']);
  assert.deepEqual(windowsWindowCap.windows, ['main']);
  assert.deepEqual(windowsWindowCap.permissions, [
    'core:window:allow-set-overlay-icon',
    'core:window:allow-show',
    'core:window:allow-set-theme',
    'core:window:allow-set-background-color',
    'core:webview:allow-set-webview-background-color',
    'core:window:allow-start-dragging',
    'core:window:allow-internal-toggle-maximize',
    'core:window:allow-minimize',
    'core:window:allow-toggle-maximize',
    'core:window:allow-is-maximized',
    'core:window:allow-is-fullscreen',
    'core:window:allow-close',
  ]);
});

function readPngInfo(filePath) {
  const buf = readFileSync(filePath);
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${filePath} must be PNG`);
  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idatChunks = [];
  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const data = buf.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9];
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    }
    offset += 12 + length;
  }
  return { width, height, colorType, idat: Buffer.concat(idatChunks) };
}

function sampleRgbaPngPixel(info, targetX, targetY) {
  assert.equal(info.colorType, 6, 'expected 8-bit RGBA PNG');
  const raw = inflateSync(info.idat);
  const stride = info.width * 4;
  let prev = Buffer.alloc(stride);
  for (let y = 0; y <= targetY; y++) {
    const filter = raw[y * (stride + 1)];
    const row = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let i = 0; i < stride; i++) {
      const a = i >= 4 ? row[i - 4] : 0;
      const b = prev[i];
      const c = i >= 4 ? prev[i - 4] : 0;
      if (filter === 1) row[i] = (row[i] + a) & 0xff;
      else if (filter === 2) row[i] = (row[i] + b) & 0xff;
      else if (filter === 3) row[i] = (row[i] + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        row[i] = (row[i] + pr) & 0xff;
      }
    }
    if (y === targetY) {
      return [row[targetX * 4], row[targetX * 4 + 1], row[targetX * 4 + 2], row[targetX * 4 + 3]];
    }
    prev = row;
  }
  throw new Error('targetY out of bounds');
}

test('desktop icon assets are reproducibly derived from assets/icon-dots.svg with a white canvas and valid Tauri bundle formats', () => {
  const webSvg = readFileSync(join(root, 'assets', 'icon-dots.svg'), 'utf8');
  const generatedSvg = buildDesktopIconSvg(webSvg);
  assert.match(generatedSvg, /fill="#FFFFFF"/);
  assert.match(generatedSvg, /fill="#262B34"/);
  assert.match(generatedSvg, /fill="#F09082"/);
  assert.match(generatedSvg, /fill="#4D9ABF"/);
  assert.match(generatedSvg, /fill="#F1BE58"/);
  // 3 Pi brand blocks + 2 superscript `n` blocks = 5 <path> elements.
  assert.equal((generatedSvg.match(/<path\b/gu) ?? []).length, 5);
  // 1 white rounded-square canvas tile.
  assert.equal((generatedSvg.match(/<rect\b/gu) ?? []).length, 1);

  const conf = JSON.parse(readFileSync(join(root, 'src-tauri', 'tauri.conf.json'), 'utf8'));
  const iconsDir = join(root, 'src-tauri', 'icons');
  for (const iconRef of conf.bundle.icon) {
    assert.ok(
      REQUIRED_DESKTOP_ICONS.includes(iconRef.replace(/^icons\//, '')),
      `bundle icon ${iconRef} must be covered by REQUIRED_DESKTOP_ICONS`,
    );
  }

  const expectedPngSizes = {
    '32x32.png': 32,
    '128x128.png': 128,
    '128x128@2x.png': 256,
    'icon.png': 512,
  };
  for (const [fileName, size] of Object.entries(expectedPngSizes)) {
    const info = readPngInfo(join(iconsDir, fileName));
    assert.equal(info.width, size, `${fileName} width`);
    assert.equal(info.height, size, `${fileName} height`);
  }

  // Verify icon.png has transparent outer padding, a white canvas tile, and crisp pi^n brand blocks.
  const masterPng = readPngInfo(join(iconsDir, 'icon.png'));
  assert.deepEqual(sampleRgbaPngPixel(masterPng, 0, 0), [0, 0, 0, 0]);
  assert.deepEqual(sampleRgbaPngPixel(masterPng, 206, 229), [255, 255, 255, 255]);
  assert.deepEqual(sampleRgbaPngPixel(masterPng, 206, 176), [240, 144, 130, 255]); // Pi coral (#F09082)
  assert.deepEqual(sampleRgbaPngPixel(masterPng, 152, 283), [77, 154, 191, 255]);  // Pi blue (#4D9ABF)
  assert.deepEqual(sampleRgbaPngPixel(masterPng, 313, 310), [241, 190, 88, 255]);  // Pi yellow (#F1BE58)
  assert.deepEqual(sampleRgbaPngPixel(masterPng, 325, 185), [38, 43, 52, 255]);    // Exponent ink (#262B34)

  const icns = readFileSync(join(iconsDir, 'icon.icns'));
  assert.equal(icns.subarray(0, 4).toString('ascii'), 'icns');
  assert.ok(icns.length > 10_000, 'icon.icns should contain multi-resolution macOS icon entries');

  const ico = readFileSync(join(iconsDir, 'icon.ico'));
  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1);
  assert.ok(ico.readUInt16LE(4) >= 4, 'icon.ico should contain multiple Windows icon sizes');
});

test('Vite config keeps browser dev/build defaults intact and suppresses auto-open in desktop dev', async () => {
  const viteSource = readFileSync(join(root, 'vite.config.ts'), 'utf8');
  assert.match(viteSource, /PI_N_DESKTOP_DEV/);
  assert.match(viteSource, /TAURI_ENV_PLATFORM/);
  assert.match(viteSource, /\*\*\/src-tauri\/\*\*/);
  assert.match(viteSource, /open:\s*!isDesktopDev/);
  assert.match(viteSource, /"\/api":\s*\{/);
});

test('desktop staging resolves macOS arm64/x64 and Windows x64 targets with pinned Node SHA-256', () => {
  assert.equal(PINNED_NODE_VERSION, '22.19.0');
  for (const id of ['macos-arm64', 'macos-x64', 'windows-x64']) {
    const target = resolveDesktopTarget(id);
    assert.equal(target.id, id);
    assert.match(target.nodeSha256, /^[a-f0-9]{64}$/);
    assert.equal(resolveDesktopTarget(target.rustTriple), target);
  }
  assert.equal(resolveDesktopTarget(null, 'darwin', 'arm64'), DESKTOP_TARGETS['macos-arm64']);
  assert.equal(resolveDesktopTarget(null, 'darwin', 'x64'), DESKTOP_TARGETS['macos-x64']);
  assert.equal(resolveDesktopTarget(null, 'win32', 'x64'), DESKTOP_TARGETS['windows-x64']);
  // Verify exact Windows sidecar/Node resource names and bundle kind.
  assert.equal(DESKTOP_TARGETS['windows-x64'].backendBinary, 'pi-n.exe');
  assert.equal(DESKTOP_TARGETS['windows-x64'].nodeRelPath, 'node/node.exe');
  assert.equal(DESKTOP_TARGETS['windows-x64'].bundleKind, 'nsis');
  assert.equal(DESKTOP_TARGETS['macos-arm64'].backendBinary, 'pi-n');
  assert.equal(DESKTOP_TARGETS['macos-arm64'].nodeRelPath, 'node/bin/node');
  assert.equal(DESKTOP_TARGETS['macos-x64'].backendBinary, 'pi-n');
  assert.equal(DESKTOP_TARGETS['macos-x64'].nodeRelPath, 'node/bin/node');
  assert.throws(() => resolveDesktopTarget('linux-riscv64'), /Unknown desktop target/);

  assert.equal(assertMinimumNodeVersion('v22.19.0'), '22.19.0');
  assert.equal(assertMinimumNodeVersion('24.0.1'), '24.0.1');
  assert.throws(() => assertMinimumNodeVersion('22.18.9'), /must be >= 22\.19\.0/);
  assert.throws(() => assertMinimumNodeVersion('20.19.0'), /must be >= 22\.19\.0/);
});

test('macOS staging copies an explicit Node symlink without chmodding the source', { skip: process.platform !== 'darwin' }, async t => {
  const dir = tempDir(t);
  const target = resolveDesktopTarget(null);
  const source = join(dir, 'standalone node');
  const link = join(dir, 'node');
  const identity = { version: PINNED_NODE_VERSION, platform: target.platform, arch: target.arch };
  writeFileSync(source, `#!/bin/sh\necho '${JSON.stringify(identity)}'\n`, { mode: 0o700 });
  symlinkSync('standalone node', link);

  const { nodePath } = await stageBundledNode(target, join(dir, 'Pi Resources'), { explicitNodeBinary: link });
  assert.equal(lstatSync(source).mode & 0o777, 0o700);
  assert.ok(lstatSync(nodePath).isFile());
  assert.equal(lstatSync(nodePath).mode & 0o777, 0o755);
  assert.deepEqual(readFileSync(nodePath), readFileSync(source));
});

test('desktop staging uses the current native Cargo output when a previous triple build also exists', t => {
  const target = Object.values(DESKTOP_TARGETS).find(candidate => hostTargetMatches(candidate));
  if (!target) return t.skip('Requires a desktop host');
  const dir = tempDir(t);
  const env = { CARGO_TARGET_DIR: dir };
  const native = join(dir, 'release', target.backendBinary);
  const triple = join(dir, target.rustTriple, 'release', target.backendBinary);
  mkdirSync(join(dir, target.rustTriple, 'release'), { recursive: true });
  mkdirSync(join(dir, 'release'), { recursive: true });
  writeFileSync(triple, 'old explicit-target build');
  writeFileSync(native, 'fresh cargo build --release');
  assert.equal(backendReleaseBinary(target, env), native);
  assert.equal(backendReleaseBinary(target, { ...env, CARGO_BUILD_TARGET: target.rustTriple }), triple);
});

test('relocated public engine can open A2A storage with no checkout dependencies', t => {
  const runtime = tempDir(t);
  stageDesktopEngine(root, runtime);
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    await import('./engine/a2a/server.mjs');
    const { TaskStore } = await import('./engine/a2a/store.mjs');
    const store = new TaskStore(':memory:');
    store.close();
    await import('./engine/acp/settings.mjs');
  `], { cwd: runtime, env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' } });
});

test('desktop staging rejects Windows resources missing the ACP launcher or lazy transport dependencies', t => {
  const resourcesDir = tempDir(t);
  const runtime = join(resourcesDir, 'runtime');
  const target = DESKTOP_TARGETS['windows-x64'];
  const version = '1.2.3';
  stageDesktopEngine(root, runtime);
  const metadataPath = join(runtime, '.pi-n-desktop-stage.json');
  const metadata = { version, target: target.id, rustTriple: target.rustTriple };
  writeFileSync(metadataPath, JSON.stringify(metadata));
  const frontendDir = join(resourcesDir, 'dist');
  for (const dir of [frontendDir, join(runtime, 'dist')]) {
    mkdirSync(dir);
    writeFileSync(join(dir, 'api-media-type.txt'), BROWSER_API_MEDIA_TYPE);
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, 'index.html'), '<script type="module" src="/assets/client.js"></script>');
    writeFileSync(join(dir, 'assets/client.js'), 'export default ' + JSON.stringify(BROWSER_API_MEDIA_TYPE));
  }
  mkdirSync(join(resourcesDir, 'node'));
  writeFileSync(join(resourcesDir, target.nodeRelPath), 'node');
  writeFileSync(join(runtime, target.backendBinary), 'backend');
  const launcher = join(runtime, 'pi-n-acp.exe');
  const verify = (type = BROWSER_API_MEDIA_TYPE) => verifyStagedDesktopResources(target, version, {
    resourcesDir, frontendDir, probe: () => type,
  });
  assert.throws(verify, /pi-n-acp\.exe/);
  writeFileSync(launcher, 'acp');
  assert.equal(verify().target, target.id);
  for (const name of ['@a2a-js/sdk', 'jose', '@agentclientprotocol/sdk', 'zod', 'ws']) {
    const path = join(runtime, 'node_modules', name, 'package.json');
    const manifest = readFileSync(path);
    rmSync(path);
    assert.throws(verify, error => error.message.includes(path));
    writeFileSync(path, manifest);
  }
  if (hostTargetMatches(target)) assert.throws(() => verify('old'), /backend API contract/);
  for (const dir of [frontendDir, join(runtime, 'dist')]) {
    const file = join(dir, 'api-media-type.txt');
    writeFileSync(file, 'old');
    assert.throws(verify, /frontend API contract/);
    writeFileSync(file, BROWSER_API_MEDIA_TYPE);
  }
});

test('final unpacked desktop rejects substituted runtime bytes, missing lazy SDK code and stale clients', t => {
  const dir = tempDir(t);
  const runtime = join(dir, 'runtime');
  const dist = join(runtime, 'dist');
  const target = DESKTOP_TARGETS['windows-x64'];
  const version = assertVersionsSynced(root);
  const old = BROWSER_API_MEDIA_TYPE.replace(/\.v\d+\./, '.v0.');
  stageDesktopEngine(root, runtime);
  mkdirSync(join(dist, 'assets'), { recursive: true });
  mkdirSync(join(dir, 'node'));
  const html = '<script type="module" src="/assets/client.js"></script>';
  const client = join(dist, 'assets/client.js');
  writeFileSync(join(dist, 'index.html'), html);
  writeFileSync(join(dist, 'api-media-type.txt'), BROWSER_API_MEDIA_TYPE);
  writeFileSync(client, JSON.stringify(BROWSER_API_MEDIA_TYPE));
  writeFileSync(join(runtime, '.pi-n-desktop-stage.json'), JSON.stringify({
    target: target.id, version, rustTriple: target.rustTriple, runtimeMode: 'bundled-desktop',
    dependencyMode: 'runtime-only', nodeVersion: PINNED_NODE_VERSION,
  }));
  // Minimal PE headers exercise static rejection, never a substitute for a
  // successful native launch. No real executable is run in this fixture.
  const pe = (text, machine = 0x8664) => {
    const bytes = Buffer.alloc(4096);
    bytes.write('MZ');
    bytes.writeUInt32LE(128, 60);
    bytes.write('PE', 128);
    bytes.writeUInt16LE(machine, 132);
    bytes.writeUInt16LE(2, 150);
    bytes.writeUInt16LE(0x20b, 152);
    bytes.write(text, 512);
    return bytes;
  };
  writeFileSync(join(dir, target.nodeRelPath), pe(PINNED_NODE_VERSION));
  writeFileSync(join(runtime, 'pi-n-acp.exe'), pe('engine/entrypoint.mjs'));
  writeFileSync(join(runtime, target.backendBinary), pe(BROWSER_API_MEDIA_TYPE));
  const expected = inventory(dir);
  const inspect = () => inspectRuntime(dir, inventory(dir), target, version);
  assert.throws(inspect, /sealed desktop Pi/);
  const fault = (name, replacement, reason) => {
    const path = join(dir, name);
    const original = readFileSync(path);
    if (replacement) writeFileSync(path, replacement);
    else rmSync(path);
    assert.throws(() => compareResourceTrees(expected, inventory(dir)), error => error.message.includes(name));
    if (reason) assert.throws(inspect, reason);
    writeFileSync(path, original);
  };
  fault('runtime/dist/assets/client.js', JSON.stringify(old), /Stale frontend JS/);
  fault('runtime/dist/api-media-type.txt', old, /Stale frontend API/);
  fault('runtime/pi-n.exe', pe(old), /backend API revision/);
  fault('node/node.exe', pe(PINNED_NODE_VERSION, 0xaa64), /wrong architecture/);
  fault('runtime/pi-n-acp.exe', 'stub', /Invalid executable/);
  fault('runtime/node_modules/@agentclientprotocol/sdk/dist/v1/unstable/acp.js', null, /Missing desktop implementation/);
  fault('runtime/node_modules/@a2a-js/sdk/dist/client/index.js', null, /Missing desktop implementation/);
  fault('runtime/node_modules/pi-trim/extensions/index.ts', null, /missing or outdated/);
  fault('runtime/node_modules/pi-goal-rail/lib/completion.ts');
  fault('runtime/engine/contracts/bundled-extensions.json', '{}', /Stale desktop runtime/);
  fault('runtime/engine/entrypoint.mjs', 'same name, wrong bytes');

  // Even a correct dist and current Cargo cache cannot excuse an old WebView.
  verifyFrontend(dist);
  const files = inventory(dist);
  const build = join(dir, 'build');
  const assets = join(build, 'intermediate files', 'arbitrary-unit', 'out', 'tauri-codegen-assets');
  mkdirSync(assets, { recursive: true });
  const streams = [...files.keys()].map((name, i) => {
    const data = brotliCompressSync(readFileSync(join(dist, name)));
    writeFileSync(join(assets, String(i)), data);
    return data;
  });
  const shell = join(dir, 'shell');
  const deps = streams.map((_, i) => join(assets, String(i)).replaceAll(' ', '\\ '));
  const manifest = join(build, 'pi-n-desktop.d');
  writeFileSync(shell, Buffer.concat(streams));
  writeFileSync(manifest, 'pi-n-desktop: src/main.rs\n');
  assert.throws(() => verifyEmbeddedFrontend(shell, build, dist, files), /No Tauri assets/);
  // A current stream in the build cache is not evidence that Cargo used it.
  writeFileSync(manifest, 'pi-n-desktop: ' + deps.slice(1).join(' ') + '\n');
  assert.throws(() => verifyEmbeddedFrontend(shell, build, dist, files), /embedded Tauri asset/);
  writeFileSync(manifest, 'pi-n-desktop: ' + deps.join(' ') + '\n');
  verifyEmbeddedFrontend(shell, build, dist, files);
  streams[[...files.keys()].indexOf('assets/client.js')] = brotliCompressSync(JSON.stringify(old));
  writeFileSync(shell, Buffer.concat(streams));
  assert.throws(() => verifyEmbeddedFrontend(shell, build, dist, files), /embedded Tauri asset/);
});

test('desktop unpack refuses path escapes, aliases, links and mismatched artifact receipts', t => {
  const base = tempDir(t);
  const listing = names => 'Type = Nsis\n----------\n' + ['pi-n-desktop.exe', ...names]
    .map(name => 'Path = ' + name + '\nSize = 4\nAttributes = A\n').join('\n');
  assert.deepEqual(nsisMembers(listing(['$PLUGINSDIR/System.dll', 'runtime/file', 'uninstall.exe'])),
    [{ name: 'pi-n-desktop.exe', size: 4 }, { name: 'runtime/file', size: 4 }]);
  assert.throws(() => nsisMembers(listing(['uninstall.exe', 'uninstall.exe'])), /Duplicate/);
  assert.throws(() => nsisMembers(listing(['other/uninstall.exe'])), /Unexpected NSIS member/);
  assert.throws(() => nsisMembers(listing(['uninstall.exe.bak'])), /Unexpected NSIS member/);
  for (const path of ['runtime/../foreign', 'node/C:abc', 'runtime/aux.txt', 'node/file.', 'runtime//x', '/escape']) {
    assert.throws(() => nsisMembers(listing([path])), /Unsafe/);
  }
  assert.throws(() => nsisMembers(listing(['runtime/plugin', 'Runtime/PLUGIN'])), /Duplicate/);
  assert.throws(() => checkUpdaterMembers('Pi.app/a', 'lrwxr-xr-x link -> outside', 'Pi.app'), /link/);
  assert.throws(() => checkUpdaterMembers('Pi.app/../b', '-rw-r--r-- file', 'Pi.app'), /Unsafe/);
  symlinkSync(tempDir(t), join(base, 'runtime'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => inventory(base), /link/);
  const target = Object.values(DESKTOP_TARGETS).find(item => hostTargetMatches(item));
  if (target) {
    const receipt = join(base, 'receipt.json');
    const artifact = join(base, 'replaced');
    writeFileSync(artifact, 'replacement');
    writeFileSync(receipt, JSON.stringify({ target: target.id, version: assertVersionsSynced(root),
      mediaType: BROWSER_API_MEDIA_TYPE, artifacts: [{ kind: target.bundleKind, sha256: '0'.repeat(64) }] }));
    assert.throws(() => recheckPackages(receipt, [artifact]), /differs from trusted/);
  }
});

test('cross desktop execution remains pending and refuses to run the wrong Mach-O architecture', t => {
  const cross = Object.values(DESKTOP_TARGETS).find(item => item.platform === 'darwin' && !hostTargetMatches(item));
  assert.equal(executionStatus(cross, false), 'pending');
  assert.throws(() => executionStatus(cross, true), /Native execution pending/);
  assert.throws(() => smokeDesktopRuntime(cross), /requires/);
  const proof = join(tempDir(t), 'cross.json');
  writeFileSync(proof, JSON.stringify({ target: cross.id, version: assertVersionsSynced(),
    mediaType: BROWSER_API_MEDIA_TYPE, artifacts: [{ kind: 'dmg' }] }));
  assert.throws(() => recheckPackages(proof, ['not-executed.dmg']), /Native execution pending/);
  const file = join(tempDir(t), 'node');
  const header = Buffer.alloc(4096);
  header.writeUInt32LE(0xfeedfacf);
  header.writeUInt32LE(cross.arch === 'arm64' ? 0x1000007 : 0x100000c, 4);
  header.writeUInt32LE(2, 12);
  writeFileSync(file, header, { mode: 0o755 });
  assert.throws(() => checkExecutable(file, cross), /wrong architecture/);
});

test('dereferenceSymlinksInPlace turns workspace directory and file symlinks into real bundleable copies', t => {
  const dir = tempDir(t);
  const pkgDir = join(dir, 'pi', 'packages', 'coding-agent');
  const modScope = join(dir, 'pi', 'node_modules', '@earendil-works');
  const binDir = join(dir, 'pi', 'node_modules', '.bin');
  mkdirSync(pkgDir, { recursive: true });
  mkdirSync(modScope, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  writeFileSync(join(pkgDir, 'package.json'), '{"name":"@earendil-works/pi-coding-agent"}\n');
  writeFileSync(join(pkgDir, 'cli.mjs'), 'console.log("ok");\n');

  symlinkSync(pkgDir, join(modScope, 'pi-coding-agent'), process.platform === 'win32' ? 'junction' : 'dir');
  if (process.platform !== 'win32') {
    symlinkSync(join(pkgDir, 'cli.mjs'), join(binDir, 'pi-cli'));
    symlinkSync(join(dir, 'nonexistent-target'), join(binDir, 'dangling-link'));
  }

  dereferenceSymlinksInPlace(dir);

  assert.deepEqual(findRemainingSymlinks(dir), []);
  const derefPkg = join(modScope, 'pi-coding-agent');
  assert.equal(lstatSync(derefPkg).isSymbolicLink(), false);
  assert.equal(lstatSync(derefPkg).isDirectory(), true);
  assert.equal(
    readFileSync(join(derefPkg, 'package.json'), 'utf8'),
    '{"name":"@earendil-works/pi-coding-agent"}\n',
  );
  if (process.platform !== 'win32') {
    assert.equal(lstatSync(join(binDir, 'pi-cli')).isSymbolicLink(), false);
    assert.equal(readFileSync(join(binDir, 'pi-cli'), 'utf8'), 'console.log("ok");\n');
    assert.throws(() => lstatSync(join(binDir, 'dangling-link')));
  }
});

test('ensureBundleableGitMetadata materializes a valid ref so bundlers preserve .git/refs/', t => {
  const piDir = join(tempDir(t), 'pi');
  const commit = 'b4afdddf44e059c67ccf5097e5317d913521b470';
  mkdirSync(join(piDir, '.git'), { recursive: true });
  writeFileSync(join(piDir, '.git', 'HEAD'), `${commit}\n`);

  ensureBundleableGitMetadata(piDir);
  assert.equal(
    readFileSync(join(piDir, '.git', 'refs', 'heads', 'pi-n-baseline'), 'utf8'),
    `${commit}\n`,
  );
});

test('desktop checksums include the final partial chunk and empty inputs', t => {
  const path = join(tempDir(t), 'artifact');
  for (const bytes of [Buffer.alloc(0), Buffer.alloc(1024 * 1024 + 7, 0xaf)]) {
    writeFileSync(path, bytes);
    assert.equal(sha256File(path), createHash('sha256').update(bytes).digest('hex'));
  }
});

test('desktop exports preserve other targets and retire stale updater files', t => {
  const dir = tempDir(t);
  const out = join(dir, 'releases');
  const installerPath = join(dir, 'installer');
  const updaterPath = join(dir, 'updater');
  const signaturePath = join(dir, 'signature');
  const arm = desktopArtifactNames(DESKTOP_TARGETS['macos-arm64'], '1.0.0');
  const intel = desktopArtifactNames(DESKTOP_TARGETS['macos-x64'], '1.0.0');
  for (const path of [installerPath, updaterPath, signaturePath]) writeFileSync(path, 'first');
  mkdirSync(out);
  writeFileSync(join(out, 'notes.txt'), 'keep');
  exportDesktopArtifacts(out, { installerPath, updaterPath, signaturePath, names: arm });
  exportDesktopArtifacts(out, { installerPath, names: intel });
  const verification = { artifacts: [{ sha256: sha256File(installerPath) }] };
  writeFileSync(installerPath, 'updated');
  assert.throws(() => exportDesktopArtifacts(out, { installerPath, names: arm, verification }), /differs from verified/);
  assert.equal(readFileSync(join(out, arm.installerName), 'utf8'), 'first');
  exportDesktopArtifacts(out, { installerPath, names: arm });
  assert.equal(readFileSync(join(out, 'notes.txt'), 'utf8'), 'keep');
  assert.equal(readFileSync(join(out, intel.installerName), 'utf8'), 'first');
  assert.equal(readFileSync(join(out, arm.installerName), 'utf8'), 'updated');
  assert.equal(readFileSync(join(out, `${arm.installerName}.sha256`), 'utf8'),
    `${sha256File(installerPath)}  ${arm.installerName}\n`);
  for (const name of [arm.updaterName, `${arm.updaterName}.sha256`, arm.signatureName]) {
    assert.equal(lstatSync(join(out, name), { throwIfNoEntry: false }), undefined);
  }
});

test('Tauri bundle directory matches host vs cross-target before the bundle exists', t => {
  const dir = tempDir(t);
  // Exercise native path selection even on Linux, which has no Tauri installer.
  const hostTarget = Object.values(DESKTOP_TARGETS).find(target => hostTargetMatches(target)) ??
    { platform: process.platform, arch: process.arch, rustTriple: 'test-host' };
  assert.equal(tauriTargetBundleDir(hostTarget, { CARGO_TARGET_DIR: dir }), join(dir, 'release', 'bundle'));
  assert.equal(tauriTargetBundleDir(hostTarget, { CARGO_TARGET_DIR: dir, CARGO_BUILD_TARGET: hostTarget.rustTriple }),
    join(dir, hostTarget.rustTriple, 'release', 'bundle'));
  const crossTarget = Object.values(DESKTOP_TARGETS).find(target => !hostTargetMatches(target));
  assert.ok(crossTarget);
  assert.equal(tauriTargetBundleDir(crossTarget, { CARGO_TARGET_DIR: dir }),
    join(dir, crossTarget.rustTriple, 'release', 'bundle'));
});

test('Windows NSIS installer locator uses the productName bundle and ignores stale versions', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-n-nsis-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Tauri names the raw bundle after productName (Pi^n), not the export name (Pi-n).
  const current = join(dir, 'Pi^n_2.8.9_x64-setup.exe');
  writeFileSync(current, 'new');
  for (const v of ['2.3.0', '2.6.2']) writeFileSync(join(dir, `Pi^n_${v}_x64-setup.exe`), 'old');
  assert.equal(locateWindowsNsisInstaller(dir, 'Pi^n_2.8.9_x64-setup.exe', '2.8.9'), current);
  // Without the exact raw name, the version suffix still narrows to one candidate.
  assert.equal(locateWindowsNsisInstaller(dir, 'Pi-n_2.8.9_x64-setup.exe', '2.8.9'), current);
  // Two same-version candidates remain ambiguous rather than guessing.
  writeFileSync(join(dir, 'Other_2.8.9_x64-setup.exe'), 'other');
  assert.throws(() => locateWindowsNsisInstaller(dir, 'missing.exe', '2.8.9'), /Could not uniquely locate/);
});

test('macOS nested signer identifies Mach-O binaries, excludes Java classes, and sorts deepest-first', t => {
  // Mach-O 64-bit little-endian (arm64/x86_64)
  assert.equal(isMachOBuffer(Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0])), true);
  // Mach-O universal fat binary with 2 architectures
  assert.equal(isMachOBuffer(Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 2])), true);
  // Java .class file (0xcafebabe + minor 0 + major 61)
  assert.equal(isMachOBuffer(Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 61])), false);
  // Plain JS/shell script
  assert.equal(isMachOBuffer(Buffer.from('#!/bin/sh\necho hi\n')), false);

  const app = join(tempDir(t), 'Pi^n.app');
  const machO64 = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]);
  const mainBin = join(app, 'Contents', 'MacOS', 'Pi^n');
  const backendBin = join(app, 'Contents', 'Resources', 'runtime', 'pi-n');
  const nodeBin = join(app, 'Contents', 'Resources', 'node', 'bin', 'node');
  const nativeAddon = join(
    app,
    'Contents',
    'Resources',
    'runtime',
    'pi',
    'node_modules',
    'fsevents',
    'fsevents.node',
  );
  const trackedPiPrebuild = join(
    app,
    'Contents',
    'Resources',
    'runtime',
    'pi',
    'packages',
    'tui',
    'native',
    'darwin',
    'prebuilds',
    'darwin-arm64',
    'darwin-platform.node',
  );
  const textFile = join(app, 'Contents', 'Resources', 'runtime', 'README.md');

  for (const file of [mainBin, backendBin, nodeBin, nativeAddon, trackedPiPrebuild]) {
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, machO64);
  }
  writeFileSync(textFile, '# Pi^n\n');

  const foundBundled = findMachOBinaries(app);
  assert.equal(foundBundled.length, 5);
  assert.equal(
    foundBundled.includes(trackedPiPrebuild),
    true,
    'lean bundled desktop Pi runtimes without .git must sign native prebuilds for Apple notarization',
  );
  // Deepest nested native prebuild signs before node/backend, and main binary signs last among Mach-O files.
  assert.equal(foundBundled[0], trackedPiPrebuild);
  assert.equal(foundBundled.at(-1), mainBin);

  const bundledPiRoot = join(app, 'Contents', 'Resources', 'runtime', 'pi');
  const bundledManifestPath = join(bundledPiRoot, BUNDLED_PI_MANIFEST_FILE);
  writeFileSync(bundledManifestPath, '{}\n');
  assert.equal(resealBundledPiManifest(app), true);
  const resealed = JSON.parse(readFileSync(bundledManifestPath, 'utf8'));
  assert.match(
    resealed.files['packages/tui/native/darwin/prebuilds/darwin-arm64/darwin-platform.node'],
    /^[a-f0-9]{64}$/,
  );

  // Live Git checkouts of `runtime/pi/` (with `.git`) remain skipped to avoid dirtying git status.
  writeFileSync(join(bundledPiRoot, '.git'), 'gitdir: /tmp/pi\n');
  const foundGitCheckout = findMachOBinaries(app);
  assert.equal(foundGitCheckout.length, 4);
  assert.equal(foundGitCheckout.includes(trackedPiPrebuild), false);
  assert.equal(resealBundledPiManifest(app), false);
  assert.equal(foundGitCheckout[0], nativeAddon);
  assert.equal(foundGitCheckout.at(-1), mainBin);

  assert.match(entitlementsForBinary(nodeBin), /NodeEntitlements\.plist$/);
  assert.match(entitlementsForBinary(nativeAddon), /NodeEntitlements\.plist$/);
  assert.match(entitlementsForBinary(trackedPiPrebuild), /NodeEntitlements\.plist$/);
  assert.match(entitlementsForBinary(backendBin), /Entitlements\.plist$/);
  assert.doesNotMatch(entitlementsForBinary(backendBin), /NodeEntitlements\.plist$/);
});

test('release profiles and macOS DMG compression are optimized for compact bundles', () => {
  assert.equal(MACOS_DMG_FORMAT, 'ULMO');

  const backendCargo = readFileSync(join(root, 'backend', 'Cargo.toml'), 'utf8');
  assert.match(backendCargo, /\[profile\.release\][\s\S]*strip\s*=\s*true/);
  assert.match(backendCargo, /\[profile\.release\][\s\S]*lto\s*=\s*true/);
  assert.match(backendCargo, /\[profile\.release\][\s\S]*codegen-units\s*=\s*1/);
  assert.match(backendCargo, /\[profile\.release\][\s\S]*opt-level\s*=\s*"s"/);
  // backend/src/server.rs relies on std::panic::catch_unwind.
  assert.doesNotMatch(backendCargo, /panic\s*=\s*"abort"/);

  const tauriCargo = readFileSync(join(root, 'src-tauri', 'Cargo.toml'), 'utf8');
  assert.match(tauriCargo, /\[profile\.release\][\s\S]*strip\s*=\s*true/);
  assert.match(tauriCargo, /\[profile\.release\][\s\S]*lto\s*=\s*true/);
  assert.match(tauriCargo, /\[profile\.release\][\s\S]*codegen-units\s*=\s*1/);
  assert.match(tauriCargo, /\[profile\.release\][\s\S]*opt-level\s*=\s*"s"/);
});

test('pruneNodeModulesBloat removes declarations, sourcemaps, and docs while preserving runtime and license files', t => {
  const dir = tempDir(t);
  const pkgDir = join(dir, 'example-pkg');
  const typesOnlyDir = join(pkgDir, 'types');
  mkdirSync(typesOnlyDir, { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), '{"name":"example-pkg","version":"1.0.0"}\n');
  writeFileSync(join(pkgDir, 'index.js'), 'export const ok = true;\n');
  writeFileSync(join(pkgDir, 'index.d.ts'), 'export declare const ok: boolean;\n');
  writeFileSync(join(pkgDir, 'index.d.mts'), 'export declare const ok: boolean;\n');
  writeFileSync(join(pkgDir, 'index.js.map'), '{"version":3}\n');
  writeFileSync(join(pkgDir, 'README.md'), '# readme\n');
  writeFileSync(join(pkgDir, 'CHANGELOG.md'), '# changes\n');
  writeFileSync(join(pkgDir, 'LICENSE.md'), 'MIT\n');
  writeFileSync(join(typesOnlyDir, 'extra.d.cts'), 'export {};\n');

  const stats = pruneNodeModulesBloat(dir);
  assert.equal(stats.removedFiles, 6);
  assert.equal(readFileSync(join(pkgDir, 'index.js'), 'utf8'), 'export const ok = true;\n');
  assert.equal(readFileSync(join(pkgDir, 'LICENSE.md'), 'utf8'), 'MIT\n');
  assert.throws(() => lstatSync(join(pkgDir, 'index.d.ts')));
  assert.throws(() => lstatSync(join(pkgDir, 'index.js.map')));
  assert.throws(() => lstatSync(join(pkgDir, 'README.md')));
  assert.throws(() => lstatSync(typesOnlyDir));
});

test('the desktop artifact verifier can import staging metadata without build dependencies', () => {
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { registerHooks } from 'node:module';
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === 'esbuild') throw Error('build-only dependency reached artifact verification');
      return next(specifier, context);
    } });
    await import('./scripts/desktop-stage.mjs');
  `], { cwd: root });
});

test('stageLeanPiRuntime retains the Code Mode reference but omits development files and workspace duplicates', t => {
  if (!Object.values(DESKTOP_TARGETS).some(target => target.platform === process.platform && target.arch === process.arch)) {
    t.skip('Runtime staging requires a supported desktop build host');
    return;
  }
  // Only run when the workspace Pi checkout has its dependencies installed.
  try {
    verifyPiDependencies(root);
  } catch {
    t.skip('Pi dependencies are not installed in this checkout');
    return;
  }

  const outRoot = tempDir(t);
  const destPi = join(outRoot, 'pi');
  const target = resolveDesktopTarget(null);
  stageLeanPiRuntime({ sourceRoot: root, destinationPiDir: destPi, target, baseline: piBaselineLock });

  stageDesktopEngine(root, outRoot);

  assert.throws(() => lstatSync(join(destPi, '.git')));
  assert.throws(() => lstatSync(join(destPi, 'apps')));
  assert.throws(() => lstatSync(join(destPi, 'packages', 'coding-agent', 'dist')));
  assert.throws(() => lstatSync(join(destPi, 'packages', 'coding-agent', 'test')));
  const docs = join('packages', 'coding-agent', 'docs');
  assert.deepEqual(readdirSync(join(destPi, docs)), ['codemode.md']);
  assert.deepEqual(readFileSync(join(destPi, docs, 'codemode.md')), readFileSync(join(root, 'pi', docs, 'codemode.md')));
  assert.throws(() => lstatSync(join(destPi, 'node_modules', 'typescript')));
  assert.throws(() => lstatSync(join(destPi, 'node_modules', 'vitest')));
  for (const name of ['openai', '@anthropic-ai/sdk']) {
    const sdk = join(destPi, 'node_modules', name);
    for (const file of ['src/client.ts', 'client.d.ts', 'client.js.map', 'README.md']) {
      assert.throws(() => lstatSync(join(sdk, file)), { code: 'ENOENT' });
    }
    assert.ok(lstatSync(join(sdk, 'src', 'internal', 'qs', 'LICENSE.md')).isFile());
  }
  // Resolve both package entry points from the relocated tree, not this checkout.
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { createRequire } from 'node:module';
    import assert from 'node:assert/strict';
    const require = createRequire(import.meta.url);
    // A split bundle must keep the same public entry points, singleton
    // format registry and constructors across ESM and Pi's CJS loader.
    import { Type } from 'typebox';
    import { Compile } from 'typebox/compile';
    import { Value } from 'typebox/value';
    import { Format } from 'typebox/format';
    assert.equal(Type.String, (await import('typebox/type')).String);
    assert.equal(Type, require('typebox').Type);
    assert.equal(Format, require('typebox/format').Format);
    const token = Type.Object({ id: Type.String() });
    assert.equal(Compile(token).Check({ id: 'ok' }), true);
    assert.equal(Value.Check(token, { id: 5 }), false);
    for (const [name, client] of [['openai', 'OpenAI'], ['@anthropic-ai/sdk', 'Anthropic']]) {
      assert.equal(typeof (await import(name))[client], 'function');
      assert.equal(typeof require(name)[client], 'function');
    }
  `], { cwd: destPi, env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' } });
  const typebox = join(destPi, 'node_modules/typebox');
  assert.ok(lstatSync(join(typebox, 'license')).isFile());
  assert.ok(readdirSync(join(typebox, 'build'), { recursive: true }).length < 50);
  assert.throws(() => lstatSync(join(destPi, 'node_modules', '@earendil-works', 'pi-coding-agent', 'src')));
  assert.equal(
    lstatSync(join(destPi, 'node_modules', '@earendil-works', 'pi-coding-agent', 'package.json')).isFile(),
    true,
  );
  assert.equal(lstatSync(join(destPi, BUNDLED_PI_MANIFEST_FILE)).isFile(), true);
  assert.deepEqual(findRemainingSymlinks(destPi), []);
  for (const pkgDir of corePackages) {
    assert.equal(lstatSync(join(destPi, 'packages', pkgDir, 'package.json')).isFile(), true);
  }

  verifyBaseline({ installationRoot: outRoot, baseline: piBaselineLock });
  assert.equal(verifyPiDependencies(outRoot), piBaselineLock.packageVersion);
  // The standalone provider worker loads the shared usage contract directly.
  execFileSync(process.execPath, ['--input-type=module', '-e', "import { ProviderUsageCache } from './engine/provider-usage-cache.mjs'"], {
    cwd: outRoot, env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' },
  });

  // Also verify prepare-native-runtime.mjs can copy a .git-less bundled runtime and admit it via --cache-key-session.
  const runtimeParent = tempDir(t);
  const prepared = execFileSync(process.execPath, [join(outRoot, 'scripts', 'prepare-native-runtime.mjs')], {
    cwd: outRoot,
    encoding: 'utf8',
    env: {
      ...process.env,
      PI_N_NATIVE_RUNTIME_PARENT: runtimeParent,
      PI_N_TRUSTED_GIT: join(outRoot, 'missing-git-binary'),
    },
    timeout: 60000,
  }).trim();

  assert.throws(() => lstatSync(join(prepared, 'pi', '.git')));
  // Resolve the lazy A2A client and its SDK dependencies from the private copy.
  execFileSync(process.execPath, ['--input-type=module', '-e', "import { callAgent } from './engine/a2a/client.mjs'"], {
    cwd: prepared, env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' },
  });
  const sessionReplies = execFileSync(
    process.execPath,
    [join(outRoot, 'scripts', 'prepare-native-runtime.mjs'), '--cache-key-session'],
    {
      cwd: outRoot,
      encoding: 'utf8',
      input: `${JSON.stringify({ verify: prepared })}\n`,
      timeout: 30000,
    },
  )
    .trim()
    .split(/\r?\n/)
    .map(line => JSON.parse(line));
  assert.equal(sessionReplies.length, 2);
  assert.equal(sessionReplies[0].ok, true);
  assert.equal(sessionReplies[1].ok, true);
  assert.equal(sessionReplies[0].key, sessionReplies[1].key);
  const publicFiles = inventory(outRoot);
  assert.equal(admitPrivateCopy(sessionReplies, publicFiles, prepared), sessionReplies[0].key);
  const stale = { ...sessionReplies[1], key: '0'.repeat(64) };
  assert.throws(() => admitPrivateCopy([sessionReplies[0], stale], publicFiles, prepared), /Stale private/);
  // A stale dependency can retain its manifest and even the same cache key.
  const sdk = join(prepared, 'node_modules/@a2a-js/sdk/dist/client/index.js');
  const original = readFileSync(sdk);
  writeFileSync(sdk, 'throw new Error("never load the old cache")');
  assert.throws(() => admitPrivateCopy(sessionReplies, publicFiles, prepared), /Private desktop cache changed/);
  writeFileSync(sdk, original);

  // Tampering with the copied runtime by adding a pruned dev dependency must fail cache admission.
  mkdirSync(join(prepared, 'pi', 'node_modules', 'typescript'), { recursive: true });
  writeFileSync(
    join(prepared, 'pi', 'node_modules', 'typescript', 'package.json'),
    '{"name":"typescript","version":"7.0.2"}\n',
  );
  const tamperedReplies = execFileSync(
    process.execPath,
    [join(outRoot, 'scripts', 'prepare-native-runtime.mjs'), '--cache-key-session'],
    {
      cwd: outRoot,
      encoding: 'utf8',
      input: `${JSON.stringify({ verify: prepared })}\n`,
      timeout: 30000,
    },
  )
    .trim()
    .split(/\r?\n/)
    .map(line => JSON.parse(line));
  assert.equal(tamperedReplies[0].ok, true);
  assert.equal(tamperedReplies[1].ok, false);
  assert.match(tamperedReplies[1].error, /Extraneous Pi dependency: node_modules\/typescript/);
});

test('runHdiutilCreateWithRetry retries transient Resource busy errors with exponential backoff and fails fast on fatal errors', async () => {
  const sleeps = [];
  const cleanups = [];
  let attempts = 0;

  const result = await runHdiutilCreateWithRetry(
    ['create', '-format', 'ULMO', 'Pi-n.dmg'],
    '/tmp/Pi-n.dmg',
    {
      maxAttempts: 4,
      baseDelayMs: 100,
      sleep: async ms => {
        sleeps.push(ms);
      },
      cleanup: p => cleanups.push(p),
      log: () => {},
      run: () => {
        attempts += 1;
        if (attempts < 3) {
          const err = new Error('Command failed');
          err.stderr = 'hdiutil: create failed - Resource busy\n';
          throw err;
        }
        return 'created: Pi-n.dmg\n';
      },
    },
  );

  assert.equal(result, 'created: Pi-n.dmg\n');
  assert.equal(attempts, 3);
  assert.deepEqual(sleeps, [100, 200]);
  assert.equal(cleanups.length, 3);

  // Non-transient errors must not retry.
  let fatalAttempts = 0;
  await assert.rejects(
    runHdiutilCreateWithRetry(['create', 'bad.dmg'], '/tmp/bad.dmg', {
      maxAttempts: 4,
      baseDelayMs: 100,
      sleep: async () => {
        throw new Error('must not sleep on fatal hdiutil error');
      },
      cleanup: () => {},
      log: () => {},
      run: () => {
        fatalAttempts += 1;
        const err = new Error('Command failed');
        err.stderr = 'hdiutil: create failed - No such file or directory\n';
        throw err;
      },
    }),
    /Command failed/,
  );
  assert.equal(fatalAttempts, 1);
});

test('macosDesktopToolchainEnv selects the highest macOS 26 SDK only when the active SDK is 27+', t => {
  const dir = tempDir(t);
  const sdk260 = join(dir, 'MacOSX26.0.sdk');
  const sdk265 = join(dir, 'MacOSX26.5.sdk');
  const sdk272 = join(dir, 'MacOSX27.2.sdk');
  mkdirSync(sdk260, { recursive: true });
  mkdirSync(sdk265, { recursive: true });
  mkdirSync(sdk272, { recursive: true });
  writeFileSync(join(sdk260, 'SDKSettings.plist'), '<plist/>');
  writeFileSync(join(sdk265, 'SDKSettings.plist'), '<plist/>');
  writeFileSync(join(sdk272, 'SDKSettings.plist'), '<plist/>');
  // Windows directory links need a junction and an absolute target unless the process is elevated.
  const linkTarget = process.platform === 'win32' ? join(dir, 'MacOSX26.5.sdk') : 'MacOSX26.5.sdk';
  symlinkSync(linkTarget, join(dir, 'MacOSX26.sdk'), process.platform === 'win32' ? 'junction' : 'dir');

  const resolved265 = findMacosCompatibilitySdk({ sdkDirs: [dir] });
  assert.ok(resolved265 && resolved265.endsWith('MacOSX26.5.sdk'));

  // Active SDK 27.2 picks MacOSX26.5.sdk so UIDesignRequiresCompatibility stays honored.
  const upgraded = macosDesktopToolchainEnv(
    {},
    { platform: 'darwin', activeSdkVersion: '27.2', sdkDirs: [dir] },
  );
  assert.equal(upgraded.SDKROOT, resolved265);

  // Active SDK 26.5 leaves SDKROOT untouched.
  const native26 = macosDesktopToolchainEnv(
    {},
    { platform: 'darwin', activeSdkVersion: '26.5', sdkDirs: [dir] },
  );
  assert.equal(native26.SDKROOT, undefined);

  // Explicit caller SDKROOT is always preserved.
  const explicit = macosDesktopToolchainEnv(
    { SDKROOT: '/custom/MacOSX.sdk' },
    { platform: 'darwin', activeSdkVersion: '27.2', sdkDirs: [dir] },
  );
  assert.equal(explicit.SDKROOT, '/custom/MacOSX.sdk');

  // Missing 26 SDK degrades gracefully without throwing.
  const emptyDir = tempDir(t);
  const fallback = macosDesktopToolchainEnv(
    {},
    { platform: 'darwin', activeSdkVersion: '27.2', sdkDirs: [emptyDir] },
  );
  assert.equal(fallback.SDKROOT, undefined);
});
