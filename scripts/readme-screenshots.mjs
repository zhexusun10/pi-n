// Run `node scripts/readme-screenshots.mjs` for macOS or add `--platform windows`
// for the Windows gallery (lossless WebP via cwebp, available with `brew install webp`).
// Both use the real frontend with synthetic Tauri, PTY and API data.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { posix, win32 } from 'node:path';
import { parseArgs } from 'node:util';
import { createServer } from 'vite';
import { bundled, declarations } from '../engine/extension-manifest.mjs';
import { completed, homeFixture, runFixture, workerActivity } from './fixtures/run-snapshot.ts';
import { fixturePoll, missingRun, routeFixtureApi } from './fixtures/ui-api.mjs';
import { connectOrLaunchBrowser } from './fixtures/ui-browser.mjs';
import { createDesktopCapture, createDesktopContext } from './fixtures/readme-desktop.mjs';

const { values: { platform } } = parseArgs({ options: { platform: { type: 'string', default: 'macos' } } });
assert.ok(['windows', 'macos'].includes(platform), 'Expected --platform windows or --platform macos');
const macos = platform === 'macos';
const outputDir = `assets/${platform}`;
const paths = macos ? posix : win32;
const home = macos ? '/Users/alex' : String.raw`C:\Users\Alex`;
const repository = paths.join(home, 'Projects', 'pulse-cloud');
const secondaryRepository = paths.join(home, 'Projects', 'pulse-docs');
const dataPath = paths.join(home, '.pi-n');

const demoModel = { id: 'gpt-6.3-astra', provider: 'openai-codex', name: 'GPT-6.3 Astra' };
const model = `${demoModel.provider}/${demoModel.id}`;
const config = {
  repository,
  model,
  thinkingLevel: 'xhigh',
  roleModels: {
    planner: { model, thinkingLevel: 'xhigh' },
    nodeAgent: { model, thinkingLevel: 'xhigh' },
  },
  maxParallel: 8,
  maxFeedback: 2,
  feedbackEnabled: true,
  autoApprove: true,
  postTaskReview: true,
  isolatedWorkspacesEnabled: true,
};
const empty = homeFixture();
const finishedDemo = runId => ({
  ...runFixture(runId, 2, { turnOutcome: completed(2) }),
  events: [{ sequence: 1, timestamp: 1, type: 'created' }, { sequence: 2, timestamp: 2, type: 'settled' }],
});
// Fix local noon so quota resets, conversation dates and graph timers stay reproducible.
const captureTime = new Date('2026-12-14T12:00:00').getTime();
const quotaWindow = (remaining, hours) => ({ remaining, resetsAt: captureTime / 1000 + hours * 3600 });
const updatedAtByRun = {
  'demo-graph': captureTime,
  'demo-minimal': captureTime - 3_600_000,
  'demo-direct': captureTime - 120_000,
  'demo-fork': captureTime - 60_000,
  'demo-terminal': captureTime - 24 * 3_600_000,
};
const runs = Object.keys(updatedAtByRun);
const repoInfo = { path: repository, name: 'pulse-cloud', branch: 'main', head: '', clean: true };

/** Render crisp, retina-ready PNG benchmark charts in headless Chromium for MarkdownImageStack. */
async function renderChartPngs(browser, zh) {
  const ctx = await browser.newContext({
    viewport: { width: 640, height: 300 },
    deviceScaleFactor: 2,
    locale: zh ? 'zh-CN' : 'en-US',
  });
  const page = await ctx.newPage();

  const fontStack = "'Segoe UI', 'Microsoft YaHei', sans-serif";

  const makeDoc = (svg) => `<!doctype html><html><body style="margin:0;background:#ffffff;font-family:${fontStack};">${svg}</body></html>`;

  const latencySvg = `
<svg xmlns="http://www.w3.org/2000/svg" width="640" height="300" viewBox="0 0 640 300">
  <rect width="640" height="300" fill="#ffffff"/>
  <text x="34" y="34" font-size="16.5" font-weight="600" fill="#0f172a">${zh ? '/v1/events 压测对比：p99 响应延迟 (ms)' : '/v1/events Load Benchmark — p99 Latency (ms)'}</text>
  <text x="34" y="54" font-size="12" fill="#64748b">${zh ? '200 并发请求压测 · 联合索引 + LRU 缓存降低 91% 尾延迟' : '200 concurrent users · Composite index + LRU cache cuts tail latency by 91%'}</text>

  <!-- Legend -->
  <g transform="translate(34, 68)">
    <line x1="0" y1="6" x2="18" y2="6" stroke="#2563eb" stroke-width="3" stroke-linecap="round"/>
    <circle cx="9" cy="6" r="3.5" fill="#2563eb"/>
    <text x="26" y="10" font-size="11.5" font-weight="500" fill="#0f172a">${zh ? '联合索引 + LRU 缓存（优化后）' : 'Composite Index + LRU (After)'}</text>
    <line x1="232" y1="6" x2="250" y2="6" stroke="#94a3b8" stroke-width="2.5" stroke-dasharray="5 4" stroke-linecap="round"/>
    <text x="258" y="10" font-size="11.5" fill="#64748b">${zh ? '优化前基线' : 'Before (Baseline)'}</text>
  </g>

  <!-- Plot grid -->
  <g stroke="#e2e8f0" stroke-width="1">
    <line x1="72" y1="96" x2="598" y2="96"/>
    <line x1="72" y1="136" x2="598" y2="136"/>
    <line x1="72" y1="176" x2="598" y2="176"/>
    <line x1="72" y1="216" x2="598" y2="216"/>
    <line x1="72" y1="256" x2="598" y2="256" stroke="#cbd5e1"/>
  </g>

  <!-- Y axis labels -->
  <g font-size="11" fill="#64748b" text-anchor="end">
    <text x="62" y="100">450</text>
    <text x="62" y="140">340</text>
    <text x="62" y="180">225</text>
    <text x="62" y="220">110</text>
    <text x="62" y="260">0 ms</text>
  </g>

  <!-- X axis labels -->
  <g font-size="11" fill="#64748b" text-anchor="middle">
    <text x="96" y="276">25 VU</text>
    <text x="214" y="276">50 VU</text>
    <text x="332" y="276">100 VU</text>
    <text x="450" y="276">150 VU</text>
    <text x="568" y="276" font-weight="600" fill="#0f172a">200 VU</text>
  </g>

  <!-- Highlight column at 200 VU -->
  <rect x="546" y="92" width="44" height="164" rx="6" fill="#eff6ff" opacity="0.9"/>

  <!-- Shaded area under optimized curve -->
  <path d="M 96 249 L 214 247 L 332 246 L 450 244 L 568 242 L 568 256 L 96 256 Z" fill="url(#blueGrad)"/>
  <defs>
    <linearGradient id="blueGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#2563eb" stop-opacity="0.18"/>
      <stop offset="100%" stop-color="#2563eb" stop-opacity="0.02"/>
    </linearGradient>
  </defs>

  <!-- Baseline curve (before: 64 -> 118 -> 212 -> 318 -> 412 ms) -->
  <polyline fill="none" stroke="#94a3b8" stroke-width="2.4" stroke-dasharray="6 4" points="96,233 214,214 332,181 450,143 568,109"/>
  <g fill="#ffffff" stroke="#94a3b8" stroke-width="2">
    <circle cx="96" cy="233" r="3.8"/>
    <circle cx="214" cy="214" r="3.8"/>
    <circle cx="332" cy="181" r="3.8"/>
    <circle cx="450" cy="143" r="3.8"/>
    <circle cx="568" cy="109" r="4.2"/>
  </g>

  <!-- Optimized curve (after: 18 -> 22 -> 27 -> 33 -> 38 ms) -->
  <polyline fill="none" stroke="#2563eb" stroke-width="2.8" stroke-linejoin="round" points="96,249 214,247 332,246 450,244 568,242"/>
  <g fill="#2563eb" stroke="#ffffff" stroke-width="2">
    <circle cx="96" cy="249" r="4.5"/>
    <circle cx="214" cy="247" r="4.5"/>
    <circle cx="332" cy="246" r="4.5"/>
    <circle cx="450" cy="244" r="4.5"/>
    <circle cx="568" cy="242" r="5.5"/>
  </g>

  <!-- Drop connector and callout at 200 VU -->
  <line x1="568" y1="116" x2="568" y2="234" stroke="#16a34a" stroke-width="2" stroke-dasharray="3 2"/>
  <rect x="404" y="164" width="134" height="44" rx="8" fill="#ffffff" stroke="#C7E0FF" stroke-width="1.2"/>
  <text x="415" y="182" font-size="11.5" font-weight="700" fill="#1d4ed8">38 ms p99</text>
  <text x="415" y="198" font-size="10.5" font-weight="600" fill="#16a34a">-91% vs 412 ms</text>
</svg>`;

  const throughputSvg = `
<svg xmlns="http://www.w3.org/2000/svg" width="640" height="300" viewBox="0 0 640 300">
  <rect width="640" height="300" fill="#ffffff"/>
  <text x="34" y="34" font-size="16.5" font-weight="600" fill="#0f172a">${zh ? '接口吞吐量扩展曲线 (req/s)' : 'API Throughput Scaling (req/s)'}</text>
  <text x="34" y="54" font-size="12" fill="#64748b">${zh ? '峰值吞吐由 1,180 req/s 提升至 4,260 req/s（3.6×）' : 'Peak throughput rose from 1,180 req/s to 4,260 req/s (3.6×)'}</text>
  <g stroke="#e2e8f0" stroke-width="1">
    <line x1="72" y1="84" x2="598" y2="84"/>
    <line x1="72" y1="128" x2="598" y2="128"/>
    <line x1="72" y1="172" x2="598" y2="172"/>
    <line x1="72" y1="216" x2="598" y2="216"/>
    <line x1="72" y1="260" x2="598" y2="260" stroke="#cbd5e1"/>
  </g>
  <path d="M 96 232 L 214 196 L 332 148 L 450 112 L 568 92 L 568 260 L 96 260 Z" fill="#2563eb" fill-opacity="0.1"/>
  <polyline fill="none" stroke="#2563eb" stroke-width="2.8" points="96,232 214,196 332,148 450,112 568,92"/>
  <polyline fill="none" stroke="#94a3b8" stroke-width="2.2" stroke-dasharray="5 4" points="96,240 214,226 332,216 450,212 568,210"/>
  <rect x="372" y="178" width="206" height="62" rx="10" fill="#f8fafc" stroke="#e2e8f0"/>
  <text x="388" y="203" font-size="12.5" font-weight="600" fill="#1d4ed8">After: 4,260 req/s (3.6×)</text>
  <text x="388" y="226" font-size="12" fill="#64748b">Before: 1,180 req/s</text>
</svg>`;

  const dbCpuSvg = `
<svg xmlns="http://www.w3.org/2000/svg" width="640" height="300" viewBox="0 0 640 300">
  <rect width="640" height="300" fill="#ffffff"/>
  <text x="34" y="34" font-size="16.5" font-weight="600" fill="#0f172a">${zh ? '缓存命中率与 Postgres CPU 占用' : 'LRU Cache Hit Rate & Postgres CPU'}</text>
  <text x="34" y="54" font-size="12" fill="#64748b">${zh ? '热组织查询命中率 94.2% · 数据库峰值 CPU 78% → 19%' : '94.2% hot-tenant cache hit rate · Peak Postgres CPU 78% → 19%'}</text>
  <g stroke="#e2e8f0" stroke-width="1">
    <line x1="72" y1="84" x2="598" y2="84"/>
    <line x1="72" y1="128" x2="598" y2="128"/>
    <line x1="72" y1="172" x2="598" y2="172"/>
    <line x1="72" y1="216" x2="598" y2="216"/>
    <line x1="72" y1="260" x2="598" y2="260" stroke="#cbd5e1"/>
  </g>
  <polyline fill="none" stroke="#16a34a" stroke-width="2.8" points="96,138 175,112 254,102 333,96 412,94 491,93 568,92"/>
  <polyline fill="none" stroke="#f97316" stroke-width="2.4" stroke-dasharray="5 4" points="96,120 175,168 254,196 333,214 412,222 491,226 568,228"/>
  <g fill="#16a34a" stroke="#ffffff" stroke-width="2">
    <circle cx="96" cy="138" r="4"/><circle cx="254" cy="102" r="4"/><circle cx="412" cy="94" r="4"/><circle cx="568" cy="92" r="4"/>
  </g>
</svg>`;

  const charts = {};
  for (const [key, svg] of [
    ['benchmarks/p99_latency.png', latencySvg],
    ['benchmarks/throughput.png', throughputSvg],
    ['benchmarks/cache_cpu.png', dbCpuSvg],
  ]) {
    await page.setContent(makeDoc(svg), { waitUntil: 'load' });
    charts[key] = await page.screenshot({ type: 'png' });
  }
  await ctx.close();
  return charts;
}

// A screenshot should show the actual Markdown renderer, not unparsed fences,
// a horizontally clipped code sample, or a table hidden behind the composer.
async function checkReply(page, { rowCount, example }) {
  const transcript = page.locator('.initial-query-scroll');
  await transcript.locator('.chat-bubble-user').first().waitFor();
  await transcript.getByTestId('collapse-cards-trigger').waitFor();
  const table = transcript.locator('.markdown-table-scroll');
  await table.waitFor();
  assert.equal(await table.locator('tbody tr').count(), rowCount);
  if (example) {
    const block = transcript.locator('.code-block-wrapper');
    assert.equal((await block.locator('pre code').textContent()).trim(), example);
    assert.ok(await block.locator('.code-copy-btn').isVisible());
  }
  const bounds = await transcript.evaluate(scroll => {
    const top = scroll.getBoundingClientRect().top;
    const bottom = document.querySelector('.pane-bottom-chat .prompt-box-container').getBoundingClientRect().top;
    return [...scroll.querySelectorAll('.chat-bubble-user, .markdown-table-scroll, .code-block-wrapper pre, blockquote, [data-testid="collapse-cards-trigger"]')]
      .map(el => {
        const rect = el.getBoundingClientRect();
        return { element: el.className || el.tagName, top: rect.top - top, clearance: bottom - rect.bottom,
          overflow: el.scrollWidth - el.clientWidth };
      });
  });
  assert.ok(bounds.every(b => b.top >= 0 && b.clearance >= 0 && b.overflow <= 1),
    `Keep the entire example visible above the composer: ${JSON.stringify(bounds)}`);
}

const server = await createServer({
  cacheDir: `node_modules/.vite-readme-capture-${platform}`,
  server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false, open: false, watch: null },
});

// Don't replace any README assets until every scene in both languages passes.
const screenshots = new Map();
let browser;
try {
  await server.listen();
  browser = await connectOrLaunchBrowser({ shared: false });

  for (const lang of ['en', 'zh-CN']) {
    const zh = lang === 'zh-CN';
    let chartPngs;

    const graphTitle = zh ? '交付全栈计费与用量系统' : 'Ship billing & usage system';
    const minimalTitle = zh ? '优化 /v1/events 接口 p99 延迟' : 'Cut /v1/events p99 latency';
    const directTitle = zh ? '修复 OAuth 令牌刷新竞态' : 'Fix OAuth token refresh race';
    const authSection = zh ? '登录与会话' : 'Auth & sessions';
    const terminalTitle = zh ? '接入幂等 Webhook 队列' : 'Add idempotent webhook queue';
    const runLabels = {
      'demo-graph': graphTitle,
      'demo-minimal': minimalTitle,
      'demo-direct': directTitle,
      'demo-fork': `(2) ${directTitle}`, // The original counts as the first conversation.
      'demo-terminal': terminalTitle,
    };

    const landingGoal = zh
      ? '/goal 修复 OAuth 令牌刷新竞态，补上这两条回归测试：\n同一会话的 10 个并发请求只刷新一次，两个会话各刷新一次。'
      : '/goal Fix the OAuth refresh race. Test both cases:\n10 requests in one session → 1 refresh. Two sessions → 2.';

    const minimalGoal = zh
      ? '优化 /v1/events 慢查询，对比 200 并发下的性能。'
      : 'Speed up /v1/events and benchmark it at 200 users.';

    const terminalGoal = zh
      ? '为 Webhook 派发增加幂等键去重与指数退避重试，并确认测试套件全部通过。'
      : 'Add idempotency-key dedup and retry backoff to webhooks, then run tests.';

    const graphGoal = zh
      ? '接入 Stripe 订阅计费，支持升级套餐和查看用量。验证仪表盘配额与后台限制一致，给出发布清单。'
      : 'Add Stripe upgrades and usage tracking. Test that dashboard quotas match worker limits. Include a release checklist.';

    // -------------------------------------------------------------------------
    // 1) Collapsed activities, a Markdown benchmark report and two file diffs.
    // -------------------------------------------------------------------------
    const minimalIntro = zh
      ? '我先看事件列表的查询和表上的索引，确认慢在哪里。'
      : "I'll check the event query and the indexes on the table first.";
    const minimalFinding = zh
      ? '查询按组织筛选、按时间排序。我会补一个联合索引，再跑回归测试。'
      : 'A composite index can cover the organization filter and date sort.';
    const minimalSummary = [
      zh ? '### 200 并发下，p99 延迟降低了 91%' : '### 91% lower p99 latency at 200 concurrent users',
      zh
        ? 'Postgres 通过联合索引读取最近 **50 条**事件。`EXPLAIN ANALYZE` 中的 `Sort` 节点已消失。'
        : 'Postgres reads the latest **50 events** from the index. The `Sort` step is gone.',
      [
        zh ? '| 指标 | 优化前 | 优化后 | 变化 |' : '| Metric | Before | After | Change |',
        '| :--- | ---: | ---: | ---: |',
        zh ? '| p95 延迟 | 186 ms | 24 ms | −87% |' : '| p95 latency | 186 ms | 24 ms | −87% |',
        zh ? '| **p99 延迟** | 412 ms | **38 ms** | **−91%** |' : '| **p99 latency** | 412 ms | **38 ms** | **−91%** |',
        zh ? '| 吞吐量 | 1,180 req/s | 4,260 req/s | 3.6× |' : '| Throughput | 1,180 req/s | 4,260 req/s | 3.6× |',
        zh ? '| 数据库 CPU 占用 | 78% | 19% | 降低 59 个百分点 |' : '| Postgres CPU | 78% | 19% | −59 pp |',
      ].join('\n'),
      zh
        ? '> 以上是热缓存结果。首次查询会用到新索引。24 项回归测试全部通过。'
        : '> Warm cache. The first request uses the index. All 24 tests passed.',

    ].join('\n\n');
    const assistantText = text => ({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } });

    const minimalEvents = [
      assistantText(minimalIntro),
      {
        type: 'message_end',
        message: { role: 'assistant', content: [{ type: 'thinking', thinking: zh ? '先检查 /v1/events 路由与 SQL 查询计划，定位全表排序瓶颈并补充索引与 LRU 缓存。' : 'Inspect the /v1/events route and Postgres EXPLAIN plan to remove the filesort bottleneck with a composite index and bounded LRU cache.' }] },
      },
      {
        type: 'tool_execution_start',
        toolCallId: 'min-read-1',
        toolName: 'read',
        args: { path: 'src/routes/events.ts' },
      },
      {
        type: 'tool_execution_end',
        toolCallId: 'min-read-1',
        toolName: 'read',
        isError: false,
        durationMs: 19,
        result: { content: [{ type: 'text', text: 'export async function listEvents(orgId: string, limit = 50) { ... }' }] },
      },
      {
        type: 'tool_execution_start',
        toolCallId: 'min-read-2',
        toolName: 'read',
        args: { path: 'db/migrations/004_events.sql' },
      },
      {
        type: 'tool_execution_end',
        toolCallId: 'min-read-2',
        toolName: 'read',
        isError: false,
        durationMs: 16,
        result: { content: [{ type: 'text', text: 'CREATE TABLE events (id uuid PRIMARY KEY, org_id text NOT NULL, created_at timestamptz NOT NULL);' }] },
      },
      {
        type: 'tool_execution_start',
        toolCallId: 'min-web',
        toolName: 'web_search',
        args: { query: 'PostgreSQL composite index DESC keyset pagination' },
      },
      {
        type: 'tool_execution_end',
        toolCallId: 'min-web',
        toolName: 'web_search',
        isError: false,
        durationMs: 490,
        result: { content: [{ type: 'text', text: 'CREATE INDEX CONCURRENTLY idx_events_org_created ON events (org_id, created_at DESC) enables index-only backward scans.' }] },
      },
      assistantText(minimalFinding),
      {
        type: 'tool_execution_start',
        toolCallId: 'min-edit-1',
        toolName: 'edit',
        args: { path: 'db/migrations/009_events_idx.sql', oldText: '', newText: 'CREATE INDEX CONCURRENTLY idx_events_org_created ON events (org_id, created_at DESC);' },
      },
      {
        type: 'tool_execution_end',
        toolCallId: 'min-edit-1',
        toolName: 'edit',
        isError: false,
        durationMs: 26,
        result: { content: [{ type: 'text', text: 'Updated db/migrations/009_events_idx.sql' }] },
      },
      {
        type: 'tool_execution_start',
        toolCallId: 'min-edit-2',
        toolName: 'edit',
        args: { path: 'src/routes/events.ts', oldText: 'return db.query(sql, [orgId, limit]);', newText: 'return eventsCache.getOrLoad(cacheKey, () => db.query(sql, [orgId, limit]));' },
      },
      {
        type: 'tool_execution_end',
        toolCallId: 'min-edit-2',
        toolName: 'edit',
        isError: false,
        durationMs: 24,
        result: { content: [{ type: 'text', text: 'Updated src/routes/events.ts' }] },
      },
      {
        type: 'tool_execution_start',
        toolCallId: 'min-bash',
        toolName: 'bash',
        args: { command: 'npx vitest run tests/events.test.ts' },
      },
      {
        type: 'tool_execution_end',
        toolCallId: 'min-bash',
        toolName: 'bash',
        isError: false,
        durationMs: 1620,
        result: {
          content: [{ type: 'text', text: '24 passed (24)' }],
          details: { exitCode: 0 },
        },
      },
      assistantText(minimalSummary),
    ];
    const minimalOutput = minimalEvents.map(item => JSON.stringify(item)).join('\n') + '\n';
    const minimalOutputBytes = Buffer.byteLength(minimalOutput);

    const migrationPath = 'db/migrations/009_events_idx.sql';
    const migrationDiff = {
      runId: 'demo-minimal', path: migrationPath, oldPath: null, binary: false, truncated: false, hiddenLines: 0,
      lines: [
        { kind: 'hunk', text: '@@ -0,0 +1,3 @@' },
        { kind: 'added', text: '-- Serve the latest events for one organization without sorting.' },
        { kind: 'added', text: 'CREATE INDEX CONCURRENTLY idx_events_org_created' },
        { kind: 'added', text: '    ON events (org_id, created_at DESC);' },
      ],
    };
    const routePath = 'src/routes/events.ts';
    const routeDiff = {
      runId: 'demo-minimal', path: routePath, oldPath: null, binary: false, truncated: false, hiddenLines: 0,
      lines: [
        { kind: 'hunk', text: '@@ -1,11 +1,16 @@' },
        { kind: 'context', text: 'import { db } from "../db";' },
        { kind: 'added', text: 'import { eventsCache } from "../cache";' },
        { kind: 'context', text: '' },
        { kind: 'context', text: 'export async function listEvents(orgId: string, limit = 50) {' },
        { kind: 'context', text: '  const sql = `' },
        { kind: 'context', text: '    SELECT id, created_at FROM events' },
        { kind: 'context', text: '    WHERE org_id = $1' },
        { kind: 'context', text: '    ORDER BY created_at DESC' },
        { kind: 'context', text: '    LIMIT $2' },
        { kind: 'context', text: '  `;' },
        { kind: 'removed', text: '  return db.query(sql, [orgId, limit]);' },
        { kind: 'added', text: '' },
        { kind: 'added', text: '  const key = `events:${orgId}:${limit}`;' },
        { kind: 'added', text: '  return eventsCache.getOrLoad(key, () =>' },
        { kind: 'added', text: '    db.query(sql, [orgId, limit])' },
        { kind: 'added', text: '  );' },
        { kind: 'context', text: '}' },
      ],
    };
    const minimalFileChanges = {
      files: [
        { path: migrationPath, status: 'added', additions: 3, deletions: 0, nodes: ['task'], executionIds: ['exec-min-1'], source: 'write' },
        { path: routePath, status: 'modified', additions: 6, deletions: 1, nodes: ['task'], executionIds: ['exec-min-1'], source: 'edit' },
      ],
      totalFiles: 2,
      addedCount: 1,
      modifiedCount: 1,
      deletedCount: 0,
      renamedCount: 0,
      totalAdditions: 9,
      totalDeletions: 1,
    };

    const minimalSnapshot = {
      ...empty,
      ...finishedDemo('demo-minimal'),
      title: minimalTitle,
      config,
      planType: 'serial',
      approved: true,
      paused: false,
      phase: 'completed',
      originalGoal: minimalGoal,
      graph: {
        nodes: [{ id: 'task', task: minimalGoal }],
        edges: [],
      },
      nodes: {
        task: { status: 'completed', revision: 1, head: 'c8f10a2', instruction: '', error: null },
      },
      executions: [
        {
          id: 'exec-min-1',
          node: 'task',
          revision: 1,
          attempt: 1,
          sessionId: 'demo-min-session',
          worktree: repository,
          before: '8d1e40b',
          after: 'c8f10a2',
          workspaceLineage: [],
          input: { instruction: minimalGoal },
          result: { summary: minimalSummary },
          status: 'completed',
          startedAt: 1764000100000,
          completedAt: 1764000136200,
          output: '',
          outputBytes: minimalOutputBytes,
          pid: null,
          metrics: {
            model: config.model,
            durationSeconds: 36.2,
            assistantMessages: 4,
            tools: 6,
            toolErrors: 0,
            usage: { input: 22400, output: 2310, cacheRead: 16200, cacheWrite: 0, reasoning: 760, totalTokens: 41670 },
          },
          fileChanges: minimalFileChanges,
        },
      ],
      fileChanges: minimalFileChanges,
    };

    // -------------------------------------------------------------------------
    // 2) Detailed tool cards followed by a copyable TypeScript test and case matrix.
    // -------------------------------------------------------------------------
    const refreshTest = [
      'it("refreshes once per session", async () => {',
      '  const request = () => getValidTokens("sess_42");',
      '  await Promise.all(Array.from({ length: 10 }, request));',
      '  expect(rotationMock).toHaveBeenCalledTimes(1);',
      '});',
    ];
    const directSummary = [
      zh
        ? '已修复 `src/auth/session.ts` 的竞态。同一会话的 **10 个并发请求只刷新一次**。'
        : 'Fixed `src/auth/session.ts`. **Ten requests** now share **one refresh**.',
      ['```typescript', ...refreshTest, '```'].join('\n'),
      [
        zh ? '| 回归场景 | 并发请求 | 刷新次数 | 验证结果 |' : '| Regression case | Requests | Refreshes | Result |',
        '| :--- | ---: | ---: | :--- |',
        zh ? '| 同一会话，令牌过期 | 10 | 1 | ✅ 共用新令牌 |' : '| One expired session | 10 | 1 | ✅ Same token for all callers |',
        zh ? '| 两个会话，各自过期 | 5 + 5 | 2 | ✅ 会话相互隔离 |' : '| Two expired sessions | 5 + 5 | 2 | ✅ Sessions stay isolated |',
        zh ? '| 令牌仍在有效期内 | 10 | 0 | ✅ 复用现有令牌 |' : '| Valid token | 10 | 0 | ✅ Existing token reused |',
      ].join('\n'),
    ].join('\n\n');

    const directEnd = updatedAtByRun['demo-direct'];
    const directEvents = [
      {
        type: 'tool_execution_start',
        toolCallId: 'direct-edit-session',
        toolName: 'edit',
        args: { path: 'src/auth/session.ts', oldText: 'return refresh(sessionId);', newText: 'return refreshFlight.run(sessionId, () => refresh(sessionId));' },
      },
      {
        type: 'tool_execution_end',
        toolCallId: 'direct-edit-session',
        toolName: 'edit',
        isError: false,
        durationMs: 34,
        result: { content: [{ type: 'text', text: 'Successfully updated src/auth/session.ts' }] },
      },
      {
        type: 'tool_execution_start',
        toolCallId: 'direct-vitest',
        toolName: 'bash',
        args: { command: 'vitest run tests/auth/session' },
      },
      {
        type: 'tool_execution_end',
        toolCallId: 'direct-vitest',
        toolName: 'bash',
        isError: false,
        durationMs: 312,
        result: {
          content: [{ type: 'text', text: ' ✓ tests/auth/session.test.ts (18 tests) 312ms\n Test Files  1 passed (1)\n      Tests  18 passed (18)' }],
          details: { exitCode: 0 },
        },
      },
      {
        type: 'message_end',
        message: {
          role: 'assistant', timestamp: directEnd - 8_000, durationMs: 8_000,
          content: [{ type: 'text', text: directSummary }],
        },
      },
    ];
    const directOutput = directEvents.map(item => JSON.stringify(item)).join('\n') + '\n';
    const directOutputBytes = Buffer.byteLength(directOutput);

    const directFileChanges = {
      files: [
        {
          path: 'src/auth/session.ts',
          status: 'modified',
          additions: 20,
          deletions: 4,
          nodes: ['task'],
          executionIds: ['exec-direct-1'],
          source: 'edit',
        },
        {
          path: 'src/auth/singleFlight.ts',
          status: 'added',
          additions: 16,
          deletions: 0,
          nodes: ['task'],
          executionIds: ['exec-direct-1'],
          source: 'write',
        },
        {
          path: 'tests/auth/session.test.ts',
          status: 'modified',
          additions: refreshTest.length,
          deletions: 0,
          nodes: ['task'],
          executionIds: ['exec-direct-1'],
          source: 'edit',
        },
      ],
      totalFiles: 3,
      addedCount: 1,
      modifiedCount: 2,
      deletedCount: 0,
      renamedCount: 0,
      totalAdditions: 36 + refreshTest.length,
      totalDeletions: 4,
    };

    const directDiffs = {
      'src/auth/session.ts': {
        runId: 'demo-direct',
        path: 'src/auth/session.ts',
        oldPath: null,
        binary: false,
        truncated: false,
        hiddenLines: 0,
        lines: [
          { kind: 'hunk', text: '@@ -12,10 +12,26 @@ import { requestTokenRotation } from "./oauth";' },
          { kind: 'context', text: 'import { sessionStore } from "./store";' },
          { kind: 'added', text: 'import { SingleFlight } from "./singleFlight";' },
          { kind: 'context', text: '' },
          { kind: 'added', text: 'const refreshFlight = new SingleFlight<SessionTokens>();' },
          { kind: 'added', text: 'const SKEW_MS = 30_000;' },
          { kind: 'context', text: '' },
          { kind: 'context', text: 'export async function getValidTokens(sessionId: string) {' },
          { kind: 'context', text: '  const current = await sessionStore.get(sessionId);' },
          { kind: 'removed', text: '  if (current.expiresAt > Date.now()) return current;' },
          { kind: 'removed', text: '  const rotated = await requestTokenRotation(current.refreshToken);' },
          { kind: 'removed', text: '  await sessionStore.save(sessionId, rotated);' },
          { kind: 'removed', text: '  return rotated;' },
          { kind: 'added', text: '  if (current.expiresAt > Date.now() + SKEW_MS) {' },
          { kind: 'added', text: '    return current;' },
          { kind: 'added', text: '  }' },
          { kind: 'added', text: '' },
          { kind: 'added', text: '  // Coalesce concurrent refreshes per session (RFC 9700 §4.14).' },
          { kind: 'added', text: '  return refreshFlight.run(sessionId, async () => {' },
          { kind: 'added', text: '    const latest = await sessionStore.get(sessionId);' },
          { kind: 'added', text: '    if (latest.expiresAt > Date.now() + SKEW_MS) {' },
          { kind: 'added', text: '      return latest;' },
          { kind: 'added', text: '    }' },
          { kind: 'added', text: '    const rotated = await requestTokenRotation(latest.refreshToken);' },
          { kind: 'added', text: '    await sessionStore.saveAtomic(sessionId, {' },
          { kind: 'added', text: '      ...rotated,' },
          { kind: 'added', text: '      expectedGeneration: latest.generation,' },
          { kind: 'added', text: '    });' },
          { kind: 'added', text: '    return rotated;' },
          { kind: 'added', text: '  });' },
          { kind: 'context', text: '}' },
        ],
      },
      'src/auth/singleFlight.ts': {
        runId: 'demo-direct',
        path: 'src/auth/singleFlight.ts',
        oldPath: null,
        binary: false,
        truncated: false,
        hiddenLines: 0,
        lines: [
          { kind: 'hunk', text: '@@ -0,0 +1,16 @@' },
          { kind: 'added', text: 'export class SingleFlight<T> {' },
          { kind: 'added', text: '  private readonly inFlight = new Map<string, Promise<T>>();' },
          { kind: 'added', text: '' },
          { kind: 'added', text: '  run(key: string, task: () => Promise<T>): Promise<T> {' },
          { kind: 'added', text: '    const existing = this.inFlight.get(key);' },
          { kind: 'added', text: '    if (existing) return existing;' },
          { kind: 'added', text: '' },
          { kind: 'added', text: '    const promise = task().finally(() => {' },
          { kind: 'added', text: '      if (this.inFlight.get(key) === promise) {' },
          { kind: 'added', text: '        this.inFlight.delete(key);' },
          { kind: 'added', text: '      }' },
          { kind: 'added', text: '    });' },
          { kind: 'added', text: '    this.inFlight.set(key, promise);' },
          { kind: 'added', text: '    return promise;' },
          { kind: 'added', text: '  }' },
          { kind: 'added', text: '}' },
        ],
      },
      'tests/auth/session.test.ts': {
        runId: 'demo-direct',
        path: 'tests/auth/session.test.ts',
        oldPath: null,
        binary: false,
        truncated: false,
        hiddenLines: 0,
        lines: [
          { kind: 'hunk', text: `@@ -40,0 +41,${refreshTest.length} @@ describe("getValidTokens", () => {` },
          ...refreshTest.map(text => ({ kind: 'added', text: `  ${text}` })),
        ],
      },
    };

    const directSnapshot = {
      ...empty,
      ...finishedDemo('demo-direct'),
      title: directTitle,
      config,
      planType: 'serial',
      approved: true,
      paused: false,
      phase: 'completed',
      originalGoal: landingGoal,
      graph: {
        nodes: [{ id: 'task', task: landingGoal }],
        edges: [],
      },
      nodes: {
        task: { status: 'completed', revision: 1, head: 'a4c9f21', instruction: '', error: null },
      },
      executions: [
        {
          id: 'exec-direct-1',
          node: 'task',
          revision: 1,
          attempt: 1,
          sessionId: 'demo-direct-session',
          worktree: repository,
          before: '8d1e40b',
          after: 'a4c9f21',
          workspaceLineage: [],
          input: { instruction: landingGoal },
          result: { summary: directSummary },
          status: 'completed',
          startedAt: directEnd - 39_400,
          completedAt: directEnd,
          output: '',
          outputBytes: directOutputBytes,
          pid: null,
          metrics: {
            model: config.model,
            durationSeconds: 39.4,
            assistantMessages: 2,
            tools: 2,
            toolErrors: 0,
            usage: { input: 28400, output: 3120, cacheRead: 19200, cacheWrite: 0, reasoning: 980, totalTokens: 51700 },
          },
          fileChanges: directFileChanges,
        },
      ],
      fileChanges: directFileChanges,
    };

    // -------------------------------------------------------------------------
    // 3) Clean short conversation for Shot 3 (Docked Terminal + Slash Commands)
    //    so the `/mod` command palette floats cleanly in open whitespace with
    //    zero awkward text collisions behind the popup!
    // -------------------------------------------------------------------------
    const terminalSummary = zh
      ? '已为 `src/webhooks/queue.ts` 接入 `Idempotency-Key` 唯一索引与指数退避重试，`vitest` 全部通过。'
      : 'Added `Idempotency-Key` dedup & retry backoff in `src/webhooks/queue.ts` — `vitest` passed **12 / 12**.';

    const terminalEvents = [
      {
        type: 'tool_execution_start',
        toolCallId: 'term-edit',
        toolName: 'edit',
        args: { path: 'src/webhooks/queue.ts', oldText: 'dispatch(event)', newText: 'dispatchIdempotent(event)' },
      },
      {
        type: 'tool_execution_end',
        toolCallId: 'term-edit',
        toolName: 'edit',
        isError: false,
        durationMs: 28,
        result: { content: [{ type: 'text', text: 'Updated src/webhooks/queue.ts' }] },
      },
      {
        type: 'tool_execution_start',
        toolCallId: 'term-test',
        toolName: 'edit',
        args: { path: 'tests/webhooks/queue.test.ts', oldText: '', newText: 'it("deduplicates retries", testRetries);' },
      },
      {
        type: 'tool_execution_end',
        toolCallId: 'term-test',
        toolName: 'edit',
        isError: false,
        durationMs: 16,
        result: { content: [{ type: 'text', text: 'Updated tests/webhooks/queue.test.ts' }] },
      },
      {
        type: 'tool_execution_start',
        toolCallId: 'term-bash',
        toolName: 'bash',
        args: { command: 'npx vitest run tests/webhooks/queue.test.ts' },
      },
      {
        type: 'tool_execution_end',
        toolCallId: 'term-bash',
        toolName: 'bash',
        isError: false,
        durationMs: 280,
        result: { content: [{ type: 'text', text: '12 passed (12)' }], details: { exitCode: 0 } },
      },
      {
        type: 'message_end',
        message: { role: 'assistant', content: [{ type: 'text', text: terminalSummary }] },
      },
    ];
    const terminalOutput = terminalEvents.map(item => JSON.stringify(item)).join('\n') + '\n';
    const terminalOutputBytes = Buffer.byteLength(terminalOutput);

    const terminalFileChanges = {
      files: [
        { path: 'src/webhooks/queue.ts', status: 'modified', additions: 24, deletions: 5, nodes: ['task'], executionIds: ['exec-term-1'], source: 'edit' },
        { path: 'tests/webhooks/queue.test.ts', status: 'modified', additions: 18, deletions: 0, nodes: ['task'], executionIds: ['exec-term-1'], source: 'edit' },
      ],
      totalFiles: 2,
      addedCount: 0,
      modifiedCount: 2,
      deletedCount: 0,
      renamedCount: 0,
      totalAdditions: 42,
      totalDeletions: 5,
    };
    const terminalSnapshot = {
      ...empty,
      ...finishedDemo('demo-terminal'),
      title: terminalTitle,
      config,
      planType: 'serial',
      approved: true,
      paused: false,
      phase: 'completed',
      originalGoal: terminalGoal,
      graph: {
        nodes: [{ id: 'task', task: terminalGoal }],
        edges: [],
      },
      nodes: {
        task: { status: 'completed', revision: 1, head: 'e12c890', instruction: '', error: null },
      },
      executions: [
        {
          id: 'exec-term-1',
          node: 'task',
          revision: 1,
          attempt: 1,
          sessionId: 'demo-term-session',
          worktree: repository,
          before: '8d1e40b',
          after: 'e12c890',
          workspaceLineage: [],
          input: { instruction: terminalGoal },
          result: { summary: terminalSummary },
          status: 'completed',
          startedAt: 1763999000000,
          completedAt: 1763999021000,
          output: '',
          outputBytes: terminalOutputBytes,
          pid: null,
          metrics: {
            model: config.model,
            durationSeconds: 21.0,
            assistantMessages: 1,
            tools: 3,
            toolErrors: 0,
            usage: { input: 14200, output: 1180, cacheRead: 9800, cacheWrite: 0, reasoning: 310, totalTokens: 25490 },
          },
          fileChanges: terminalFileChanges,
        },
      ],
      fileChanges: terminalFileChanges,
    };

    // -------------------------------------------------------------------------
    // 4) Compile (multi-agent graph) fixture: crisp, universally relatable
    //    7-node Full-Stack Billing & Usage execution graph with
    //    Completed + Running + Waiting lanes and a bounded Feedback loop.
    // -------------------------------------------------------------------------
    const graphStart = captureTime - 160_000;
    // Start and finish offsets (seconds from graphStart) follow node dependencies.
    const nodeSpecs = [
      [
        '01_migrations',
        'Define Postgres subscriptions & usage_events tables, migrations, and shared TypeScript types.',
        '定义 Postgres subscriptions 与 usage_events 表结构、迁移脚本与共享 TypeScript 类型。',
        'completed', 0, 79,
      ],
      [
        '02_stripe_client',
        'Build typed Stripe SDK wrapper, webhook signature verifier, and idempotent event store.',
        '封装类型安全的 Stripe 客户端、Webhook 签名校验与幂等事件存储。',
        'completed', 0, 66,
      ],
      [
        '03_billing_api',
        'Implement /api/billing/* endpoints for checkout sessions, plan upgrades, and invoice history.',
        '实现 /api/billing/* 接口，覆盖订阅结账、套餐升降级与账单历史查询。',
        'completed', 82, 135,
      ],
      [
        '04_billing_ui',
        'Build React pricing table, live usage meter charts, and self-serve billing portal views.',
        '开发 React 套餐定价表、实时用量仪表盘图表与自助账单管理页。',
        'running', 82,
      ],
      [
        '05_usage_metering',
        'Build async usage ingestion worker, hourly rollups, and real-time quota guard middleware.',
        '构建异步用量采集 Worker、按小时聚合任务与实时配额守卫中间件。',
        'running', 84,
      ],
      [
        '06_e2e_security_audit',
        'Run Playwright E2E & quota edge tests; send <FEEDBACK> to 05_usage_metering on drift.',
        '运行 Playwright E2E 与配额边界压测；发现偏差向 05_usage_metering 发送反馈。',
        'waiting',
      ],
      [
        '07_docs_and_release',
        'Generate OpenAPI billing spec, migration runbook, and release verification checklist.',
        '生成计费模块 OpenAPI 规范、数据库迁移手册与发布验收清单。',
        'waiting',
      ],
    ];

    const nodes = nodeSpecs.map(([id, en, cn]) => ({
      id, task: zh ? cn : en,
      isolatedWorkspace: id !== '06_e2e_security_audit' && id !== '07_docs_and_release',
    }));
    const names = nodes.map(node => node.id);
    assert.equal(new Set(names).size, 7, 'demo node names must be unique');

    const dependencies = [
      ['01_migrations', '03_billing_api'],
      ['02_stripe_client', '03_billing_api'],
      ['01_migrations', '04_billing_ui'],
      ['02_stripe_client', '04_billing_ui'],
      ['01_migrations', '05_usage_metering'],
      ['02_stripe_client', '05_usage_metering'],
      ['03_billing_api', '06_e2e_security_audit'],
      ['04_billing_ui', '06_e2e_security_audit'],
      ['05_usage_metering', '06_e2e_security_audit'],
      ['06_e2e_security_audit', '07_docs_and_release'],
    ].map(([from, to]) => ({ from, to, feedback: false }));

    const edges = [...dependencies, { from: '06_e2e_security_audit', to: '05_usage_metering', feedback: true }];
    assert.equal(edges.length, 11);
    assert.equal(new Set(edges.map(edge => `${edge.from}:${edge.to}`)).size, edges.length, 'edges must be unique');
    assert.ok(edges.every(edge => names.includes(edge.from) && names.includes(edge.to) && edge.from !== edge.to));

    const remaining = new Set(names);
    const executionBatches = [];
    while (remaining.size) {
      const ready = [...remaining].filter(name =>
        dependencies.every(edge => edge.to !== name || !remaining.has(edge.from))).sort();
      assert.ok(ready.length, 'demo dependencies must be acyclic');
      executionBatches.push(ready);
      for (const name of ready) remaining.delete(name);
    }
    assert.deepEqual(executionBatches.map(batch => batch.length), [2, 3, 1, 1]);

    const terminals = names.filter(name => !dependencies.some(edge => edge.from === name)).sort();
    assert.deepEqual(terminals, ['07_docs_and_release']);

    const graphNodesState = Object.fromEntries(
      nodeSpecs.map(([id, , , status]) => [
        id,
        {
          status,
          revision: 1,
          head: status === 'completed' ? `9b4e1${id.slice(0, 2)}` : null,
          instruction: '',
          error: null,
        },
      ]),
    );

    const graphExecutions = nodeSpecs
      .filter(([, , , status]) => status !== 'waiting')
      .map(([id, en, cn, status, startSeconds, finishSeconds], idx) => ({
        id: `exec-graph-${idx + 1}`,
        node: id,
        revision: 1,
        attempt: 1,
        sessionId: `demo-graph-${id}`,
        worktree: nodes.find(node => node.id === id).isolatedWorkspace
          ? paths.join(dataPath, 'workspaces', 'demo-graph', id) : repository,
        before: '8d1e40b',
        after: graphNodesState[id].head,
        workspaceLineage: [],
        input: { instruction: zh ? cn : en },
        result: status === 'completed' ? { summary: 'Done' } : null,
        status,
        startedAt: graphStart + startSeconds * 1000,
        completedAt: status === 'completed' ? graphStart + finishSeconds * 1000 : null,
        output: '',
        outputBytes: 0,
        pid: null,
      }));

    const graphSnapshot = {
      ...empty,
      ...runFixture('demo-graph', 1, { ...workerActivity, scheduling: true }),
      title: graphTitle,
      config,
      planType: 'graph',
      approved: true,
      paused: false,
      planningId: 'demo-plan',
      planning: {
        planningId: 'demo-plan',
        roles: {
          planner: {
            model: config.model,
            sessionId: 'demo-planner-session',
            sessionStart: new Date(graphStart - 12_600).toISOString(),
            durationSeconds: 12.6,
            assistantMessages: 2,
            tools: 3,
            toolErrors: 0,
            usage: { input: 11800, output: 1540, cacheRead: 8200, cacheWrite: 0, reasoning: 490, totalTokens: 22030 },
          },
        },
        totalPlanningDuration: 12.6,
        modelDuration: 11.4,
        status: 'completed',
        planType: 'graph',
        goal: graphGoal,
        runId: 'demo-graph',
      },
      phase: 'running',
      originalGoal: graphGoal, graph: { nodes, edges },
      nodes: graphNodesState,
      executions: graphExecutions,
      plan: { executionBatches, rootNodes: executionBatches[0], terminals, warnings: [] },
      events: [{ sequence: 1, timestamp: 1, type: 'created', planning_id: 'demo-plan' }],
    };

    const thinkingText = zh
      ? '先并行完成数据库表结构迁移与 Stripe 客户端封装；随后同时展开计费 API、React 前端仪表盘与用量计量 Worker 三条独立分支；由 `06_e2e_security_audit` 统一做全栈回归与配额边界审计（发现偏差向 `05_usage_metering` 触发有界 `<FEEDBACK>`），通过后由 `07_docs_and_release` 生成文档与发布清单。'
      : 'Start by running schema migration and the Stripe client in parallel, then fan out the billing API, React dashboard, and usage metering worker concurrently. Check the integrated files with `06_e2e_security_audit` (wired with bounded `<FEEDBACK>` to `05_usage_metering` on quota drift) before generating OpenAPI docs and the release runbook.';

    const bashOut = [
      'package.json',
      'db/migrations/',
      'src/api/',
      'src/workers/',
      'src/web/pages/',
    ].join('\n');

    const archDoc = [
      '# Pulse Cloud Billing Architecture',
      '- Stack: TypeScript, Postgres 16, Stripe API, React 19, Playwright E2E',
      '- Requirements: idempotent webhook handling, hourly usage rollups, strict tenant quota isolation',
    ].join('\n');

    const summaryText = zh
      ? '已启动执行图，**7 个节点中有 3 个已完成**。\n\n- **已完成**：Postgres 迁移、Stripe 客户端和计费 API。\n- **并行开发中**：React 仪表盘（`04`）和用量计量 Worker（`05`）。\n- **接下来**：`06` 会模拟用户升级套餐，核对页面配额和实际限制。若计量有误，发回 `05` 修正并重新验证。最后由 `07` 生成文档和发布清单。'
      : 'The graph is running. **3 of 7 nodes are done.**\n\n- **Done:** Postgres migration, Stripe client and billing API.\n- **In parallel:** React dashboard (`04`) and usage worker (`05`).\n- **Next:** `06` will simulate a plan upgrade and compare the displayed quota with the enforced limit. It can send metering errors back to `05` for a fix and retest. `07` will prepare the docs and release checklist.';

    const plannerEvents = [
      {
        type: 'message_end',
        message: { role: 'assistant', content: [{ type: 'thinking', thinking: thinkingText }] },
      },
      {
        type: 'tool_execution_start',
        toolCallId: 'inspect-repo',
        toolName: 'bash',
        args: { command: 'ls -la src db' },
      },
      {
        type: 'tool_execution_end',
        toolCallId: 'inspect-repo',
        toolName: 'bash',
        isError: false,
        durationMs: 72,
        result: { content: [{ type: 'text', text: bashOut }], details: { exitCode: 0 } },
      },
      {
        type: 'tool_execution_start',
        toolCallId: 'read-spec',
        toolName: 'read',
        args: { path: 'docs/BILLING_SPEC.md' },
      },
      {
        type: 'tool_execution_end',
        toolCallId: 'read-spec',
        toolName: 'read',
        isError: false,
        result: { content: [{ type: 'text', text: archDoc }] },
      },
      {
        type: 'tool_execution_start',
        toolCallId: 'graph',
        toolName: 'edit_graph',
        args: { nodes: nodes.map(({ id, task }) => ({ id, task })), edges },
      },
      {
        type: 'tool_execution_end',
        toolCallId: 'graph',
        toolName: 'edit_graph',
        isError: false,
        result: {
          content: [{ type: 'text', text: `Successfully applied ${nodes.length} node edit(s) and ${edges.length} edge edit(s).` }],
          details: {},
        },
      },
      {
        type: 'message_end',
        message: { role: 'assistant', content: [{ type: 'text', text: summaryText }] },
      },
    ];
    const plannerOutput = plannerEvents.map(item => JSON.stringify(item)).join('\n') + '\n';
    const plannerOutputBytes = Buffer.byteLength(plannerOutput);

    // -------------------------------------------------------------------------
    // 5) Bundled Pi extensions, providers & slash commands fixture
    // -------------------------------------------------------------------------
    const extensionCatalog = {
      globalDirectory: paths.join(home, '.pi', 'agent'),
      codeMode: 'auto',
      openaiCodeModeOnly: true,
      searchSettings: { providers: [], locked: null, publicAllowed: true, search: null, fetch: null },
      // The example operator has explicitly added global Fast.
      extensions: declarations.map(({ id, name, required, defaultEnabled }) => ({
        id, name, source: id, path: `bundled/${name}`, bundled: true, required,
        enabled: defaultEnabled || id === bundled.fast.id,
        ...(id === bundled.fast.id ? { fastScope: 'global' } : {}),
      })),
    };

    const providerCatalog = {
      providers: [
        {
          id: 'anthropic',
          name: 'Anthropic',
          configured: true,
          authType: 'oauth',
          methods: [
            { id: 'oauth', name: 'OAuth' },
            { id: 'api_key', name: 'API key' },
          ],
        },
        {
          id: 'openai-codex',
          name: 'OpenAI Codex',
          configured: true,
          authType: 'oauth',
          methods: [
            { id: 'oauth', name: 'OAuth' },
          ],
        },
      ],
      models: [
        {
          ...demoModel,
          api: 'openai-codex-responses',
          contextWindow: 272000,
          available: true,
          thinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
          thinkingLevelFallbacks: {},
        },
        {
          id: 'claude-sonnet-4-5',
          provider: 'anthropic',
          name: 'Claude Sonnet 4.5',
          api: 'anthropic-messages',
          contextWindow: 200000,
          available: true,
          thinkingLevels: ['off', 'low', 'medium', 'high', 'xhigh'],
          thinkingLevelFallbacks: {},
        },
      ],
      hiddenModels: [],
      warning: null,
    };

    const slashCommands = [
      { name: 'deploy-status', description: zh ? '查看最近一次部署的状态' : 'Check the latest deployment', source: 'extension' },
      { name: 'goal', source: 'extension' },
      { name: 'fast', action: 'speed', description: 'Toggle Fast for this session [on|off|status]', source: 'extension' },
      { name: 'ultra', action: 'alternateSpeed', description: 'Toggle Ultra Fast for this session [on|off|status]', source: 'extension' },
      { name: 'timeout', description: zh ? '设置 Bash 工具默认超时（默认 120s）' : 'Set default bash tool timeout (default 120s)', source: 'pi-simple-timeout' },
      { name: 'pi-trim', description: zh ? '查看或切换系统提示词精简模式（default / aggressive）' : 'Switch system-prompt trim mode (default / aggressive)', source: 'pi-trim' },
      { name: 'mcp', description: zh ? '查看、登录或重连 MCP 服务器' : 'Inspect, log in, or reconnect MCP servers', source: 'builtin:mcp' },
    ];

    const prompt = macos ? 'alex@MacBook-Pro \x1b[1;34mpulse-cloud\x1b[0m % ' : `PS ${repository}> `;
    const terminalOutputSample = [
      `${prompt}\x1b[33mgit\x1b[0m status --short\r\n`,
      ' \x1b[33mM\x1b[0m src/webhooks/queue.ts\r\n',
      ' \x1b[33mM\x1b[0m tests/webhooks/queue.test.ts\r\n',
      `${prompt}\x1b[33mnpx\x1b[0m vitest run tests/webhooks/queue.test.ts\r\n`,
      '\r\n',
      ' \x1b[32m✓\x1b[0m tests/webhooks/queue.test.ts \x1b[90m(12 tests)\x1b[0m \x1b[33m248ms\x1b[0m\r\n',
      '\r\n',
      ' \x1b[1;32mTest Files\x1b[0m  \x1b[1;32m1 passed\x1b[0m \x1b[90m(1)\x1b[0m',
      '\r\n      ',
      '\x1b[1;32mTests\x1b[0m  \x1b[1;32m12 passed\x1b[0m \x1b[90m(12)\x1b[0m\r\n',
      prompt,
    ].join('');

    // Use smaller logical windows at 2× so text stays readable when GitHub scales the images down.
    const viewportSize = { width: 1408, height: 792 };
    const context = await createDesktopContext(browser, lang, platform, {
      terminalOutput: terminalOutputSample, viewport: viewportSize, deviceScaleFactor: 2,
    });
    await context.addInitScript(({
      repository,
      secondaryRepository,
      dataPath,
      config,
      runLabels,
      authSection,
      runs,
    }) => {
      const setScoped = (key, val) => {
        const json = JSON.stringify(val);
        localStorage.setItem(`pi-n-format-v1:${dataPath}:${key}`, json);
        localStorage.setItem(`pi-n-format-v1::${key}`, json);
      };

      localStorage.setItem('pi_n_data_path', dataPath);
      localStorage.setItem('pi_n_accent_color_v1', 'blue');
      localStorage.setItem('pi_n_landing_background_v1', 'grid');
      localStorage.setItem('pi_n_collapse_cards_v1', '0');
      localStorage.setItem('pi_n_execution_overview_v1', '0'); // Keep the full graph visible in the Compile shot.
      localStorage.setItem('pi_n_projects', JSON.stringify([
        {
          id: repository,
          path: repository,
          name: 'pulse-cloud',
          branch: 'main',
          clean: true,
          lastOpened: 2,
        },
        {
          id: secondaryRepository,
          path: secondaryRepository,
          name: 'pulse-docs',
          branch: 'main',
          clean: true,
          lastOpened: 1,
        },
      ]));
      setScoped('pi_n_workspace_runs', { [repository]: runs });
      setScoped('pi_n_run_sections_v1', { 'demo-direct': authSection, 'demo-fork': authSection });
      setScoped('pi_n_pinned_runs', {
        'demo-graph': 'coral',
        'demo-minimal': 'yellow',
      });
      setScoped('pi_n_run_labels', runLabels);
      setScoped('pi_n_config', config);
      localStorage.setItem('pi_n_workbench_split_ratio', '0.5');
      localStorage.setItem('pi_n_changes_split_ratio', '0.6');
    }, {
      repository,
      secondaryRepository,
      dataPath,
      config,
      runLabels,
      authSection,
      runs,
    });

    const errors = [];
    let voiceWidget;
    let codexUsage = { plan: null, weekly: quotaWindow(80, 72), fiveHour: quotaWindow(62, 2.5) };
    const snapshots = new Map([minimalSnapshot, directSnapshot, terminalSnapshot, graphSnapshot]
      .map(view => [view.runId, view]));
    await routeFixtureApi(context, async route => {
      const command = new URL(route.request().url()).pathname.slice(5);
      const body = route.request().postDataJSON() || {};

      if (command === 'get_workspace_image') {
        const png = (await (chartPngs ??= renderChartPngs(browser, zh)))[body.path];
        if (png) {
          await route.fulfill({
            status: 200,
            contentType: 'image/png',
            body: png,
          });
          return;
        }
        await route.fulfill({ status: 404, body: 'Not found' });
        return;
      }

      let result;
      switch (command) {
        case 'bootstrap':
        case 'save_config':
          result = {
            config,
            snapshot: empty,
            runs,
            conversations: runs.map(runId => ({
              runId,
              repository,
              updatedAt: updatedAtByRun[runId],
              title: runLabels[runId],
              planType: runId === 'demo-graph' ? 'graph' : 'serial',
              phase: runId === 'demo-graph' ? 'running' : 'completed',
              hasActiveExecutions: runId === 'demo-graph',
            })),
            repositoryInfo: repoInfo,
            supportsAmbientHooks: true,
            dataPath,
          };
          break;
        case 'ambient_hook_runs':
          result = { runs: [{ runId: 'demo-hook', name: zh ? '跟踪依赖更新' : 'Track dependency updates' }], hasHooks: true };
          break;
        case 'history':
        case 'snapshot':
        case 'snapshot_if_changed': {
          const snapshot = body.runId ? snapshots.get(body.runId) : empty;
          if (!snapshot) return route.fulfill(missingRun);
          result = command === 'snapshot_if_changed' ? fixturePoll(body, snapshot, 'demo') : snapshot;
          break;
        }
        case 'get_planning_output': {
          const offset = body.offset || 0;
          result = {
            planningId: body.planningId,
            role: 'planner',
            content: offset ? '' : plannerOutput,
            startOffset: offset,
            nextOffset: plannerOutputBytes,
            totalBytes: plannerOutputBytes,
            complete: true,
            running: false,
          };
          break;
        }
        case 'get_execution_output': {
          const offset = body.offset || 0;
          const isMin = body.runId === 'demo-minimal' || body.executionId === 'exec-min-1';
          const isTerm = body.runId === 'demo-terminal' || body.executionId === 'exec-term-1';
          const out = isMin ? minimalOutput : isTerm ? terminalOutput : directOutput;
          const total = isMin ? minimalOutputBytes : isTerm ? terminalOutputBytes : directOutputBytes;
          result = {
            runId: body.runId || 'demo-direct',
            executionId: body.executionId || (isMin ? 'exec-min-1' : isTerm ? 'exec-term-1' : 'exec-direct-1'),
            content: offset ? '' : out,
            startOffset: offset,
            nextOffset: total,
            totalBytes: total,
            complete: true,
            status: 'completed',
          };
          break;
        }
        case 'get_file_changes':
          result = {
            offset: body.offset, limit: body.limit, orderVersion: 'demo',
            runId: body.runId || 'demo-graph',
            executionId: null,
            executionIds: null,
            summary: body.runId === 'demo-direct'
              ? directFileChanges
              : body.runId === 'demo-minimal'
                ? minimalFileChanges
                : body.runId === 'demo-terminal'
                  ? terminalSnapshot.fileChanges
                  : {
                      files: [],
                      totalFiles: 0,
                      addedCount: 0,
                      modifiedCount: 0,
                      deletedCount: 0,
                      renamedCount: 0,
                      totalAdditions: 0,
                      totalDeletions: 0,
                    },
          };
          break;
        case 'get_file_diff': {
          const diffs = body.runId === 'demo-minimal' ? { [migrationPath]: migrationDiff, [routePath]: routeDiff } : directDiffs;
          result = diffs[body.path] || {
            runId: body.runId || 'demo-direct',
            path: body.path || '',
            oldPath: null,
            binary: false,
            truncated: false,
            hiddenLines: 0,
            lines: [],
          };
          break;
        }
        case 'repository_status':
          result = {
            repository, valid: true, error: null,
            branchStatus: { branch: repoInfo.branch, commit: '8d1e40b', upstream: 'origin/main', ahead: 0, behind: 0, defaultBranch: 'main' },
          };
          break;
        case 'sync_workspace_branch':
          result = { branch: repoInfo.branch, commit: '8d1e40b', upstream: 'origin/main', ahead: 0, behind: 0, defaultBranch: 'main' };
          break;
        case 'detect_repository':
          result = repoInfo;
          break;
        case 'list_plannings':
          result = [];
          break;
        case 'list_files':
          result = { files: ['src/auth/session.ts', 'src/auth/singleFlight.ts', 'tests/auth/session.test.ts'] };
          break;
        case 'list_skills':
          result = { skills: [{ name: 'deploy-preview', scope: 'workspace', description: zh ? '部署预览版本并运行冒烟测试' : 'Deploy a preview build and run smoke tests' }] };
          break;
        case 'provider_auth':
          if (body.operation === 'codex_usage') result = codexUsage;
          else if (body.operation === 'claude_usage') result = { weekly: quotaWindow(67, 120), fiveHour: quotaWindow(45, 1.5) };
          else result = body.operation === 'model_visibility' ? { hiddenModels: [] } : providerCatalog;
          break;
        case 'pi_extensions':
          if (body.operation === 'mcp_catalog') {
            result = {
              autoEnableCodemode: true, errorCount: 0, needsManualDiscovery: false,
              servers: [
                { name: 'github', enabled: true, sources: ['global'], exposure: 'codemode', hasToolOverrides: false },
                { name: 'project-docs', enabled: true, sources: ['project'], exposure: 'deferred', hasToolOverrides: false },
              ],
            };
            break;
          }
          result = body.operation === 'fast_status' ? { mode: 'fast' } : extensionCatalog;
          break;
        case 'session_ui':
          if (body.operation === 'home') result = { graph: [], serial: [] };
          else if (body.operation === 'run') {
            result = voiceWidget && body.runId === 'demo-terminal'
              ? [{ kind: 'widget', key: 'voice', lines: [voiceWidget], below: false }] : [];
          } else throw new Error(`Unexpected session UI operation: ${body.operation}`);
          break;
        case 'composer_command':
        case 'extension_command':
          result = body.home
            ? { instance: 'home:demo', draftId: 'home:demo', commands: slashCommands }
            : { instance: 'demo-cmd', commands: slashCommands };
          break;
        default:
          errors.push(`Unexpected API: ${command}`);
          result = null;
      }
      try {
        await route.fulfill({ json: { result } });
      } catch {
        /* A superseded poll can be aborted. */
      }
    }, { sessionUi: true });

    const page = await context.newPage();
    await page.clock.setFixedTime(new Date(captureTime));
    page.setDefaultTimeout(15_000);
    page.setDefaultNavigationTimeout(90_000);
    page.on('pageerror', error => errors.push(String(error)));

    const openHome = async () => {
      await page.goto(`http://127.0.0.1:${server.httpServer.address().port}`, { waitUntil: 'domcontentloaded' });
      await page.locator('.sidebar-bottom-btn').waitFor();
      await page.locator('.landing-page-grid').waitFor();
      await page.waitForFunction(() => getComputedStyle(document.querySelector('.landing-background')).opacity === '1');
      return createDesktopCapture(page, platform);
    };
    let captureFrame = await openHome();
    // Use the app's explicit preference: Chromium can coalesce consecutive system
    // theme changes while a menu or dialog is open.
    const setTheme = async theme => {
      await page.evaluate(async value => {
        const { setThemePreference } = await import('/src/services/displayPreferences.ts');
        setThemePreference(value);
      }, theme);
      await page.waitForFunction(dark => document.documentElement.classList.contains('dark') === dark, theme === 'dark');
    };
    const capture = async (name, { highlight, ...options } = {}) => {
      if (highlight) await highlight.hover();
      else await page.mouse.move(10, 10);
      await page.evaluate(() => document.fonts.ready);
      for (const colorScheme of ['light', 'dark']) {
        await setTheme(colorScheme);
        const path = `${outputDir}/readme-${name}${zh ? '-zh' : ''}${colorScheme === 'dark' ? '-dark' : ''}.webp`;
        const png = await captureFrame(options);
        if (!options.target && !options.clip) {
          assert.equal(png.readUInt32BE(16) * 9, png.readUInt32BE(20) * 16, `${name} must be 16:9 including the frame`);
        }
        const image = execFileSync('cwebp', ['-quiet', '-lossless', '-exact', '-m', '5', '-o', '-', '--', '-'], { input: png });
        screenshots.set(path, image);
        console.log(`Captured ${path}`);
      }
      await setTheme('light');
    };
    const captureComposer = async (name, options) => {
      await page.locator('[data-testid="composer-fast-toggle"][aria-pressed="true"] svg').waitFor({ timeout: 5000 });
      if (name !== 'home') {
        const gap = await page.evaluate(() => {
          const message = document.querySelector('.initial-query-scroll .chat-bubble-user');
          // macOS overlays the scroller; Windows adds a border above it.
          const titlebar = document.querySelector('.desktop-titlebar').getBoundingClientRect();
          const scroller = message.closest('.initial-query-scroll').getBoundingClientRect();
          return message.getBoundingClientRect().top - Math.max(titlebar.bottom, scroller.top);
        });
        assert.equal(gap, macos ? 12 : 24, `preserve the ${platform} resting gap above the first message in ${name}`);
      }
      await capture(name, options);
    };

    // Show both loaded rings in the close-up, with only the Codex card open.
    const codexRing = page.getByRole('img', { name: /Codex/ });
    const claudeRing = page.getByRole('img', { name: /Claude/ });
    await claudeRing.locator('svg g').nth(1).waitFor();
    await codexRing.hover();
    const usageCard = page.locator('.provider-usage-card');
    await usageCard.getByText(/Codex/).waitFor();
    await usageCard.locator('.provider-usage-row small').nth(1).waitFor();
    const usageTop = Math.floor((await usageCard.boundingBox()).y) - 16;
    await capture('codex-usage', {
      highlight: codexRing,
      clip: { x: 0, y: usageTop, width: 368, height: viewportSize.height - usageTop },
    });
    await page.mouse.move(10, 10);
    await usageCard.waitFor({ state: 'hidden' });

    // -------------------------------------------------------------------------
    // Shot 1: Home / Landing screen (Tri-color notebook grid, Direct & Compile)
    // -------------------------------------------------------------------------
    // Reload with just the Codex Pro diamond for the regular workbench shots.
    await page.evaluate(() => localStorage.setItem('pi_n_claude_usage_v1', '0'));
    codexUsage = { plan: 'Pro', weekly: quotaWindow(80, 72), fiveHour: null };
    captureFrame = await openHome();
    await codexRing.locator('svg rect').waitFor();
    assert.equal(await page.locator('.sidebar-usage-ring').count(), 1);
    await page.locator('.landing-screen .composer-tools-trigger').waitFor();
    await page.getByRole('heading', { name: 'Ambient Hook', exact: true }).waitFor();
    await page.locator('[data-run-id="demo-hook"]').waitFor();
    await page.getByRole('heading', { name: authSection, exact: true }).waitFor();
    await page.locator('[data-run-id="demo-fork"]').getByText(runLabels['demo-fork'], { exact: true }).waitFor();
    await page.locator('.landing-screen [data-testid="composer-model-selector"]').filter({ hasText: demoModel.name }).waitFor();
    await page.locator('.landing-screen textarea').fill(landingGoal);
    await page.locator('.landing-screen textarea').blur();
    assert.ok(await page.locator('.runs-label .sidebar-section-title').evaluate(el => el.scrollWidth <= el.clientWidth + 1),
      'show the full Conversation heading');
    assert.deepEqual(await page.locator('.landing-screen .prompt-box-mode-btn').allTextContents(), ['Direct', 'Compile']);

    await captureComposer('home');

    // Show the expanded tools in the close-up and the default + in the full window.
    const promptBox = page.locator('.landing-screen .prompt-box-container');
    assert.ok(await promptBox.locator('textarea').evaluate(el => el.scrollHeight <= el.clientHeight + 1));
    await promptBox.getByTestId('composer-tools').click();
    const tools = promptBox.getByRole('menu');
    assert.equal(await tools.getByRole('menuitem').count(), 3);
    await capture('prompt', { target: promptBox });
    await page.keyboard.press('Escape');
    await tools.waitFor({ state: 'hidden' });

    // Show both ways to branch a Direct conversation alongside its numbered fork.
    const original = page.locator('[data-run-id="demo-direct"]');
    const card = await original.boundingBox();
    await original.click({ button: 'right', position: { x: card.width - 24, y: card.height / 2 } });
    const menu = page.getByRole('menu', { name: directTitle, exact: true });
    await menu.getByRole('menuitem', { name: zh ? '创建分支' : 'Create branch' }).waitFor();
    const heading = await page.locator('.runs-label').boundingBox();
    const actions = await menu.boundingBox();
    const top = Math.floor(heading.y - 8);
    await capture('branches', {
      highlight: menu.getByRole('menuitem', { name: zh ? '转到 Compile' : 'Switch to Compile' }),
      clip: {
        x: 0, y: top, width: Math.ceil(actions.x + actions.width + 24),
        height: Math.ceil(actions.y + actions.height + 24) - top,
      },
    });
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'hidden' });

    // -------------------------------------------------------------------------
    // Keep both activity rows and the text separating them visible in the capture.
    // -------------------------------------------------------------------------
    // Keep both panes legible at README width by using the app's sidebar handle.
    const collapseSidebar = async () => {
      await page.locator('.sidebar-resizer').dragTo(page.locator('.app-shell'), { targetPosition: { x: 0, y: 200 } });
      await page.locator('.sidebar-expand').waitFor();
    };
    await page.locator('[data-run-id="demo-minimal"]').click();
    await collapseSidebar();
    const collapseCards = page.getByTestId('collapse-cards-trigger');
    await collapseCards.click();
    const rows = page.getByTestId('activity-summary-row');
    const finalLine = page.locator('.initial-query-scroll blockquote');
    await finalLine.waitFor();
    assert.equal(await rows.count(), 2);
    const changes = page.getByTestId('workspace-changes-trigger');
    await changes.click();
    const pane = page.getByTestId('workspace-changes-pane');
    for (const path of [migrationPath, routePath]) {
      const file = pane.locator(`[data-file-path="${path}"]`);
      await file.locator('.changed-file-row').click();
      await file.getByTestId('changed-file-diff').waitFor();
    }
    await page.waitForTimeout(450);
    const diffs = pane.getByTestId('changed-file-diff');
    assert.equal(await diffs.count(), 2);
    assert.ok(await diffs.evaluateAll(elements => elements.every(el => {
      const rect = el.getBoundingClientRect();
      return rect.height > 0 && rect.bottom <= innerHeight && el.scrollWidth <= el.clientWidth + 1;
    })), 'both file diffs must fit without clipping');
    await checkReply(page, { rowCount: 4 });
    const viewport = await page.locator('.initial-query-scroll').boundingBox();
    let bottom = viewport.y;
    for (const part of [page.getByText(minimalIntro, { exact: true }), rows.first(), page.getByText(minimalFinding, { exact: true }), rows.last(), finalLine]) {
      const box = await part.boundingBox();
      assert.ok(box && box.y >= bottom && box.y + box.height <= viewport.y + viewport.height, 'all five transcript parts must be visible in order');
      bottom = box.y + box.height;
    }
    assert.equal(await collapseCards.getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('.initial-query-scroll img').count(), 0);
    await captureComposer('minimal');
    await page.locator('.sidebar-expand').click();
    await changes.click();
    await pane.waitFor({ state: 'hidden' });
    await collapseCards.click(); // Show the detailed transcript behind Settings.

    // -------------------------------------------------------------------------
    // Shot 2: Settings -> Enabled extensions, including opt-in Fast
    // -------------------------------------------------------------------------
    await page.locator('[data-run-id="demo-terminal"]').click();
    await page.locator('.tool-call-card').first().waitFor();
    await page.waitForTimeout(250);
    await page.setViewportSize({ ...viewportSize, height: 960 }); // Fit Settings crops above the footer.
    await page.locator('.sidebar-bottom-btn').click();
    await page.locator('.settings-modal').waitFor();
    const enabled = page.locator('.extension-settings ul').first();
    await enabled.getByText('pi-n-fast', { exact: true }).waitFor();
    await page.waitForTimeout(400);
    await page.getByRole('button', { name: zh ? '扩展' : 'Extensions', exact: true }).click();
    await page.waitForTimeout(200);
    await enabled.getByText('pi-goal-rail', { exact: true }).waitFor();
    await enabled.evaluate(list => list.scrollIntoView({ block: 'center', behavior: 'instant' }));
    assert.ok(await enabled.evaluate(list => {
      const scroller = list.closest('.settings-sections').getBoundingClientRect();
      const rect = list.getBoundingClientRect();
      return rect.top >= scroller.top && rect.bottom <= scroller.bottom;
    }), 'all enabled extensions must fit above the Settings footer');
    await capture('plugins', { target: enabled });

    await page.getByRole('navigation').getByRole('button', { name: 'Harness', exact: true }).click();
    const harness = page.locator('[aria-labelledby="harness-settings-title"]');
    await harness.getByText('project-docs', { exact: true }).waitFor();
    // Keep the menu closed so it doesn't cover the OpenAI switch.
    assert.equal(await harness.getByRole('combobox', { name: 'Code Mode' }).innerText(), zh ? '自动' : 'Auto');
    assert.ok(await harness.getByRole('checkbox', { name: /OpenAI/ }).isChecked());
    const clip = await harness.evaluate(section => {
      const { x, y, width, height } = section.getBoundingClientRect();
      return { x: x - 20, y: y + 2, width: width + 40, height: height - 5 };
    });
    await capture('harness', { clip });

    // Stage a Direct-only layout without changing any of the workbench shots.
    await page.getByRole('button', { name: 'UI', exact: true }).click();
    const controls = page.locator('[aria-labelledby="ui-settings-title"] .settings-group-surface');
    await controls.getByRole('checkbox', { name: zh ? '打开 Compile 模式' : 'Enable Compile mode' }).uncheck();
    assert.equal(await controls.getByRole('button', { name: 'Ambient Hook' }).getAttribute('aria-pressed'), 'true');
    await page.mouse.move(10, 10);
    assert.ok(await controls.getByRole('checkbox', { name: zh ? '显示执行拓扑概览' : 'Show execution graph overview' }).isDisabled());
    const deliveryMode = controls.getByRole('combobox', { name: zh ? '运行时发送消息' : 'Messages while running' });
    assert.equal(await deliveryMode.evaluate(el => el.value), 'steer');
    // Stop at Composer buttons, before the separate subscription settings.
    const composerClip = await controls.evaluate(el => {
      const { x, y, width } = el.getBoundingClientRect();
      const { bottom } = el.querySelector('.settings-composer-row').getBoundingClientRect();
      return { x, y, width, height: bottom - y };
    });
    await capture('composer', { clip: composerClip });
    await page.locator('.settings-modal-content .settings-sections').evaluate(el => {
      const accentTitle = el.querySelector('.settings-ui-group-title');
      if (!accentTitle) return;
      const scrollerRect = el.getBoundingClientRect();
      const titleRect = accentTitle.getBoundingClientRect();
      el.scrollTop = Math.max(0, el.scrollTop + (titleRect.top - scrollerRect.top) - 16);
    });
    await page.waitForTimeout(200);
    const appearanceClip = await page.locator('.settings-modal-content .settings-sections').evaluate(el => {
      const scroller = el.getBoundingClientRect();
      const first = el.querySelector('.settings-ui-group-title')?.getBoundingClientRect();
      const last = el.querySelector('.settings-background-options')?.getBoundingClientRect();
      if (!first || !last) return null;
      const fits = first.top >= scroller.top && last.bottom <= scroller.bottom;
      const pad = 16;
      return {
        fits,
        clip: {
          x: Math.round(first.left - pad),
          y: Math.round(first.top - pad),
          width: Math.round(Math.max(first.width, last.width) + pad * 2),
          height: Math.round((last.bottom - first.top) + pad * 2),
        },
      };
    });
    assert.ok(appearanceClip && appearanceClip.fits, 'Accent color and Home background options must fit above the Settings footer');
    await capture('appearance', { clip: appearanceClip.clip });
    await page.locator('.settings-modal-header .icon-button').click();
    await page.locator('.settings-modal').waitFor({ state: 'hidden' });

    // -------------------------------------------------------------------------
    // Shot 3: Docked Workspace Terminal + Pi Slash Commands (clean spacious view)
    // -------------------------------------------------------------------------
    await page.setViewportSize(viewportSize);
    await collapseCards.click();
    await page.getByTestId('activity-summary-row').waitFor();
    await page.getByTestId('composer-tools').click();
    await page.getByTestId('composer-terminal-action').click();
    await page.locator('.workspace-terminal-dock').waitFor();
    await page.getByTestId('composer-terminal-toggle').waitFor();
    await page.locator('.workspace-terminal-title-shell').getByText(macos ? 'zsh' : 'pwsh', { exact: true }).waitFor();
    await page.locator('.xterm-rows').filter({ hasText: '12 passed' }).waitFor();
    const composerInput = page.locator('.pane-bottom-chat textarea').first();
    await composerInput.click();
    await composerInput.fill('/deploy');
    const suggestions = page.locator('.prompt-box-suggestion-item');
    await suggestions.filter({ hasText: '/deploy-status' }).waitFor();
    await suggestions.filter({ hasText: '/skill:deploy-preview' }).waitFor();
    await page.waitForTimeout(350);
    if (!macos) await page.locator('.initial-query-scroll').evaluate(el => { el.scrollTop = 0; });
    await page.waitForTimeout(150);
    assert.equal(await collapseCards.getAttribute('aria-pressed'), 'true');
    const palette = await page.locator('.prompt-session-suggestions').boundingBox();
    const footer = await collapseCards.boundingBox();
    assert.ok(palette.y >= footer.y + footer.height, 'command palette must clear the last reply');
    await captureComposer('terminal');

    await composerInput.fill('');
    await composerInput.blur();
    await page.locator('[data-terminal-action="close"]').click();
    await page.getByTestId('workspace-terminal-dock').waitFor({ state: 'hidden' });

    // Replay two Pi Voice widget updates and the corresponding editor selection
    // in a single conversation, using the same model and theme as the other shots.
    const voiceBox = page.locator('.pane-bottom-chat .prompt-box-container');
    const voiceLine = voiceBox.locator('.prompt-session-widgets .prompt-session-item');
    const prefix = zh ? '给支付接口补一条回归测试。' : 'Add a regression test for payments. ';
    const selection = zh ? '重复提交' : 'Duplicate orders';
    const transcript = zh ? '同一笔订单提交两次，也只能扣款一次。' : 'Charge the customer only once per order.';
    const meter = zh ? '▃▃▅▅▅▂▄▃▂' : '▇███▇▆▃▂▂';
    voiceWidget = `\x1b[38;5;5m${meter}\x1b[39m  0:02  space/ctrl+alt+z to transcribe  escape to discard`;
    await composerInput.fill(prefix + selection);
    await voiceLine.filter({ hasText: meter }).waitFor();
    await composerInput.evaluate((el, start) => el.setSelectionRange(start, el.value.length), prefix.length);
    await voiceBox.getByTestId('composer-model-selector').filter({ hasText: demoModel.name }).waitFor();
    await capture('voice-recording', { target: voiceBox });

    voiceWidget = zh ? 'Transcribed 5.5s of audio in 3.3s' : 'Transcribed 3.7s of audio in 0.6s';
    await page.keyboard.insertText(transcript);
    assert.equal(await composerInput.inputValue(), prefix + transcript);
    await voiceLine.filter({ hasText: voiceWidget }).waitFor();
    await capture('voice-transcript', { target: voiceBox });
    voiceWidget = undefined;
    await composerInput.fill('');
    await composerInput.blur();
    await voiceLine.waitFor({ state: 'hidden' });

    // -------------------------------------------------------------------------
    // Shot 4: Direct with the complete test, case matrix and footer.
    // -------------------------------------------------------------------------
    await page.locator('[data-run-id="demo-direct"]').click();
    await collapseCards.click();
    const bashHeader = page.locator('.tool-call-header').filter({ hasText: 'vitest run tests/auth/session' });
    await bashHeader.waitFor();
    assert.equal(await bashHeader.getAttribute('aria-expanded'), 'false');
    await page.mouse.move(10, 10);
    assert.equal(await pane.isVisible(), false);
    await page.waitForTimeout(450);
    if (!macos) await page.locator('.initial-query-scroll').evaluate(scroll => {
      scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -1200, bubbles: true }));
      scroll.scrollTop = 0;
    });
    await page.waitForTimeout(200);
    await checkReply(page, { rowCount: 3, example: refreshTest.join('\n') });
    // Hover the row, not a button: keep the tooltip off the last table row.
    const replyActions = page.locator('.initial-query-scroll .reply-actions');
    await replyActions.getByRole('button', { name: zh ? '转到 Compile' : 'Switch to Compile' }).waitFor();
    await captureComposer('direct', { highlight: replyActions });

    // Give the regression test and its implementation the full window width.
    await collapseSidebar();
    await changes.click();
    const session = pane.locator('[data-file-path="src/auth/session.ts"]');
    await session.locator('.changed-file-row').click();
    const diff = session.locator('.changed-file-diff-box');
    await diff.waitFor();
    await page.waitForFunction(() => {
      const panel = document.querySelector('.changed-file-diff-reveal');
      return panel?.clientHeight >= panel?.scrollHeight && panel?.clientHeight > 0;
    });
    assert.ok(await diff.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().bottom <= innerHeight),
      'show the entire session.ts diff');
    await checkReply(page, { rowCount: 3, example: refreshTest.join('\n') });
    await captureComposer('review');
    await changes.click();
    await pane.waitFor({ state: 'hidden' });
    await page.locator('.sidebar-expand').click();

    // -------------------------------------------------------------------------
    // Shot 5: Compile Mode (Active 7-Node Parallel Execution Graph)
    // -------------------------------------------------------------------------
    await page.locator('[data-run-id="demo-graph"]').click();
    await page.locator('.react-flow__node').first().waitFor();
    await page.locator('.tool-call-card').first().waitFor();
    await page.waitForTimeout(1000);

    assert.equal(await page.locator('.plan-summary-card').count(), 0);
    if (!macos) await page.locator('.initial-query-scroll').evaluate(scroll => {
      scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -1200, bubbles: true }));
      scroll.scrollTop = 0;
    });
    await page.waitForTimeout(200);
    assert.equal(await page.locator('.initial-query-scroll').evaluate(scroll => scroll.scrollTop), 0);
    assert.equal(await page.locator('.react-flow__node').count(), 7);
    assert.deepEqual(await page.locator('.task-node.running .node-duration').allTextContents(), ['1m 18s', '1m 16s']);
    const centerOffsets = await page.evaluate(() => {
      const center = selector => {
        const rect = document.querySelector(selector).getBoundingClientRect();
        return (rect.left + rect.right) / 2;
      };
      const axis = center('.initial-query-scroll');
      return ['.thinking-card', '.tool-call-card', '.pane-bottom-chat .prompt-box-container']
        .filter(selector => document.querySelector(selector))
        .map(selector => ({ selector, offset: center(selector) - axis }));
    });
    assert.ok(centerOffsets.every(({ offset }) => Math.abs(offset) < 0.75),
      `cards and composer share a centerline: ${JSON.stringify(centerOffsets)}`);
    assert.equal(await page.getByText('Non-contiguous transcript append').count(), 0);
    await captureComposer('graph');

    // -------------------------------------------------------------------------
    // Shot 6: Ambient Hook dialog
    // -------------------------------------------------------------------------
    // Use the short webhook transcript so no text shows through the dialog crop.
    await page.locator('[data-run-id="demo-terminal"]').click();
    await page.locator('.tool-call-card').first().waitFor();
    await collapseCards.click();
    await rows.first().waitFor();
    await page.locator('.pane-bottom-chat .composer-tools-trigger').click();
    await page.getByRole('menuitem', { name: /Ambient Hook/ }).click();
    const hook = page.locator('.ambient-hook-dialog');
    const description = hook.getByRole('textbox');
    await description.fill(zh
      ? '上游更新 OpenAPI 规范时，先用 oasdiff 在本地比对。兼容的改动只记日志，不调用模型。\n有破坏性变更就新开 Compile，并行检查前端和 SDK，修复受影响的调用，最后用新版规范跑契约测试。'
      : 'When the upstream OpenAPI spec changes, compare versions locally with oasdiff. Log compatible changes without calling a model.\nFor breaking changes, start a new Compile. Check the frontend and SDK in parallel, update affected calls and run contract tests against the new spec.');
    const target = hook.getByRole('combobox');
    const followDescription = zh ? '按描述决定' : 'Follow description';
    await target.click();
    await page.getByRole('option', { name: followDescription, exact: true }).click();
    await target.blur();
    assert.equal(await target.innerText(), followDescription);
    assert.ok(await description.evaluate(el => el.scrollHeight <= el.clientHeight), 'show the entire OpenAPI example');
    await page.mouse.move(10, 10);
    assert.ok(await hook.locator('button[type="submit"]').isEnabled());
    // Capture just the dialog, without its backdrop or a second shadow.
    await capture('ambient-hook', { target: hook });
    // The filled draft asks for confirmation before discarding it.
    await page.keyboard.press('Escape');
    await page.getByRole('alertdialog').locator('.danger-btn').click();
    await hook.waitFor({ state: 'hidden' });
    assert.deepEqual(errors, []);
    await context.close();
  }
  await mkdir(outputDir, { recursive: true });
  await Promise.all([...screenshots].map(([path, image]) => writeFile(path, image)));
  console.log(`Updated ${screenshots.size} README screenshots.`);
} finally {
  await browser?.close();
  await server.close();
}
