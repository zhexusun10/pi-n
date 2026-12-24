import { execFileSync } from 'node:child_process';

// Windows environment names are case-insensitive, so drop every spelling of
// GIT_* before creating or inspecting a fixture repository.
export function gitFixtureEnv(base = process.env) {
  return Object.fromEntries(Object.entries(base).filter(([key]) => !/^git_/i.test(key)));
}

// Isolate fixture repositories from global hooks, signing and newline
// conversion, and bound commands so a credential or hook prompt cannot hang CI.
export function gitFixture(cwd, { env = gitFixtureEnv(), timeout = 60_000, ...options } = {}) {
  const config = [
    '-c', `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`,
    '-c', 'commit.gpgsign=false',
    '-c', 'core.autocrlf=false',
    '-c', 'user.name=Fixture',
    '-c', 'user.email=fixture@example.invalid',
  ];
  return (...args) => execFileSync('git', [...config, ...args], {
    cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout, ...options,
  }).trim();
}
