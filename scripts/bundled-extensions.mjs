// These packages are installed at the Pi^n root, not by pi:setup.
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { publicPackages, declarations, privatePackages } from '../engine/extension-manifest.mjs';

// A2A runs in private Graph copies too. Only public launchers need ACP and Radius.
export const bundledExtensions = declarations.filter(item => item.npm);
export const bundledExtensionNames = [...bundledExtensions.map(item => item.name), ...privatePackages];
export { publicPackages };

export function missingBundledExtensions(root, { publicLauncher = false } = {}) {
  const project = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const { packages } = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  // Transport dependencies can be transitive (jose). Check the lock without
  // resolving package exports or importing any entry point.
  const transports = publicLauncher ? [...privatePackages, ...publicPackages] : privatePackages;
  const inputs = [...declarations, ...transports.map(name => ({ name, npm: true }))];
  return inputs.filter(({ name, entry, npm }) => {
    try {
      if (!npm) return !statSync(join(root, 'engine', entry)).isFile();
      const directory = join(root, 'node_modules', name);
      const installed = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
      const version = packages[`node_modules/${name}`]?.version;
      if (!version || installed.name !== name || installed.version !== version) return true;
      return entry && (version !== project.dependencies[name] || !statSync(join(directory, entry)).isFile());
    } catch {
      return true;
    }
  }).map(({ name }) => name);
}

export function verifyBundledExtensions(root, options) {
  const missing = missingBundledExtensions(root, options);
  if (missing.length) {
    throw new Error(`Bundled Pi extensions are missing or outdated (${missing.join(', ')}); run npm ci --ignore-scripts in ${root}, then restart Pi^n`);
  }
}
