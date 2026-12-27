import assert from "node:assert/strict";
import test from "node:test";
import { registerFrontendAudit, deferred, waitFor, catalog } from "./fixtures/frontend-audit-ui.mjs";

const { fixture } = registerFrontendAudit(import.meta.url);

test("cancelled Provider login/respond replies cannot reopen the panel or replace a newer login", { timeout: 30_000 }, async () => {
  const loginGate = deferred(), responseGate = deferred();
  let logins = 0, responses = 0, oldReply = false, responseReply = false;
  const cancelled = [];
  const pendingLogin = id => ({ id, provider: "test", status: "pending", events: [], error: null,
    prompt: { id: `${id}-prompt`, type: "secret", message: id === "second" ? "Second prompt" : "First prompt" } });
  const { context, page, errors } = await fixture("settings", async (route, command, body) => {
    if (command !== "provider_auth") return false;
    let result;
    switch (body.operation) {
      case "catalog": result = { ...catalog, providers: [{ id: "test", name: "Test", configured: false, methods: [{ id: "api_key", name: "API Key" }] }] }; break;
      case "login":
        logins += 1;
        if (logins === 1) { await loginGate.promise; result = pendingLogin("first"); oldReply = true; }
        else result = pendingLogin("second");
        break;
      case "poll": result = pendingLogin(body.id); break;
      case "cancel": cancelled.push(body.id); result = { ...pendingLogin(body.id), status: "cancelled" }; break;
      case "respond":
        responses += 1;
        await responseGate.promise;
        responseReply = true;
        result = { ...pendingLogin(body.id), status: "complete", prompt: null };
        break;
      default: throw new Error(`Unexpected auth operation: ${body.operation}`);
    }
    await route.fulfill({ json: { result } });
    return true;
  });
  try {
    await page.locator(".providers-grid-title").click();
    await page.locator(".login-btn").click();
    await waitFor(() => logins === 1);
    await page.locator(".active-login-header .icon-button-close").click();
    await page.locator(".login-btn").click();
    await page.locator("#auth-answer").waitFor();
    loginGate.resolve();
    await waitFor(() => oldReply && cancelled.includes("first"));
    assert.ok((await page.locator(".prompt-label").innerText()).includes("Second prompt"));
    await page.locator("#auth-answer").fill("dummy-test-answer");
    await page.locator("#auth-answer").evaluate(input => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await waitFor(() => responses === 1);
    assert.equal(await page.locator("#auth-answer").isDisabled(), true);
    await page.locator(".active-login-header .icon-button-close").click();
    responseGate.resolve();
    await waitFor(() => responseReply);
    await page.waitForTimeout(100);
    assert.equal(await page.locator(".active-login-panel").count(), 0);
    assert.equal(responses, 1);
    assert.deepEqual(errors, []);
  } finally { loginGate.resolve(); responseGate.resolve(); await context.close(); }
});

test("Codex OAuth presents its method selection, opens the URL once and accepts a pasted callback", { timeout: 30_000 }, async () => {
  const provider = { id: "openai-codex", name: "OpenAI Codex", configured: false,
    methods: [{ id: "oauth", name: "Browser login" }] };
  const url = "https://auth.openai.com/authorize?state=fixture-only";
  const initial = { id: "codex", provider: provider.id, status: "pending", events: [], error: null,
    prompt: { id: "method", type: "select", message: "Select OpenAI Codex login method:", options: [
      { id: "browser", label: "Browser login (default)" }, { id: "device_code", label: "Device code login (headless)" },
    ] } };
  let current = initial;
  const responses = [];
  const { context, page, errors } = await fixture("settings", async (route, command, body) => {
    if (command !== "provider_auth") return false;
    let result;
    switch (body.operation) {
      case "catalog": result = { ...catalog, providers: [provider] }; break;
      case "login": result = current; break;
      case "poll": result = current; break;
      case "respond":
        responses.push(body);
        current = body.promptId === "method"
          ? { ...initial, events: [{ type: "auth_url", url }], prompt: {
            id: "callback", type: "manual_code", message: "Paste callback", placeholder: "http://127.0.0.1:1455/auth/callback" } }
          : { ...current, status: "complete", prompt: null };
        result = current;
        break;
      case "cancel": result = { ...current, status: "cancelled", prompt: null }; break;
      default: throw new Error(`Unexpected auth operation: ${body.operation}`);
    }
    await route.fulfill({ json: { result } });
    return true;
  });
  try {
    await page.evaluate(() => {
      window.audit.opened = [];
      window.audit.copied = [];
      window.open = (...args) => { window.audit.opened.push(args); return null; };
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
        writeText: text => { window.audit.copied.push(text); return Promise.resolve(); },
      } });
    });
    await page.locator(".providers-grid-title").click();
    await page.locator(".login-btn").click();
    const prompt = page.getByRole("combobox", { name: /Select OpenAI Codex login method/ });
    await prompt.waitFor();
    assert.match(await page.locator(".prompt-label").innerText(), /Select OpenAI Codex login method/);
    assert.equal(await page.locator(".pending-poll-indicator").count(), 0, "choose a method before waiting for browser authorization");
    const placement = await page.locator(".provider-card.selected").evaluate(card => {
      const panel = card.nextElementSibling;
      return { follows: panel?.classList.contains("active-login-reveal"), below: panel?.getBoundingClientRect().top >= card.getBoundingClientRect().bottom };
    });
    assert.deepEqual(placement, { follows: true, below: true });
    await prompt.click();
    await page.getByRole("option", { name: "Browser login (default)" }).click();
    await page.getByRole("button", { name: "Continue sign-in", exact: true }).click();
    const link = page.locator(".provider-oauth-btn");
    await link.waitFor();
    assert.equal(await link.getAttribute("href"), url, "a clickable fallback survives popup blocking");
    await page.getByRole("button", { name: "Copy link", exact: true }).click();
    await page.waitForFunction(() => window.audit.copied.length === 1);
    assert.deepEqual(await page.evaluate(() => window.audit.copied), [url], "the authorization URL can be copied from Settings");
    await page.waitForFunction(() => window.audit.opened.length === 1);
    await page.locator(".modal-backdrop").click({ position: { x: 8, y: 8 } });
    await page.waitForTimeout(1600); // repeated polls must not reopen the browser
    assert.ok(await page.locator("#auth-answer").isVisible(), "clicking outside Settings keeps browser sign-in active");
    assert.deepEqual(await page.evaluate(() => window.audit.opened), [[url, "_blank", "noopener,noreferrer"]]);
    await page.locator("#auth-answer").fill("http://127.0.0.1:1455/auth/callback?code=fixture-only");
    await page.getByRole("button", { name: "Submit callback URL" }).click();
    await page.locator(".active-login-panel .login-status-alert.success").waitFor();
    assert.deepEqual(responses.map(({ promptId, value }) => ({ promptId, value })), [
      { promptId: "method", value: "browser" },
      { promptId: "callback", value: "http://127.0.0.1:1455/auth/callback?code=fixture-only" },
    ]);
    assert.equal(await page.locator(".active-login-panel").count(), 1);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("supported providers title toggles the list and exposes its expanded state", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await fixture("settings");
  try {
    const title = page.locator(".providers-grid-title");
    const grid = page.locator(".providers-card-grid");
    for (const expanded of [false, true]) {
      assert.equal(await title.getAttribute("aria-expanded"), String(expanded));
      await title.click();
      await grid.waitFor({ state: expanded ? "detached" : "visible" });
      assert.equal(await title.getAttribute("aria-expanded"), String(!expanded));
    }
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

for (const status of ["complete", "failed", "cancelled"]) {
  test(`supported providers collapse after 2 seconds only for ${status} authentication`, { timeout: 30_000 }, async () => {
    const provider = { id: "test", name: "Test", configured: false, methods: [{ id: "api_key", name: "API Key" }] };
    let current = { id: "delayed-collapse", provider: "test", status: "pending", events: [], error: null,
      prompt: { id: "key", type: "secret", message: "Enter API key" } };
    const { context, page, errors } = await fixture("settings", async (route, command, body) => {
      if (command !== "provider_auth") return false;
      if (body.operation === "respond") current = { ...current, status, prompt: null };
      const result = body.operation === "catalog" ? { ...catalog, providers: [provider] } : current;
      await route.fulfill({ json: { result } });
      return true;
    }, "reduce", undefined, new Date("2026-10-17T08:00:00Z"));
    try {
      await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000));
      const list = page.locator(".providers-grid-title");
      await list.click();
      await page.locator(".login-btn").click();
      await page.locator("#auth-answer").waitFor();
      await page.clock.runFor(5000);
      assert.equal(await list.getAttribute("aria-expanded"), "true", "pending authentication never schedules a collapse");
      await page.locator("#auth-answer").fill("fixture-only-key");
      await page.locator(".submit-key-btn").click();
      await page.locator(".auth-prompt-form").waitFor({ state: "detached" });
      if (status === "complete") {
        await page.locator(".active-login-panel .login-status-alert.success").waitFor();
        await page.waitForFunction(() => !document.querySelector(".save-config-btn")?.disabled);
      }
      await page.clock.runFor(1999);
      assert.equal(await list.getAttribute("aria-expanded"), "true", "the confirmation remains visible for the full delay");
      await page.clock.runFor(1);
      if (status === "complete") {
        await page.waitForFunction(() => document.querySelector(".providers-grid-title")?.getAttribute("aria-expanded") === "false");
        await page.locator(".providers-card-grid").waitFor({ state: "detached" });
        await page.getByRole("button", { name: "Close dialog", exact: true }).click();
        await page.locator(".settings-modal").waitFor({ state: "detached" });
        await page.evaluate(() => window.audit.open());
        await list.waitFor();
        assert.equal(await list.getAttribute("aria-expanded"), "false", "automatic collapse also updates page-session expansion");
      } else {
        assert.equal(await list.getAttribute("aria-expanded"), "true", "unsuccessful authentication leaves the list open");
      }
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test("OAuth re-authorization shows success during refresh, then closes both groups without leaving a stale panel", { timeout: 30_000 }, async () => {
  const provider = { id: "test", name: "Test", configured: true, authType: "oauth",
    methods: [{ id: "oauth", name: "OAuth" }] };
  const pending = { id: "reauth", provider: "test", status: "pending", prompt: null, error: null,
    events: [{ type: "device_code", userCode: "FIXTURE" }] };
  const refresh = deferred();
  const { context, page, errors } = await fixture("settings", async (route, command, body) => {
    if (command !== "provider_auth") return false;
    if (body.operation === "catalog" && body.refresh) await refresh.promise;
    const result = body.operation === "catalog" ? { ...catalog, providers: [provider] }
      : body.operation === "poll" ? { ...pending, status: "complete" } : pending;
    await route.fulfill({ json: { result } });
    return true;
  }, "reduce", undefined, new Date("2026-10-17T08:00:00Z"));
  try {
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000));
    const search = page.locator(".provider-search-box input");
    const credentials = page.locator(".configured-card-header");
    const list = page.locator(".providers-grid-title");
    await search.fill("test");
    await credentials.click();
    await page.locator(".configured-row .reauth-btn").click();
    await page.locator(".device-code-value").waitFor();
    await page.clock.runFor(300);
    const success = page.locator(".configured-list .login-status-alert.success");
    await success.waitFor();
    assert.equal(await page.locator(".device-code-value").count(), 0, "no stale device code on success");
    assert.equal(await page.locator(".provider-card.selected").count(), 0, "only the original row is selected");
    await page.clock.runFor(1000);
    refresh.resolve();
    await page.waitForFunction(() => !document.querySelector(".save-config-btn")?.disabled);
    await page.clock.runFor(999);
    assert.equal(await success.isVisible(), true);
    await page.clock.runFor(1);
    await page.locator(".active-login-panel").waitFor({ state: "detached" });
    assert.equal(await credentials.getAttribute("aria-expanded"), "false");
    assert.equal(await list.getAttribute("aria-expanded"), "false");
    assert.equal(await search.inputValue(), "");
    await credentials.click();
    await page.locator(".configured-row").waitFor();
    assert.equal(await page.locator(".active-login-panel, .configured-row.selected").count(), 0);
    assert.deepEqual(errors, []);
  } finally { refresh.resolve(); await context.close(); }
});

test("provider search puts Codex before OpenAI for partial matches without changing the catalog", async () => {
  const providers = [
    { id: "openai", name: "OpenAI" }, { id: "opencode", name: "OpenCode" },
    { id: "openai-codex", name: "OpenAI Codex" }, { id: "other", name: "Other" },
  ].map(provider => ({ ...provider, configured: false, methods: [{ id: "oauth", name: "OAuth" }] }));
  const { context, page, errors } = await fixture("settings", async (route, command, body) => {
    if (command !== "provider_auth" || body.operation !== "catalog") return false;
    await route.fulfill({ json: { result: { ...catalog, providers } } });
    return true;
  });
  try {
    const search = page.locator(".provider-search-box input");
    const ids = page.locator(".providers-card-grid .provider-id");
    await search.fill("open");
    await ids.first().waitFor();
    assert.deepEqual(await ids.allTextContents(), ["openai-codex", "openai", "opencode"]);
    await search.fill(" OpenAI ");
    assert.deepEqual(await ids.allTextContents(), ["openai-codex", "openai"]);
    await search.fill("codex");
    assert.deepEqual(await ids.allTextContents(), ["openai-codex"]);
    await search.clear();
    assert.deepEqual(await ids.allTextContents(), providers.map(provider => provider.id));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("searching again during the success notice keeps the new results open", { timeout: 30_000 }, async () => {
  const providers = ["First", "Second"].map(name => ({ id: name.toLowerCase(), name,
    configured: false, methods: [{ id: "api_key", name: "API Key" }] }));
  const complete = { id: "first-login", provider: "first", status: "complete", events: [], error: null, prompt: null };
  const { context, page, errors } = await fixture("settings", async (route, command, body) => {
    if (command !== "provider_auth") return false;
    await route.fulfill({ json: { result: body.operation === "catalog" ? { ...catalog, providers } : complete } });
    return true;
  }, "reduce", undefined, new Date("2026-10-17T08:00:00Z"));
  try {
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000));
    const search = page.locator(".provider-search-box input");
    await search.fill("first");
    await page.locator(".login-btn").click();
    await page.locator(".active-login-panel .login-status-alert.success").waitFor();
    await search.fill("second");
    await page.clock.runFor(3500);
    assert.equal(await page.locator(".provider-name").innerText(), "Second");
    assert.equal(await search.inputValue(), "second");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a completed authentication cannot collapse a newer login", { timeout: 30_000 }, async () => {
  const provider = { id: "test", name: "Test", configured: false, methods: [{ id: "api_key", name: "API Key" }] };
  let logins = 0;
  let current;
  const { context, page, errors } = await fixture("settings", async (route, command, body) => {
    if (command !== "provider_auth") return false;
    if (body.operation === "login") {
      logins++;
      current = { id: `login-${logins}`, provider: "test", status: logins === 1 ? "complete" : "pending", events: [], error: null,
        prompt: logins === 1 ? null : { id: "new-key", type: "secret", message: "Enter API key" } };
    }
    const result = body.operation === "catalog" ? { ...catalog, providers: [provider] } : current;
    await route.fulfill({ json: { result } });
    return true;
  }, "reduce", undefined, new Date("2026-10-17T08:00:00Z"));
  try {
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000));
    const list = page.locator(".providers-grid-title");
    await list.click();
    await page.locator(".login-btn").click();
    await page.locator(".active-login-panel .login-status-alert.success").waitFor();
    await page.waitForFunction(() => !document.querySelector(".save-config-btn")?.disabled);
    await page.clock.runFor(1000);
    await page.locator(".login-btn").click();
    await page.locator("#auth-answer").waitFor();
    await page.clock.runFor(3000);
    assert.equal(await list.getAttribute("aria-expanded"), "true");
    assert.equal(await page.locator("#auth-answer").isVisible(), true);
    assert.equal(logins, 2);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("changing the provider search cannot hide an active authentication prompt", { timeout: 30_000 }, async () => {
  const provider = { id: "test", name: "Test", configured: false, methods: [{ id: "api_key", name: "API Key" }] };
  const pending = { id: "search-login", provider: "test", status: "pending", events: [], error: null,
    prompt: { id: "key", type: "secret", message: "Enter API key" } };
  const { context, page, errors } = await fixture("settings", async (route, command, body) => {
    if (command !== "provider_auth") return false;
    const result = body.operation === "catalog" ? { ...catalog, providers: [provider] }
      : body.operation === "cancel" ? { ...pending, status: "cancelled" } : pending;
    await route.fulfill({ json: { result } });
    return true;
  });
  try {
    await page.locator(".providers-grid-title").click();
    await page.locator(".login-btn").click();
    await page.locator("#auth-answer").waitFor();
    await page.locator(".provider-search-box input").fill("no matching provider");
    assert.equal(await page.locator(".active-login-panel").count(), 1, "a pending login stays reachable when the filter changes");
    assert.equal(await page.locator("#auth-answer").isVisible(), true);
    await page.locator(".active-login-header .icon-button-close").click();
    await page.locator(".active-login-panel").waitFor({ state: "detached" });
    assert.equal(await page.locator(".provider-card").count(), 0, "closing the flow restores normal filtering");
    await page.getByText("No matching providers").waitFor();
    await page.getByRole("button", { name: "Clear search", exact: true }).click();
    assert.equal(await page.locator(".provider-card").count(), 1);
    assert.equal(await page.locator(".provider-search-box input").evaluate(input => input === document.activeElement), true);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("an exiting provider login panel is inert until its animation finishes", { timeout: 30_000 }, async () => {
  const provider = { id: "test", name: "Test", configured: false, methods: [{ id: "api_key", name: "API Key" }] };
  const pending = { id: "exit-login", provider: "test", status: "pending", events: [], error: null,
    prompt: { id: "key", type: "secret", message: "Enter API key" } };
  const { context, page, errors } = await fixture("settings", async (route, command, body) => {
    if (command !== "provider_auth") return false;
    const result = body.operation === "catalog" ? { ...catalog, providers: [provider] }
      : body.operation === "cancel" ? { ...pending, status: "cancelled" } : pending;
    await route.fulfill({ json: { result } });
    return true;
  }, "no-preference", undefined, new Date("2026-10-17T08:00:00Z"));
  try {
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000));
    await page.locator(".providers-grid-title").click();
    await page.clock.runFor(300);
    await page.locator(".login-btn").click();
    await page.locator("#auth-answer").waitFor({ state: "attached" });
    await page.clock.runFor(300);
    await page.locator(".active-login-header .icon-button-close").click();
    await page.waitForFunction(() => !document.querySelector(".provider-card.selected"));
    const reveal = page.locator(".active-login-reveal");
    assert.equal(await reveal.count(), 1, "the closing animation retains the old panel");
    assert.equal(await reveal.evaluate(element => element.inert), true, "old controls must not cancel or submit into a later login");
    await page.clock.runFor(300);
    await reveal.waitFor({ state: "detached" });
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("provider loading keeps Settings stable without a status panel or layout shift", { timeout: 30_000 }, async () => {
  const requests = [];
  const { context, page, errors } = await fixture("settings", async (route, command, body) => {
    if (command !== "provider_auth" || body.operation !== "catalog") return false;
    requests.push(route);
    return true;
  });
  const save = page.locator(".save-config-btn");
  try {
    await waitFor(() => requests.length === 1);
    assert.equal(await page.locator(".pi-auth-actions-row .compact-btn").count(), 0, "redundant refresh button is removed");
    assert.equal(await page.locator(".provider-status-loading").count(), 0);
    assert.equal(await page.getByText("Communicating with Pi and syncing provider status...", { exact: true }).count(), 0);
    assert.equal(await save.isDisabled(), true, "catalog loading still prevents saving");
    assert.equal(await save.getAttribute("aria-busy"), "false", "catalog load is not a settings save");
    await requests[0].fulfill({ json: { result: catalog } });
    await page.waitForFunction(() => document.querySelector(".save-config-btn")?.disabled === false);

    await page.getByRole("button", { name: "Close dialog", exact: true }).click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    await page.evaluate(() => window.audit.open());
    await page.locator(".provider-search-box input").waitFor();
    await page.locator(".settings-modal").evaluate(el => Promise.allSettled(el.getAnimations().map(a => a.finished)));
    // Wait for JS-driven modal entrance transform (Framer Motion) to settle before measuring layout.
    await page.waitForFunction(() => {
      const modal = document.querySelector(".settings-modal");
      if (!modal) return false;
      const transform = getComputedStyle(modal).transform;
      return !transform || transform === "none" || transform === "matrix(1, 0, 0, 1, 0, 0)";
    });
    assert.equal(requests.length, 1, "reopening Settings reuses the catalog without a loading panel");
    assert.equal(await page.locator(".provider-status-loading").count(), 0);
    assert.equal(await save.isDisabled(), false);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("catalog refresh errors remain visible after successful login collapses the provider list", { timeout: 30_000 }, async () => {
  const provider = { id: "test", name: "Test", configured: false, methods: [{ id: "api_key", name: "API Key" }] };
  const complete = { id: "refresh-login", provider: "test", status: "complete", events: [], error: null, prompt: null };
  let catalogs = 0;
  const { context, page, errors } = await fixture("settings", async (route, command, body) => {
    if (command !== "provider_auth") return false;
    if (body.operation === "catalog" && ++catalogs > 1) {
      await route.fulfill({ status: 500, json: { error: "Catalog refresh unavailable" } });
    } else {
      await route.fulfill({ json: { result: body.operation === "catalog" ? { ...catalog, providers: [provider] } : complete } });
    }
    return true;
  }, "reduce", undefined, new Date("2026-10-17T08:00:00Z"));
  try {
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000));
    await page.locator(".providers-grid-title").click();
    await page.locator(".login-btn").click();
    await page.locator(".active-login-panel .login-status-alert.error").waitFor();
    await page.clock.runFor(3000);
    await page.waitForFunction(() => document.querySelector(".providers-grid-title")?.getAttribute("aria-expanded") === "false");
    await page.locator(".providers-card-grid").waitFor({ state: "detached" });
    assert.equal(await page.getByText("Error: Catalog refresh unavailable", { exact: true }).isVisible(), true,
      "automatic collapse must not hide an actionable refresh failure");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("credential removal covers the viewport and a click outside Settings dismisses only the confirmation", async () => {
  const { context, page, errors } = await fixture("settings");
  try {
    await page.locator(".configured-card-header").click();
    const remove = page.locator(".configured-row .logout-btn");
    await remove.click();
    const backdrop = page.locator(".confirm-delete-backdrop");
    await backdrop.waitFor();
    assert.deepEqual(await backdrop.boundingBox(), { x: 0, y: 0, ...page.viewportSize() });

    await page.mouse.click(8, 8);
    await backdrop.waitFor({ state: "detached" });
    assert.equal(await remove.evaluate(button => document.activeElement === button), true);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("configured-provider login stays below its row and bound credentials do not remember expansion", { timeout: 30_000 }, async () => {
  const provider = { id: "test", name: "Test", configured: true, authType: "api_key", authSource: "stored",
    methods: [{ id: "api_key", name: "API Key" }] };
  const pending = { id: "configured", provider: "test", status: "pending", events: [], error: null,
    prompt: { id: "key", type: "secret", message: "Enter API key" } };
  const { context, page, errors } = await fixture("settings", async (route, command, body) => {
    if (command !== "provider_auth") return false;
    const result = body.operation === "catalog" ? { ...catalog, providers: [provider] }
      : body.operation === "cancel" ? { ...pending, status: "cancelled" } : pending;
    await route.fulfill({ json: { result } });
    return true;
  });
  try {
    const credentials = page.locator(".configured-card-header");
    await credentials.waitFor();
    assert.equal(await credentials.getAttribute("aria-expanded"), "false");
    await credentials.click();
    await page.locator(".configured-row .reauth-btn").click();
    await page.locator("#auth-answer").waitFor();
    assert.equal(await page.locator(".configured-row").evaluate(row => row.nextElementSibling?.classList.contains("active-login-reveal")), true);
    assert.equal(await page.locator(".configured-list .active-login-panel").count(), 1);
    await page.locator(".active-login-header .icon-button-close").click();
    await page.locator(".configured-row .logout-btn").click();
    await page.locator(".confirm-delete-modal").waitFor({ state: "visible" });
    await page.locator(".confirm-cancel-btn").click();
    await page.locator(".confirm-delete-modal").waitFor({ state: "detached" });
    assert.equal(await page.locator(".configured-row .reauth-btn").isVisible(), true);
    assert.equal(await page.locator(".configured-row .logout-btn").isVisible(), true);
    await page.locator(".providers-grid-title").click();
    await page.getByRole("button", { name: "Close dialog", exact: true }).click();
    await page.locator(".settings-modal").waitFor({ state: "detached" });
    await page.evaluate(() => window.audit.open());
    await credentials.waitFor();
    assert.equal(await credentials.getAttribute("aria-expanded"), "false", "bound-credential expansion is local to this opening");
    assert.equal(await page.locator(".configured-row").count(), 0);
    await page.waitForFunction(() => document.querySelector(".providers-grid-title")?.getAttribute("aria-expanded") === "true");
    assert.equal(await page.locator(".active-login-panel").count(), 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("provider login details grow below the selected card across grid positions", { timeout: 30_000 }, async () => {
  const providers = Array.from({ length: 6 }, (_, index) => ({ id: `provider-${index}`, name: `Provider ${index}`,
    configured: false, methods: [{ id: "api_key", name: "API Key" }] }));
  let pending;
  const { context, page, errors } = await fixture("settings", async (route, command, body) => {
    if (command !== "provider_auth") return false;
    if (body.operation === "login") pending = { id: body.provider, provider: body.provider, status: "pending", events: [], error: null,
      prompt: { id: `${body.provider}-key`, type: "secret", message: "Enter API key" } };
    const result = body.operation === "catalog" ? { ...catalog, providers }
      : body.operation === "cancel" ? { ...pending, status: "cancelled" } : pending;
    await route.fulfill({ json: { result } });
    return true;
  }, "no-preference", undefined, new Date("2026-10-17T08:00:00Z"));
  try {
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000));
    await page.locator(".providers-grid-title").click();
    await page.clock.runFor(300);
    for (const index of [0, 3, 5]) {
      const card = page.locator(".provider-card").nth(index);
      await card.locator(".login-btn").click();
      await page.locator("#auth-answer").waitFor({ state: "attached" });
      const reveal = page.locator(".active-login-reveal");
      const height = () => reveal.evaluate(element => element.getBoundingClientRect().height);
      const initial = await height();
      await page.clock.runFor(80);
      const growing = await height();
      await page.clock.runFor(300);
      const final = await height();
      assert.ok(initial < 1 && growing > initial && growing < final && final > 100,
        `login details must grow into place: ${JSON.stringify({ initial, growing, final })}`);
      assert.equal(await card.evaluate(element => {
        const panel = element.nextElementSibling;
        return panel?.classList.contains("active-login-reveal") && panel.getBoundingClientRect().top >= element.getBoundingClientRect().bottom;
      }), true);
      await page.locator(".active-login-header .icon-button-close").click();
      await page.waitForFunction(() => !document.querySelector(".provider-card.selected"));
      await page.clock.runFor(300);
      await reveal.waitFor({ state: "detached" });
    }
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("OAuth text prompts remain usable and unsafe authorization URLs never open", { timeout: 30_000 }, async () => {
  const provider = { id: "test", name: "Test", configured: false, methods: [{ id: "oauth", name: "OAuth" }] };
  let current = { id: "text", provider: "test", status: "pending", events: [], error: null,
    prompt: { id: "domain", type: "text", message: "Enter domain", placeholder: "example.com" } };
  const { context, page, errors } = await fixture("settings", async (route, command, body) => {
    if (command !== "provider_auth") return false;
    if (body.operation === "respond") {
      assert.equal(body.value, "example.com");
      current = { ...current, prompt: null, events: [{ type: "auth_url", url: "javascript:alert(1)" },
        { type: "device_code", userCode: "FIXTURE", verificationUri: "https://example.com/device" }] };
    }
    const result = body.operation === "catalog" ? { ...catalog, providers: [provider] } : current;
    await route.fulfill({ json: { result } });
    return true;
  });
  try {
    await page.evaluate(() => { window.audit.opened = []; window.open = url => { window.audit.opened.push(url); return null; }; });
    await page.locator(".providers-grid-title").click();
    await page.locator(".login-btn").click();
    const input = page.locator("#auth-answer");
    await input.waitFor();
    assert.equal(await input.getAttribute("type"), "text");
    assert.equal(await page.locator(".eye-toggle-btn").count(), 0);
    await input.fill("example.com");
    await page.getByRole("button", { name: "Continue sign-in" }).click();
    await page.locator(".device-code-value").waitFor();
    await page.waitForFunction(() => window.audit.opened.length === 1);
    assert.deepEqual(await page.evaluate(() => window.audit.opened), ["https://example.com/device"]);
    assert.equal(await page.locator(".provider-oauth-btn").count(), 1);
    assert.equal(await page.locator(".provider-oauth-btn").getAttribute("href"), "https://example.com/device");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});
