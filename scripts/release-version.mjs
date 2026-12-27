// Release preflight runs before npm installation and Pi submodule checkout.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeVersion } from './desktop-updater-manifest.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

export function readDesktopVersions(installationRoot = root) {
  const pkgVersion = JSON.parse(readFileSync(join(installationRoot, 'package.json'), 'utf8')).version;
  const tauriConf = JSON.parse(readFileSync(join(installationRoot, 'src-tauri', 'tauri.conf.json'), 'utf8'));
  const cargoToml = readFileSync(join(installationRoot, 'src-tauri', 'Cargo.toml'), 'utf8');
  const cargoMatch = cargoToml.match(/^version\s*=\s*"([^"]+)"/m);
  const cargoVersion = cargoMatch?.[1] ?? null;
  return {
    packageJson: pkgVersion,
    tauriConf: tauriConf.version,
    cargoToml: cargoVersion,
  };
}

export function assertVersionsSynced(installationRoot = root) {
  const versions = readDesktopVersions(installationRoot);
  if (
    !versions.packageJson ||
    versions.packageJson !== versions.tauriConf ||
    versions.packageJson !== versions.cargoToml
  ) {
    throw new Error(
      `Desktop version mismatch: package.json=${versions.packageJson}, tauri.conf.json=${versions.tauriConf}, src-tauri/Cargo.toml=${versions.cargoToml}`,
    );
  }
  const generated = readFileSync(join(installationRoot, 'src/services/apiContract.generated.ts'), 'utf8');
  // The protocol is a wire property, not a release number. The sidecar
  // checks the desktop release separately before opening any application data.
  const major = generated.match(/^export const API_MAJOR = ([1-9]\d*);$/m)?.[1];
  const id = generated.match(/^export const API_CONTRACT_ID = "([a-f0-9]{64})";$/m)?.[1];
  const media = generated.match(/^export const BROWSER_API_MEDIA_TYPE = "([^"]+)";$/m)?.[1];
  const reviewed = readFileSync(join(installationRoot, 'api-contract.lock'), 'utf8').trim();
  if (!major || !id || media !== `application/vnd.pi-n.v${major}.${id}+json` || media !== reviewed) {
    throw new Error('Browser API contract mismatch. Run npm run api:generate and review api-contract.lock before tagging.');
  }
  const host = readFileSync(join(installationRoot, 'engine/contracts/execution.generated.ts'), 'utf8');
  const binding = host.match(/^export const HOST_BINDING = "([^"]+)";$/m)?.[1];
  if (!binding || !/^execution\.v1\.[a-f0-9]{64}:transcript\.v1\.[a-f0-9]{64}:session\.v1\.[a-f0-9]{64}$/.test(binding) ||
      binding !== readFileSync(join(installationRoot, 'execution-contract.lock'), 'utf8').trim()) {
    throw new Error('Execution contract mismatch. Run npm run api:generate and review execution-contract.lock before tagging.');
  }
  return versions.packageJson;
}

export function assertTagMatchesVersion(tag, expectedVersion) {
  const cleanedTag = String(tag ?? '').trim();
  if (!cleanedTag) {
    throw new Error('Release tag must not be empty.');
  }
  const normalizedTagVersion = cleanedTag.replace(/^v/i, '');
  const normalizedExpected = String(expectedVersion ?? '').trim().replace(/^v/i, '');
  if (!normalizedExpected || normalizedTagVersion !== normalizedExpected) {
    throw new Error(
      `Release tag "${cleanedTag}" (version ${normalizedTagVersion}) does not match synced desktop version "${normalizedExpected}". Update package.json, src-tauri/tauri.conf.json, and src-tauri/Cargo.toml before tagging.`,
    );
  }
  return normalizedExpected;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const tag = process.argv[2];
  assertTagMatchesVersion(tag, assertVersionsSynced());
  normalizeVersion(tag);
}
