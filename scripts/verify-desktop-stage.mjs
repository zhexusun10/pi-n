#!/usr/bin/env node
// Validate that desktop:stage output matches this checkout before Tauri
// bundles resources. Runs from tauri.conf.json beforeBuildCommand so a direct
// `npm run tauri build` cannot silently package missing or stale runtime files.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { root } from './ensure-deps.mjs';
import { desktopBuildInputs, resolveDesktopTarget } from './desktop-stage.mjs';

const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const triple = process.env.TAURI_ENV_TARGET_TRIPLE?.trim() || null;
const target = resolveDesktopTarget(triple);
desktopBuildInputs(target, version, { explicitNodeBinary: process.env.PI_N_DESKTOP_NODE_BINARY });
console.log(`[desktop:stage] Verified build inputs only for Pi^n ${version} (${target.id}). Final package pending; use npm run desktop:build.`);
