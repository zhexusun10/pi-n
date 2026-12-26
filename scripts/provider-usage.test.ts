import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { InMemoryCredentialStore } from '../pi/packages/ai/src/index.ts';
import { createProviderRuntime } from '../engine/pi-provider-compat.ts';
import { ProviderAuthAdapter } from '../engine/provider-auth-adapter.mjs';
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

test('quota cache shares reads, restores only the same grant and rejects expired or modified data', async t => {
  const { credentials, adapter, dir, create, advance } = setup(t);
  const login = (access: string) => credentials.modify('anthropic', async () => ({
    type: 'oauth', access, refresh: 'private-refresh', expires: Date.now() + 3600_000,
  }));
  await login('private-first-grant');
  const api = t.mock.method(globalThis, 'fetch', async () => Response.json({
    five_hour: { utilization: 35, resets_at: new Date(Date.now() + 90_000).toISOString() },
    email: 'private@example.org',
  }));
  const request = { version: 1, operation: 'claude_usage', cacheFirst: true };
  const first = await adapter.dispatch(request);
  assert.equal(first.fiveHour.remaining, 65);
  assert.deepEqual((await adapter.dispatch(request)).cached, first);
  const path = join(dir, 'usage-anthropic.json');
  const saved = readFileSync(path, 'utf8');
  assert.doesNotMatch(saved, /private|example.org/);
  advance(32);
  const restarted = create();
  t.after(() => restarted.close());
  assert.deepEqual(await restarted.dispatch(request), { cached: first, ageMs: 32_000 });
  assert.equal(api.mock.callCount(), 1);
  advance(60);
  assert.equal((await restarted.dispatch(request)).fiveHour.remaining, 65);
  assert.equal(api.mock.callCount(), 2, 'past the reset, even a cache-first request must revalidate');
  await login('private-next-grant');
  assert.equal((await restarted.dispatch(request)).fiveHour.remaining, 65);
  assert.equal(api.mock.callCount(), 3, 'grant change cannot reuse the last reading');
  writeFileSync(path, readFileSync(path, 'utf8').replace('"remaining":65', '"remaining":11'));
  const other = create();
  t.after(() => other.close());
  assert.equal((await other.dispatch(request)).fiveHour.remaining, 65);
  assert.equal(api.mock.callCount(), 4);
  await other.logout('anthropic');
  assert.equal(existsSync(path), false);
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
    assert.equal(url, 'https://api.anthropic.com/api/oauth/usage');
    assert.equal(init.method ?? 'GET', 'GET');
    assert.equal(init.redirect, 'error');
    const headers = new Headers(init.headers);
    assert.equal(headers.get('authorization'), 'Bearer fixture-claude');
    assert.equal(headers.get('anthropic-beta'), 'oauth-2025-04-20');
    assert.equal(headers.get('chatgpt-account-id'), null);
    assert.equal(headers.get('x-api-key'), null);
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
  assert.equal(fetch.mock.callCount(), 3);
});

test('Codex usage reads only the Pi Codex login and never projects account data or sends a model request', async t => {
  const { credentials, adapter, dir, advance } = setup(t);
  const claims = { 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture-account' } };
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
    plan: 'Pro', weekly: { remaining: 80, resetsAt: week.reset_at }, fiveHour: null, credits: 0,
  });
  advance(16);
  fetch.mock.mockImplementationOnce(async () => new Response('private error', { status: 429, headers: { 'Retry-After': '180' } }));
  assert.deepEqual(await read(), { retryAfterSeconds: 180 });
  advance(100);
  assert.equal((await read()).retryAfterSeconds, 80);
  assert.equal(fetch.mock.callCount(), 2);
  advance(80);
  deny = true;
  await assert.rejects(read(), { message: 'Codex usage unavailable' });
  writeFileSync(join(dir, 'disabled-providers.json'), JSON.stringify(['openai-codex']));
  assert.equal(await read(), null);
  assert.equal(fetch.mock.callCount(), 3);
});
