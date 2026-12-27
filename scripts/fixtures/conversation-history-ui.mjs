import { fixtureEpoch, routeFixtureApi } from "./ui-api.mjs";
import { fixtureFileChanges } from "./current-api.mjs";
import { registerUiFixtureServer } from "./ui-fixture-server.mjs";

export const line = event => JSON.stringify(event) + "\n";

export const assistant = text => line({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } });

export const startTool = (id, command) => line({ type: "tool_execution_start", toolCallId: id, toolName: "bash", args: { command } });

export const endTool = (id, text) => line({ type: "tool_execution_end", toolCallId: id, toolName: "bash", result: { content: [{ type: "text", text }], details: { exitCode: 0 } }, isError: false });

export function registerConversationHistory(file) {
  const stream = { onPlan: () => {}, onPlanStream: undefined, response: undefined };
  const ui = registerUiFixtureServer(file, ["scripts/fixtures/frontend-audit.tsx", "scripts/fixtures/workspace-footer.tsx"], {
    name: "conversation-history-fixtures",
    configureServer(vite) {
      vite.middlewares.use(async (req, res, next) => {
        if (req.url === "/api/plan_goal_stream") {
          res.setHeader("X-Pi-N-Instance", fixtureEpoch);
          let body = "";
          for await (const chunk of req) body += chunk;
          if (stream.onPlanStream) return stream.onPlanStream(JSON.parse(body), res);
          stream.onPlan(JSON.parse(body));
          stream.response = res;
          res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
          res.write(`event: run_started\ndata: ${JSON.stringify({ runId: "stop-run", planningId: "stop-turn" })}\n\n`);
          for (const event of [
            { type: "message_start", message: { role: "assistant", content: [] } },
            { type: "tool_execution_start", toolCallId: "live-stop-tool", toolName: "read", args: { path: "keep.txt" } },
            { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Agent is producing output" } },
          ]) res.write(`event: planner\ndata: ${JSON.stringify({ event })}\n\n`);
          return;
        }
        if (!req.url.startsWith("/__history") && !req.url.startsWith("/__workspace-footer")) return next();
        const fixture = req.url.startsWith("/__workspace-footer") ? "workspace-footer" : "frontend-audit";
        res.setHeader("Content-Type", "text/html");
        res.end(await vite.transformIndexHtml(req.url, `<html><body><div id="root" style="padding:32px"></div><script type="module" src="/scripts/fixtures/${fixture}.tsx"></script></body></html>`));
      });
    },
  }, { beforeClose: () => stream.response?.destroy() });

  async function newPage(handler, language = "en") {
    const context = await ui.browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US", reducedMotion: "reduce" });
    await context.addInitScript(value => localStorage.setItem("pi_n_language_v1", value), language);
    const errors = [];
    await routeFixtureApi(context, route => {
      if (new URL(route.request().url()).pathname === "/api/get_file_changes") {
        return route.fulfill({ json: { result: fixtureFileChanges(route.request().postDataJSON()) } });
      }
      return handler(route);
    });
    const page = await context.newPage(); page.setDefaultTimeout(12_000);
    page.on("pageerror", error => { errors.push(String(error)); console.error(error.stack); });
    return { context, page, errors };
  }
  return { ui, newPage, stream };
}
