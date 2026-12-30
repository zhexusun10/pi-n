import { defineConfig, normalizePath, type Plugin } from "vite";
import MagicString from "magic-string";
import ts from "typescript";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath, URL } from "node:url";
import { BROWSER_API_MEDIA_TYPE } from "./src/services/apiContract.generated";

const isDesktopDev = Boolean(
  process.env.TAURI_ENV_PLATFORM || process.env.PI_N_DESKTOP_DEV === "1",
);

// WebKit added .at, Object.hasOwn and :focus-visible in Safari 15.4.
// esbuild's syntax target can't supply these. Adapt calls in the browser
// module graph (including shared wire validators and Markdown dependencies)
// without mutating globals or touching Node's copies of the same modules.
function montereyWebKit(): Plugin {
  return {
    name: "pi-n-monterey-webkit",
    transform(code, id) {
      // Vite serves prebundled dependencies from deps/ in development.
      if (!/\.[cm]?[jt]sx?(?:\?|$)/.test(id) ||
          !/Object\.hasOwn\(|\.at\(-[123]\)|:focus-visible/.test(code)) return;
      if (!/\/(?:src|engine\/contracts)\//.test(id) &&
          !/\/node_modules\/(?:marked|dom-serializer|domhandler|domutils|htmlparser2|@xyflow\/react)\//.test(id) &&
          !/\/deps\/(?:marked|sanitize-html|@xyflow_react)\./.test(id)) return;
      const source = ts.createSourceFile(id, code, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
      const output = new MagicString(code);
      function visit(node: ts.Node) {
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
          const member = node.expression;
          const arg = node.arguments[0];
          if (member.getText(source) === "Object.hasOwn") {
            output.overwrite(member.getStart(source), member.end, "Object.prototype.hasOwnProperty.call");
          } else if (member.name.text === "at" && node.arguments.length === 1 && /^-[123]$/.test(arg.getText(source))) {
            // Evaluate the receiver once. Only supply missing Array.at; keep
            // custom methods and don't silently accept array-like wire objects.
            const n = arg.getText(source).slice(1);
            const receiver = ts.isOptionalChain(member) ? "a?." : "a.";
            output.appendLeft(node.getStart(source),
              `(a => Array.isArray(a) && a.at === undefined ? (a.length >= ${n} ? a[a.length - ${n}] : undefined) : ${receiver}at(-${n}))(`);
            output.overwrite(member.expression.end, node.end, ")");
          } else if ((member.name.text === "matches" || member.name.text === "querySelector") &&
              arg && ts.isStringLiteral(arg) && arg.text.includes(":focus-visible")) {
            // Unknown pseudo-classes throw in DOM queries (including React Flow's onFocus).
            const fallback = arg.text.replaceAll(":focus-visible", ":focus");
            output.overwrite(arg.getStart(source), arg.end,
              `CSS.supports("selector(:focus-visible)") ? ${arg.getText(source)} : ${JSON.stringify(fallback)}`);
          }
        }
        ts.forEachChild(node, visit);
      }
      visit(source);
      if (output.hasChanged()) return { code: output.toString(), map: output.generateMap({ hires: true }).toString() };
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), montereyWebKit(), {
    name: "pi-n-api-contract",
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "api-media-type.txt", source: BROWSER_API_MEDIA_TYPE });
    },
  }],
  envPrefix: ["VITE_", "TAURI_ENV_"],
  // Keep dev/fixture dependency discovery inside the app entry instead of
  // crawling unrelated HTML in the Pi checkout and Cargo target trees.
  // The terminal opens its Channel lazily. Discover core up front so the
  // first PTY cannot trigger a dev-server dependency reload mid-session.
  optimizeDeps: { entries: ["index.html"], include: ["@tauri-apps/api/core"] },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  build: {
    modulePreload: {
      // Vite normally omits a dependency-free chunk's preload. Provide its
      // fingerprinted URL to retryableImport on first use, never at startup.
      resolveDependencies(file, deps, { hostType }) {
        return hostType === "js" && !deps.length && /\/(?:katex|xterm)-[\w-]+\.js$/.test(file) ? [file] : deps;
      },
    },
    rollupOptions: {
      output: {
        manualChunks(id) {
          const path = id.replace(/\\/g, "/");
          // Styles remain in the initial cascade; assigning them to a vendor
          // chunk can also make that chunk's JS eager despite a lazy importer.
          if (/\.css(?:\?|$)/.test(path)) return;
          // Only English sessions load this dictionary.
          if (path.endsWith("/src/i18n/en.ts")) return "i18n-en";
          if (/\/node_modules\/(?:react|react-dom|scheduler)\//.test(path)) return "react";
          // The shell and lazy views share one transport and ordered Run store.
          // Keep the wire contract and its connection-scoped Home leases
          // in that same static chunk.
          if (/\/src\/services\/(?:apiBase|apiClient|apiContract\.generated|runtimeEvents|snapshotDelta|runSnapshotStore|workbenchPage|backend\/(?:connection|metadata|request|privateStream))\.ts$/.test(path) ||
              /\/src\/services\/(?:desktopTerminal|webTerminal|terminalSession)\.ts$/.test(path)) {
            return "run-client";
          }
          // Settings, the shell and the transcript share these UI primitives
          // and the eager updater service. Keep them in the existing startup
          // chunk so dialogs can retry independently and the production entry
          // stays under Vite's chunk warning limit without a new request.
          if (/\/src\/components\/ui\/(?:ComposerNotice|CopyButton|ExtensionCommandUI|prompt-input\/PromptSuggestions)\.tsx$/.test(path) ||
              path.endsWith("/src/hooks/useDialogFocus.ts") ||
              path.endsWith("/src/components/modals/ConfirmSurface.tsx") ||
              path.endsWith("/src/components/layout/SidebarFrame.tsx") ||
              path.endsWith("/src/components/CollapsibleCardBody.tsx") ||
              path.endsWith("/src/components/ui/GlslShaderCanvas.tsx") ||
              path.endsWith("/src/services/customBackground.ts") ||
              path.endsWith("/src/services/updater.ts") ||
              path.endsWith("/src/services/displayPreferences.ts")) return "ui-vendor";
          if (/\/node_modules\/(?:tailwind-merge|clsx|lucide-react)\//.test(path)) return "ui-vendor";
          // Keep React Flow and the standalone xterm renderer lazy.
          // A failed static dependency would stay rejected on a component retry.
          if (/\/node_modules\/(?:motion|motion-dom|motion-utils|framer-motion)\//.test(path)) return "motion";
          if (/\/node_modules\/marked\//.test(path)) return "marked";
          if (/\/node_modules\/(?:sanitize-html|htmlparser2|entities|postcss|domhandler|domutils|domelementtype|launder|parse-srcset|is-plain-object|escape-string-regexp|nanoid|source-map-js|picocolors)\//.test(path)) return "markdown-sanitize";
          if (/\/node_modules\/katex\//.test(path)) return "katex";
        },
      },
    },
  },
  server: {
    // Transform the lazy conversation tree on the dev server, not on the
    // first reply's critical path. No browser import or production preload.
    warmup: { clientFiles: ["./src/components/views/AppGraphWorkbench.tsx"] },
    host: process.env.TAURI_DEV_HOST || "127.0.0.1",
    port: 1420,
    open: !isDesktopDev,
    strictPort: true,
    watch: {
      // Editors may truncate before rewriting. Do not cache that temporary
      // empty module or publish an HMR update until the save has settled.
      awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 20 },
      ignored: [
        // Ignore the Rust crate, not the frontend adapters in src/services/backend.
        normalizePath(fileURLToPath(new URL("./backend", import.meta.url))) + "/**",
        "**/src-tauri/**",
        "**/target/**",
        "**/.pi-n/**",
        "**/.pi/**",
        "**/engine/**",
        "**/pi/**",
        "**/.agents/**",
        // Keep dev and test servers from crawling dependency and scratch trees.
        "**/node_modules/**",
        "**/.git/**",
        "**/.tmp/**",
        "**/dist/**",
      ],
    },
    proxy: {
      "/api": {
        target: `http://127.0.0.1:${process.env.PI_N_PORT || "1421"}`,
        changeOrigin: true,
        configure(proxy) {
          const mediaType = process.env.PI_N_WEB_DEV_MEDIA_TYPE;
          if (isDesktopDev || !mediaType) return;
          // Only npm run dev pins Piⁿ JSON POSTs. Never promote plain browser
          // form submissions or generic JSON to API requests.
          proxy.on("proxyReq", (outgoing, request) => {
            if (request.method !== "POST" || !request.url?.startsWith("/api/")) return;
            const type = request.headers["content-type"] ?? "";
            if (/^application\/vnd\.pi-n\.v[1-9]\d*\.[a-f0-9]{64}\+json$/i.test(type)) {
              outgoing.setHeader("Content-Type", mediaType);
            }
          });
        },
      },
    },
  },
  clearScreen: false,
});
