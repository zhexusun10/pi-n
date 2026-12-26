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
  const apiVersion = generated.match(/^export const BROWSER_API_MEDIA_TYPE = "application\/vnd\.pi-n\.v\d+\.(.+)\+json";$/m)?.[1];
  if (apiVersion !== versions.packageJson) {
    throw new Error(`Browser API version mismatch. Run npm run api:generate for ${versions.packageJson} before tagging.`);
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
