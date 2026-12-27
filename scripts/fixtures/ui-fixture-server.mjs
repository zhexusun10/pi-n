import { basename } from "node:path";
import { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { connectOrLaunchBrowser } from "./ui-browser.mjs";

export function registerUiFixtureServer(file, fixtureEntries, plugin, { browserOptions, beforeClose } = {}) {
  // Test files can run concurrently; each Vite server owns its optimizer cache.
  const name = basename(fileURLToPath(file), ".test.mjs");
  let server, browser, origin;
  before(async () => {
    server = await createServer({
      cacheDir: `node_modules/.vite-${name}`,
      // Ignore unrelated HTML in the Pi checkout and desktop build artifacts.
      optimizeDeps: { entries: ["index.html", ...fixtureEntries] },
      server: { host: "127.0.0.1", port: 0, strictPort: false, open: false, hmr: false, watch: null },
      // Playwright owns HTTP; a fixture plugin can additionally serve SSE.
      // Never forward an unhandled fixture request to a local dev backend.
      plugins: [plugin, {
        name: "offline-ui-api",
        configureServer(vite) {
          vite.middlewares.use("/api", (_request, response) => {
            response.writeHead(404, { "Content-Type": "application/json" });
            response.end(JSON.stringify({ error: "Unhandled fixture API" }));
          });
        },
      }],
    });
    await server.listen();
    origin = `http://127.0.0.1:${server.httpServer.address().port}`;
    browser = await connectOrLaunchBrowser(browserOptions);
  });
  after(async () => {
    beforeClose?.();
    await browser?.close();
    server?.httpServer?.closeAllConnections?.();
    await server?.close();
  });
  return { get browser() { return browser; }, get origin() { return origin; } };
}
