import assert from 'node:assert/strict';

// The recorded usage comparison supplies its own history and always uses Windows.
export async function createDesktopContext(browser, lang, platform, {
  terminalOutput = '', viewport = { width: 1728, height: 972 }, deviceScaleFactor = 1.5,
} = {}) {
  const macos = platform === 'macos';
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor,
    locale: lang === 'zh-CN' ? 'zh-CN' : 'en-US',
    reducedMotion: 'reduce',
    colorScheme: 'light',
  });
  await context.addInitScript(({ lang, macos, output }) => {
    Object.defineProperties(navigator, {
      platform: { value: macos ? 'MacIntel' : 'Win32', configurable: true },
      userAgentData: { value: { platform: macos ? 'macOS' : 'Windows' }, configurable: true },
    });
    localStorage.setItem('pi_n_language_v1', lang);
    const callbacks = new Map();
    const listeners = new Map();
    let nextId = 1;
    window.isTauri = true;
    window.__TAURI_INTERNALS__ = {
      metadata: {
        currentWindow: { label: 'main' },
        currentWebview: { label: 'main', windowLabel: 'main' },
      },
      transformCallback(callback) {
        const id = nextId++;
        callbacks.set(id, callback);
        return id;
      },
      async invoke(cmd, args = {}) {
        switch (cmd) {
          case 'backend_url': return window.location.origin;
          case 'plugin:window|is_fullscreen':
          case 'plugin:window|is_maximized':
          case 'plugin:autostart|is_enabled': return false;
          case 'plugin:event|listen': {
            const id = nextId++;
            listeners.set(id, args);
            return id;
          }
          case 'plugin:event|unlisten':
            listeners.delete(args.eventId);
            return null;
          case 'terminal_create': {
            const sessionId = 'demo-pty-1';
            setTimeout(() => {
              args.output.onmessage(Uint8Array.from(atob(output), c => c.charCodeAt(0)).buffer);
            }, 120);
            return { sessionId, shell: macos ? 'zsh' : 'pwsh', cwd: args.workspacePath, ptyBackend: macos ? 'unix' : 'conpty' };
          }
          default: return null;
        }
      },
    };
  }, { lang, macos, output: Buffer.from(terminalOutput).toString('base64') });
  return context;
}

// Light Mica sampled across the blank drag strip of a focused Pi^n window
// (DWMSBT_MAINWINDOW), 16 evenly spaced columns at y=4 and 27 CSS px. Store
// only the colors, never desktop pixels or paths, so headless builds match.
const micaSamples = [
  ['#EEF4F8', '#EFF4F7', '#F0F4F5', '#F0F4F3', '#F1F4F3', '#F0F4F4', '#F0F4F5', '#F0F4F4',
   '#F0F4F3', '#F1F4F1', '#F2F4EF', '#F3F4EE', '#F4F3ED', '#F4F3EE', '#F3F4F0', '#F2F3F2'],
  ['#EFF4F6', '#F0F4F4', '#F1F4F3', '#F1F4F2', '#F1F4F1', '#F1F4F2', '#F0F4F3', '#F0F4F3',
   '#F1F4F2', '#F2F4F0', '#F3F4EE', '#F4F4EC', '#F5F3EC', '#F4F4ED', '#F3F3EF', '#F2F3F1'],
];

export async function createDesktopCapture(page, platform) {
  const macos = platform === 'macos';
  const shell = page.locator(`.app-shell.is-tauri-${platform}`);
  const titlebar = page.locator(`.desktop-titlebar.is-${platform}`);
  await shell.waitFor();
  await titlebar.waitFor();
  const actions = await titlebar.locator('[data-window-action]').evaluateAll(items => items.map(item => item.dataset.windowAction));
  assert.deepEqual(actions, macos ? [] : ['minimize', 'toggle-maximize', 'close']);
  if (!macos) {
    // Playwright captures the WebView without the material underneath it.
    if (await page.locator('script[src*="theme-init.js"]').count()) {
      await page.locator('html[data-windows-theme-ready]').waitFor({ state: 'attached' });
    }
    await page.evaluate(() => document.documentElement.setAttribute('data-windows-titlebar-mica', ''));
  }
  const windowRadius = await shell.evaluate(el => parseFloat(getComputedStyle(el).getPropertyValue('--window-radius')));
  const titleHeight = await titlebar.evaluate(el => el.getBoundingClientRect().height);
  assert.ok(windowRadius > 0 && titleHeight > 0, 'expected window corners and a visible caption');

  return async ({ target = page, clip } = {}) => {
    const fullWindow = target === page && !clip;
    let radius = windowRadius;
    if (target !== page) {
      assert.equal(clip, undefined, 'Choose a capture target or an explicit clip');
      await target.scrollIntoViewIfNeeded();
      // Locator screenshots round outwards, including a strip of background
      // beside a fractional edge. Snap both edges to the painted CSS box.
      const box = await target.evaluate(el => {
        const rect = el.getBoundingClientRect();
        const x = Math.round(rect.left);
        const y = Math.round(rect.top);
        return {
          clip: { x, y, width: Math.round(rect.right) - x, height: Math.round(rect.bottom) - y },
          radius: parseFloat(getComputedStyle(el).borderRadius),
        };
      });
      clip = box.clip;
      radius = box.radius;
    }
    const png = await page.screenshot({ animations: 'disabled', omitBackground: true, clip });
    const framed = await page.evaluate(framePng, {
      source: png.toString('base64'), radius, titleHeight,
      outline: target === page,
      trafficLights: fullWindow && macos,
      mica: fullWindow && !macos ? micaSamples : null,
    });
    return Buffer.from(framed, 'base64');
  };
}

// Render outside the app DOM. Keep every captured pixel at its original scale;
// the transparent surround preserves the aspect ratio of each desktop.
async function framePng({ source, radius, titleHeight, outline, trafficLights, mica }) {
  const image = new Image();
  image.src = `data:image/png;base64,${source}`;
  await image.decode();
  const { naturalWidth: width, naturalHeight: height } = image;
  const dpr = window.devicePixelRatio;
  const dark = document.documentElement.classList.contains('dark');
  // Pad full windows in the same 16:9 ratio. Keep the original recording's surround.
  const inset = dpr === 1.5 ? 2 : 1;
  const x = Math.round((trafficLights || mica ? 16 * inset : 16) * dpr);
  const y = Math.round((trafficLights || mica ? 9 * inset : 16) * dpr);
  const canvas = document.createElement('canvas');
  canvas.width = width + 2 * x;
  canvas.height = height + 2 * y;
  const ctx = canvas.getContext('2d');
  ctx.roundRect(x, y, width, height, radius * dpr);
  ctx.save();
  ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--bg-canvas');
  ctx.shadowColor = trafficLights ? 'rgba(16, 24, 40, 0.20)' : 'rgba(16, 20, 26, 0.16)';
  ctx.shadowBlur = (trafficLights ? 8 : 10) * dpr;
  ctx.shadowOffsetY = 2 * dpr;
  ctx.fill();
  ctx.restore();

  ctx.save();
  ctx.clip();
  if (mica) {
    const strip = document.createElement('canvas');
    strip.width = mica[0].length;
    strip.height = mica.length;
    const paint = strip.getContext('2d');
    mica.forEach((row, j) => row.forEach((color, i) => {
      paint.fillStyle = color;
      paint.fillRect(i, j, 1, 1);
    }));
    // Bring out the wallpaper tint at GitHub's smaller display size, without
    // filtering the window controls, text or workspace.
    ctx.filter = dark ? 'brightness(0.14)' : 'saturate(1.6) brightness(0.99)';
    ctx.drawImage(strip, x, y, width, Math.round(titleHeight * dpr));
    ctx.filter = 'none';
  }
  ctx.drawImage(image, x, y);
  ctx.restore();
  // Individual controls already include their own CSS border.
  if (outline) {
    ctx.strokeStyle = dark ? 'rgba(255, 255, 255, 0.24)' : 'rgba(24, 24, 24, 0.22)';
    ctx.lineWidth = (trafficLights ? 0.75 : 1) * dpr;
    ctx.stroke();
  }
  if (trafficLights) {
    // AppKit draws these outside the WebView. Match the 14 pt buttons and
    // center positions in src-tauri/objc/macos_window.m.
    const root = document.querySelector('.app-background-root');
    const left = parseFloat(getComputedStyle(root).getPropertyValue('--sidebar-label-inset'));
    ctx.translate(x, y);
    ctx.scale(dpr, dpr);
    ctx.lineWidth = 0.5;
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.15)';
    ['#ff5f57', '#ffbd2e', '#28c840'].forEach((color, i) => {
      ctx.beginPath();
      ctx.arc(left + 7 + i * 22, 19, 7, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.stroke();
    });
  }
  return canvas.toDataURL('image/png').split(',')[1];
}
