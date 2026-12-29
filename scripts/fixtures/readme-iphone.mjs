// Phone scenes for: node scripts/readme-screenshots.mjs --platform iphone
// The native-looking frame is local HTML/CSS, not a screenshot of an account.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const viewport = { width: 440, height: 748 };
const themes = ['light', 'dark'];

export function phoneDemo(zh) {
  return {
    goal: zh ? '修复 OAuth 令牌刷新竞态，补上并发请求的回归测试。'
      : 'Fix the OAuth refresh race and add regression tests for concurrent requests.',
    reply: [
      zh ? '已修复并发刷新问题，**18 项测试全部通过**。' : 'Fixed the refresh race. **All 18 tests passed.**',
      zh ? '同一会话的请求共用一次刷新，不同会话之间互不影响。'
        : 'Requests in the same session now share a single refresh. Separate sessions stay independent.',
      [
        zh ? '| 场景 | 请求数 | 刷新次数 |' : '| Scenario | Requests | Refreshes |',
        '| :--- | ---: | ---: |',
        zh ? '| 同一会话 | 10 | 1 |' : '| One session | 10 | 1 |',
        zh ? '| 两个会话 | 5 + 5 | 2 |' : '| Two sessions | 5 + 5 | 2 |',
        zh ? '| 令牌仍有效 | 10 | 0 |' : '| Valid token | 10 | 0 |',
      ].join('\n'),
    ].join('\n\n'),
    draft: zh ? '再测一下刷新失败后能否重试。' : 'Check that a failed refresh can be retried.',
  };
}

export async function createPhoneContext(browser, lang) {
  const context = await browser.newContext({
    viewport, locale: lang === 'zh-CN' ? lang : 'en-US',
    isMobile: true, hasTouch: true, deviceScaleFactor: 3, reducedMotion: 'reduce',
  });
  await context.addInitScript(language => localStorage.setItem('pi_n_language_v1', language), lang);
  return context;
}

export async function captureRadius(page, { draft, setTheme }) {
  await page.locator('.landing-screen textarea').first().waitFor();
  await page.locator('.sidebar-expand').click();
  const card = page.locator('[data-run-id="demo-direct"]');
  await card.waitFor();
  // The frame provides the toolbar, so capture just the web content below it.
  await page.evaluate(() => {
    const root = document.documentElement;
    root.dataset.radiusShell = '';
    root.dataset.radiusPhoneMenu = '';
    root.style.setProperty('--radius-top', '0px');
  });
  assert.equal(await page.locator('.sidebar-brand-row').isVisible(), false);
  const capture = async theme => {
    await setTheme(theme);
    await page.mouse.move(viewport.width - 5, viewport.height - 10);
    await page.evaluate(() => document.fonts.ready);
    return page.screenshot({ animations: 'disabled', caret: 'hide' });
  };
  const lists = new Map();
  for (const theme of themes) lists.set(theme, await capture(theme));

  await card.click();
  await page.locator('.initial-query-scroll table').first().waitFor();
  const toggle = page.getByTestId('collapse-cards-trigger');
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
  await page.getByTestId('activity-summary-row').first().waitFor();
  const input = page.locator('.pane-bottom-chat textarea').first();
  await input.fill(draft);
  await input.blur();

  const pairs = new Map();
  for (const theme of themes) {
    const conversation = await capture(theme);
    assert.equal(await toggle.getAttribute('aria-pressed'), 'true', 'Keep tool cards collapsed');
    pairs.set(theme, await renderIPhonePair(page.context().browser(), {
      list: lists.get(theme), conversation, theme,
    }));
  }
  return pairs;
}

// Reusable frame: supply two PNG buffers with the same aspect ratio as
// the app viewport. Both devices and their shadows share a transparent canvas.
export async function renderIPhonePair(browser, { list, conversation, theme }) {
  assert.ok(themes.includes(theme));
  const css = await readFile(new URL('./iphone-frame.css', import.meta.url), 'utf8');
  const frame = await browser.newPage({ viewport: { width: 1040, height: 1060 }, deviceScaleFactor: 2 });
  try {
    await frame.setContent(`<!DOCTYPE html><html class="${theme}"><style>${css}</style><body>
      ${phone('list', list)}${phone('conversation', conversation)}
    </body></html>`);
    const sizes = await frame.evaluate(async () => Promise.all([...document.images].map(async image => {
      await image.decode();
      return { width: image.width, height: image.height };
    })));
    assert.deepEqual(sizes, [viewport, viewport], 'Unexpected iPhone screen size');
    return await frame.screenshot({ omitBackground: true });
  } finally {
    await frame.close();
  }
}

function phone(scene, screen) {
  return `
    <div class="case ${scene}">
      <div class="button power"></div>
      <div class="button volume"></div>
      <div class="button down"></div>
      <div class="button silence"></div>
      <div class="button camera"></div>
      <div class="metal"></div>
      <div class="glass"></div>
      <div class="phone">
        <div class="status"><b>${scene === 'list' ? '20:09' : '20:10'}</b><i></i>
          <div class="radios">
            <svg width="51" height="19" viewBox="0 0 51 19" fill="currentColor">
              <rect y="11" width="4" height="5" rx="1.2"/>
              <rect x="5.4" y="8" width="4" height="8" rx="1.2"/>
              <rect x="10.8" y="5.4" width="4" height="10.6" rx="1.2"/>
              <rect x="16.2" y="2.7" width="4" height="13.3" rx="1.2"/>
              <path transform="translate(3,0)" d="M24 5.4a15.5 15.5 0 0 1 21.5 0l-2.6 2.7a11.9 11.9 0 0 0-16.3 0ZM28 9.5a9.6 9.6 0 0 1 13.5 0l-2.55 2.6a6 6 0 0 0-8.4 0ZM32.1 13.7a3.8 3.8 0 0 1 5.3 0L34.75 17Z"/>
            </svg>
            <span class="battery"><em>68</em></span>
          </div>
        </div>
        <div class="top">
          <svg width="20" height="20" stroke="currentColor" fill="none" stroke-width="1.65" viewBox="0 0 20 20"><rect x="1.8" y="2.8" width="16" height="14.4" rx="2.5"/>
            <path d="M7 3v14"/>
          </svg>
          <span class="dot"></span>
          <svg width="21" height="21" stroke="currentColor" fill="none" stroke-width="1.8" stroke-linecap="round" viewBox="0 0 20 20"><rect x="2" y="3" width="16" height="11.5" rx="1.1"/>
            <path d="M7 17.4h6"/>
          </svg>
          <svg width="14" height="14" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" fill="none" stroke-width="1.9" viewBox="0 0 14 14">
            <path d="M3 5l4 4 4-4"/>
          </svg>
          <!-- Radius symbol: pi/apps/roam/plugins/radius/radius-symbol.tsx -->
          <svg class="radius-logo" width="24" height="24" viewBox="0 0 560 560">
            <path fill="#dbac50" d="M560 461.005L461.005 560L333.019 432.014C372.288 406.005 406.005 372.288 432.014 333.019L560 461.005Z"/>
            <path fill="#5488aa" d="M140 560H0V140H140V560Z"/>
            <path fill="#e2948c" d="M560 0V140H140V0H560Z"/>
            <path fill="#68b6b4" d="M490 140C490 333.3 333.3 490 140 490V350C255.98 350 350 255.98 350 140H490Z"/>
          </svg>
        </div>
        <div class="app"><img src="data:image/png;base64,${screen.toString('base64')}" width="${viewport.width}"></div>
        <div class="bottom">
          <span class="circle">
            <svg viewBox="0 0 24 24">
              <path d="M15 3l-9 9 9 9"/>
            </svg>
          </span>
          <span class="address">
            <svg viewBox="0 0 24 24">
              <path d="M3 12h18M3 17h18M7 7h10" stroke-width="2.2"/>
            </svg>
            <span>radius.earendil.com</span>
            <svg viewBox="0 0 24 24">
              <path d="M13.5 1.6 17 5l-3.5 3.4M16 5a8.7 8.7 0 1 0 4 10" stroke-width="2.1"/>
            </svg>
          </span>
          <span class="circle">
            <svg viewBox="0 0 24 24" fill="currentColor" stroke="none">
              <circle cy="12" cx="4" r="2"/>
              <circle cy="12" cx="12" r="2"/>
              <circle cy="12" cx="20" r="2"/>
            </svg>
          </span>
        </div>
      </div>
    </div>`;
}
