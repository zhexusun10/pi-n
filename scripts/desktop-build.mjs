// Build production Tauri v2 desktop installers:
// - macOS arm64 / x64: staged resources + inside-out nested Mach-O signing + optional notarization + `.dmg` + optional updater `.app.tar.gz` + `.sig`
// - Windows x64: staged resources + NSIS `.exe` installer + optional updater `.exe.sig`
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { macosDesktopToolchainEnv, toolchainEnv } from './cargo.mjs';
import { root } from './ensure-deps.mjs';
import { resolveTauriCliEntry } from './tauri-cli.mjs';
import { assertTagMatchesVersion, assertVersionsSynced } from './release-version.mjs';
import { writeSha256File } from './sha256-file.mjs';
import { compareResourceTrees, verifyBuiltPackages } from './verify-desktop-package.mjs';
import { inventory, under } from './desktop-payload.mjs';
import { signMacosAppBundle } from './desktop-sign-macos.mjs';
import {
  desktopBuildInputs,
  resolveDesktopTarget,
  stageDesktopResources,
  usesExplicitTarget,
  sha256File,
} from './desktop-stage.mjs';
import {
  verifyMinisignSignatureAgainstPayload,
} from './desktop-updater-manifest.mjs';
import {
  DEFAULT_WINDOWS_TIMESTAMP_URL,
  importWindowsPfxCertificate,
  inspectWindowsSigningEnv,
  parseWindowsSignCommand,
  validateUpdaterSigningEnvironment,
} from './desktop-signing.mjs';

const UPDATER_SECRET_ENV_VARS = [
  'TAURI_SIGNING_PRIVATE_KEY',
  'TAURI_SIGNING_PRIVATE_KEY_PATH',
  'TAURI_SIGNING_PRIVATE_KEY_PASSWORD',
];

const APPLE_SECRET_ENV_VARS = [
  'APPLE_CERTIFICATE',
  'APPLE_CERTIFICATE_PASSWORD',
  'APPLE_API_KEY_P8',
  'APPLE_PASSWORD',
];

const WINDOWS_SECRET_ENV_VARS = [
  'WINDOWS_CERTIFICATE',
  'WINDOWS_CERTIFICATE_PASSWORD',
  'WINDOWS_SIGN_COMMAND',
];

export { assertTagMatchesVersion, assertVersionsSynced, readDesktopVersions } from './release-version.mjs';
export { writeSha256File };

export function hasUpdaterSigningKey(env = process.env) {
  const key = typeof env?.TAURI_SIGNING_PRIVATE_KEY === 'string' ? env.TAURI_SIGNING_PRIVATE_KEY.trim() : '';
  const keyPath =
    typeof env?.TAURI_SIGNING_PRIVATE_KEY_PATH === 'string' ? env.TAURI_SIGNING_PRIVATE_KEY_PATH.trim() : '';
  return Boolean(key || (keyPath && existsSync(keyPath)));
}

/**
 * Validate updater signing configuration before compiling or signing desktop artifacts:
 * - Always validates any configured public key (`PI_N_UPDATER_PUBKEY`,
 *   `TAURI_UPDATER_PUBKEY`, or `plugins.updater.pubkey` in `tauri.conf.json`).
 * - When `TAURI_SIGNING_PRIVATE_KEY` is present, requires a valid matching public key
 *   AND cryptographically verifies that the private key matches the configured public key
 *   before spending time compiling or bundling.
 * - When `TAURI_SIGNING_PRIVATE_KEY` is absent, explicitly permits unsigned installer-only builds.
 */
export function validateUpdaterSigningConfig({
  env = process.env,
  tauriConfPath = join(root, 'src-tauri', 'tauri.conf.json'),
} = {}) {
  const checked = validateUpdaterSigningEnvironment({ env, tauriConfPath });
  return {
    signingEnabled: checked.signingEnabled,
    pubkey: checked.pubkey,
    pubkeySource: checked.pubkeySource,
    keyIdHex: checked.keyIdHex,
    keypairVerified: checked.keypairVerified,
  };
}

export function verifySignedUpdaterArtifact(artifactPath, sigPath, { pubkey, version }) {
  if (!existsSync(sigPath) || !readFileSync(sigPath, 'utf8').trim()) {
    throw new Error(`Expected Tauri updater signature file was not created: ${sigPath}`);
  }
  if (!pubkey) {
    throw new Error(
      `Cannot verify updater signature ${basename(sigPath)} without a configured updater public key.`,
    );
  }
  return verifyMinisignSignatureAgainstPayload({
    payloadBytes: readFileSync(artifactPath),
    signatureText: readFileSync(sigPath, 'utf8'),
    pubkeyText: pubkey,
    expectedVersion: version,
    label: basename(sigPath),
  });
}

export function sanitizedBuildEnv(
  baseEnv = process.env,
  { allowUpdaterSigning = false, allowAppleSigning = false, allowWindowsSigning = false } = {},
) {
  const env = { ...baseEnv };
  if (!allowUpdaterSigning) {
    for (const key of UPDATER_SECRET_ENV_VARS) delete env[key];
  } else {
    for (const key of UPDATER_SECRET_ENV_VARS) {
      if (typeof env[key] === 'string' && !env[key].trim()) {
        delete env[key];
      }
    }
  }
  if (!allowAppleSigning) {
    for (const key of APPLE_SECRET_ENV_VARS) delete env[key];
    delete env.APPLE_SIGNING_IDENTITY;
  }
  if (!allowWindowsSigning) {
    for (const key of WINDOWS_SECRET_ENV_VARS) delete env[key];
  }
  return env;
}

export function resolveWindowsSigningConfig(env = process.env) {
  const inspected = inspectWindowsSigningEnv(env);
  if (inspected.errors.length > 0) {
    throw new Error(inspected.errors.join(' '));
  }
  if (inspected.mode === 'sign-command') {
    return {
      mode: 'sign-command',
      signCommand: parseWindowsSignCommand(env.WINDOWS_SIGN_COMMAND),
      timestampUrl: inspected.timestampUrl,
    };
  }
  if (inspected.mode === 'thumbprint') {
    const thumbprint = env.WINDOWS_CERTIFICATE_THUMBPRINT.trim()
      .replace(/[\s:]+/g, '')
      .toUpperCase();
    return {
      mode: 'thumbprint',
      certificateThumbprint: thumbprint,
      thumbprintPreview: inspected.thumbprintPreview,
      digestAlgorithm: 'sha256',
      timestampUrl: inspected.timestampUrl || DEFAULT_WINDOWS_TIMESTAMP_URL,
      tsp: true,
    };
  }
  if (inspected.mode === 'pfx') {
    return {
      mode: 'pfx',
      certificate: env.WINDOWS_CERTIFICATE.replace(/\s+/g, ''),
      password: env.WINDOWS_CERTIFICATE_PASSWORD,
      timestampUrl: inspected.timestampUrl,
    };
  }
  return null;
}

/**
 * Build the `--config` JSON override passed to `tauri build`:
 * - Always disables `beforeBuildCommand` (staging already ran) and `createUpdaterArtifacts`
 *   (we sign updater payloads explicitly after native code-signing/notarization).
 * - Embeds any resolved updater public key into `plugins.updater.pubkey` so both
 *   `tauri::generate_context!()` and `option_env!("PI_N_UPDATER_PUBKEY")` agree.
 * - On Windows, injects optional Authenticode signing config (`certificateThumbprint` or
 *   `signCommand`) so `Pi^n.exe` and the NSIS `-setup.exe` are Authenticode-signed
 *   before the Tauri updater minisign signature is computed over the final `.exe`.
 */
export function buildTauriConfigOverride({ pubkey = null, windowsSigning = null } = {}) {
  const override = {
    build: { beforeBuildCommand: '' },
    bundle: { createUpdaterArtifacts: false },
  };
  if (pubkey) {
    override.plugins = {
      updater: {
        pubkey,
      },
    };
  }
  if (windowsSigning) {
    if (windowsSigning.mode === 'pfx') {
      throw new Error('Windows PFX signing must be imported into a certificate thumbprint before building the Tauri config.');
    }
    if (windowsSigning.mode === 'sign-command') {
      override.bundle.windows = {
        signCommand: windowsSigning.signCommand,
      };
    } else if (windowsSigning.mode === 'thumbprint') {
      override.bundle.windows = {
        certificateThumbprint: windowsSigning.certificateThumbprint,
        digestAlgorithm: windowsSigning.digestAlgorithm ?? 'sha256',
        timestampUrl: windowsSigning.timestampUrl ?? DEFAULT_WINDOWS_TIMESTAMP_URL,
        tsp: windowsSigning.tsp ?? true,
      };
    }
  }
  return override;
}

export function resolveMacosNotarizationConfig(
  env = process.env,
  signingIdentity = env?.APPLE_SIGNING_IDENTITY || '-',
) {
  const normalizedIdentity = typeof signingIdentity === 'string' ? signingIdentity.trim() : '';
  if (!normalizedIdentity || normalizedIdentity === '-') {
    return null;
  }

  const apiKey = typeof env?.APPLE_API_KEY === 'string' ? env.APPLE_API_KEY.trim() : '';
  const apiIssuer = typeof env?.APPLE_API_ISSUER === 'string' ? env.APPLE_API_ISSUER.trim() : '';
  const apiKeyPath = typeof env?.APPLE_API_KEY_PATH === 'string' ? env.APPLE_API_KEY_PATH.trim() : '';
  if (apiKey && apiIssuer && apiKeyPath && existsSync(apiKeyPath)) {
    return { mode: 'api-key', keyId: apiKey, issuer: apiIssuer, keyPath: apiKeyPath };
  }

  const appleId = typeof env?.APPLE_ID === 'string' ? env.APPLE_ID.trim() : '';
  const applePassword = typeof env?.APPLE_PASSWORD === 'string' ? env.APPLE_PASSWORD.trim() : '';
  const teamId = typeof env?.APPLE_TEAM_ID === 'string' ? env.APPLE_TEAM_ID.trim() : '';
  if (appleId && applePassword && teamId) {
    return { mode: 'apple-id', appleId, password: applePassword, teamId };
  }

  return null;
}

export function desktopArtifactNames(target, version) {
  const normalizedVersion = String(version).trim().replace(/^v/i, '');
  if (target.platform === 'darwin') {
    const archLabel = target.arch === 'arm64' ? 'aarch64' : 'x64';
    const installerName = `Pi-n_${normalizedVersion}_${archLabel}.dmg`;
    const updaterName = `Pi-n_${normalizedVersion}_${archLabel}.app.tar.gz`;
    return {
      installerName,
      updaterName,
      signatureName: `${updaterName}.sig`,
    };
  }
  const installerName = `Pi-n_${normalizedVersion}_x64-setup.exe`;
  return {
    installerName,
    updaterName: installerName,
    signatureName: `${installerName}.sig`,
  };
}

function tauriCliEntry(installationRoot = root) {
  return resolveTauriCliEntry(installationRoot);
}

function runTauriCli(args, { env, cwd = root } = {}) {
  const { command, prefixArgs } = tauriCliEntry(root);
  execFileSync(command, [...prefixArgs, ...args], {
    cwd,
    env,
    stdio: 'inherit',
  });
}

export function tauriTargetBundleDir(target, env = process.env) {
  const base = env.CARGO_TARGET_DIR
    ? resolve(root, env.CARGO_TARGET_DIR)
    : join(root, 'src-tauri', 'target');
  // Match the `--target` argument we pass to Tauri. Do not probe the folder:
  // callers need this path before starting the build to clear stale bundles.
  return usesExplicitTarget(target, env)
    ? join(base, target.rustTriple, 'release', 'bundle')
    : join(base, 'release', 'bundle');
}

export const MACOS_DMG_FORMAT = 'ULMO';

const TRANSIENT_HDIUTIL_ERROR_RE =
  /resource busy|temporarily unavailable|couldn'?t unmount|device busy/i;

function formatFileSizeMb(filePath) {
  return `${(statSync(filePath).size / (1024 * 1024)).toFixed(1)} MB`;
}

function defaultSleep(ms) {
  return new Promise(resolveTimer => setTimeout(resolveTimer, ms));
}

function execHdiutil(args) {
  const output = execFileSync('hdiutil', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (output) process.stdout.write(output);
  return output;
}

/**
 * Run `hdiutil create` with exponential backoff for transient macOS
 * `Resource busy` / `diskimages-helper` / Spotlight contention on CI runners.
 */
export async function runHdiutilCreateWithRetry(
  args,
  dmgPath,
  {
    maxAttempts = 5,
    baseDelayMs = 3000,
    run = execHdiutil,
    sleep = defaultSleep,
    cleanup = targetPath => rmSync(targetPath, { force: true }),
    log = message => console.warn(message),
  } = {},
) {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    cleanup(dmgPath);
    try {
      return run(args);
    } catch (error) {
      const stderrText =
        typeof error?.stderr === 'string'
          ? error.stderr
          : Buffer.isBuffer(error?.stderr)
            ? error.stderr.toString('utf8')
            : '';
      const stdoutText =
        typeof error?.stdout === 'string'
          ? error.stdout
          : Buffer.isBuffer(error?.stdout)
            ? error.stdout.toString('utf8')
            : '';
      const combined = `${stderrText}\n${stdoutText}\n${error?.message ?? ''}`;
      if (stderrText) process.stderr.write(stderrText);
      const isTransient = TRANSIENT_HDIUTIL_ERROR_RE.test(combined);
      if (!isTransient || attempt >= maxAttempts) {
        throw error;
      }
      const delayMs = baseDelayMs * 2 ** (attempt - 1);
      log(
        `[desktop:build] hdiutil create hit transient busy error (attempt ${attempt}/${maxAttempts}); retrying in ${delayMs}ms...`,
      );
      await sleep(delayMs);
    }
  }
}

function detachStaleMacosVolume(volumeName) {
  const mountPath = `/Volumes/${volumeName}`;
  if (!existsSync(mountPath)) return;
  try {
    execFileSync('hdiutil', ['detach', mountPath, '-force'], { stdio: 'ignore' });
  } catch {
    // Best-effort cleanup before retrying hdiutil create.
  }
}

async function createSignedDmg(appPath, dmgPath, signingIdentity, productName = 'Pi^n') {
  const staging = mkdtempSync(join(tmpdir(), 'pi-n-dmg-'));
  try {
    cpSync(appPath, join(staging, `${productName}.app`), { recursive: true, verbatimSymlinks: true });
    symlinkSync('/Applications', join(staging, 'Applications'));
    mkdirSync(dirname(dmgPath), { recursive: true });
    await runHdiutilCreateWithRetry(
      ['create', '-volname', productName, '-srcfolder', staging, '-ov', '-format', MACOS_DMG_FORMAT, dmgPath],
      dmgPath,
      {
        cleanup: targetPath => {
          rmSync(targetPath, { force: true });
          detachStaleMacosVolume(productName);
        },
      },
    );
    if (signingIdentity && signingIdentity !== '-') {
      execFileSync(
        'codesign',
        ['--force', '--timestamp', '--sign', signingIdentity, dmgPath],
        { stdio: 'inherit' },
      );
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/**
 * Package a signed (and optionally stapled) macOS `.app` bundle into the exact
 * tar.gz layout expected by `tauri-plugin-updater` (`Pi^n.app/Contents/...`,
 * without leading `./` and without AppleDouble `._*` resource forks).
 */
export function createMacosUpdaterTarball(appPath, tarballPath) {
  mkdirSync(dirname(tarballPath), { recursive: true });
  rmSync(tarballPath, { force: true });
  execFileSync(
    'tar',
    ['-czf', tarballPath, '-C', dirname(appPath), basename(appPath)],
    {
      env: { ...process.env, COPYFILE_DISABLE: '1', GZIP: '-9' },
      stdio: 'inherit',
    },
  );
  return tarballPath;
}

function notarytoolAuthArgs(notarizationConfig) {
  if (notarizationConfig.mode === 'api-key') {
    return [
      '--key',
      notarizationConfig.keyPath,
      '--key-id',
      notarizationConfig.keyId,
      '--issuer',
      notarizationConfig.issuer,
    ];
  }
  return [
    '--apple-id',
    notarizationConfig.appleId,
    '--team-id',
    notarizationConfig.teamId,
    '--password',
    notarizationConfig.password,
  ];
}

function submitToNotarytool(submissionPath, notarizationConfig) {
  const authArgs = notarytoolAuthArgs(notarizationConfig);
  const args = ['notarytool', 'submit', submissionPath, '--wait', '--output-format', 'json', ...authArgs];
  const raw = execFileSync('xcrun', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Fall back to printing raw output if Apple changed formatting.
  }
  if (!parsed) {
    console.log(raw);
    return;
  }
  console.log(
    `[desktop:build] Apple notarization result for ${basename(submissionPath)}: status=${parsed.status} id=${parsed.id}`,
  );
  if (parsed.status !== 'Accepted') {
    let details = '';
    if (parsed.id) {
      try {
        details = execFileSync('xcrun', ['notarytool', 'log', parsed.id, ...authArgs], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }).trim();
      } catch {
        // Ignore secondary log fetch errors; primary status error still fails the build.
      }
    }
    throw new Error(
      `Apple notarization failed for ${basename(submissionPath)} (status=${parsed.status}, id=${parsed.id ?? 'unknown'}).${details ? `\n${details}` : ''}`,
    );
  }
}

function notarizeAndStapleMacosApp(appPath, notarizationConfig) {
  const tempDir = mkdtempSync(join(tmpdir(), 'pi-n-notarize-'));
  const zipPath = join(tempDir, `${basename(appPath)}.zip`);
  try {
    console.log(`[desktop:build] Notarizing ${basename(appPath)} (${notarizationConfig.mode})...`);
    execFileSync('ditto', ['-c', '-k', '--keepParent', appPath, zipPath], { stdio: 'inherit' });
    submitToNotarytool(zipPath, notarizationConfig);
    console.log(`[desktop:build] Stapling notarization ticket to ${basename(appPath)}...`);
    execFileSync('xcrun', ['stapler', 'staple', appPath], { stdio: 'inherit' });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function notarizeAndStapleMacosDmg(dmgPath, notarizationConfig) {
  console.log(`[desktop:build] Notarizing ${basename(dmgPath)} (${notarizationConfig.mode})...`);
  submitToNotarytool(dmgPath, notarizationConfig);
  console.log(`[desktop:build] Stapling notarization ticket to ${basename(dmgPath)}...`);
  execFileSync('xcrun', ['stapler', 'staple', dmgPath], { stdio: 'inherit' });
}

function signUpdaterArtifact(artifactPath, version, baseEnv, pubkey) {
  const sigPath = `${artifactPath}.sig`;
  rmSync(sigPath, { force: true });
  const signEnv = toolchainEnv(sanitizedBuildEnv(baseEnv, { allowUpdaterSigning: true }));
  console.log(`[desktop:build] Signing Tauri updater artifact ${basename(artifactPath)} for v${version}...`);
  runTauriCli(['signer', 'sign', '--app-version', version, artifactPath], {
    cwd: root,
    env: signEnv,
  });
  const verified = verifySignedUpdaterArtifact(artifactPath, sigPath, { pubkey, version });
  console.log(
    `[desktop:build] Verified ${basename(sigPath)} against configured public key ${verified.keyIdHex} (v${verified.signedVersion}).`,
  );
  return sigPath;
}

export function locateWindowsNsisInstaller(nsisDir, expectedName, version) {
  const exact = join(nsisDir, expectedName);
  if (existsSync(exact)) return exact;
  if (!existsSync(nsisDir)) {
    throw new Error(`Windows NSIS bundle directory does not exist: ${nsisDir}`);
  }
  // Tauri names the raw bundle after productName (e.g. Pi^n_2.8.9_x64-setup.exe).
  // Narrow the fallback to this version's setup suffix so stale installers
  // from earlier builds are never mistaken for this build's output.
  const suffix = `_${version}_x64-setup.exe`.toLowerCase();
  const candidates = readdirSync(nsisDir).filter(name => name.toLowerCase().endsWith(suffix));
  if (candidates.length === 1) {
    return join(nsisDir, candidates[0]);
  }
  throw new Error(
    `Could not uniquely locate Windows NSIS installer in ${nsisDir} (expected ${expectedName}; found: ${candidates.join(', ') || 'none'}).`,
  );
}

export function exportDesktopArtifacts(outputDir, { installerPath, updaterPath, signaturePath, names, verification }) {
  const resolvedOut = resolve(outputDir);
  mkdirSync(resolvedOut, { recursive: true });
  const staging = mkdtempSync(join(resolvedOut, '.pi-n-export-'));
  const artifacts = [[installerPath, names.installerName]];
  if (updaterPath && updaterPath !== installerPath) artifacts.push([updaterPath, names.updaterName]);
  const filenames = [];
  try {
    for (const [source, name] of artifacts) {
      const staged = join(staging, name);
      cpSync(source, staged);
      if (verification && sha256File(staged) !== verification.artifacts[source === installerPath ? 0 : 1].sha256) {
        throw new Error('Export differs from verified desktop artifact: ' + name);
      }
      writeSha256File(staged);
      filenames.push(name, `${name}.sha256`);
    }
    if (signaturePath) {
      cpSync(signaturePath, join(staging, names.signatureName));
      filenames.push(names.signatureName);
    }
    // Replace each finished file directly. A locked destination must keep its old copy.
    for (const name of filenames) {
      renameSync(join(staging, name), join(resolvedOut, name));
    }
    // Remove only obsolete siblings owned by this target and version.
    if (!signaturePath) rmSync(join(resolvedOut, names.signatureName), { force: true });
    if (!updaterPath && names.updaterName !== names.installerName) {
      rmSync(join(resolvedOut, names.updaterName), { force: true });
      rmSync(join(resolvedOut, `${names.updaterName}.sha256`), { force: true });
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  const outputFiles = filenames.map(name => join(resolvedOut, name));

  console.log(
    `[desktop:build] Exported ${outputFiles.length} artifact file(s) to ${resolvedOut}: ${outputFiles.map(file => basename(file)).join(', ')}`,
  );
  return outputFiles;
}

export async function buildDesktopBundle({
  targetSpec = null,
  skipStage = false,
  skipBuild = false,
  verifyTag = null,
  outputDir = null,
  proofPath = null,
  explicitNodeBinary = process.env.PI_N_DESKTOP_NODE_BINARY || null,
  signingIdentity = process.env.APPLE_SIGNING_IDENTITY || '-',
  env: baseEnv = process.env,
} = {}) {
  const version = assertVersionsSynced(root);
  if (verifyTag) {
    assertTagMatchesVersion(verifyTag, version);
  }
  const target = resolveDesktopTarget(targetSpec);
  if (target.platform !== process.platform) {
    throw new Error(
      `Target ${target.id} requires building on ${target.platform} (current host: ${process.platform}).`,
    );
  }

  const normalizedIdentity = typeof signingIdentity === 'string' && signingIdentity.trim()
    ? signingIdentity.trim()
    : '-';
  const buildEnv = target.platform === 'darwin'
    ? macosDesktopToolchainEnv(sanitizedBuildEnv(baseEnv))
    : toolchainEnv(sanitizedBuildEnv(baseEnv));
  if (target.platform === 'darwin' && buildEnv.SDKROOT) {
    console.log(
      `[desktop:build] Using macOS compatibility SDK (${buildEnv.SDKROOT}) so UIDesignRequiresCompatibility remains active on macOS 26/27.`,
    );
  }
  const updaterSigning = validateUpdaterSigningConfig({
    env: baseEnv,
    tauriConfPath: join(root, 'src-tauri', 'tauri.conf.json'),
  });
  const updaterSigningEnabled = updaterSigning.signingEnabled;
  if (updaterSigning.pubkey) {
    // Ensure the compiled desktop binary embeds the exact validated public key via
    // both `option_env!("PI_N_UPDATER_PUBKEY")` in `src-tauri/src/updater/mod.rs` and
    // Tauri's `--config` override below.
    buildEnv.PI_N_UPDATER_PUBKEY = updaterSigning.pubkey;
  }
  let windowsSigning = target.platform === 'win32' ? resolveWindowsSigningConfig(baseEnv) : null;
  const names = desktopArtifactNames(target, version);

  if (updaterSigningEnabled) {
    console.log(
      `[desktop:build] Tauri updater signing enabled (key ID ${updaterSigning.keyIdHex}, pubkey source: ${updaterSigning.pubkeySource}).`,
    );
  } else {
    console.log(
      `[desktop:build] Tauri updater signing disabled (unsigned installer-only mode; embedded pubkey: ${updaterSigning.keyIdHex ? `${updaterSigning.keyIdHex} from ${updaterSigning.pubkeySource}` : 'none'}).`,
    );
  }

  let fresh;
  if (!skipStage) {
    const stage = await stageDesktopResources({
      targetSpec: target.id,
      skipBuild,
      explicitNodeBinary,
      env: buildEnv,
    });
    fresh = stage.files;
  }
  const inputs = desktopBuildInputs(target, version, { env: buildEnv, fresh, explicitNodeBinary });

  const configTempDir = mkdtempSync(join(tmpdir(), 'pi-n-tauri-config-'));
  const tauriConfigOverridePath = join(configTempDir, 'tauri.override.json');
  let windowsSigningCleanup = () => {};

  try {
    if (windowsSigning?.mode === 'pfx') {
      const imported = importWindowsPfxCertificate(windowsSigning, baseEnv);
      windowsSigningCleanup = imported.cleanup;
      windowsSigning = {
        mode: 'thumbprint',
        certificateThumbprint: imported.thumbprint,
        thumbprintPreview: `${imported.thumbprint.slice(0, 8)}...${imported.thumbprint.slice(-4)}`,
        digestAlgorithm: 'sha256',
        timestampUrl: windowsSigning.timestampUrl || DEFAULT_WINDOWS_TIMESTAMP_URL,
        tsp: true,
      };
    }
    const tauriConfigOverrideObj = buildTauriConfigOverride({
      pubkey: updaterSigning.pubkey,
      windowsSigning,
    });
    writeFileSync(tauriConfigOverridePath, `${JSON.stringify(tauriConfigOverrideObj, null, 2)}\n`, {
      mode: 0o600,
    });
    if (target.platform === 'darwin') {
      // Build Pi^n.app first without Tauri's raw codesign pass, then apply
      // inside-out nested Mach-O signing (Node, pi-n, native addons), optional
      // Apple notarization/stapling, and finally package `.dmg` + optional updater `.app.tar.gz`.
      const args = ['build', '--bundles', 'app', '--config', tauriConfigOverridePath];
      if (usesExplicitTarget(target, buildEnv)) {
        args.push('--target', target.rustTriple);
      }
      console.log(`[desktop:build] Building macOS .app bundle for ${target.id}...`);
      runTauriCli(args, { cwd: root, env: buildEnv });

      const bundleDir = tauriTargetBundleDir(target, buildEnv);
      const tauriConf = JSON.parse(readFileSync(join(root, 'src-tauri', 'tauri.conf.json'), 'utf8'));
      const productName = tauriConf.productName || 'Pi^n';
      const appPath = join(bundleDir, 'macos', `${productName}.app`);
      // Nested signing changes Node, Rust, native Pi modules and the Pi seal.
      // Check the unsigned resources now and compare the signed app byte for
      // byte with BOTH delivery formats after notarization.
      compareResourceTrees(inputs, under(inventory(appPath), 'Contents/Resources/'));
      signMacosAppBundle(appPath, { identity: normalizedIdentity });

      const notarizationConfig = resolveMacosNotarizationConfig(baseEnv, normalizedIdentity);
      if (notarizationConfig) {
        notarizeAndStapleMacosApp(appPath, notarizationConfig);
      } else if (normalizedIdentity === '-') {
        console.log(
          '[desktop:build] APPLE_SIGNING_IDENTITY is not set; using ad-hoc macOS signing and skipping Apple notarization.',
        );
      } else {
        console.log(
          '[desktop:build] Apple notarization credentials are not configured; skipping macOS notarization.',
        );
      }

      const dmgPath = join(bundleDir, 'dmg', names.installerName);
      console.log(`[desktop:build] Creating macOS .dmg installer at ${dmgPath} (${MACOS_DMG_FORMAT})...`);
      await createSignedDmg(appPath, dmgPath, normalizedIdentity, productName);
      if (notarizationConfig) {
        notarizeAndStapleMacosDmg(dmgPath, notarizationConfig);
      }
      console.log(`[desktop:build] Built ${dmgPath} (${formatFileSizeMb(dmgPath)})`);

      let updaterPath = null;
      let signaturePath = null;
      if (updaterSigningEnabled) {
        updaterPath = join(bundleDir, 'macos', names.updaterName);
        console.log(`[desktop:build] Creating macOS updater archive at ${updaterPath}...`);
        createMacosUpdaterTarball(appPath, updaterPath);
        console.log(`[desktop:build] Built ${updaterPath} (${formatFileSizeMb(updaterPath)})`);
        signaturePath = signUpdaterArtifact(updaterPath, version, baseEnv, updaterSigning.pubkey);
      } else {
        console.log(
          `[desktop:build] TAURI_SIGNING_PRIVATE_KEY is not set; skipping Tauri updater archive/signature generation for ${target.id}.`,
        );
      }

      const verification = verifyBuiltPackages({
        target, version, installerPath: dmgPath, updaterPath, bundleDir, inputs, appPath, proofPath,
      });
      const outputFiles = outputDir
        ? exportDesktopArtifacts(outputDir, { installerPath: dmgPath, updaterPath, signaturePath, names, verification })
        : [];
      return {
        target,
        version,
        appPath,
        verification,
        installerPath: dmgPath,
        updaterPath,
        signaturePath,
        outputFiles,
      };
    }

    // Windows NSIS `.exe` bundle.
    if (windowsSigning?.mode === 'thumbprint') {
      console.log(
        `[desktop:build] Windows Authenticode signing enabled via certificate thumbprint (${windowsSigning.thumbprintPreview}, SHA-256 + RFC 3161 timestamp ${windowsSigning.timestampUrl}).`,
      );
    } else if (windowsSigning?.mode === 'sign-command') {
      console.log('[desktop:build] Windows Authenticode signing enabled via custom WINDOWS_SIGN_COMMAND.');
    } else {
      console.log(
        '[desktop:build] Optional Windows Authenticode signing is not configured; NSIS installer will be unsigned (Windows SmartScreen warnings expected on downloaded builds).',
      );
    }
    const args = ['build', '--bundles', 'nsis', '--config', tauriConfigOverridePath];
    if (usesExplicitTarget(target, buildEnv)) {
      args.push('--target', target.rustTriple);
    }
    const bundleDir = tauriTargetBundleDir(target, buildEnv);
    const nsisDir = join(bundleDir, 'nsis');
    if (existsSync(nsisDir)) {
      for (const name of readdirSync(nsisDir)) {
        if (/\.(exe|sig)$/i.test(name)) rmSync(join(nsisDir, name), { force: true });
      }
    }
    console.log(`[desktop:build] Building Windows NSIS installer for ${target.id}...`);
    runTauriCli(args, { cwd: root, env: buildEnv });
    const productName = JSON.parse(readFileSync(join(root, 'src-tauri', 'tauri.conf.json'), 'utf8')).productName || 'Pi^n';
    const rawInstallerName = `${productName}_${version}_x64-setup.exe`;
    const installerPath = locateWindowsNsisInstaller(nsisDir, rawInstallerName, version);
    console.log(`[desktop:build] Built Windows NSIS installer at ${installerPath} (${formatFileSizeMb(installerPath)})`);

    let updaterPath = null;
    let signaturePath = null;
    if (updaterSigningEnabled) {
      updaterPath = installerPath;
      signaturePath = signUpdaterArtifact(installerPath, version, baseEnv, updaterSigning.pubkey);
    } else {
      console.log(
        `[desktop:build] TAURI_SIGNING_PRIVATE_KEY is not set; skipping Tauri updater signature generation for ${target.id}.`,
      );
    }

    const verification = verifyBuiltPackages({ target, version, installerPath, updaterPath, bundleDir, inputs, proofPath });
    const outputFiles = outputDir
      ? exportDesktopArtifacts(outputDir, { installerPath, updaterPath, signaturePath, names, verification })
      : [];
    return {
      target,
      version,
      installerDir: nsisDir,
      verification,
      installerPath,
      updaterPath,
      signaturePath,
      outputFiles,
    };
  } finally {
    rmSync(configTempDir, { recursive: true, force: true });
    windowsSigningCleanup();
  }
}

function parseCliArgs(argv) {
  const options = {
    targetSpec: null,
    skipStage: false,
    skipBuild: false,
    verifyTag: null,
    outputDir: null,
    explicitNodeBinary: process.env.PI_N_DESKTOP_NODE_BINARY || null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--target' && argv[i + 1]) {
      options.targetSpec = argv[++i];
    } else if (arg === '--skip-stage') {
      options.skipStage = true;
    } else if (arg === '--skip-build') {
      options.skipBuild = true;
    } else if (arg === '--verify-tag' && argv[i + 1]) {
      options.verifyTag = argv[++i];
    } else if (arg === '--output-dir' && argv[i + 1]) {
      options.outputDir = argv[++i];
    } else if (arg === '--proof' && argv[i + 1]) {
      options.proofPath = argv[++i];
    } else if (arg === '--node-binary' && argv[i + 1]) {
      options.explicitNodeBinary = argv[++i];
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/desktop-build.mjs [--target macos-arm64|macos-x64|windows-x64] [--skip-stage] [--skip-build] [--verify-tag <tag>] [--output-dir <dir>] [--proof <new-receipt.json>] [--node-binary <path>]',
      );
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
    await buildDesktopBundle(options);
  } catch (error) {
    console.error(`[desktop:build] ${error.message}`);
    process.exitCode = 1;
  }
}
