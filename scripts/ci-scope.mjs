import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const documentation = /^(?:README(?:\.zh-CN)?|CONTRIBUTING|SECURITY|docs\/.+)\.md$/;
const gallery = /^(?:assets\/(?:(?:macos|windows)\/)?readme-[^/]+\.webp|assets\/token-usage-pi-n(?:-zh)?\.png)$/;
const frontend = /^(?:src\/.+\.(?:tsx?|css)|scripts\/[^/]+-ui\.test\.mjs|index\.html|CHANGELOG\.md)$/;

export function scopeForPaths(paths) {
  if (!paths.length) return 'native';
  const changes = paths.filter(path => !documentation.test(path) && !gallery.test(path));
  if (!changes.length) return 'docs';
  // Generated frontend bindings must still be checked against Rust.
  return changes.every(path => frontend.test(path) && !path.endsWith('.generated.ts')) ? 'frontend' : 'native';
}

function changedPaths() {
  const run = (command, ...args) => execFileSync(command, args, { encoding: 'utf8' });
  // A PR checkout is its test merge. On main, include changes from any
  // cancelled or failed pushes, not just the tip of this push.
  const pr = process.env.GITHUB_EVENT_NAME === 'pull_request';
  const runs = `repos/${process.env.GITHUB_REPOSITORY}/actions/workflows/planner-source.yml/runs`;
  const base = pr ? process.env.PR_BASE : run('gh', 'api',
    `${runs}?branch=main&event=push&status=success&per_page=1`, '--jq', '.workflow_runs[0].head_sha // empty').trim();
  if (!/^[a-f0-9]{40}$/.test(base)) return [];
  if (!pr && run('git', 'rev-parse', 'HEAD^').trim() !== base) {
    run('git', 'fetch', '--no-tags', '--depth=1', 'origin', base);
  }
  return run('git', 'diff', '--name-only', '--no-renames', '--ignore-submodules=none', '-z', base, 'HEAD', '--')
    .split('\0').filter(Boolean);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let paths = [];
  try {
    paths = changedPaths();
  } catch (error) {
    console.warn('Cannot establish the change set; running native checks.', error.message);
  }
  const scope = scopeForPaths(paths);
  console.error(`CI scope: ${scope} (${paths.length} changed paths)`);
  console.log(`scope=${scope}`);
}
