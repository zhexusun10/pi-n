import { completed, homeFixture, runFixture, settledFixture, workerActivity } from "./fixtures/run-snapshot.ts";
import { fixturePoll, routeFixtureApi } from "./fixtures/ui-api.mjs";
import assert from "node:assert/strict";
import { fixtureSummaries, fixtureFileChanges, fixtureExecutionPage } from "./fixtures/current-api.mjs";
import test, { before, after } from "node:test";
import { connectOrLaunchBrowser } from "./fixtures/ui-browser.mjs";
import { createServer } from "vite";
import { readFileSync } from "node:fs";

let server, browser, origin;
const repository = "/background-test";
const config = { repository, model: "test/model", thinkingLevel: "off", maxParallel: 2, maxFeedback: 3, autoApprove: false };
const empty = homeFixture();

const conversation = { ...empty, ...settledFixture("saved", 1), config, phase: "completed", originalGoal: "Saved conversation", graph: empty.graph };
const bootstrap = { config, snapshot: empty, runs: ["saved"], conversations: fixtureSummaries([conversation]), repositoryInfo: { path: repository, name: "Background", branch: "main", clean: true, head: "" }, dataPath: "/mock", envOverrides: {} };
const catalog = { providers: [{ id: "test", name: "Test", methods: [], configured: true }], warning: null,
  models: [{ provider: "test", id: "model", name: "Model", api: "mock", available: true, contextWindow: 1000, thinkingLevels: ["off"], thinkingLevelFallbacks: {} }] };

before(async () => {
  server = await createServer({ cacheDir: "node_modules/.vite-background-settings", server: { host: "127.0.0.1", port: 0, strictPort: false, open: false, hmr: false, watch: null } });
  await server.listen();
  origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await connectOrLaunchBrowser();
});
after(async () => { await browser?.close(); server?.httpServer?.closeAllConnections?.(); await server?.close(); });

async function openSettings(page) {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.locator(".settings-modal").waitFor();
  await page.waitForFunction(() => document.querySelector(".save-config-btn")?.disabled === false);
}

const pixels = page => page.locator(".landing-background .pixel-field");
const grid = page => page.locator(".landing-background .landing-page-grid");
const customImage = page => page.locator(".landing-background .landing-page-custom-image");
const customCode = page => page.locator(".landing-background .landing-page-custom-code");

async function assertHomeBounds(page) {
  const layout = await page.evaluate(() => {
    const rect = selector => document.querySelector(selector).getBoundingClientRect();
    const sidebar = rect(".sidebar");
    const style = getComputedStyle(document.querySelector(".sidebar"));
    // The docked sidebar is transparent over the opaque app canvas; the drawer paints its own surface.
    const surface = style.backgroundColor === "rgba(0, 0, 0, 0)" && innerWidth > 720
      ? getComputedStyle(document.querySelector(".app-shell")).backgroundColor : style.backgroundColor;
    const background = rect(".landing-background > *");
    const center = (sidebar.right + innerWidth) / 2;
    return {
      sidebarInsets: [sidebar.left, sidebar.top, innerHeight - sidebar.bottom],
      surface: [surface, style.boxShadow, style.borderRadius],
      backgroundInsets: [background.left - sidebar.right, background.top, innerWidth - background.right, innerHeight - background.bottom],
      centered: [".main", ".landing-composer"].every(selector => {
        const box = rect(selector);
        return Math.abs((box.left + box.right) / 2 - center) < 0.5;
      }),
    };
  });
  assert.deepEqual(layout, {
    sidebarInsets: [0, 0, 0], surface: ["rgb(255, 255, 255)", "none", "0px"],
    backgroundInsets: [0, 0, 0, 0], centered: true,
  }, "the background and composer share the space beside the docked sidebar");
}

async function saveWithTitleTransition(page, hidden) {
  const title = page.locator(".landing-title").first();
  const before = await title.boundingBox();
  await Promise.all([
    page.waitForFunction(({ y, hidden }) => {
      const current = document.querySelector(".landing-title").getBoundingClientRect();
      const subtitle = document.querySelector(".landing-subtitle").parentElement;
      const opacity = Number(getComputedStyle(subtitle).opacity);
      return opacity > 0 && opacity < 1 && (hidden ? current.y > y : current.y < y);
    }, { y: before.y, hidden }),
    page.locator(".save-config-btn").click(),
  ]);
  await page.waitForFunction(hidden => {
    const subtitle = document.querySelector(".landing-subtitle").parentElement;
    return getComputedStyle(subtitle).opacity === (hidden ? "0" : "1") &&
      subtitle.style.height === (hidden ? "0px" : "auto");
  }, hidden);
  assert.equal((await title.boundingBox()).x, before.x, "the title moves only vertically");
}

async function assertSloganAligned(page, selector) {
  const delta = await page.evaluate(selector => {
    const center = target => {
      const rect = document.querySelector(target).getBoundingClientRect();
      return (rect.left + rect.right) / 2;
    };
    return center(".landing-title-copy") - center(selector);
  }, selector);
  assert.ok(Math.abs(delta) < 0.5, `welcome text is centered over ${selector}, offset: ${delta}px`);
}

test("Codex quota defaults on, follows the login, and shows a weekly or split ring with hover details", { timeout: 60_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US", reducedMotion: "reduce", hasTouch: true });
  const errors = [];
  const codex = { id: "openai-codex", name: "OpenAI Codex", methods: [], configured: true, authType: "oauth" };
  let provider = codex, reads = 0;
  const now = Math.floor(Date.now() / 1000);
  let usage = { email: "codex@example.org", plan: "Pro", weekly: { remaining: 80, resetsAt: now + 604800 }, fiveHour: null, credits: 0 };
  await context.addInitScript(repository => {
    localStorage.setItem("pi_n_language_v1", "en");
    localStorage.setItem("pi_n_projects", JSON.stringify([{ id: repository, path: repository, name: "Usage", lastOpened: 1 }]));
  }, repository);
  await routeFixtureApi(context, async route => {
    const command = new URL(route.request().url()).pathname.slice(5);
    const body = route.request().postDataJSON();
    if (command === "provider_auth" && body.operation === "codex_usage") {
      reads++;
      return route.fulfill({ json: { result: usage } });
    }
    const defaults = {
      bootstrap, save_config: { ...bootstrap, snapshot: body?.runId ? conversation : empty, config: body?.config }, history: conversation, snapshot: conversation, load_run: conversation,
      get_file_changes: fixtureFileChanges(body), extension_command: { instance: "standalone", commands: [] },
      snapshot_if_changed: fixturePoll(body, conversation), repository_status: { repository, valid: true, error: null },
      list_plannings: [], list_files: { files: [] }, list_skills: { skills: [] },
      provider_auth: { ...catalog, providers: [...catalog.providers, provider] },
      pi_extensions: { globalDirectory: "mock", extensions: [] },
    };
    return route.fulfill({ json: { result: defaults[command] ?? null } });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.on("pageerror", error => errors.push(String(error)));
  await page.clock.install();
  const toggle = page.getByRole("checkbox", { name: "Show remaining Codex quota" });
  const ring = page.getByRole("img", { name: "Remaining Codex quota" });
  const panel = page.locator(".provider-usage-card");
  async function checkIconAlignment() {
    const icons = await page.locator(".sidebar-bottom svg").evaluateAll(icons => icons.map(icon => {
      const { width, top, height } = icon.getBoundingClientRect();
      return { width, center: top + height / 2 };
    }));
    assert.deepEqual(icons.map(icon => icon.width), [16, 19, 17]);
    assert.ok(icons.every(icon => Math.abs(icon.center - icons[0].center) < 0.5), JSON.stringify(icons));
  }
  try {
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    await ring.locator('circle[stroke-dasharray="80 100"]').waitFor();
    assert.equal(await ring.locator("rect").count(), 1);
    assert.equal(await page.locator(".provider-usage + .sidebar-theme-btn").count(), 1);
    await checkIconAlignment(); // Sun
    assert.equal(await panel.count(), 0);
    await ring.hover();
    await panel.getByText("Usage from your Pro plan").waitFor();
    assert.equal(await ring.evaluate(el => el.matches("button, a, [title]")), false);
    assert.match(await panel.innerText(), /80% left/);
    assert.match(await panel.innerText(), /Resets/);
    assert.equal(await panel.getByText("5-hour limit").count(), 0);
    assert.equal(await panel.getByText("0", { exact: true }).count(), 1);
    const email = panel.getByText("codex@example.org", { exact: true });
    await email.waitFor();
    assert.equal(await panel.getByRole("button", { name: "Manage usage" }).count(), 0);
    await page.locator(".sidebar-theme-btn").hover();
    await panel.waitFor({ state: "detached" });
    await page.locator(".sidebar-bottom-btn").focus();
    await page.keyboard.press("Tab");
    const switchAccount = panel.getByRole("button", { name: "Switch account" });
    await switchAccount.waitFor();
    await page.keyboard.press("Tab");
    assert.ok(await switchAccount.evaluate(el => el === document.activeElement));
    await page.keyboard.press("Shift+Tab");
    assert.ok(await ring.evaluate(el => el === document.activeElement));
    await page.keyboard.press("Tab");
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "detached" });
    assert.ok(await ring.evaluate(el => el === document.activeElement));
    await page.keyboard.press("Tab");
    assert.ok(await page.locator(".sidebar-theme-btn").evaluate(el => el === document.activeElement));
    await ring.tap();
    await email.waitFor();
    await page.touchscreen.tap(600, 200);
    await panel.waitFor({ state: "detached" });
    assert.equal(reads, 1, "hover, focus and tap reuse the initial snapshot");
    usage = { ...usage, plan: "Business", fiveHour: { remaining: 9, resetsAt: now + 18000 }, credits: null };
    await page.locator(".sidebar-theme-btn").click();
    await page.reload({ waitUntil: "domcontentloaded" });
    const fiveHour = ring.locator('path[stroke-dasharray="9 100"]');
    const weekly = ring.locator('path[stroke-dasharray="80 100"]');
    await fiveHour.waitFor();
    assert.equal(await ring.locator("circle").count(), 0);
    assert.equal(await ring.locator("rect").count(), 1);
    assert.ok(await fiveHour.evaluate(el => el.getBBox().y + el.getBBox().height < 12), "five-hour arc is above the diamond");
    assert.ok(await weekly.evaluate(el => el.getBBox().y + el.getBBox().height > 12), "weekly arc curves below the diamond");
    assert.equal(await ring.locator("path.provider-usage-low").count(), 1);
    assert.equal(await fiveHour.evaluate(el => getComputedStyle(el).stroke), "rgb(255, 145, 145)");
    const neutral = await ring.evaluate(el => getComputedStyle(el).color);
    assert.deepEqual(await ring.locator("path:first-child").evaluateAll(nodes => nodes.map(el => getComputedStyle(el).stroke)),
      [neutral, neutral]);
    assert.equal(await weekly.evaluate(el => getComputedStyle(el).stroke), neutral);
    assert.equal(await ring.locator("rect").evaluate(el => getComputedStyle(el).fill), neutral);
    await checkIconAlignment(); // Moon
    await ring.hover();
    await panel.getByText("5-hour limit").waitFor();
    assert.equal(await panel.locator(".provider-usage-low").innerText(), "9% left");
    assert.match(await panel.innerText(), /80% left/);
    assert.equal(await panel.getByText("Credits").count(), 0);
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "detached" });
    await openSettings(page);
    assert.equal(await toggle.isChecked(), true);
    assert.equal(await page.getByRole("checkbox", { name: "Show remaining Claude quota" }).isChecked(), true);
    await toggle.uncheck();
    assert.equal(await ring.count(), 1, "the live ring stays until Save");
    await page.locator(".save-config-btn").click();
    await ring.waitFor({ state: "detached" });
    await page.clock.fastForward(310_000);
    assert.equal(reads, 2, "turning the setting off stops refreshes");
    await page.reload({ waitUntil: "domcontentloaded" });
    await openSettings(page);
    assert.equal(await toggle.isChecked(), false, "an explicit opt-out persists");
    assert.equal(await ring.count(), 0);
    assert.equal(reads, 2);
    await toggle.check();
    await page.locator(".save-config-btn").click();
    await ring.waitFor();
    provider = { ...codex, id: "openai" };
    await page.reload({ waitUntil: "domcontentloaded" });
    await openSettings(page);
    assert.equal(await toggle.isChecked(), true);
    assert.equal(await ring.count(), 0);
    assert.equal(reads, 3, "no usage request for a non-Codex login");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Codex quota switches accounts through browser OAuth even after the hover card closes", { timeout: 30_000 }, async () => {
  const context = await browser.newContext({ locale: "en-US", reducedMotion: "reduce" });
  const provider = { id: "openai-codex", name: "Codex", configured: true, authType: "oauth", methods: [{ id: "oauth", name: "OAuth" }] };
  const url = "https://auth.openai.com/authorize?state=fixture";
  const errors = [], requests = [];
  let login, complete = false, browserPolls = 0;
  let oldHome, fast = "off";
  const executions = [];
  await context.addInitScript(repository => {
    localStorage.setItem("pi_n_projects", JSON.stringify([{ id: repository, path: repository, name: "Usage", lastOpened: 1 }]));
    window.opened = [];
    window.open = url => { window.opened.push(url); return null; };
  }, repository);
  await routeFixtureApi(context, async route => {
    const command = new URL(route.request().url()).pathname.slice(5);
    const body = route.request().postDataJSON();
    if (command === "provider_auth") {
      const reply = result => route.fulfill({ json: { result } });
      if (body.operation === "catalog") return reply({ ...catalog, providers: [...catalog.providers, provider] });
      if (body.operation === "codex_usage") return reply({
        email: complete ? "new@example.org" : "pi@example.org", weekly: { remaining: complete ? 95 : 12 },
      });
      if (body.operation !== "poll") requests.push(body);
      switch (body.operation) {
        case "login":
          login = { id: String(requests.length), provider: provider.id, status: "pending", events: [], prompt: null, error: null };
          return reply(login);
        case "poll":
          if (!login.prompt) return reply({ ...login, prompt: { id: "method", type: "select", message: "Choose", options: [
            { id: "device_code", label: "Device" }, { id: "browser", label: "Browser" },
          ] } });
          browserPolls++;
          return reply(complete ? { ...login, status: "complete", prompt: null } : { ...login, events: [{ type: "auth_url", url }] });
        case "respond":
          login.prompt = { id: "callback", type: "manual_code", message: "Paste callback" };
          return reply(login);
        case "cancel": return reply({ ...login, status: "cancelled" });
        default: throw new Error(`Unexpected provider request: ${body.operation}`);
      }
    }
    if (command === "pi_extensions" && body.operation === "fast_status") {
      if (!complete && body.workbenchSessionId) oldHome = body.workbenchSessionId;
      return route.fulfill({ json: { result: { mode: fast } } });
    }
    if (command === "extension_command") {
      if (body.operation === "catalog") {
        // A completed login retires the old Pi host before the next opening probe.
        if (complete && body.workbenchSessionId === oldHome) return route.fulfill({ status: 409, json: {
          errorInfo: { code: "SESSION_CONTINUITY_LOST", message: "expired", retryable: false },
        } });
        return route.fulfill({ json: { result: { instance: body.workbenchSessionId,
          commands: [{ name: "fast", source: "extension", action: "speed" }] } } });
      }
      if (body.operation === "execute") {
        executions.push([body.instance, body.text]);
        fast = "fast";
      }
      return route.fulfill({ json: { result: { status: "complete", events: [] } } });
    }
    const result = {
      bootstrap: { ...bootstrap, config: { ...config, model: "openai-codex/gpt" } },
      snapshot_if_changed: fixturePoll(body, conversation), repository_status: { repository, valid: true, error: null },
      list_plannings: [], list_files: { files: [] }, list_skills: { skills: [] },
    }[command];
    return route.fulfill({ json: { result: result ?? null } });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  page.on("pageerror", error => errors.push(String(error)));
  const ring = page.getByRole("img", { name: "Remaining Codex quota" });
  const panel = page.locator(".provider-usage-card");
  const switchAccount = panel.getByRole("button", { name: "Switch account" });
  try {
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    await ring.hover();
    await panel.getByText("12% left").waitFor();
    const email = await panel.getByText("pi@example.org").boundingBox();
    const change = await switchAccount.boundingBox();
    assert.equal(change.y + change.height / 2, email.y + email.height / 2);
    assert.ok(change.x >= email.x + email.width + 8);
    await switchAccount.click();
    await panel.getByRole("button", { name: "Open the authorization page in your browser" }).waitFor();
    await panel.getByRole("button", { name: "Cancel sign-in" }).click();
    await switchAccount.waitFor();
    assert.equal(await panel.getByText("12% left").count(), 1);
    await switchAccount.click();
    await page.locator(".sidebar-theme-btn").hover();
    await panel.waitFor({ state: "detached" });
    await page.waitForFunction(() => window.opened.length === 2);
    assert.equal(await page.locator(".settings-modal").count(), 0);
    const toggle = page.getByTestId("composer-fast-toggle");
    await toggle.waitFor();
    assert.ok(oldHome?.startsWith("home:"));
    const draft = page.locator(".prompt-box-textarea").first();
    await draft.fill("keep this draft");
    complete = true;
    await ring.locator('circle[stroke-dasharray="95 100"]').waitFor();
    await ring.hover();
    await panel.getByText("new@example.org").waitFor();
    assert.equal(await panel.getByText("pi@example.org").count(), 0);
    await toggle.click();
    await page.locator('[data-testid="composer-fast-toggle"][aria-pressed="true"]:enabled').waitFor();
    assert.equal(executions.length, 1);
    assert.notEqual(executions[0][0], oldHome);
    assert.equal(executions[0][1], "/fast on");
    assert.equal(await draft.inputValue(), "keep this draft");
    assert.ok(browserPolls >= 3);
    assert.deepEqual(await page.evaluate(() => window.opened), [url, url]);
    assert.deepEqual(requests.map(body => body.operation), ["login", "respond", "cancel", "login", "respond"]);
    for (const body of requests) {
      if (body.operation === "login") assert.deepEqual([body.provider, body.method], [provider.id, "oauth"]);
      if (body.operation === "respond") assert.deepEqual([body.promptId, body.value], ["method", "browser"]);
    }
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Claude quota is independent of Codex and only appears for an Anthropic OAuth login", { timeout: 45_000 }, async () => {
  const context = await browser.newContext({ locale: "en-US", reducedMotion: "reduce" });
  const errors = [];
  let reads = 0, authType = "oauth";
  await context.addInitScript(repository => {
    localStorage.setItem("pi_n_projects", JSON.stringify([{ id: repository, path: repository, name: "Usage", lastOpened: 1 }]));
    window.open = url => { window.lastUsageUrl = url; };
  }, repository);
  await routeFixtureApi(context, async route => {
    const command = new URL(route.request().url()).pathname.slice(5);
    const body = route.request().postDataJSON();
    if (command === "provider_auth" && body.operation === "claude_usage") {
      reads++;
      return route.fulfill({ json: { result: {
        email: "claude@example.org",
        fiveHour: { remaining: 5, resetsAt: Math.floor(Date.now() / 1000) + 18000 }, weekly: { remaining: 0, resetsAt: null },
        sonnet: { remaining: 72, resetsAt: null }, extra: { used: 1.25, limit: 10, currency: "USD" },
      } } });
    }
    if (command === "provider_auth" && body.operation === "codex_usage") {
      return route.fulfill({ json: { result: { weekly: { remaining: 5 }, plan: "Pro" } } });
    }
    const providers = [
      { id: "anthropic", name: "Anthropic", configured: true, authType, methods: [] },
      { id: "openai-codex", name: "Codex", configured: true, authType: "oauth", methods: [] },
    ];
    const result = {
      bootstrap, save_config: { ...bootstrap, snapshot: body?.runId ? conversation : empty, config: body.config }, provider_auth: { ...catalog, providers },
      snapshot_if_changed: fixturePoll(body, conversation), repository_status: { repository, valid: true, error: null },
      extension_command: { instance: "standalone", commands: [] }, list_plannings: [], list_files: { files: [] }, list_skills: { skills: [] },
      pi_extensions: { globalDirectory: "mock", extensions: [] },
    }[command];
    await route.fulfill({ json: { result: result ?? null } });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  page.on("pageerror", error => errors.push(String(error)));
  const claude = page.getByRole("img", { name: "Remaining Claude quota" });
  const codex = page.getByRole("img", { name: "Remaining Codex quota" });
  const hoverStyle = async target => {
    await target.hover();
    return target.evaluate(async el => {
      const style = getComputedStyle(el);
      const radius = style.borderRadius;
      await Promise.all(el.getAnimations().map(animation => animation.finished));
      return { background: style.backgroundColor, radius };
    });
  };
  const panel = page.locator(".provider-usage-card");
  try {
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    await codex.waitFor();
    await openSettings(page);
    const toggle = page.getByRole("checkbox", { name: "Show remaining Claude quota" });
    const group = page.locator('[aria-labelledby="ui-settings-title"] .settings-composer-row ~ .settings-toggle-row');
    assert.deepEqual(await group.getByRole("checkbox").evaluateAll(inputs => inputs.map(input => [input.ariaLabel, input.checked])),
      [["Show remaining Codex quota", true], ["Show remaining Claude quota", true]]);
    await page.locator(".save-config-btn").click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    await claude.locator('circle[r="6"][stroke-dasharray="5 100"]').waitFor();
    const orange = await claude.evaluate(el => getComputedStyle(el).color);
    assert.deepEqual(await claude.locator('circle[r="6"]').evaluateAll(nodes => nodes.map(el => getComputedStyle(el).stroke)),
      [orange, "rgb(239, 68, 68)"], "only Claude's remaining five-hour arc turns red");
    assert.equal(await claude.locator('circle[r="10"]').evaluate(el => getComputedStyle(el).stroke), orange,
      "an exhausted weekly limit leaves only the original track");
    assert.equal(await claude.locator("rect").count(), 0);
    assert.equal(await claude.locator("svg").getAttribute("width"), "19");
    assert.notEqual(await claude.evaluate(el => getComputedStyle(el).color), await codex.evaluate(el => getComputedStyle(el).color));
    const themeHover = await hoverStyle(page.locator(".sidebar-theme-btn"));
    assert.notEqual(themeHover.background, "rgba(0, 0, 0, 0)");
    assert.deepEqual(await hoverStyle(claude), themeHover);
    await claude.click();
    assert.equal(await page.evaluate(() => window.lastUsageUrl), undefined);
    await panel.getByText("Sonnet weekly limit").waitFor();
    assert.equal(await panel.getByRole("button", { name: "Switch account" }).count(), 0);
    assert.match(await panel.innerText(), /5% left[\s\S]*0% left[\s\S]*72% left[\s\S]*\$1\.25 \/ \$10\.00/);
    assert.deepEqual(await panel.locator(".provider-usage-low").allInnerTexts(), ["5% left", "0% left"]);
    await panel.getByText("claude@example.org").waitFor();
    assert.equal(await panel.getByRole("button").count(), 0);
    await claude.focus();
    await page.keyboard.press("Tab");
    assert.ok(await codex.evaluate(el => el === document.activeElement));
    assert.deepEqual(await hoverStyle(codex), themeHover);
    assert.equal(await codex.evaluate(el => getComputedStyle(el).cursor), "default");
    await codex.click();
    assert.equal(await page.evaluate(() => window.lastUsageUrl), undefined);
    assert.equal(await panel.locator(".provider-usage-email").count(), 0);
    await panel.getByText("5% left").waitFor();
    const neutral = await codex.evaluate(el => getComputedStyle(el).color);
    assert.deepEqual(await codex.locator("circle").evaluateAll(nodes => nodes.map(el => getComputedStyle(el).stroke)),
      [neutral, "rgb(239, 68, 68)"], "only the remaining weekly arc turns red");
    assert.equal(await codex.locator("rect").evaluate(el => getComputedStyle(el).fill), neutral);
    assert.doesNotMatch(await panel.innerText(), /Sonnet|Extra usage/);
    authType = "api_key";
    await page.reload({ waitUntil: "domcontentloaded" });
    await codex.waitFor();
    assert.equal(await claude.count(), 0);
    await openSettings(page);
    assert.equal(await toggle.isChecked(), true, "the setting remains available without a subscription login");
    assert.equal(await group.getByRole("checkbox").count(), 2);
    assert.equal(reads, 1);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Codex quota refreshes on the active and idle clocks, on completion and on stale hover", { timeout: 45_000 }, async () => {
  const context = await browser.newContext({ locale: "en-US", reducedMotion: "reduce" });
  const errors = [];
  const running = new Set(["first", "second"]);
  const poll = Promise.withResolvers();
  const snapshot = runId => {
    const active = running.has(runId);
    return { ...conversation, ...runFixture(runId, active ? 1 : 2, active ? { active: true, live: true } : { turnOutcome: completed(2) }), config: { ...config, model: "openai-codex/test" }, phase: active ? "running" : "completed",
      events: active ? [] : [{ type: "finished", sequence: 2, timestamp: 100 }] };
  };
  let reads = 0, claudeReads = 0;
  await context.addInitScript(repository => {
    localStorage.setItem("pi_n_projects", JSON.stringify([{ id: repository, path: repository, name: "Usage", lastOpened: 1 }]));
    localStorage.setItem("pi_n_codex_usage_v1", "1");
  }, repository);
  await routeFixtureApi(context, async route => {
    const command = new URL(route.request().url()).pathname.slice(5);
    const body = route.request().postDataJSON();
    if (command === "provider_auth" && body.operation === "codex_usage") {
      const remaining = 100 - ++reads;
      if (reads === 2) await poll.promise;
      if (reads === 8) return route.fulfill({ status: 503, json: { error: "Simulated outage" } });
      if (reads === 9) return route.fulfill({ json: { result: { retryAfterSeconds: 120 } } });
      const credits = reads === 6 ? "available" : reads === 7 ? 12.5 : null;
      return route.fulfill({ json: { result: { plan: "Pro", weekly: { remaining }, credits } } });
    }
    if (command === "provider_auth" && body.operation === "claude_usage") {
      return route.fulfill({ json: { result: { weekly: { remaining: 90 - ++claudeReads } } } });
    }
    const runs = ["first", "second"];
    const result = {
      bootstrap: { ...bootstrap, runs, conversations: fixtureSummaries(runs.map(snapshot)) },
      provider_auth: { ...catalog, providers: ["openai-codex", "anthropic"].map(id =>
        ({ id, name: id, configured: true, authType: "oauth", methods: [] })) },
      snapshot_if_changed: { version: String(running.size), snapshot: body.runId ? snapshot(body.runId) : empty, activity: [] },
      extension_command: { instance: "standalone", commands: [] },
      repository_status: { repository, valid: true, error: null }, list_plannings: [], list_files: { files: [] }, list_skills: { skills: [] },
      pi_extensions: { globalDirectory: "mock", extensions: [] },
    }[command];
    await route.fulfill({ json: { result: result ?? null } });
  });
  const page = await context.newPage();
  page.on("pageerror", error => errors.push(String(error)));
  page.setDefaultTimeout(5_000);
  await page.clock.install();
  const ring = page.getByRole("img", { name: "Remaining Codex quota" });
  const expectRead = n => ring.locator(`circle[stroke-dasharray="${100 - n} 100"]`).waitFor();
  try {
    await page.goto(origin, { waitUntil: "domcontentloaded", timeout: 20_000 });
    await expectRead(1);
    await page.locator('[data-run-id="first"] .running-pulse').waitFor();
    await page.clock.fastForward(25_000);
    assert.equal(reads, 1);
    const polling = page.waitForRequest(request => request.url().endsWith("/api/provider_auth") &&
      request.postDataJSON()?.operation === "codex_usage");
    await page.clock.fastForward(6_000);
    await polling;
    running.delete("first");
    await page.locator('[data-run-id="first"] .running-pulse').waitFor({ state: "detached" });
    assert.equal(reads, 2, "the completion waits for the active poll");
    poll.resolve();
    await expectRead(2);
    await page.clock.fastForward(10_500);
    await expectRead(3); // The queued completion refresh runs even though the other turn is active.
    await page.clock.fastForward(31_000);
    await expectRead(4);
    assert.equal(claudeReads, 1, "an unrelated provider does not poll every 30s or follow Codex completions");
    running.delete("second");
    await page.locator('[data-run-id="second"] .running-pulse').waitFor({ state: "detached" });
    await page.clock.fastForward(10_500);
    await expectRead(5); // A completion bypasses the normal clock after the burst window.
    await page.clock.fastForward(40_000);
    assert.equal(reads, 5, "no more 30s polls");
    await page.clock.fastForward(21_000);
    await expectRead(6);
    await page.clock.fastForward(12_000);
    await ring.hover();
    await page.locator(".provider-usage-card").getByText("Available", { exact: true }).waitFor();
    assert.equal(reads, 6);
    await page.clock.fastForward(4_000);
    await page.locator(".sidebar-theme-btn").hover();
    assert.equal(reads, 6, "leaving the ring does not refresh");
    await ring.hover();
    await expectRead(7);
    const card = page.locator(".provider-usage-card");
    const confirmed = await card.innerText();
    assert.match(confirmed, /93% left/);
    assert.match(confirmed, /Credits\s+12\.5/);
    assert.doesNotMatch(confirmed, /Last updated:/);
    for (const expectedStatus of [503, 200]) {
      const next = page.waitForResponse(res => res.url().endsWith("/api/provider_auth") &&
        res.request().postDataJSON()?.operation === "codex_usage");
      await page.clock.fastForward(expectedStatus === 503 ? 61_000 : 5_500);
      const response = await next;
      assert.equal(response.status(), expectedStatus);
      await response.finished();
      await page.evaluate(() => new Promise(requestAnimationFrame));
      await expectRead(7);
      assert.equal(await card.innerText(), confirmed, "failed refreshes leave the card unchanged");
    }
    await page.clock.fastForward(65_000);
    assert.equal(reads, 9, "rate limiting keeps the last reading without a retry storm");
    assert.equal(await card.innerText(), confirmed);
    await expectRead(7);
    await page.clock.fastForward(60_000);
    await expectRead(10);
    assert.match(await card.innerText(), /90% left/);
    assert.deepEqual(errors, []);
  } finally { poll.resolve(); await context.close(); }
});

test("Harness defaults disable Feedback and private workspaces and saved choices survive reload", { timeout: 90_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US", reducedMotion: "reduce" });
  let savedConfig = { ...config, maxParallel: 0, maxFeedback: 0 };
  delete savedConfig.autoApprove;
  const errors = [], saves = [];
  await context.addInitScript(({ repository }) => {
    localStorage.setItem("pi_n_language_v1", "en");
    localStorage.setItem("pi_n_projects", JSON.stringify([{ id: repository, path: repository, name: "Harness defaults", lastOpened: 1 }]));
  }, { repository });
  await routeFixtureApi(context, async route => {
    const command = new URL(route.request().url()).pathname.slice(5);
    const body = route.request().postDataJSON();
    if (command === "save_config") {
      savedConfig = body.config;
      saves.push(savedConfig);
      return route.fulfill({ json: { result: { ...bootstrap, snapshot: body?.runId ? conversation : empty, config: savedConfig } } });
    }
    const defaults = { bootstrap: { ...bootstrap, config: savedConfig }, history: conversation, snapshot: conversation, load_run: conversation,
      get_file_changes: fixtureFileChanges(body), extension_command: { instance: "standalone", commands: [] },
      snapshot_if_changed: fixturePoll(body, conversation), repository_status: { repository, valid: true, error: null },
      list_plannings: [], list_files: { files: [] }, list_skills: { skills: [] }, provider_auth: catalog,
      pi_extensions: { globalDirectory: "mock", extensions: [] } };
    if (!(command in defaults)) errors.push(`Unexpected API: ${command}`);
    return route.fulfill({ json: { result: defaults[command] ?? null } });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.on("pageerror", error => errors.push(String(error)));
  const modes = page.locator(".landing-screen .prompt-box-mode-btn");
  const harnessCard = page.getByRole("region", { name: "Compile mode settings", exact: true });
  const uiCard = page.getByRole("region", { name: "UI settings", exact: true });
  const defaultOnHarnessLabels = ["Auto approve Planner graphs", "Post-task Planner review"];
  const checkbox = name => harnessCard.getByRole("checkbox", { name, exact: true });
  const feedback = checkbox("Enable Feedback");
  const privateWorkspaces = checkbox("Private workspaces");
  const maxParallelInput = harnessCard.getByRole("spinbutton", { name: "Parallel agents", exact: true });
  const maxFeedbackInput = harnessCard.getByRole("spinbutton", { name: "Feedback rework budget", exact: true });
  try {
    await page.goto(origin, { waitUntil: "domcontentloaded", timeout: 20_000 });
    await modes.filter({ hasText: "Compile" }).waitFor();
    assert.deepEqual(await modes.allTextContents(), ["Direct", "Compile"]);
    await openSettings(page);
    for (const label of defaultOnHarnessLabels) assert.equal(await checkbox(label).isChecked(), true, label);
    assert.equal(await checkbox("Isolate parallel node workspaces").count(), 0);
    assert.equal(await checkbox("Strict workspace isolation").count(), 0);
    assert.equal(await uiCard.getByRole("checkbox", { name: "Hide Auto mode", exact: true }).count(), 0);
    assert.equal(await feedback.isChecked(), false);
    assert.equal(await privateWorkspaces.isChecked(), false);
    assert.equal(await checkbox("Mount Planner write and edit tools").count(), 0);
    assert.equal(await harnessCard.getByText("Maximum number of automatic rework cycles Feedback can trigger per run (2–40, default 4).", { exact: true }).isVisible(), true);
    assert.equal(await maxFeedbackInput.isEnabled(), false);
    assert.equal(await maxParallelInput.inputValue(), "20", "legacy maxParallel=0 defaults to 20");
    assert.equal(await maxParallelInput.getAttribute("min"), "2");
    assert.equal(await maxParallelInput.getAttribute("max"), "40");
    assert.equal(await maxFeedbackInput.inputValue(), "4", "legacy maxFeedback=0 defaults to 4");
    assert.equal(await maxFeedbackInput.getAttribute("min"), "2");
    assert.equal(await maxFeedbackInput.getAttribute("max"), "40");
    assert.equal(await page.locator(".role-model-group").count(), 2);
    await page.locator(".save-config-btn").click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    for (const key of ["autoApprove", "postTaskReview"]) {
      assert.equal(saves[0][key], true, `${key} saves the enabled default`);
    }
    assert.equal(saves[0].maxParallel, 20);
    assert.equal(saves[0].maxFeedback, 4);
    assert.equal(saves[0].feedbackEnabled, false);
    assert.equal(saves[0].isolatedWorkspacesEnabled, false);
    assert.ok(!("plannerWriteTools" in saves[0]));
    assert.ok(!("isolateParallelNodes" in saves[0]) && !("strictWorkspaceIsolation" in saves[0]));

    await openSettings(page);
    for (const label of defaultOnHarnessLabels) await checkbox(label).uncheck();
    await maxParallelInput.fill("1");
    await maxParallelInput.blur();
    assert.equal(await maxParallelInput.inputValue(), "2", "values below 2 clamp to minimum 2");
    await maxParallelInput.fill("99");
    await maxParallelInput.blur();
    assert.equal(await maxParallelInput.inputValue(), "40", "values above 40 clamp to maximum 40");
    await maxParallelInput.fill("24");
    await privateWorkspaces.check();
    await feedback.check();
    await maxFeedbackInput.fill("1");
    await maxFeedbackInput.blur();
    assert.equal(await maxFeedbackInput.inputValue(), "2", "feedback budget below 2 clamps to minimum 2");
    await maxFeedbackInput.fill("99");
    await maxFeedbackInput.blur();
    assert.equal(await maxFeedbackInput.inputValue(), "40", "feedback budget above 40 clamps to maximum 40");
    await maxFeedbackInput.fill("16");
    await feedback.uncheck();
    assert.equal(await maxFeedbackInput.isDisabled(), true);
    await page.locator(".save-config-btn").click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    for (const key of ["autoApprove", "postTaskReview"]) {
      assert.equal(saves[1][key], false, `${key} saves an explicit opt-out`);
    }
    assert.equal(saves[1].maxParallel, 24);
    assert.equal(saves[1].maxFeedback, 16);
    assert.equal(saves[1].feedbackEnabled, false);
    assert.equal(saves[1].isolatedWorkspacesEnabled, true);
    assert.ok(!("isolateParallelNodes" in saves[1]) && !("strictWorkspaceIsolation" in saves[1]));
    await page.reload({ waitUntil: "domcontentloaded" });
    await modes.filter({ hasText: "Compile" }).waitFor();
    await openSettings(page);
    for (const label of defaultOnHarnessLabels) assert.equal(await checkbox(label).isChecked(), false, label);
    assert.equal(await feedback.isChecked(), false);
    assert.equal(await privateWorkspaces.isChecked(), true);
    assert.equal(await maxFeedbackInput.isDisabled(), true);
    assert.equal(await maxParallelInput.inputValue(), "24");
    assert.equal(await maxFeedbackInput.inputValue(), "16");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("home always starts in Direct and Settings groups execution and UI cards cleanly", { timeout: 90_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US", reducedMotion: "reduce" });
  let savedConfig = { ...config }, hideCompileMode = false;
  const errors = [];
  await context.addInitScript(({ repository }) => {
    localStorage.setItem("pi_n_language_v1", "en");
    localStorage.setItem("pi_n_projects", JSON.stringify([{ id: repository, path: repository, name: "Mode fallback", lastOpened: 1 }]));
    if (!localStorage.getItem("pi_n_plan_mode")) localStorage.setItem("pi_n_plan_mode", "graph");
  }, { repository });
  await routeFixtureApi(context, async route => {
    const command = new URL(route.request().url()).pathname.slice(5), body = route.request().postDataJSON();
    if (command === "save_config") {
      savedConfig = body.config;
      hideCompileMode = body.hideCompileMode ?? hideCompileMode;
      return route.fulfill({ json: { result: { ...bootstrap, snapshot: body?.runId ? conversation : empty, config: savedConfig, hideCompileMode } } });
    }
    if (command === "start_direct") return route.fulfill({ status: 500, json: { error: "Mock Direct admission rejected" } });
    const defaults = { bootstrap: { ...bootstrap, config: savedConfig, hideCompileMode, supportsAmbientHooks: true },
      ambient_hook_runs: { runs: [], hasHooks: false }, history: conversation, snapshot: conversation, load_run: conversation,
      get_file_changes: fixtureFileChanges(body), extension_command: { instance: "standalone", commands: [] },
      snapshot_if_changed: fixturePoll(body, conversation), repository_status: { repository, valid: true, error: null },
      list_plannings: [], list_files: { files: [] }, list_skills: { skills: [] }, provider_auth: catalog,
      pi_extensions: { globalDirectory: "mock", extensions: [] } };
    if (!(command in defaults)) errors.push(`Unexpected API: ${command}`);
    return route.fulfill({ json: { result: defaults[command] ?? null } });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.on("pageerror", error => errors.push(String(error)));
  const modes = page.locator(".landing-screen .prompt-box-mode-btn");
  const uiCard = page.getByRole("region", { name: "UI settings", exact: true });
  try {
    await page.goto(origin, { waitUntil: "domcontentloaded", timeout: 20_000 });
    const direct = modes.filter({ hasText: "Direct" });
    const compile = modes.filter({ hasText: "Compile" });
    await direct.waitFor();
    assert.deepEqual(await modes.allTextContents(), ["Direct", "Compile"]);
    assert.equal(await direct.getAttribute("aria-pressed"), "true", "a legacy Compile preference is ignored");
    await page.evaluate(() => localStorage.removeItem("pi_n_plan_mode"));
    await compile.click();
    assert.equal(await compile.getAttribute("aria-pressed"), "true", "Compile can still be selected for the current draft");
    assert.equal(await page.evaluate(() => localStorage.getItem("pi_n_plan_mode")), null, "the selection is not saved");
    await page.getByRole("button", { name: "New conversation", exact: true }).click();
    assert.equal(await direct.getAttribute("aria-pressed"), "true", "a new conversation resets the selection");
    await compile.click();
    await page.reload({ waitUntil: "domcontentloaded" });
    assert.equal(await direct.getAttribute("aria-pressed"), "true", "reloading does not restore the selected mode");
    await openSettings(page);
    const planningCard = page.getByRole("region", { name: "Compile mode settings", exact: true });
    assert.deepEqual(await planningCard.getByRole("checkbox").evaluateAll(inputs => inputs.map(input => input.getAttribute("aria-label"))), [
      "Auto approve Planner graphs", "Post-task Planner review",
      "Private workspaces", "Enable Feedback",
    ], "planning, approval and graph options share one card");
    assert.deepEqual(await uiCard.getByRole("checkbox").evaluateAll(inputs => inputs.map(input => input.getAttribute("aria-label"))), [
      "Enable Compile mode", "Auto-expand chain of thought while running",
      "Completion notifications", "Notification sound", "Show remaining Codex quota", "Show remaining Claude quota",
    ], "quota controls remain visible even without a matching login");
    const quotaRows = uiCard.locator(".settings-composer-row ~ .settings-toggle-row strong");
    assert.deepEqual(await quotaRows.allTextContents(), ["Show remaining Codex quota", "Show remaining Claude quota"]);
    assert.equal(await page.locator(".sidebar-usage-ring").count(), 0);
    assert.equal(await planningCard.locator(".role-model-settings").count(), 0, "execution settings remain separate from model settings");
    assert.equal(await page.locator(".role-model-group").count(), 2);
    const enableCompile = uiCard.getByRole("checkbox", { name: "Enable Compile mode" });
    const buttons = uiCard.locator(".settings-group-surface").getByRole("group", { name: "Composer buttons" }).getByRole("button");
    const actions = page.locator(".landing-screen .prompt-box-left-actions").getByRole("button");
    assert.deepEqual(await buttons.evaluateAll(items => items.map(item => item.ariaLabel)), ["Attachments", "Terminal", "Ambient Hook"]);
    assert.equal(await buttons.evaluateAll(items => items.every(item => item.ariaPressed === "true")), true);
    assert.equal(await enableCompile.isChecked(), true);
    await enableCompile.uncheck();
    await buttons.first().click();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    assert.equal(await actions.count(), 1);
    await actions.first().press("Enter");
    const items = page.getByRole("menu", { name: "Composer tools" }).getByRole("menuitem");
    assert.equal(await items.count(), 3);
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), items.first().press("Enter")]);
    await chooser.setFiles([]);
    // ComposerTools closes after the native picker releases the next two frames.
    await items.first().waitFor({ state: "detached" });
    await compile.click();
    await assertSloganAligned(page, ".landing-composer .prompt-box-mode-selector");
    const firstLine = page.locator(".landing-title").first();
    const titleBefore = await firstLine.boundingBox();
    await openSettings(page);
    assert.equal(await enableCompile.isChecked(), true);
    await enableCompile.uncheck();
    await buttons.first().click();
    await buttons.last().click();
    await page.locator(".save-config-btn").click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    assert.equal(hideCompileMode, true);
    assert.equal(await modes.count(), 0);
    assert.equal(await page.locator(".landing-subtitle").isVisible(), false);
    const titleAfter = await firstLine.boundingBox();
    assert.equal(titleAfter.x, titleBefore.x, "hiding Compile keeps the title horizontally in place");
    assert.ok(titleAfter.y > titleBefore.y, "the title moves down when the subtitle disappears");
    const titleOffset = await page.locator(".landing-title-space").evaluate(space => {
      const { top, bottom } = space.getBoundingClientRect();
      const [first, second] = space.querySelectorAll(".landing-title");
      return (first.getBoundingClientRect().top + second.getBoundingClientRect().bottom - top - bottom) / 2;
    });
    assert.ok(Math.abs(titleOffset) < 0.5, `visible title is vertically centered, offset: ${titleOffset}px`);
    assert.equal(await actions.count(), 1);
    await actions.first().click();
    assert.equal(await page.getByRole("menuitem").count(), 1);
    assert.equal(await page.getByTestId("composer-terminal-action").count(), 1);
    await page.keyboard.press("Escape");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.reload({ waitUntil: "domcontentloaded" });
    await openSettings(page);
    assert.equal(await enableCompile.isChecked(), false);
    assert.deepEqual(await buttons.evaluateAll(items => items.map(item => item.ariaPressed)), ["false", "true", "false"]);
    await enableCompile.check();
    for (const button of await buttons.all()) await button.click();
    await saveWithTitleTransition(page, false);
    await actions.first().click();
    assert.equal(await page.getByRole("menuitem").count(), 2);
    assert.equal(await page.getByTestId("composer-terminal-action").count(), 0);
    await page.keyboard.press("Escape");
    assert.equal(await direct.getAttribute("aria-pressed"), "true");
    await compile.click();
    await assertSloganAligned(page, ".landing-composer .prompt-box-mode-selector");
    await openSettings(page);
    await enableCompile.uncheck();
    await buttons.first().click();
    await buttons.last().click();
    await saveWithTitleTransition(page, true);
    await compile.waitFor({ state: "detached" });
    await actions.first().waitFor({ state: "detached" });
    assert.equal(await actions.count(), 0);
    // An unrelated save must not undo a more recent Compile preference from another window.
    await openSettings(page);
    hideCompileMode = false;
    await page.locator(".save-config-btn").click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    assert.equal(hideCompileMode, false);
    await direct.waitFor();
    assert.equal(await direct.getAttribute("aria-pressed"), "true");
    await compile.click();
    await openSettings(page);
    await enableCompile.uncheck();
    await page.locator(".save-config-btn").click();
    await compile.waitFor({ state: "detached" });
    const request = page.waitForRequest("**/api/start_direct");
    const response = page.waitForResponse("**/api/start_direct");
    await page.locator(".landing-screen textarea").fill("Use the visible Direct mode");
    await page.locator(".landing-screen textarea").press("Enter");
    assert.equal((await request).postDataJSON().mode, undefined, "hiding Compile resets a selected Compile draft to Direct");
    await response;
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("desktop background sandbox runs local animation without app access and isolates HTTPS pages", async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(8_000);
  try {
    const csp = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8")).app.security.csp;
    const shell = readFileSync("src-tauri/src/background.html", "utf8");
    await page.route(origin + "/background-test", route => route.fulfill({
      headers: { "Content-Security-Policy": csp }, contentType: "text/html", body: "<!doctype html><body></body>",
    }));
    await page.route("http://pin-bg.localhost/**", route => route.fulfill({
      headers: { "Content-Security-Policy": "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src " +
        (route.request().url().endsWith("/web") ? "https:" : "'none'") },
      contentType: "text/html", body: shell,
    }));
    await page.route("https://example.org/night", route => route.fulfill({
      contentType: "text/html", body: "<h1>Night</h1>",
    }));
    await page.goto(origin + "/background-test");
    await page.evaluate(async () => {
      const { buildCustomCodeBackgroundDocument } = await import("/src/services/customBackground.ts");
      const html = buildCustomCodeBackgroundDocument({
        kind: "code", name: "sky.js", language: "js",
        code: `const screen = document.getElementById("canvas");
          requestAnimationFrame(() => screen.dataset.origin = self.origin);
          screen.addEventListener("mousemove", event => screen.dataset.x = String(event.clientX));`,
      });
      for (const [type, message] of [["code", { html }], ["web", { url: "https://example.org/night" }]]) {
        const iframe = document.createElement("iframe");
        iframe.id = type;
        iframe.sandbox = "allow-scripts";
        iframe.src = "http://pin-bg.localhost/" + type;
        iframe.onload = () => iframe.contentWindow.postMessage(message, "*");
        document.body.append(iframe);
      }
    });
    const canvas = page.frameLocator("#code").frameLocator("iframe").locator('canvas[data-origin="null"]');
    await canvas.waitFor();
    assert.equal(await canvas.evaluate(() => {
      try { return !!top.document; } catch { return false; }
    }), false);
    await page.evaluate(() => document.querySelector("#code").contentWindow.postMessage({ type: "background-pointer", x: 17, y: 18 }, "*"));
    await page.frameLocator("#code").frameLocator("iframe").locator('canvas[data-x="17"]').waitFor();
    await page.frameLocator("#web").frameLocator("iframe").getByText("Night").waitFor();
  } finally {
    await page.close();
  }
});

test("home background saves only after acceptance, persists, and preserves the app shell", { timeout: 90_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US", reducedMotion: "reduce" });
  let failSave = true;
  const errors = [], saves = [];
  await context.addInitScript(({ repository, config }) => {
    if (window !== window.top) return;
    localStorage.setItem("pi_n_language_v1", "en");
    localStorage.setItem("pi_n_projects", JSON.stringify([{ id: repository, path: repository, name: "Background", lastOpened: 1 }]));
    localStorage.setItem("pi_n_data_path", "/mock");
    localStorage.setItem("pi-n-format-v1:/mock:pi_n_config", JSON.stringify(config));
  }, { repository, config });
  await routeFixtureApi(context, async route => {
    const command = new URL(route.request().url()).pathname.slice(5);
    const body = route.request().postDataJSON();
    if (command === "save_config") {
      saves.push(body.config);
      if (failSave) return route.fulfill({ status: 500, json: { error: "Mock save failed" } });
      return route.fulfill({ json: { result: { ...bootstrap, snapshot: body?.runId ? conversation : empty, config: body.config } } });
    }
    const defaults = { bootstrap, history: conversation, snapshot: conversation, load_run: conversation,
      storage_usage: { dataBytes: 1024, workspaceBytes: 0, engineBytes: 0, partial: false },
      get_file_changes: fixtureFileChanges(body), extension_command: { instance: "standalone", commands: [] },
      snapshot_if_changed: fixturePoll(body, conversation), repository_status: { repository, valid: true, error: null },
      list_plannings: [], list_files: { files: [] }, list_skills: { skills: [] }, provider_auth: catalog,
      pi_extensions: { globalDirectory: "mock", extensions: [] } };
    if (!(command in defaults)) errors.push(`Unexpected API: ${command}`);
    return route.fulfill({ json: { result: defaults[command] ?? null } });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.on("pageerror", error => errors.push(String(error)));
  try {
    await page.goto(origin, { waitUntil: "domcontentloaded", timeout: 20_000 });
    await page.locator(".landing-screen textarea").fill("Keep this draft");
    await grid(page).waitFor();
    assert.equal(await pixels(page).count(), 0);
    assert.equal(await grid(page).count(), 1, "the tri-color grid is the default");
    await assertHomeBounds(page);
    await assertSloganAligned(page, ".landing-composer .prompt-box-mode-selector");
    await page.locator(".landing-composer .prompt-box-mode-btn", { hasText: "Compile" }).click();
    await assertSloganAligned(page, ".landing-composer .prompt-box-mode-selector");
    await page.locator(".sidebar-resizer").dragTo(page.locator(".app-shell"), { targetPosition: { x: 0, y: 200 } });
    await assertHomeBounds(page);
    await assertSloganAligned(page, ".landing-composer .prompt-box-mode-selector");
    await page.getByRole("button", { name: "Expand sidebar" }).click();
    await assertHomeBounds(page);
    await page.evaluate(() => { window.originalComposer = document.querySelector(".landing-screen textarea"); });
    await page.setViewportSize({ width: 640, height: 800 });
    await page.getByRole("button", { name: "Expand sidebar" }).click();
    await assertHomeBounds(page);
    await page.setViewportSize({ width: 390, height: 800 });
    assert.equal(await page.locator(".landing-composer").isVisible(), false, "an open phone sidebar leaves no clipped controls");
    await page.setViewportSize({ width: 1280, height: 900 });
    await assertHomeBounds(page);

    await openSettings(page);
    const uiCard = page.getByRole("region", { name: "UI settings", exact: true });
    assert.equal(await uiCard.getByRole("checkbox", { name: "Auto-expand chain of thought while running", exact: true }).count(), 1,
      "reasoning display stays in UI settings");
    assert.equal(await uiCard.getByRole("group", { name: /Home background|Accent color/ }).count(), 0);
    const desktopCard = page.getByRole("region", { name: "Desktop settings", exact: true });
    assert.deepEqual(await desktopCard.evaluate(card => {
      const group = card.querySelector(":scope > .settings-group-surface");
      return [
        ...Array.from(group.children, row => row.querySelector("strong")?.textContent),
        ...Array.from(card.querySelectorAll(":scope > .settings-ui-group-title"), title => title.textContent),
      ];
    }), ["Appearance", "Interface language", "Running in browser mode", "Accent color", "Home background"],
      "Desktop groups its text rows together above the two preview sections");
    const accentOptions = desktopCard.getByRole("group", { name: "Accent color", exact: true });
    const backgroundOptions = desktopCard.getByRole("group", { name: "Home background", exact: true });
    const hideText = desktopCard.getByRole("checkbox", { name: "Hide Home text" });
    const homeText = page.locator(".landing-title-copy");
    assert.equal(await hideText.isVisible(), true, "the text toggle needs no custom file");
    assert.equal(await hideText.isChecked(), false);
    const pixelOption = backgroundOptions.getByRole("radio", { name: /Pixel field/ });
    const pattern = backgroundOptions.getByRole("radio", { name: /Tri-color grid/ });
    const addCustom = backgroundOptions.getByRole("button", { name: "Upload custom background", exact: true });
    assert.equal(await pattern.isChecked(), true);
    assert.equal(await addCustom.isVisible(), true, "the last slot is a plus upload card before any custom background is added");
    assert.deepEqual(await page.locator('input[name="landing-background"]').evaluateAll(inputs => inputs.map(input => input.value)), ["grid", "pixels"], "the default option appears first");
    const optionTops = await page.locator(".settings-background-option").evaluateAll(items => items.map(item => Math.round(item.getBoundingClientRect().top)));
    assert.equal(new Set(optionTops).size, 1, "the three background options share one row");
    const radioBorder = radio => radio.evaluate(input => getComputedStyle(input).borderColor);
    const originalBorder = await radioBorder(pattern);
    assert.equal(originalBorder, await radioBorder(pixelOption), "selected and unselected radio outlines match");
    assert.equal(await pattern.evaluate(input => {
      const probe = document.createElement("span");
      probe.style.color = "var(--brand-default)";
      input.parentElement.append(probe);
      const hasBlueDot = getComputedStyle(input).backgroundImage.includes(getComputedStyle(probe).color);
      probe.remove();
      return hasBlueDot;
    }), true, "the selected radio keeps its blue dot");
    await pixelOption.check();
    assert.equal(await radioBorder(pixelOption), originalBorder, "the outline stays unchanged after selection");
    assert.equal(await grid(page).count(), 1, "a draft does not change the live background");
    assert.equal(await pixels(page).count(), 0);
    assert.equal(await page.evaluate(() => localStorage.getItem("pi_n_landing_background_v1")), null);
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    await openSettings(page);
    assert.equal(await pattern.isChecked(), true, "cancel discards the draft");
    await pixelOption.check();
    await page.locator(".save-config-btn").click();
    await page.getByRole("alert").filter({ hasText: "Mock save failed" }).waitFor();
    assert.equal(await pixelOption.isChecked(), true, "a failed save keeps the draft for retry");
    assert.equal(await grid(page).count(), 1);
    assert.equal(await pixels(page).count(), 0);
    assert.equal(await page.evaluate(() => localStorage.getItem("pi_n_landing_background_v1")), null);

    failSave = false;
    await pattern.check();
    await page.locator(".save-config-btn").click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    await grid(page).waitFor();
    assert.equal(await pixels(page).count(), 0);
    assert.equal(await page.evaluate(() => localStorage.getItem("pi_n_landing_background_v1")), "grid");
    assert.ok(saves.every(saved => !("landingBackground" in saved)), "display preferences stay out of backend configuration");
    assert.equal(await page.evaluate(() => window.originalComposer === document.querySelector(".landing-screen textarea")), true);
    assert.equal(await page.locator(".landing-screen textarea").inputValue(), "Keep this draft");

    await page.locator('[data-run-id="saved"]').click();
    await page.waitForFunction(() => getComputedStyle(document.querySelector(".landing-background")).opacity === "0");
    assert.equal(await page.locator(".main").evaluate(element => getComputedStyle(element).overflow), "hidden", "the workbench retains its clipping");
    await page.getByRole("button", { name: "New conversation", exact: true }).click();
    await page.waitForFunction(() => getComputedStyle(document.querySelector(".landing-background")).opacity === "1");
    await assertSloganAligned(page, ".landing-composer .prompt-box-mode-selector");

    await page.reload({ waitUntil: "domcontentloaded" });
    await grid(page).waitFor();
    await openSettings(page);
    assert.equal(await pattern.isChecked(), true, "the selection survives a reload");
    await page.setViewportSize({ width: 390, height: 844 });
    await pattern.scrollIntoViewIfNeeded();
    const radioBox = await pattern.boundingBox();
    assert.ok(radioBox && radioBox.x >= 0 && radioBox.x + radioBox.width <= 390, "options remain reachable on narrow screens");
    await pattern.focus();
    await page.keyboard.press("ArrowRight");
    assert.equal(await pixelOption.isChecked(), true, "native radio options support keyboard navigation");
    await hideText.check();
    await page.locator(".save-config-btn").click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    await pixels(page).first().waitFor();
    assert.equal(await homeText.isVisible(), false, "Pixel field also supports hiding Home text");
    await assertHomeBounds(page);
    const backgroundColor = el => getComputedStyle(el).backgroundColor;
    const sidebarColor = () => page.locator(".sidebar").evaluate(el => {
      const color = getComputedStyle(el).backgroundColor;
      return color === "rgba(0, 0, 0, 0)" ? getComputedStyle(el.closest(".app-shell")).backgroundColor : color;
    });
    assert.equal(await page.locator(".landing-background").evaluate(backgroundColor), await sidebarColor(),
      "pixels use the sidebar background");
    assert.equal(await page.evaluate(() => localStorage.getItem("pi_n_landing_background_v1")), "pixels");

    await page.setViewportSize({ width: 1280, height: 900 });
    await openSettings(page);
    assert.equal(await pixelOption.isChecked(), true);
    assert.equal(await hideText.isChecked(), true);
    await hideText.uncheck();
    const pixelPreview = desktopCard.locator(".settings-background-preview-pixels");
    assert.equal(await pixelPreview.evaluate(backgroundColor), await sidebarColor());
    const previewCanvas = pixelPreview.locator("canvas");
    const pixelImage = await previewCanvas.evaluate(canvas => canvas.toDataURL());
    await accentOptions.getByRole("radio", { name: /Neutral/ }).check();
    assert.equal(await previewCanvas.evaluate(canvas => canvas.toDataURL()), pixelImage, "the logo colors ignore the draft accent");
    assert.equal(await pixels(page).count(), 1, "the saved field stays visible behind Settings");
    await page.locator(".save-config-btn").click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    await page.reload({ waitUntil: "domcontentloaded" });
    const pixelLayer = page.locator('.landing-background[data-background="pixels"]');
    const field = pixelLayer.locator("canvas");
    await field.waitFor();
    await assertHomeBounds(page);
    assert.equal(await pixelLayer.evaluate(backgroundColor), await sidebarColor());
    const logoColors = await page.locator(".sidebar-brand-row .brand svg path").evaluateAll(paths =>
      paths.slice(0, 3).map(path => getComputedStyle(path).fill.match(/\d+/g).map(Number)));
    // The yellow path spans one brand square, independent of the SVG viewport.
    const logoUnit = await page.locator(".sidebar-brand-row .brand svg path").nth(2)
      .evaluate(path => path.getBoundingClientRect().width);
    const distribution = await field.evaluate((canvas, palette) => {
      const { width, height } = canvas;
      const { data } = canvas.getContext("2d").getImageData(0, 0, width, height);
      const thirds = [0, 0, 0];
      const quadrants = [0, 0, 0, 0];
      const neutralAlphas = new Set();
      const accentWidths = new Set();
      const colors = palette.map(() => 0);
      for (let i = 0; i < data.length; i += 4) {
        const x = (i / 4 % width) / width;
        const y = Math.floor(i / 4 / width) / height;
        quadrants[(x < 0.5 ? 0 : 1) + (y < 0.5 ? 0 : 2)] += data[i + 3];
        if (data[i + 3] && data[i] === data[i + 1] && data[i] === data[i + 2]) neutralAlphas.add(data[i + 3]);
        if (data[i + 3] >= 80) thirds[Math.floor(x * 3)]++;
        // Count each square at its top-left pixel, including faint accents.
        if (!data[i + 3] || data[i - 1] || data[i - width * 4 + 3]) continue;
        palette.forEach((rgb, k) => {
          if (!rgb.every((v, c) => Math.abs(v - data[i + c]) <= 6)) return;
          colors[k]++;
          let end = i;
          while (data[end + 3]) end += 4;
          accentWidths.add((end - i) / 4);
        });
      }
      return { thirds, colors, quadrants, neutralLevels: neutralAlphas.size,
        widths: [...accentWidths], scale: width / canvas.clientWidth };
    }, logoColors);
    assert.deepEqual(distribution.widths, [Math.round(logoUnit * distribution.scale)],
      "colored squares match one cell of the sidebar logo at device resolution");
    assert.equal(distribution.neutralLevels, 1, "gray dots vary in spacing, not opacity");
    const [topLeft, topRight, bottomLeft, bottomRight] = distribution.quadrants;
    assert.ok(topLeft > bottomLeft && bottomRight > topRight,
      "the pixel band slopes from the upper left toward the lower right");
    const [coral, blue, yellow] = distribution.colors;
    assert.ok(yellow > 0 && yellow <= Math.min(coral, blue) && Math.max(coral, blue) - yellow <= 1,
      `only coral and blue may have an extra square: ${distribution.colors}`);
    assert.ok(Math.min(...distribution.thirds) > Math.max(...distribution.thirds) / 3,
      "colored pixels reach across the canvas, including the right third");
    const assertHomeTextColor = async () => {
      const inputColor = await page.locator(".landing-screen textarea").evaluate(el => getComputedStyle(el).color);
      const colors = await homeText.locator(".landing-title, .landing-subtitle, .landing-subtitle-key, .landing-brand-mark path")
        .evaluateAll(nodes => nodes.map(node => node.matches("path") ? getComputedStyle(node).fill : getComputedStyle(node).color));
      assert.deepEqual([...new Set(colors)], [inputColor], "Home text and logo match composer text");
    };
    await assertHomeTextColor();
    await page.locator(".sidebar-theme-btn").click();
    await page.waitForFunction(() => document.documentElement.classList.contains("dark"));
    assert.equal(await pixelLayer.evaluate(backgroundColor), await sidebarColor());
    await assertHomeTextColor();
    await page.locator(".sidebar-theme-btn").click();
    await page.waitForFunction(() => !document.documentElement.classList.contains("dark"));

    // One picker for all formats, without a source tab or an intermediate panel.
    await openSettings(page);
    const input = desktopCard.locator('input[type="file"][aria-label="Choose background file"]');
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), addCustom.click()]);
    assert.match(await input.getAttribute("accept"), /video\/\*/);
    assert.match(await input.getAttribute("accept"), /\.glsl/);
    await chooser.setFiles({ name: "readme.txt", mimeType: "text/plain", buffer: Buffer.from("hello") });
    await desktopCard.getByRole("alert").filter({ hasText: /Choose an image/ }).waitFor();

    await input.setInputFiles({
      name: "cloud.webloc", mimeType: "application/xml",
      buffer: Buffer.from("<plist><dict><key>URL</key><string>https://example.org/cloud</string></dict></plist>"),
    });
    await desktopCard.locator(".settings-background-web").filter({ hasText: "example.org" }).waitFor();
    assert.equal(await desktopCard.locator("iframe").count(), 0, "opening a shortcut doesn't contact a site before saving");
    await desktopCard.getByRole("button", { name: "Edit code or URL" }).click();
    const codeTextarea = desktopCard.getByRole("textbox", { name: "Custom background code", exact: true });
    await codeTextarea.fill("http://example.org/invalid");
    await desktopCard.getByRole("alert").filter({ hasText: /valid HTTPS URL/ }).waitFor();
    assert.equal(await page.locator(".save-config-btn").isDisabled(), true, "do not save the previous shortcut for invalid input");
    await codeTextarea.fill(".pattern { background: linear-gradient(135deg, #f8fafc, #e2e8f0); }");
    assert.equal(await page.locator(".save-config-btn").isEnabled(), true);
    const customRadio = backgroundOptions.getByRole("radio", { name: /Custom/ });
    await customRadio.waitFor();
    assert.equal(await customRadio.isChecked(), true, "pasting custom code selects Custom in the draft");
    assert.equal(await customCode(page).count(), 0, "the draft does not change the live background before save");
    await hideText.check();
    assert.equal(await homeText.isVisible(), true);
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    assert.equal(await customCode(page).count(), 0);

    // Import an HTML file, save, and verify it persists across reload.
    await openSettings(page);
    await input.setInputFiles({
      name: "aurora.html",
      mimeType: "text/html",
      buffer: Buffer.from("<style>body{background:radial-gradient(circle,#dbeafe,#ffffff)}</style>"),
    });
    await backgroundOptions.getByRole("radio", { name: /Custom/ }).waitFor();
    assert.equal(await hideText.isChecked(), false, "Cancel discards the text setting");
    await page.locator(".save-config-btn").click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    await customCode(page).waitFor();
    await assertHomeBounds(page);
    assert.equal(await grid(page).count(), 0);
    assert.equal(await page.evaluate(() => localStorage.getItem("pi_n_landing_background_v1")), "custom");

    await page.reload({ waitUntil: "domcontentloaded" });
    await customCode(page).waitFor();

    // Edit to a GLSL fragment shader (rendered via WebGL canvas without eval) and verify live mount.
    await openSettings(page);
    await desktopCard.getByRole("button", { name: "Edit code or URL" }).click();
    await codeTextarea.fill(
      "void mainImage(out vec4 fragColor, in vec2 fragCoord) { vec2 uv = fragCoord / iResolution.xy; fragColor = vec4(uv.x, uv.y, 0.9, 1.0); }",
    );
    await page.locator(".settings-background-preview-canvas").waitFor();
    await page.locator(".save-config-btn").click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    await page.locator("canvas.landing-page-custom-code").waitFor();
    await assertHomeBounds(page);

    // Replace with an SVG image background, save, then remove back to the plus button.
    await openSettings(page);
    await input.setInputFiles({
      name: "mesh.svg",
      mimeType: "image/svg+xml",
      buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#eef2ff"/></svg>'),
    });
    await page.locator(".settings-background-preview-image").waitFor();
    await page.locator(".save-config-btn").click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    await customImage(page).waitFor();
    await assertHomeBounds(page);
    assert.equal(await customCode(page).count(), 0);

    // Drop an actual short WebM clip onto the existing card. Keep the bytes
    // in IndexedDB, play silently, pause behind Settings and restore on reload.
    await openSettings(page);
    await desktopCard.locator("[data-background-drop]").evaluate(async card => {
      const canvas = document.createElement("canvas");
      const stream = canvas.captureStream(24);
      const recorder = new MediaRecorder(stream, { mimeType: "video/webm" });
      const data = new Promise(resolve => { recorder.ondataavailable = event => resolve(event.data); });
      recorder.start();
      for (let i = 0; i < 5; i++) {
        canvas.getContext("2d").fillRect(0, 0, i + 1, 10);
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      recorder.stop();
      const transfer = new DataTransfer();
      transfer.items.add(new File([await data], "motion.webm", { type: "video/webm" }));
      stream.getTracks().forEach(track => track.stop());
      card.dispatchEvent(new DragEvent("drop", { bubbles: true, dataTransfer: transfer }));
    });
    const expectNoMedia = () => page.waitForFunction(() => new Promise(resolve => {
      const open = indexedDB.open("pi_n_backgrounds");
      open.onsuccess = () => {
        const count = open.result.transaction("media").objectStore("media").count();
        count.onsuccess = () => { open.result.close(); resolve(count.result === 0); };
      };
    }));
    await desktopCard.locator("video").waitFor();
    await hideText.check();
    const composerTop = () => page.locator(".landing-composer").evaluate(el => el.getBoundingClientRect().top);
    const beforeHide = await composerTop();
    failSave = true;
    await page.locator(".save-config-btn").click();
    await page.getByRole("alert").filter({ hasText: "Mock save failed" }).waitFor();
    await expectNoMedia();
    assert.equal(await homeText.isVisible(), true, "failed saves do not hide the text");
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("pi_n_custom_landing_background_v1")).name), "mesh.svg");
    failSave = false;
    await page.locator(".save-config-btn").click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    const playing = () => page.waitForFunction(() => {
      const v = document.querySelector(".landing-background video");
      return v && v.loop && v.muted && v.playsInline && !v.paused && v.currentTime > 0;
    });
    await playing();
    const media = await page.evaluate(() => JSON.parse(localStorage.getItem("pi_n_custom_landing_background_v1")));
    assert.deepEqual(Object.keys(media).sort(), ["kind", "mediaId", "name"]);
    assert.equal(await homeText.isVisible(), false);
    assert.equal(await composerTop(), beforeHide);
    await page.reload({ waitUntil: "domcontentloaded" });
    await playing();
    assert.equal(await homeText.isVisible(), false, "the custom background keeps its text preference after reload");
    assert.equal(await page.locator(".landing-screen textarea").isEnabled(), true);
    await openSettings(page);
    assert.equal(await hideText.isChecked(), true);
    await page.waitForFunction(() => document.querySelector(".landing-background video")?.paused);
    await input.setInputFiles({ name: "broken.mp4", mimeType: "video/mp4", buffer: Buffer.from("not a video") });
    await desktopCard.getByRole("alert").filter({ hasText: /Could not read/ }).waitFor();
    await desktopCard.locator("video").waitFor();
    await backgroundOptions.getByRole("button", { name: "Remove custom background", exact: true }).click();
    await addCustom.waitFor();
    assert.equal(await pattern.isChecked(), true, "removing the selected custom background falls back to tri-color grid");
    await page.locator(".save-config-btn").click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    await grid(page).waitFor();
    assert.equal(await homeText.isVisible(), false, "removing a custom background keeps the text preference");
    await openSettings(page);
    assert.equal(await hideText.isChecked(), true);
    await hideText.uncheck();
    await page.locator(".save-config-btn").click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    await homeText.waitFor();
    assert.equal(await customImage(page).count(), 0);
    assert.equal(await page.evaluate(() => localStorage.getItem("pi_n_custom_landing_background_v1")), null);
    await expectNoMedia();

    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("UI settings switch live messages from Steer to Queue without losing interrupt-and-send", { timeout: 45_000 }, async () => {
  const context = await browser.newContext({ locale: "en-US", reducedMotion: "reduce" });
  const run = { ...conversation, ...runFixture("saved", 1, workerActivity), planType: "serial", phase: "running", events: [{ type: "direct_opened", sequence: 1, timestamp: 1 }],
    graph: { ...conversation.graph, nodes: [{ id: "task", task: "Work" }] },
    nodes: { task: { status: "running", revision: 1, instruction: "Work" } },
    executions: [{ id: "live", node: "task", revision: 1, attempt: 1, status: "running", startedAt: 1, outputBytes: 0 }] };
  const initial = { ...bootstrap, conversations: fixtureSummaries([run]) };
  const controls = [];
  await context.addInitScript(repository => {
    localStorage.setItem("pi_n_language_v1", "en");
    localStorage.setItem("pi_n_projects", JSON.stringify([{ id: repository, path: repository, name: "Queue", lastOpened: 1 }]));
  }, repository);
  await routeFixtureApi(context, async route => {
    const command = new URL(route.request().url()).pathname.slice(5);
    const body = route.request().postDataJSON();
    if (command === "control") {
      controls.push(body);
      const target = { timestamp: Date.now(), execution_id: "live", request_id: body.requestId };
      run.events = [...run.events, { ...target, type: "steered", sequence: run.eventCursor + 1, node: "task", instruction: body.instruction },
        { ...target, type: "node_steer_status", sequence: run.eventCursor + 2, status: "queued" }];
      Object.assign(run, runFixture(run.runId, run.eventCursor + 2, workerActivity));
    }
    const results = { bootstrap: initial, save_config: { ...initial, snapshot: body?.runId ? run : empty, config: body?.config },
      history: run, load_run: run, snapshot: run, control: run, composer_command: { executionId: "live", snapshot: run, messages: [] },
      snapshot_if_changed: fixturePoll(body, run), repository_status: { repository, valid: true },
      get_file_changes: fixtureFileChanges(body), extension_command: { instance: "standalone", commands: [] },
      list_plannings: [], list_files: { files: [] }, list_skills: { skills: [] }, provider_auth: catalog,
      pi_extensions: { globalDirectory: "mock", extensions: [] } };
    const result = command === "get_execution_output" ? fixtureExecutionPage(body, [run]) : results[command];
    return route.fulfill({ json: { result: result ?? null } });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  try {
    await page.goto(origin, { waitUntil: "domcontentloaded", timeout: 30_000 });
    const openRun = () => page.locator(`[data-run-id="${run.runId}"]`).click();
    await openRun();
    await page.getByPlaceholder("Steer...", { exact: true }).waitFor();
    const mode = page.getByRole("combobox", { name: "Messages while running" });
    await openSettings(page);
    assert.equal(await mode.innerText(), "Steer");
    await mode.click();
    await page.getByRole("option", { name: "Queue", exact: true }).click();
    assert.equal(await mode.innerText(), "Queue");
    await page.locator(".save-config-btn").click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    const input = page.getByPlaceholder("Queue...", { exact: true });
    await input.waitFor();
    await page.reload({ waitUntil: "domcontentloaded" });
    await openRun();
    await input.fill("Wait for the reply");
    await input.press("Enter");
    const [sent] = await Promise.all([
      page.waitForRequest(request => request.url().endsWith("/api/composer_command") && request.postDataJSON().operation === "send_queued"),
      page.getByRole("button", { name: "Interrupt and send this message" }).click(),
    ]);
    assert.deepEqual(controls.map(body => [body.action, body.streamingBehavior]), [["steer", "followUp"]]);
    assert.equal(sent.postDataJSON().queuedMessageId, controls[0].requestId);
  } finally { await context.close(); }
});

test("Graph status labels and sidebar logo keep their colors when display preferences change", { timeout: 30_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
  const runningGraph = {
    ...conversation, ...runFixture("saved", 1, { active: true, live: true, activity: ["nodeRunning"] }), planType: "graph", phase: "running", approved: true,
    graph: { ...conversation.graph, nodes: [{ id: "task", task: "Run a task" }, { id: "done", task: "Finished task" }] },
    nodes: {
      task: { status: "running", revision: 1, head: null, instruction: "", error: null },
      done: { status: "completed", revision: 1, head: null, instruction: "", error: null },
    },
  };
  let graphBootstrap = { ...bootstrap, conversations: fixtureSummaries([runningGraph]) };
  try {
    await context.addInitScript(path => {
      localStorage.setItem("pi_n_language_v1", "en");
      localStorage.setItem("pi_n_projects", JSON.stringify([{ id: path, path, name: "Background", lastOpened: 1 }]));
    }, repository);
    await routeFixtureApi(context, async route => {
      const command = new URL(route.request().url()).pathname.slice(5);
      const body = route.request().postDataJSON();
      if (command === "save_config") graphBootstrap = { ...graphBootstrap, config: body.config };
      const results = {
        bootstrap: graphBootstrap, save_config: { ...graphBootstrap, snapshot: body.runId ? runningGraph : empty }, history: runningGraph, snapshot: runningGraph, load_run: runningGraph,
        get_file_changes: fixtureFileChanges(body), extension_command: { instance: "standalone", commands: [] },
        snapshot_if_changed: fixturePoll(body, runningGraph), repository_status: { repository, valid: true, error: null },
        list_plannings: [], list_files: { files: [] }, list_skills: { skills: [] }, provider_auth: catalog,
        pi_extensions: { globalDirectory: "mock", extensions: [] },
      };
      return route.fulfill({ json: { result: results[command] ?? null } });
    });
    const page = await context.newPage();
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    await page.locator(`[data-run-id="${runningGraph.runId}"]`).click();
    const runningLabel = page.locator('.task-node[data-node-id="task"] .status.running');
    const completedLabel = page.locator('.task-node[data-node-id="done"] .status.completed');
    const assertStatusColors = async () => {
      const colors = await page.locator('.sidebar').evaluate(sidebar => {
        const color = selector => getComputedStyle(sidebar.querySelector(selector)).color;
        return {
          project: color('.proj-name-row strong'), conversation: color('.run-title-text'),
          heading: color('.nav-section'), add: color('.sidebar-add-btn svg'),
          settings: color('.sidebar-bottom-btn'), muted: getComputedStyle(sidebar).getPropertyValue('--text-muted').trim(),
        };
      });
      const selected = 'rgb(44, 44, 44)', secondary = 'rgb(114, 114, 114)';
      assert.deepEqual(colors, { project: selected, conversation: selected, heading: secondary,
        add: secondary, settings: secondary, muted: '#808080' }, 'accent changes preserve neutral text and icons');
      assert.equal(await runningLabel.evaluate(element => getComputedStyle(element).color), "rgb(43, 102, 229)");
      assert.equal(await completedLabel.evaluate(element => getComputedStyle(element).color), "rgb(16, 185, 129)");
    };
    const logoFills = () => page.locator(".sidebar .brand svg path")
      .evaluateAll(elements => elements.map(element => getComputedStyle(element).fill));
    await assertStatusColors();
    const palette = await logoFills();
    assert.equal(new Set(palette).size, 4);

    for (const [accent, background] of [["blue", "grid"], ["black", "pixels"], ["custom", "grid"]]) {
      await openSettings(page);
      await page.locator(`input[name="accent-color"][value="${accent}"]`).check();
      await page.locator(`input[name="landing-background"][value="${background}"]`).check();
      await page.locator(".save-config-btn").click();
      await page.locator(".settings-modal").waitFor({ state: "detached" });
      await page.waitForFunction(({ accent, background }) => document.documentElement.dataset.accentColor === accent &&
        localStorage.getItem("pi_n_landing_background_v1") === background, { accent, background });
      await assertStatusColors();
      assert.deepEqual(await logoFills(), palette);
    }

    const nodeStyle = label => label.evaluate(el => {
      const card = el.closest(".task-node");
      return {
        background: getComputedStyle(card).backgroundColor,
        dot: getComputedStyle(el, "::before").content !== "none",
        color: getComputedStyle(el).color,
        font: parseFloat(getComputedStyle(el).fontSize),
        height: card.offsetHeight,
      };
    });
    const light = await nodeStyle(runningLabel);
    await page.locator(".sidebar-theme-btn").click();
    const running = await nodeStyle(runningLabel);
    const done = await nodeStyle(completedLabel);
    assert.notEqual(running.background, done.background);
    assert.equal(running.color, "rgb(133, 178, 255)", "graph status stays blue with a custom accent");
    assert.equal(running.dot, true);
    assert.equal(done.dot, false);
    const zoomOut = page.locator(".react-flow__controls-zoomout");
    for (let i = 0; i < 5 && (await nodeStyle(runningLabel)).font === light.font; i++) await zoomOut.click();
    const zoomed = await nodeStyle(runningLabel);
    assert.ok(zoomed.font > light.font, "compensate for zoom on dark graph labels");
    assert.equal(zoomed.height, light.height, "zoom compensation leaves layout unchanged");
    await page.locator(".sidebar-theme-btn").click();
    assert.deepEqual(await nodeStyle(runningLabel), light);
  } finally {
    await context.close();
  }
});

function notificationTurn(runId, executionId, status) {
  return status === "running" ? runFixture(runId, 2, workerActivity) :
    runFixture(runId, 3, { turnOutcome: completed(3, { sequence: 3, source: { kind: "execution", executionId } }) });
}

test("completion notifications default to on, notify on focused Home or when unfocused, and can be disabled in UI settings", { timeout: 90_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US", reducedMotion: "reduce" });
  const otherRepository = "/mock/other";
  const errors = [];
  let runPhase = "running";
  let snapshotVersion = "v1";
  let execStatus = "running";
  const makeLiveSnapshot = () => ({
    ...empty,
    ...notificationTurn("notify-run", "exec-notify-1", execStatus),
    title: "Refactor parser",
    planType: "serial",
    config,
    phase: runPhase,
    originalGoal: "Refactor parser", graph: { nodes: [{ id: "task", task: "Refactor parser" }], edges: [] },
    nodes: { task: { status: execStatus, revision: 1, head: null, instruction: "Refactor parser", error: null } },
    executions: [{
      id: "exec-notify-1",
      node: "task",
      revision: 1,
      attempt: 1,
      sessionId: "sess-notify",
      worktree: repository,
      before: "a",
      after: execStatus === "completed" ? "b" : null,
      workspaceLineage: [],
      input: null,
      result: null,
      status: execStatus,
      startedAt: 1000,
      completedAt: execStatus === "completed" ? 2000 : null,
      output: "",
      outputBytes: 120,
      pid: null,
      metrics: null,
    }],
    events: [{ sequence: execStatus === "completed" ? 3 : 2, timestamp: 2000, type: execStatus === "completed" ? "finished" : "started", execution_id: "exec-notify-1" }],
  });
  const finalAssistantJsonl = JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "Parser refactor is complete. Would you like me to run benchmarks next?" }],
    },
  }) + "\n";

  await context.addInitScript(({ repository, otherRepository }) => {
    localStorage.setItem("pi_n_language_v1", "en");
    localStorage.setItem("pi_n_projects", JSON.stringify([
      { id: repository, path: repository, name: "Notify", lastOpened: 1 },
      { id: otherRepository, path: otherRepository, name: "Other", lastOpened: 0 },
    ]));
    window.__sentNotifications = [];
    window.__notificationInstances = [];
    window.__unfocused = false;
    document.hasFocus = () => !window.__unfocused;
    class MockNotification {
      static permission = "granted";
      static async requestPermission() { return "granted"; }
      constructor(title, options) {
        window.__sentNotifications.push({
          title,
          body: options?.body ?? "",
          silent: Boolean(options?.silent),
        });
        window.__notificationInstances.push(this);
      }
      close() {}
    }
    window.Notification = MockNotification;
  }, { repository, otherRepository });

  await routeFixtureApi(context, async route => {
    const command = new URL(route.request().url()).pathname.slice(5);
    const body = route.request().postDataJSON();
    if (command === "save_config") {
      return route.fulfill({ json: { result: { ...bootstrap, snapshot: body?.runId ? makeLiveSnapshot() : empty, config: body.config, runs: ["notify-run"], conversations: fixtureSummaries([makeLiveSnapshot()]) } } });
    }
    if (command === "bootstrap") {
      return route.fulfill({ json: { result: { ...bootstrap, snapshot: empty, runs: ["notify-run"], conversations: fixtureSummaries([makeLiveSnapshot()]) } } });
    }
    if (command === "snapshot_if_changed") {
      const snap = body.runId === "notify-run" ? makeLiveSnapshot() : null;
      return route.fulfill({ json: { result: { version: snapshotVersion, snapshot: snap, activity: [] } } });
    }
    if (command === "get_execution_output") {
      return route.fulfill({
        json: {
          result: {
            runId: "notify-run",
            executionId: "exec-notify-1",
            content: finalAssistantJsonl,
            startOffset: 0,
            nextOffset: finalAssistantJsonl.length,
            totalBytes: finalAssistantJsonl.length,
            complete: true,
            status: "completed",
          },
        },
      });
    }
    const defaults = {
      history: makeLiveSnapshot(),
      snapshot: makeLiveSnapshot(),
      load_run: makeLiveSnapshot(),
      get_file_changes: fixtureFileChanges(body),
      extension_command: { instance: "standalone", commands: [] },
      repository_status: { repository, valid: true, error: null },
      list_plannings: [],
      list_files: { files: [] },
      list_skills: { skills: [] },
      provider_auth: catalog,
      pi_extensions: { globalDirectory: "mock", extensions: [] },
    };
    if (!(command in defaults)) errors.push(`Unexpected API: ${command}`);
    return route.fulfill({ json: { result: defaults[command] ?? null } });
  });

  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  page.on("pageerror", error => errors.push(String(error)));
  try {
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    // Wait until the sidebar card shows the active working dot.
    await page.locator('[data-run-id="notify-run"] .run-dot.running-pulse').waitFor();

    // Home has focus in the same workspace, but the completed reply isn't on screen.
    await page.locator(".landing-screen textarea").waitFor();
    assert.equal(await page.evaluate(() => document.hasFocus()), true);
    runPhase = "completed";
    execStatus = "completed";
    snapshotVersion = "v2";

    const unread = page.locator('[data-run-id="notify-run"] .run-dot.is-unread');
    await unread.waitFor();
    await page.waitForFunction(() => window.__sentNotifications.length === 1);
    assert.equal(await unread.isVisible(), true, "sending the notification does not mark the reply read");
    const first = await page.evaluate(() => window.__sentNotifications[0]);
    assert.deepEqual(first, {
      title: "Parser refactor is complete.",
      body: "Would you like me to run benchmarks next?",
      silent: true,
    });

    // Clicking the notification switches back from another workspace and opens
    // its conversation without waiting for repository detection.
    await page.getByRole("button", { name: `Other\n${otherRepository}`, exact: true }).click();
    assert.equal(await page.locator('.project-workspace-item[aria-current="true"]').getAttribute("aria-label"), `Other\n${otherRepository}`);
    await page.evaluate(() => {
      window.__unfocused = false;
      window.__notificationInstances[0]?.onclick?.();
    });
    await page.locator('[data-run-id="notify-run"][aria-current="true"]').waitFor();
    await unread.waitFor({ state: "detached" });

    // Verify silent defaults, then opt into sound.
    await openSettings(page);
    const uiCard = page.getByRole("region", { name: "UI settings", exact: true });
    const notifyToggle = uiCard.getByRole("checkbox", { name: "Completion notifications", exact: true });
    const soundToggle = uiCard.getByRole("checkbox", { name: "Notification sound", exact: true });
    assert.equal(await notifyToggle.isChecked(), true, "completion notifications default to enabled");
    assert.equal(await soundToggle.isChecked(), false, "notification sound defaults to disabled");
    await soundToggle.check();
    await page.locator(".save-config-btn").click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    assert.equal(await page.evaluate(() => localStorage.getItem("pi_n_completion_notification_sound_v1")), "1");

    // Complete another running turn while unfocused: notification should now allow sound.
    runPhase = "running";
    execStatus = "running";
    snapshotVersion = "v2b";
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator('[data-run-id="notify-run"] .run-dot.running-pulse').waitFor();
    await page.evaluate(() => { window.__unfocused = true; });
    runPhase = "completed";
    execStatus = "completed";
    snapshotVersion = "v2c";
    await page.waitForFunction(() => window.__sentNotifications.length === 1);
    const second = await page.evaluate(() => window.__sentNotifications[0]);
    assert.equal(second.silent, false, "enabling notification sound allows audible notifications");

    // Now disable completion notifications altogether and verify sound toggle disables with it.
    await page.evaluate(() => { window.__unfocused = false; });
    await openSettings(page);
    assert.equal(await soundToggle.isChecked(), true, "enabled sound preference persists across reload");
    await notifyToggle.uncheck();
    assert.equal(await soundToggle.isDisabled(), true, "sound toggle disables when notifications are off");
    await page.locator(".save-config-btn").click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    assert.equal(await page.evaluate(() => localStorage.getItem("pi_n_completion_notifications_v1")), "0");

    // Reload with the disabled preference persisted, then complete another running turn while unfocused.
    runPhase = "running";
    execStatus = "running";
    snapshotVersion = "v3";
    await page.reload({ waitUntil: "domcontentloaded" });
    await openSettings(page);
    assert.equal(await notifyToggle.isChecked(), false, "disabled preference persists across reload");
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });

    await page.locator('[data-run-id="notify-run"] .run-dot.running-pulse').waitFor();
    await page.evaluate(() => { window.__unfocused = true; });
    runPhase = "completed";
    execStatus = "completed";
    snapshotVersion = "v4";
    await page.locator('[data-run-id="notify-run"] .run-dot.running-pulse').waitFor({ state: "detached" });
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => window.__sentNotifications.length), 0, "no notification after reload when disabled in UI settings");
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("completion notification fires for the currently viewed conversation when hidden", { timeout: 90_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US", reducedMotion: "reduce" });
  const errors = [];
  let runPhase = "running";
  let execStatus = "running";
  let snapshotVersion = "v1";
  const hiddenPollVersions = [];
  const makeLiveSnapshot = () => ({
    ...empty,
    ...notificationTurn("viewed-notify-run", "exec-viewed-1", execStatus),
    title: "Hidden active run",
    planType: "serial",
    config,
    phase: runPhase,
    originalGoal: "Hidden active run", graph: { nodes: [{ id: "task", task: "Hidden active run" }], edges: [] },
    nodes: { task: { status: execStatus, revision: 1, head: null, instruction: "Hidden active run", error: null } },
    executions: [{
      id: "exec-viewed-1",
      node: "task",
      revision: 1,
      attempt: 1,
      sessionId: "sess-viewed",
      worktree: repository,
      before: "a",
      after: execStatus === "completed" ? "b" : null,
      workspaceLineage: [],
      input: null,
      result: null,
      status: execStatus,
      startedAt: 1000,
      completedAt: execStatus === "completed" ? 2000 : null,
      output: "",
      outputBytes: 120,
      pid: null,
      metrics: null,
    }],
    events: [{ sequence: execStatus === "completed" ? 3 : 2, timestamp: 2000, type: execStatus === "completed" ? "finished" : "started", execution_id: "exec-viewed-1" }],
  });
  const finalAssistantJsonl = JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "Finished while window was hidden." }],
    },
  }) + "\n";

  await context.addInitScript(({ repository }) => {
    localStorage.setItem("pi_n_language_v1", "en");
    localStorage.setItem("pi_n_projects", JSON.stringify([{ id: repository, path: repository, name: "HiddenNotify", lastOpened: 1 }]));
    window.__sentNotifications = [];
    window.__docHidden = false;
    Object.defineProperty(document, "hidden", { configurable: true, get: () => window.__docHidden });
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (window.__docHidden ? "hidden" : "visible") });
    document.hasFocus = () => !window.__docHidden;
    class MockNotification {
      static permission = "granted";
      static async requestPermission() { return "granted"; }
      constructor(title, options) {
        window.__sentNotifications.push({ title, body: options?.body ?? "" });
      }
      close() {}
    }
    window.Notification = MockNotification;
  }, { repository });

  await routeFixtureApi(context, async route => {
    const command = new URL(route.request().url()).pathname.slice(5);
    const body = route.request().postDataJSON();
    if (command === "bootstrap") {
      const snap = makeLiveSnapshot();
      return route.fulfill({ json: { result: { ...bootstrap, snapshot: snap, runs: ["viewed-notify-run"], conversations: fixtureSummaries([snap]) } } });
    }
    if (command === "snapshot_if_changed") {
      if (body.runId === "viewed-notify-run") {
        hiddenPollVersions.push(body.version ?? null);
        const unchanged = body.version === snapshotVersion;
        return route.fulfill({ json: { result: { version: snapshotVersion, snapshot: unchanged ? null : makeLiveSnapshot(), activity: [] } } });
      }
      return route.fulfill({ json: { result: fixturePoll(body, empty, "idle") } });
    }
    if (command === "get_execution_output") {
      return route.fulfill({
        json: {
          result: {
            runId: "viewed-notify-run",
            executionId: "exec-viewed-1",
            content: finalAssistantJsonl,
            startOffset: 0,
            nextOffset: finalAssistantJsonl.length,
            totalBytes: finalAssistantJsonl.length,
            complete: true,
            status: execStatus,
          },
        },
      });
    }
    const defaults = {
      history: makeLiveSnapshot(),
      snapshot: makeLiveSnapshot(),
      load_run: makeLiveSnapshot(),
      get_file_changes: fixtureFileChanges(body),
      extension_command: { instance: "standalone", commands: [] },
      repository_status: { repository, valid: true, error: null },
      list_plannings: [],
      list_files: { files: [] },
      list_skills: { skills: [] },
      provider_auth: catalog,
      pi_extensions: { globalDirectory: "mock", extensions: [] },
    };
    if (!(command in defaults)) errors.push(`Unexpected API: ${command}`);
    return route.fulfill({ json: { result: defaults[command] ?? null } });
  });

  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  page.on("pageerror", error => errors.push(String(error)));
  try {
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    // Confirm the active conversation is open in the foreground and working.
    await page.locator('[data-run-id="viewed-notify-run"] .run-dot.running-pulse').waitFor();

    // Hide the window (e.g. macOS close-to-hide / minimize), then settle the run.
    await page.evaluate(() => {
      window.__docHidden = true;
      document.dispatchEvent(new Event("visibilitychange"));
    });
    runPhase = "completed";
    execStatus = "completed";
    snapshotVersion = "v2";

    await page.waitForFunction(() => window.__sentNotifications.length === 1, null, { timeout: 10_000 });
    const received = await page.evaluate(() => window.__sentNotifications[0]);
    assert.deepEqual(received, {
      title: "Finished while window was hidden.",
      body: "Conversation completed",
    });
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("accent color stages with Settings, keeps sidebar cards gray and updates bubbles, composer and pulse", { timeout: 90_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US", reducedMotion: "reduce" });
  let savedConfig = { ...config }, failSave = true;
  const errors = [], saves = [];
  const runningToolJsonl = `${JSON.stringify({
    type: "tool_execution_start",
    toolCallId: "tool-accent-1",
    toolName: "bash",
    args: { command: "echo running" },
  })}\n`;
  const activeRun = {
    ...empty,
    ...runFixture("accent-run", 1, workerActivity),
    title: "Accent test prompt",
    planType: "serial",
    config,
    phase: "running",
    originalGoal: "Accent test prompt",
    graph: {
      nodes: [{ id: "task", task: "Accent test prompt" }],
      edges: [],
    },
    nodes: {
      task: {
        status: "running",
        revision: 1,
        head: null,
        instruction: "Accent test prompt",
        error: null,
      },
    },
    executions: [{
      id: "exec-accent-1",
      node: "task",
      revision: 1,
      attempt: 1,
      sessionId: "sess-accent",
      worktree: repository,
      before: "a",
      after: null,
      workspaceLineage: [],
      input: null,
      result: null,
      status: "running",
      startedAt: 1000,
      completedAt: null,
      output: "",
      outputBytes: runningToolJsonl.length,
      pid: null,
      metrics: null,
    }],
    events: [{ sequence: 1, timestamp: 1000, type: "direct_opened" }],
  };
  const accentBootstrap = {
    ...bootstrap,
    snapshot: empty,
    runs: ["accent-run"],
    conversations: fixtureSummaries([activeRun]),
  };
  await context.addInitScript(({ repository }) => {
    localStorage.setItem("pi_n_language_v1", "en");
    localStorage.setItem("pi_n_projects", JSON.stringify([{ id: repository, path: repository, name: "Accent workspace", lastOpened: 1 }]));
  }, { repository });
  await routeFixtureApi(context, async route => {
    const command = new URL(route.request().url()).pathname.slice(5);
    const body = route.request().postDataJSON();
    if (command === "save_config") {
      if (failSave) return route.fulfill({ status: 500, json: { error: "save rejected" } });
      savedConfig = body.config;
      saves.push(savedConfig);
      return route.fulfill({ json: { result: { ...accentBootstrap, snapshot: body?.runId ? activeRun : empty, config: savedConfig } } });
    }
    if (command === "get_execution_output") {
      return route.fulfill({
        json: {
          result: {
            runId: "accent-run",
            executionId: "exec-accent-1",
            content: runningToolJsonl,
            startOffset: 0,
            nextOffset: runningToolJsonl.length,
            totalBytes: runningToolJsonl.length,
            complete: false,
            status: "running",
          },
        },
      });
    }
    const defaults = {
      bootstrap: { ...accentBootstrap, config: savedConfig },
      history: activeRun,
      snapshot: activeRun,
      load_run: activeRun,
      get_file_changes: fixtureFileChanges(body),
      extension_command: { instance: "standalone", commands: [] },
      snapshot_if_changed: fixturePoll(body, activeRun, "accent-v1"),
      repository_status: { repository, valid: true, error: null },
      list_plannings: [],
      list_files: { files: [] },
      list_skills: { skills: [] },
      provider_auth: catalog,
      pi_extensions: { globalDirectory: "mock", extensions: [] },
    };
    if (!(command in defaults)) errors.push(`Unexpected API: ${command}`);
    return route.fulfill({ json: { result: defaults[command] ?? null } });
  });

  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.on("pageerror", error => errors.push(String(error)));

  const readHomeAccentStyles = () => page.evaluate(() => {
    const ws = document.querySelector(".project-workspace-item.active");
    const pulse = document.querySelector(".run-dot.running-pulse");
    const pill = document.querySelector(".landing-screen .prompt-box-mode-pill-indicator");
    const send = document.querySelector(".landing-screen .prompt-box-send-btn.active");
    return {
      attr: document.documentElement.dataset.accentColor,
      wsBg: ws ? getComputedStyle(ws).backgroundColor : null,
      pulseBg: pulse ? getComputedStyle(pulse).backgroundColor : null,
      pillBg: pill ? getComputedStyle(pill).backgroundColor : null,
      sendBg: send ? getComputedStyle(send).backgroundColor : null,
    };
  });

  try {
    await page.goto(origin, { waitUntil: "domcontentloaded", timeout: 20_000 });
    await page.locator(".project-workspace-item.active").waitFor();
    await page.locator(".run-dot.running-pulse").waitFor();
    await page.locator(".landing-screen textarea").fill("Hello accent");
    await page.locator(".landing-screen .prompt-box-send-btn.active").waitFor();

    assert.equal((await readHomeAccentStyles()).attr, "blue");

    // Staging Neutral in Settings and cancelling leaves the default Blue accent untouched.
    await openSettings(page);
    const accentGroup = page.getByRole("group", { name: "Accent color", exact: true });
    const blueOption = accentGroup.getByRole("radio", { name: /Blue/ });
    const neutralOption = accentGroup.getByRole("radio", { name: /Neutral/ });
    assert.equal(await blueOption.isChecked(), true);
    assert.deepEqual(
      await accentGroup.getByRole("radio").evaluateAll(inputs => inputs.map(input => input.value)),
      ["blue", "black", "custom"],
      "Neutral retains the stored black value alongside Blue and Custom hex",
    );
    const accentTops = await page.locator(".settings-accent-option").evaluateAll(items => items.map(item => Math.round(item.getBoundingClientRect().top)));
    assert.equal(new Set(accentTops).size, 1, "the three accent options share one row");
    const readPreview = accent => accentGroup.locator(`.settings-accent-preview.is-${accent}`).evaluate(preview => {
      const bubble = getComputedStyle(preview.querySelector(".settings-accent-preview-bubble"));
      return {
        sidebarBg: getComputedStyle(preview.querySelector(".settings-accent-preview-card")).backgroundColor,
        bubbleBg: bubble.backgroundColor,
        bubbleBorder: bubble.borderTopColor,
        sendBg: getComputedStyle(preview.querySelector(".settings-accent-preview-send")).backgroundColor,
      };
    });
    const bluePreview = await readPreview("blue");
    const blackPreview = await readPreview("black");
    assert.equal(bluePreview.sidebarBg, "rgb(242, 242, 242)");
    assert.equal(blackPreview.sidebarBg, bluePreview.sidebarBg);
    assert.equal(bluePreview.bubbleBg, "rgb(239, 246, 255)");
    await neutralOption.check();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    assert.equal((await readHomeAccentStyles()).attr, "blue");

    // Failed save keeps the Neutral draft without changing the live accent.
    await openSettings(page);
    await neutralOption.check();
    await page.locator(".save-config-btn").click();
    await page.locator(".settings-save-error").waitFor();
    assert.equal((await readHomeAccentStyles()).attr, "blue");
    assert.equal(await neutralOption.isChecked(), true);
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });

    await page.waitForFunction(workspaceBg => {
      const ws = document.querySelector(".project-workspace-item.active");
      const send = document.querySelector(".landing-screen .prompt-box-send-btn.active");
      const pill = document.querySelector(".landing-screen .prompt-box-mode-pill-indicator");
      const pulse = document.querySelector(".run-dot.running-pulse");
      return ws && send && pill && pulse
        && getComputedStyle(ws).backgroundColor === workspaceBg
        && getComputedStyle(send).backgroundColor === "rgb(43, 102, 229)"
        && getComputedStyle(pill).backgroundColor === "rgb(43, 102, 229)"
        && getComputedStyle(pulse).backgroundColor === "rgb(43, 102, 229)";
    }, bluePreview.sidebarBg);
    const blueStyles = await readHomeAccentStyles();
    assert.equal(blueStyles.attr, "blue");
    assert.equal(blueStyles.wsBg, bluePreview.sidebarBg);
    assert.equal(blueStyles.sendBg, bluePreview.sendBg);

    const expectedToolBorder = accent => page.evaluate(color => {
      const swatch = document.createElement("span");
      swatch.style.color = `color-mix(in srgb, ${color} 42%, white)`;
      document.body.append(swatch);
      const border = getComputedStyle(swatch).color;
      swatch.remove();
      return border;
    }, accent);

    // The sidebar keeps its neutral selection while messages use the accent.
    const runCard = page.locator('.run-item[data-run-id="accent-run"]');
    await runCard.click();
    await page.locator(".chat-bubble-user").waitFor();
    await page.locator(".tool-call-card.running").waitFor();
    await page.waitForFunction(previewBg => {
      const chosen = document.querySelector(".run-item.chosen");
      const runningTool = document.querySelector(".tool-call-card.running");
      return chosen && runningTool && getComputedStyle(chosen).backgroundColor === previewBg
        && runningTool.getAnimations().length === 0;
    }, bluePreview.sidebarBg);
    const blueConv = await page.evaluate(() => {
      const bubble = getComputedStyle(document.querySelector(".chat-bubble-user"));
      const bubbleBorder = bubble.borderTopWidth === "0px"
        ? bubble.boxShadow.match(/rgba?\([^)]+\)/)?.[0] ?? null
        : bubble.borderTopColor;
      const chosen = document.querySelector(".run-item.chosen");
      const latest = document.querySelector(".scroll-to-bottom-btn");
      const runningTool = document.querySelector(".tool-call-card.running");
      const runningStatus = document.querySelector(".tool-status.running");
      return {
        attr: document.documentElement.dataset.accentColor,
        bubbleBg: bubble.backgroundColor,
        bubbleBorder,
        bubbleText: bubble.color,
        chosenBg: chosen ? getComputedStyle(chosen).backgroundColor : null,
        latestBg: latest ? getComputedStyle(latest).backgroundColor : null,
        runningToolBorder: runningTool ? getComputedStyle(runningTool).borderTopColor : null,
        runningToolShadow: runningTool ? getComputedStyle(runningTool).boxShadow : null,
        runningStatusColor: runningStatus ? getComputedStyle(runningStatus).color : null,
      };
    });
    assert.equal(blueConv.attr, "blue");
    assert.equal(blueConv.bubbleBg, bluePreview.bubbleBg);
    assert.equal(blueConv.bubbleText, "rgb(36, 36, 36)");
    assert.equal(blueConv.bubbleBorder, bluePreview.bubbleBorder);
    assert.equal(blueConv.chosenBg, bluePreview.sidebarBg);
    assert.equal(blueConv.latestBg, "rgb(43, 102, 229)");
    assert.equal(blueConv.runningToolBorder, await expectedToolBorder("rgb(59, 130, 246)"));
    assert.equal(blueConv.runningToolShadow, "none");
    assert.equal(blueConv.runningStatusColor, "rgb(59, 130, 246)");

    // Saving Neutral applies gray cards and black controls in light mode, including after reload.
    failSave = false;
    await openSettings(page);
    assert.equal(await blueOption.isChecked(), true);
    await neutralOption.check();
    await page.locator(".save-config-btn").click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    assert.equal(saves.length, 1);
    assert.ok(!("accentColor" in saves[0]), "accent color stays out of backend config");
    await page.locator(".chat-bubble-user").waitFor();
    await page.locator(".tool-call-card.running").waitFor();
    await page.waitForFunction(previewBg => {
      const chosen = document.querySelector(".run-item.chosen");
      const runningTool = document.querySelector(".tool-call-card.running");
      return chosen && runningTool && getComputedStyle(chosen).backgroundColor === previewBg
        && runningTool.getAnimations().length === 0;
    }, blackPreview.sidebarBg);
    const blackConv = await page.evaluate(() => {
      const bubble = getComputedStyle(document.querySelector(".chat-bubble-user"));
      const bubbleBorder = bubble.borderTopWidth === "0px"
        ? bubble.boxShadow.match(/rgba?\([^)]+\)/)?.[0] ?? null
        : bubble.borderTopColor;
      const chosen = document.querySelector(".run-item.chosen");
      const latest = document.querySelector(".scroll-to-bottom-btn");
      const runningTool = document.querySelector(".tool-call-card.running");
      const runningStatus = document.querySelector(".tool-status.running");
      return {
        attr: document.documentElement.dataset.accentColor,
        bubbleBg: bubble.backgroundColor,
        bubbleBorder,
        bubbleText: bubble.color,
        chosenBg: chosen ? getComputedStyle(chosen).backgroundColor : null,
        latestBg: latest ? getComputedStyle(latest).backgroundColor : null,
        runningToolBorder: runningTool ? getComputedStyle(runningTool).borderTopColor : null,
        runningToolShadow: runningTool ? getComputedStyle(runningTool).boxShadow : null,
        runningStatusColor: runningStatus ? getComputedStyle(runningStatus).color : null,
      };
    });
    assert.equal(blackConv.attr, "black");
    assert.equal(blackPreview.bubbleBg, "rgb(240, 240, 240)");
    assert.equal(blackConv.bubbleBg, blackPreview.bubbleBg);
    assert.equal(blackConv.bubbleBorder, "rgb(231, 231, 231)");
    assert.equal(blackConv.bubbleBorder, blackPreview.bubbleBorder);
    assert.equal(blackConv.bubbleText, "rgb(24, 24, 24)");
    assert.equal(blackConv.chosenBg, blackPreview.sidebarBg);
    assert.equal(blackConv.latestBg, "rgb(24, 24, 24)");
    assert.equal(blackConv.runningToolBorder, await expectedToolBorder("rgb(24, 24, 24)"));
    assert.equal(blackConv.runningToolShadow, "none");
    assert.equal(blackConv.runningStatusColor, "rgb(24, 24, 24)");
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator(".project-workspace-item.active").waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.accentColor), "black");
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("custom hex accent color validates input, updates preview, applies on save, and persists", { timeout: 90_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US", reducedMotion: "reduce" });
  const errors = [];
  const runningConversation = {
    ...conversation,
    ...runFixture("custom-accent-run", 1, { active: true, live: true, activity: ["nodeRunning"] }),
    phase: "running",
    originalGoal: "Custom hex accent", graph: { nodes: [{ id: "step", task: "Work" }], edges: [] },
    nodes: { step: { status: "running", revision: 1, head: null, instruction: "", error: null } },
  };
  await context.addInitScript(({ repository, config }) => {
    if (window !== window.top) return;
    localStorage.setItem("pi_n_language_v1", "en");
    localStorage.setItem("pi_n_projects", JSON.stringify([{ id: repository, path: repository, name: "Custom Accent", lastOpened: 1 }]));
    localStorage.setItem("pi_n_data_path", "/mock");
    localStorage.setItem("pi-n-format-v1:/mock:pi_n_config", JSON.stringify(config));
  }, { repository, config });
  await routeFixtureApi(context, async route => {
    const command = new URL(route.request().url()).pathname.slice(5);
    const body = route.request().postDataJSON();
    const defaults = {
      bootstrap: { ...bootstrap, runs: [runningConversation.runId], conversations: fixtureSummaries([runningConversation]) },
      save_config: { ...bootstrap, snapshot: body?.runId ? runningConversation : empty, config: body?.config ?? config },
      history: runningConversation,
      snapshot: runningConversation,
      load_run: runningConversation,
      get_file_changes: fixtureFileChanges(body),
      extension_command: { instance: "standalone", commands: [] },
      snapshot_if_changed: fixturePoll(body, runningConversation),
      repository_status: { repository, valid: true, error: null },
      list_plannings: [], list_files: { files: [] }, list_skills: { skills: [] }, provider_auth: catalog,
      pi_extensions: { globalDirectory: "mock", extensions: [] },
    };
    return route.fulfill({ json: { result: defaults[command] ?? null } });
  });

  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.on("pageerror", error => errors.push(String(error)));

  try {
    await page.goto(origin, { waitUntil: "domcontentloaded", timeout: 20_000 });
    await page.locator(".run-dot.running-pulse").waitFor();
    await openSettings(page);

    const accentGroup = page.getByRole("group", { name: "Accent color", exact: true });
    assert.deepEqual(
      await accentGroup.getByRole("radio").evaluateAll(inputs => inputs.map(input => input.value)),
      ["blue", "black", "custom"],
      "Blue, Neutral, and Custom hex appear in order",
    );
    const accentTops = await page.locator(".settings-accent-option").evaluateAll(items => items.map(item => Math.round(item.getBoundingClientRect().top)));
    assert.equal(new Set(accentTops).size, 1, "the three accent options share one row");

    const hexInput = accentGroup.getByRole("textbox", { name: "Custom accent hex color", exact: true });
    const secondaryHexInput = accentGroup.getByRole("textbox", { name: "Custom secondary accent hex color", exact: true });
    assert.equal(await hexInput.inputValue(), "#F09082", "custom accent starts with the thinking card coral");
    assert.equal(await secondaryHexInput.inputValue(), "#FEF6F5");
    await hexInput.fill("#zzzzzz");
    await page.locator(".save-config-btn").click();
    await page.getByRole("alert").filter({ hasText: /hex color/i }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.accentColor), "blue");

    await hexInput.fill("#e11d48");
    await hexInput.blur();
    assert.equal(await hexInput.inputValue(), "#E11D48");
    assert.equal(await secondaryHexInput.inputValue(), "#FDEDF0", "secondary hex auto-derives a soft tint when not overridden");
    assert.equal(await accentGroup.getByRole("radio", { name: /Custom/ }).isChecked(), true);
    assert.equal(
      await accentGroup.locator(".settings-accent-preview.is-custom .settings-accent-preview-send").evaluate(el => getComputedStyle(el).backgroundColor),
      "rgb(225, 29, 72)",
      "preview updates live while editing primary hex",
    );
    const sidebarBg = "rgb(242, 242, 242)";
    const customPreview = accentGroup.locator(".settings-accent-preview.is-custom");
    const previewColor = selector => customPreview.locator(selector).evaluate(el => getComputedStyle(el).backgroundColor);
    assert.equal(await previewColor(".settings-accent-preview-bubble"), "rgb(253, 237, 240)", "auto-derived bubble tint");
    assert.equal(await previewColor(".settings-accent-preview-card"), sidebarBg);

    // Explicitly customizing the secondary hex overrides the card background while keeping reset-to-auto available.
    await secondaryHexInput.fill("#f1f5f9");
    await secondaryHexInput.blur();
    assert.equal(await secondaryHexInput.inputValue(), "#F1F5F9");
    assert.equal(await previewColor(".settings-accent-preview-bubble"), "rgb(241, 245, 249)", "custom bubble tint");
    assert.equal(await previewColor(".settings-accent-preview-card"), sidebarBg);
    assert.equal(await page.evaluate(() => document.documentElement.dataset.accentColor), "blue", "draft does not apply before save");

    await page.locator(".save-config-btn").click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    await page.waitForFunction(expected => document.documentElement.dataset.accentColor === "custom"
      && getComputedStyle(document.querySelector(".run-dot.running-pulse")).backgroundColor === "rgb(225, 29, 72)"
      && getComputedStyle(document.documentElement).getPropertyValue("--user-bubble-bg").trim() === "#F1F5F9"
      && getComputedStyle(document.querySelector(".project-workspace-item.active")).backgroundColor === expected, sidebarBg);

    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator(".run-dot.running-pulse").waitFor();
    assert.deepEqual(
      await page.evaluate(() => ({
        attr: document.documentElement.dataset.accentColor,
        hex: localStorage.getItem("pi_n_custom_accent_hex_v1"),
        secondary: localStorage.getItem("pi_n_custom_accent_secondary_hex_v1"),
        pulse: getComputedStyle(document.querySelector(".run-dot.running-pulse")).backgroundColor,
        wsBg: getComputedStyle(document.querySelector(".project-workspace-item.active")).backgroundColor,
      })),
      { attr: "custom", hex: "#E11D48", secondary: "#F1F5F9", pulse: "rgb(225, 29, 72)", wsBg: sidebarBg },
    );

    // Resetting secondary to auto restores the auto-derived tint and clears the manual override.
    await openSettings(page);
    await accentGroup.getByRole("button", { name: "Reset secondary accent to auto", exact: true }).click();
    assert.equal(await secondaryHexInput.inputValue(), "#FDEDF0");
    await page.locator(".save-config-btn").click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    await page.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue("--user-bubble-bg").trim() === "#FDEDF0");
    assert.equal(await page.locator(".project-workspace-item.active").evaluate(el => getComputedStyle(el).backgroundColor), sidebarBg);
    assert.equal(await page.evaluate(() => localStorage.getItem("pi_n_custom_accent_secondary_hex_v1")), null);
    await page.locator(".sidebar-theme-btn").click();
    const pulse = () => page.locator(".run-dot.running-pulse").evaluate(el => getComputedStyle(el).backgroundColor);
    const darkPulse = await pulse();
    assert.notEqual(darkPulse, "rgb(225, 29, 72)", "lighten darker accents on dark surfaces");
    await openSettings(page);
    const previewSend = () => previewColor(".settings-accent-preview-send");
    assert.equal(await previewSend(), darkPulse);
    await hexInput.fill("#F09082");
    assert.equal(await previewSend(), "rgb(240, 144, 130)", "preserve an already legible coral");
    await hexInput.fill("#000000");
    assert.notEqual(await previewSend(), "rgb(0, 0, 0)");
    assert.equal(await pulse(), darkPulse, "editing the preview leaves the active accent untouched");
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.locator(".sidebar-theme-btn").click();
    assert.equal(await pulse(), "rgb(225, 29, 72)");
    assert.equal(await page.evaluate(() => localStorage.getItem("pi_n_custom_accent_hex_v1")), "#E11D48");
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});
