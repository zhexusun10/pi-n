import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { InMemoryCredentialStore } from '../pi/packages/ai/src/index.ts';
import { createProviderRuntime } from '../engine/pi-provider-compat.ts';
import { ProviderAuthAdapter } from '../engine/provider-auth-adapter.mjs';
import { ProviderUsageCache } from '../engine/provider-usage-cache.mjs';
import { codexUsageSnapshot } from '../engine/codex-usage.mjs';
import { claudeUsageSnapshot, readClaudeUsage } from '../engine/claude-usage.mjs';

const week = { limit_window_seconds: 604800, used_percent: 20, reset_at: Math.floor(Date.now() / 1000) + 604800 };
const short = { limit_window_seconds: 18000, used_percent: 63, reset_after_seconds: 1200 };

test('Codex uses the returned window durations, not the plan name or slot order', () => {
  for (const plan_type of ['plus', 'business']) {
    const usage = codexUsageSnapshot({ plan_type, rate_limit: { primary_window: short, secondary_window: week },
      credits: { unlimited: true, balance: '0' } }, 1_000_000);
    assert.deepEqual(usage.fiveHour, { remaining: 37, resetsAt: 2200 });
    assert.deepEqual(usage.weekly, { remaining: 80, resetsAt: week.reset_at });
    assert.equal(usage.credits, 'unlimited');
    const single = codexUsageSnapshot({ plan_type, rate_limit: { primary_window: week, secondary_window: null } });
    assert.equal(single.fiveHour, null);
    assert.deepEqual(single.weekly, usage.weekly);
    assert.equal(single.credits, null);
  }
  const reversed = codexUsageSnapshot({ rate_limit: { primary_window: week, secondary_window: { ...short, used_percent: 101 } } });
  assert.equal(reversed.fiveHour?.remaining, 0);
  assert.equal(reversed.weekly?.remaining, 80);
  assert.throws(() => codexUsageSnapshot({ rate_limit: { primary_window: { ...week, used_percent: null } } }));
});

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-n-provider-usage-'));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const credentials = new InMemoryCredentialStore();
  const create = () => new ProviderAuthAdapter(options => createProviderRuntime({ ...options, credentials, modelsPath: null }));
  const adapter = create();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  t.after(async () => {
    await adapter.close();
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  return { credentials, adapter, dir, create, advance: (seconds: number) => { now += seconds * 1000; } };
}

test('Codex keeps credits through partial quota polls without renewing them or crossing logins', async t => {
  const { advance } = setup(t);
  let cache = new ProviderUsageCache();
  const read = (credits?: unknown, used = 20, grant = 'first') =>
    cache.read('openai-codex', grant, {}, async () => codexUsageSnapshot({
      credits, rate_limit: { primary_window: { ...week, used_percent: used } },
    }));

  assert.equal((await read({ balance: '12.5' })).credits, 12.5);
  advance(60);
  const partial = await read(undefined, 25);
  assert.equal(partial.weekly.remaining, 75);
  assert.equal(partial.credits, 12.5);
  cache = new ProviderUsageCache();
  assert.deepEqual((await read()).cached, partial);
  advance(24 * 3600 - 65);
  assert.equal((await read({ balance: '' })).credits, 12.5);
  advance(5);
  assert.equal((await read()).cached.credits, null, 'only the credits have reached 24 hours');

  advance(60);
  assert.equal((await read({ has_credits: true })).credits, 'available');
  advance(60);
  assert.equal((await read({ unlimited: true })).credits, 'unlimited');
  advance(60);
  assert.equal((await read({ balance: 0 })).credits, 0);
  advance(60);
  assert.equal((await read(null)).credits, 0);
  assert.equal((await read(undefined, 20, 'second')).credits, null);
});

test('quota cache shares reads, restores only the same grant and rejects expired or modified data', async t => {
  const { credentials, adapter, dir, create, advance } = setup(t);
  const login = (access: string) => credentials.modify('anthropic', async () => ({
    type: 'oauth', access, refresh: 'private-refresh', expires: Date.now() + 3600_000,
  }));
  await login('private-first-grant');
  const api = t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/profile')) return Response.json({ account: { email: 'private@example.org' } });
    return Response.json({
      five_hour: { utilization: 35, resets_at: new Date(Date.now() + 90_000).toISOString() },
      email: 'private@example.org',
    });
  });
  const request = { version: 1, operation: 'claude_usage', cacheFirst: true };
  const first = await adapter.dispatch(request);
  assert.equal(first.fiveHour.remaining, 65);
  assert.equal(first.email, 'private@example.org');
  assert.deepEqual((await adapter.dispatch(request)).cached, first);
  const path = join(dir, 'usage-anthropic.json');
  const saved = readFileSync(path, 'utf8');
  assert.doesNotMatch(saved, /private|example.org/);
  advance(32);
  const restarted = create();
  t.after(() => restarted.close());
  assert.deepEqual(await restarted.dispatch(request), { cached: first, ageMs: 32_000 });
  assert.equal(api.mock.callCount(), 2, 'only the email needs a fresh lookup after restart');
  advance(60);
  assert.equal((await restarted.dispatch(request)).fiveHour.remaining, 65);
  assert.equal(api.mock.callCount(), 3, 'past the reset, even a cache-first request must revalidate');
  await login('private-next-grant');
  assert.equal((await restarted.dispatch(request)).fiveHour.remaining, 65);
  assert.equal(api.mock.callCount(), 4, 'grant change cannot reuse the last reading');
  writeFileSync(path, readFileSync(path, 'utf8').replace('"remaining":65', '"remaining":11'));
  const other = create();
  t.after(() => other.close());
  assert.equal((await other.dispatch(request)).fiveHour.remaining, 65);
  assert.equal(api.mock.callCount(), 5);
  await other.logout('anthropic');
  assert.equal(existsSync(path), false);
});

test('quota readers can distinguish a slow shared poll from a fresh measurement', async t => {
  const { advance } = setup(t);
  const cache = new ProviderUsageCache();
  const pending = Promise.withResolvers<{ weekly: { remaining: number } }>();
  const load = t.mock.fn(() => pending.promise);
  const read = () => cache.read('anthropic', 'fixture-token', {}, load);
  const first = read();
  advance(3);
  const joined = read();
  advance(1);
  const data = { weekly: { remaining: 80 } };
  pending.resolve(data);
  assert.deepEqual(await first, data);
  assert.deepEqual(await joined, { cached: data, ageMs: 0, durationMs: 4000 });
  advance(2);
  assert.deepEqual(await read(), { cached: data, ageMs: 2000, durationMs: 4000 });
  assert.equal(load.mock.callCount(), 1);
});

for (const change of ['logout', 'new login']) test(`quota cache fences a slow shared poll after ${change}`, async t => {
  const { dir } = setup(t);
  const cache = new ProviderUsageCache();
  const pending = Promise.withResolvers<{ weekly: { remaining: number } }>();
  const oldRead = () => cache.read('anthropic', 'first-grant', {}, () => pending.promise);
  const reads = [oldRead(), oldRead()];
  const fresh = { weekly: { remaining: 25 } };
  const read = () => cache.read('anthropic', 'second-grant', {}, async () => fresh);
  if (change === 'logout') cache.clear('anthropic');
  else assert.deepEqual(await read(), fresh);
  pending.resolve({ weekly: { remaining: 80 } });
  assert.deepEqual(await Promise.all(reads), [null, null]);
  const path = join(dir, 'usage-anthropic.json');
  if (change === 'logout') assert.equal(existsSync(path), false);
  else {
    assert.deepEqual((await read()).cached, fresh);
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).record.data, fresh);
  }
});

test('logout fences shared email lookups even after the quota has arrived', async t => {
  setup(t);
  const cache = new ProviderUsageCache();
  const profile = Promise.withResolvers<string>();
  const started = Promise.withResolvers<void>();
  const loadEmail = t.mock.fn(() => {
    started.resolve();
    return profile.promise;
  });
  const read = () => cache.read('anthropic', 'grant', {}, async () => ({ weekly: { remaining: 80 } }), loadEmail);
  const pending = Promise.all([read(), read()]);
  await started.promise;
  cache.clear('anthropic');
  profile.resolve('old@example.org');
  assert.deepEqual(await pending, [null, null]);
  assert.equal(loadEmail.mock.callCount(), 1);
});

test('quota cache keeps an unexpired week across a five-hour reset, restart and cooldown', async t => {
  const { credentials, adapter, create, advance } = setup(t);
  await credentials.modify('anthropic', async () => ({
    type: 'oauth', access: 'test-access', refresh: 'test-refresh', expires: Date.now() + 3600_000,
  }));
  const api = t.mock.method(globalThis, 'fetch', async () => Response.json({
    five_hour: { utilization: 98, resets_at: new Date(Date.now() + 3_000).toISOString() },
    seven_day: { utilization: 20, resets_at: new Date(Date.now() + 90_000).toISOString() },
  }));
  const request = { version: 1, operation: 'claude_usage', cacheFirst: true };
  const first = await adapter.dispatch(request);
  advance(4);
  const restarted = create();
  t.after(() => restarted.close());
  const valid = { ...first, fiveHour: null };
  assert.deepEqual(await restarted.dispatch(request), { cached: valid, ageMs: 4_000, revalidate: true });
  assert.equal(api.mock.callCount(), 3, 'one quota read and a profile lookup for each host');
  api.mock.mockImplementationOnce(async () => new Response(null, { status: 429, headers: { 'Retry-After': '120' } }));
  assert.equal((await restarted.dispatch({ ...request, cacheFirst: false })).retryAfterSeconds, 120);
  assert.deepEqual((await restarted.dispatch(request)).cached, valid);
  advance(90);
  assert.equal((await restarted.dispatch(request)).cached, undefined);
  assert.equal(api.mock.callCount(), 4, 'retiring the week cannot bypass the provider cooldown');
});

test('a service outage enforces Retry-After across windows for both delay and date headers', async t => {
  const { credentials, adapter, advance } = setup(t);
  await credentials.modify('anthropic', async () => ({
    type: 'oauth', access: 'fixture-access', refresh: 'unused', expires: Date.now() + 3600_000,
  }));
  const read = () => adapter.dispatch({ version: 1, operation: 'claude_usage' });
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ seven_day: { utilization: 20 } }));
  for (const date of [false, true]) {
    const retry = date ? new Date(Date.now() + 120_000).toUTCString() : '120';
    fetch.mock.mockImplementationOnce(async () => new Response(null, { status: 503, headers: { 'Retry-After': retry } }));
    const before = fetch.mock.callCount();
    assert.equal((await read()).retryAfterSeconds, 120);
    advance(6);
    assert.equal((await read()).retryAfterSeconds, 114);
    assert.equal(fetch.mock.callCount(), before + 1);
    advance(114);
    assert.equal((await read()).weekly.remaining, 80);
    advance(16);
  }
});

test('Claude quota projects percent remaining and ISO resets separately from extra spend', () => {
  const reset = '2026-12-30T12:00:00.987654+00:00';
  assert.deepEqual(claudeUsageSnapshot({
    five_hour: { utilization: 0, resets_at: reset }, seven_day: { utilization: 105, resets_at: null },
    seven_day_opus: { utilization: 2.5, resets_at: 'invalid' },
    seven_day_sonnet: null, extra_usage: { is_enabled: true, used_credits: 125, monthly_limit: 2000, currency: 'EUR' },
    email: 'private@example.org',
  }), {
    fiveHour: { remaining: 100, resetsAt: Math.floor(Date.parse(reset) / 1000) },
    weekly: { remaining: 0, resetsAt: null }, sonnet: null, opus: { remaining: 97.5, resetsAt: null },
    extra: { currency: 'EUR', used: 1.25, limit: 20 },
  });
  assert.throws(() => claudeUsageSnapshot({ five_hour: { utilization: null }, extra_usage: { is_enabled: false } }));
});

test('Claude quota uses only native Pi subscription credentials, rejects redirects and honors 429', async t => {
  const { credentials, adapter, dir, advance } = setup(t);
  const read = () => adapter.dispatch({ version: 1, operation: 'claude_usage' });
  const fetch = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.method ?? 'GET', 'GET');
    assert.equal(init.redirect, 'error');
    const headers = new Headers(init.headers);
    assert.equal(headers.get('authorization'), 'Bearer fixture-claude');
    assert.equal(headers.get('anthropic-beta'), 'oauth-2025-04-20');
    assert.equal(headers.get('chatgpt-account-id'), null);
    assert.equal(headers.get('x-api-key'), null);
    if (url === 'https://api.anthropic.com/api/oauth/profile') return Response.json({ account: { email: 'claude@example.org', uuid: 'secret' } });
    assert.equal(url, 'https://api.anthropic.com/api/oauth/usage');
    return Response.json({ seven_day: { utilization: 25 }, seven_day_sonnet: { utilization: 80 },
      extra_usage: { is_enabled: false, used_credits: 0 } });
  });
  await credentials.modify('anthropic', async () => ({ type: 'api_key', key: 'not-a-subscription' }));
  assert.equal(await read(), null);
  assert.equal(await readClaudeUsage({ getProvider: () => ({ baseUrl: 'https://other.test' }) },
    new AbortController().signal, () => assert.fail('custom URL reached cache')), null);
  assert.equal(fetch.mock.callCount(), 0);
  await credentials.modify('anthropic', async () => ({ type: 'oauth', access: 'fixture-claude', refresh: 'unused', expires: Date.now() + 3600_000 }));
  assert.deepEqual(await read(), {
    email: 'claude@example.org',
    weekly: { remaining: 75, resetsAt: null }, fiveHour: null, sonnet: { remaining: 20, resetsAt: null }, opus: null, extra: null,
  });
  advance(16);
  fetch.mock.mockImplementationOnce(async () => new Response('private error', { status: 429, headers: { 'Retry-After': '170' } }));
  assert.deepEqual(await read(), { retryAfterSeconds: 170 });
  advance(170);
  fetch.mock.mockImplementationOnce(async () => new Response('private error', { status: 403 }));
  await assert.rejects(read(), { message: 'Claude usage unavailable' });
  writeFileSync(join(dir, 'disabled-providers.json'), JSON.stringify(['anthropic']));
  assert.equal(await read(), null);
  assert.equal(fetch.mock.callCount(), 4);
});

test('Claude shares a profile lookup per grant and keeps quota on profile failure', async t => {
  const { credentials, adapter, advance, dir } = setup(t);
  const login = (access: string) => credentials.modify('anthropic', async () => ({
    type: 'oauth', access, refresh: 'unused', expires: Date.now() + 3600_000,
  }));
  let profiles = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/usage')) return Response.json({ seven_day: { utilization: 20 } });
    if (++profiles === 1) return Response.json({ account: { email: 'one@example.org' } });
    throw new Error('profile unavailable');
  });
  const read = () => adapter.dispatch({ version: 1, operation: 'claude_usage' });
  await login('first');
  const first = await read();
  assert.equal(first.email, 'one@example.org');
  assert.deepEqual((await read()).cached, first);
  advance(20);
  assert.deepEqual(await read(), first);
  assert.equal(profiles, 1);
  assert.doesNotMatch(readFileSync(join(dir, 'usage-anthropic.json'), 'utf8'), /example.org/);
  await login('second');
  const second = await read();
  assert.equal(second.email, undefined);
  assert.equal(second.weekly.remaining, 80);
  assert.equal(profiles, 2);
});

test('Codex usage exposes only the signed-in email alongside quota, never account IDs or credentials', async t => {
  const { credentials, adapter, dir, advance } = setup(t);
  const claims = { 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture-account' },
    'https://api.openai.com/profile': { email: 'claim@example.org' } };
  const access = 'test.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.fixture';
  const grant = { type: 'oauth' as const, access, refresh: 'fixture-refresh', expires: Date.now() + 3600_000 };
  const read = () => adapter.dispatch({ version: 1, operation: 'codex_usage' });
  let deny = false;
  const fetch = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://chatgpt.com/backend-api/wham/usage');
    assert.equal(init.method ?? 'GET', 'GET');
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal);
    const headers = new Headers(init.headers);
    assert.equal(headers.get('authorization'), 'Bearer ' + access);
    assert.equal(headers.get('chatgpt-account-id'), 'fixture-account');
    if (deny) return new Response('private authentication error', { status: 401 });
    return Response.json({ plan_type: 'pro', email: 'private@example.org', account_id: 'fixture-account',
      rate_limit: { primary_window: week, secondary_window: null }, credits: { balance: '0' } });
  });
  await credentials.modify('openai', async () => grant);
  assert.equal(await read(), null);
  assert.equal(fetch.mock.callCount(), 0);
  await credentials.modify('openai-codex', async () => grant);
  assert.deepEqual(await read(), {
    plan: 'Pro', email: 'private@example.org', weekly: { remaining: 80, resetsAt: week.reset_at }, fiveHour: null, credits: 0,
  });
  assert.equal((await read()).cached.email, 'private@example.org');
  assert.doesNotMatch(readFileSync(join(dir, 'usage-openai-codex.json'), 'utf8'), /example.org|fixture/);
  advance(16);
  fetch.mock.mockImplementationOnce(async () => new Response('private error', { status: 429, headers: { 'Retry-After': '180' } }));
  assert.deepEqual(await read(), { retryAfterSeconds: 180 });
  advance(100);
  assert.equal((await read()).retryAfterSeconds, 80);
  assert.equal(fetch.mock.callCount(), 2);
  advance(80);
  deny = true;
  await assert.rejects(read(), { message: 'Codex usage unavailable' });
  fetch.mock.mockImplementationOnce(async () => Response.json({ rate_limit: { primary_window: week } }));
  await credentials.modify('openai-codex', async () => ({ ...grant, access: access + '2' }));
  assert.equal((await read()).email, 'claim@example.org');
  writeFileSync(join(dir, 'disabled-providers.json'), JSON.stringify(['openai-codex']));
  assert.equal(await read(), null);
  assert.equal(fetch.mock.callCount(), 4);
});
