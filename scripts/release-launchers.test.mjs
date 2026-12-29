// Generated release launchers must guide a first-time user without hiding
// failures: prerequisite checks, the opened URL, and visible exit codes.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { launcherScripts, packageRelease, releaseExecutable } from './package-release.mjs';
import { root } from './pi-baseline.mjs';
import { assertMacosArchitecture } from './desktop-payload.mjs';

const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

test('macOS/Linux launcher checks Node version and Git, clears macOS quarantine, then execs Pi^n', () => {
  for (const platform of ['macos', 'linux']) {
    const { files, executableScripts } = launcherScripts(platform, version);
    assert.deepEqual(executableScripts, ['start.sh']);
    const sh = files['start.sh'];
    assert.match(sh, /^#!\/bin\/sh\n/);
    assert.match(sh, /command -v node/);
    assert.match(sh, /Node\.js 22\.19 or newer is required/);
    assert.ok(sh.includes('[ "$node_major" -eq 22 ] && [ "$node_minor" -lt 19 ]'), 'version comparison must cover 22.x below 19');
    assert.match(sh, /command -v git/);
    assert.ok(sh.includes('case "$0" in */*)'), 'the launcher must locate its folder without external dirname so preflight works on a stripped PATH');
    assert.match(sh, /xattr -p com\.apple\.quarantine \.\/pi-n/);
    assert.match(sh, platform === 'macos' ? /Darwin/ : /"Darwin"/);
    assert.match(sh, /http:\/\/127\.0\.0\.1:\$\{port\}/);
    assert.match(sh, /PI_N_PORT:-1421/);
    assert.match(sh, /exec \.\/pi-n\n$/);
    assert.doesNotMatch(sh, /^\s*sudo /m, 'the launcher must only advise about system installers, never elevate itself');
  }
});

test('Windows launcher keeps the console open, verifies Node 22.19+ and Git, and honors PI_N_PORT', () => {
  const { files, executableScripts } = launcherScripts('windows', version);
  assert.deepEqual(executableScripts, ['start.bat']);
  const bat = files['start.bat'];
  assert.ok(bat.includes('\r\n'), 'start.bat must use CRLF line endings');
  assert.doesNotMatch(bat, /(?<!\r)\n/, 'start.bat must not contain bare LF line endings');
  assert.match(bat, /where node >nul 2>nul \|\| goto node-missing\r\n/);
  assert.match(bat, /process\.versions\.node/);
  assert.match(bat, /if %NODE_MAJOR% LSS 22 goto node-old\r\n/);
  assert.match(bat, /if %NODE_MAJOR% EQU 22 if %NODE_MINOR% LSS 19 goto node-old\r\n/);
  assert.match(bat, /if not defined NODE_MAJOR goto node-missing\r\n/);
  assert.match(bat, /where git >nul 2>nul \|\| goto git-missing\r\n/);
  assert.match(bat, /nodejs\.org/);
  assert.match(bat, /git-scm\.com\/download\/win/);
  assert.match(bat, /title Pi\^\^n\r\n/);
  assert.match(bat, /echo Pi\^\^n: http:\/\/127\.0\.0\.1:%PORT%/);
  assert.match(bat, /echo Pi\^\^n exited with code %CODE%\./);
  assert.match(bat, /if not "%PI_N_PORT%"=="" set "PORT=%PI_N_PORT%"\r\n/);
  assert.match(bat, /pi-n\.exe\r\n/);
  assert.match(bat, /pause\r\n/);
  assert.match(bat, /exit \/b %CODE%\r\n/);
});

test('Windows launcher runs its own binary in a literal path without implicit cwd search', { skip: process.platform !== 'win32' }, t => {
  const cwd = mkdtempSync(join(tmpdir(), '发布 & Pi^n (x64)!-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const release = join(cwd, 'release');
  const system = join(process.env.SystemRoot, 'System32');
  mkdirSync(release);
  writeFileSync(join(release, 'start.bat'), launcherScripts('windows', version).files['start.bat']);
  writeFileSync(join(cwd, 'node.cmd'), '@echo 24.0.0\r\n');
  writeFileSync(join(cwd, 'git.cmd'), '@echo git\r\n');
  // A harmless stand-in, available only next to the batch file.
  copyFileSync(join(system, 'hostname.exe'), join(release, 'pi-n.exe'));
  const result = spawnSync(join(system, 'cmd.exe'), ['/d', '/v:on', '/c', '.\\release\\start.bat'], {
    cwd, encoding: 'utf8', input: '\r\n', timeout: 10000,
    env: {
      SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec,
      PATH: `${cwd};${system}`, PATHEXT: '.EXE;.CMD;.BAT', NoDefaultCurrentDirectoryInExePath: '1',
    },
  });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.match(result.stdout, /Pi\^n exited with code 0\./);
});

test('in-package guide covers prerequisites, start, data and troubleshooting per platform', () => {
  const expected = ['## Requirements', '## Start', '## First run', '## Data and updates', '## Troubleshooting', version];
  for (const [platform, startMarker, dataDir, extra] of [
    ['windows', 'start.bat', /%APPDATA%\\Pi-n\\data/, /SmartScreen[\s\S]*Run anyway/],
    ['macos', 'start.sh', /~\/Library\/Application Support\/Pi-n\/data/, /quarantine[\s\S]*xattr/],
    ['linux', 'start.sh', /\$\{XDG_DATA_HOME:-~\/\.local\/share\}\/pi-n\/data/, /bubblewrap/],
  ]) {
    const { files } = launcherScripts(platform, version);
    const guide = files['START-HERE.md'];
    for (const marker of expected) assert.ok(guide.includes(marker), `${platform}: ${marker}`);
    assert.match(guide, new RegExp(startMarker.replace('.', '\\.')));
    assert.match(guide, extra);
    assert.match(guide, /Node\.js 22\.19\+\*\* and \*\*Git\*\*/);
    assert.match(guide, /http:\/\/127\.0\.0\.1:1421/);
    assert.match(guide, dataDir);
    assert.match(guide, /PI_N_DATA_DIR/);
    if (platform === 'macos') {
      assert.match(guide, /Wrong macOS download/);
      assert.match(guide, /`uname -m` shows `arm64` \(Apple Silicon\) or `x86_64` \(Intel\); pick the `arm64` or `x64` archive respectively/);
    } else {
      assert.doesNotMatch(guide, /Wrong macOS download/, 'macOS-specific troubleshooting must not leak onto other platforms');
    }
    if (platform === 'linux') assert.match(guide, /Wrong architecture/);
  }
});

test('packaging locates release binaries in default or isolated Cargo targets', () => {
  assert.equal(releaseExecutable('macos', {}), join(root, 'backend/target/release/pi-n'));
  assert.equal(releaseExecutable('macos', {}, 'aarch64-apple-darwin'), join(root, 'backend/target/aarch64-apple-darwin/release/pi-n'));
  assert.equal(releaseExecutable('linux', { CARGO_TARGET_DIR: 'isolated-target' }), resolve('isolated-target/release/pi-n'));
  assert.equal(releaseExecutable('windows', { CARGO_TARGET_DIR: 'isolated-target' }), resolve('isolated-target/release/pi-n.exe'));
});

test('macOS cross-build checks the Mach-O slices, not the archive directory name', { skip: process.platform !== 'darwin' }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'Relocated 安装 pi-n-macos-arm64 '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binary = join(dir, 'pi-n');
  // Minimal thin Intel executable header, inspected by lipo but never run.
  const header = Buffer.alloc(32);
  header.writeUInt32LE(0xfeedfacf);
  header.writeUInt32LE(0x01000007, 4);
  header.writeUInt32LE(3, 8);
  header.writeUInt32LE(2, 12);
  writeFileSync(binary, header);
  assertMacosArchitecture(binary, 'x64');
  assert.throws(() => assertMacosArchitecture(binary, 'arm64'), /Expected arm64 Mach-O binary/);
});

test('packaging rejects a target that does not match this host', () => {
  const host = { darwin: 'macos', linux: 'linux', win32: 'windows' }[process.platform];
  const other = host === 'windows' ? 'macos' : 'windows';
  assert.throws(() => packageRelease(other, process.arch, 'unused.zip'), /must match host/);
  assert.throws(() => packageRelease(host, 'other-arch', 'unused.zip'), /must match host/);
  assert.throws(() => packageRelease(host, process.arch, ''), /must match host/);
});
