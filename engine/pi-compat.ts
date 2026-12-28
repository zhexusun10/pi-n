// SDK surface shared by extension adapters. No host-only constructors,
// session patches, CLI linking or provider policy are installed here.
import type { BeforeAgentStartEvent, ExtensionFactory } from '../pi/packages/coding-agent/src/index.ts';
export {
  CONFIG_DIR_NAME, getAgentDir, SettingsManager,
  parseArgs as parsePiArgs,
  createAgentSessionFromServices,
  createMcpExtension,
  createCodemodeExtension,
  createBashToolDefinition,
  createLocalBashOperations,
  DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateTail,
  createReadToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createWriteToolDefinition,
  createEditToolDefinition,
} from '../pi/packages/coding-agent/src/index.ts';
export type {
  AgentSession, ExtensionFactory, SessionManager,
  AgentSessionEvent, AgentSessionServices, AgentToolResult, BashToolDetails, BashToolInput, BashToolOptions, CodemodeToolDetails,
  CreateAgentSessionFromServicesOptions, CreateAgentSessionServicesOptions, ExtensionAPI, ExtensionContext, ExtensionUIContext,
  ExtensionToolContext, InlineExtension, LoadedMcpConfig, LoadExtensionsResult, MainOptions, McpServerEntry, ToolDefinition,
} from '../pi/packages/coding-agent/src/index.ts';

export { obj } from '../pi/packages/schema/src/index.ts';
export {
  type AssistantMessage, type NestedToolCalls, type Tool, contentText, getPromptCacheTtlMs,
  getCurrentTools, normalizeContext, lazyStream,
} from '../pi/packages/ai/src/index.ts';
export type { AgentToolCall, AgentToolCallOutcome } from '../pi/packages/agent/src/index.ts';
export { isMcpServerOverride, mcpNamespace } from '../pi/packages/mcp/src/index.ts';
export { writeRawStdout } from '../pi/packages/coding-agent/src/core/output-guard.ts';
export { KeybindingsManager as PiKeybindings } from '../pi/packages/coding-agent/src/core/keybindings.ts';
export { FooterDataProvider } from '../pi/packages/coding-agent/src/core/footer-data-provider.ts';
export { CombinedAutocompleteProvider, matchesKey, setKeybindings, TuiMainScreen, Container,
  type Terminal, type Component, type OverlayHandle,
  type AutocompleteItem, type AutocompleteProvider, type AutocompleteSuggestions } from '@earendil-works/pi-tui';

// Use Pi's public codemode/source entry, not the root that also loads the sandbox.
export { CODEMODE_OPTIONS_PREFIX } from '../pi/packages/codemode/src/source.ts';
export { loadMcpConfig, OVERRIDE_KEYS as MCP_OVERRIDE_KEYS } from '../pi/packages/coding-agent/src/extensions/mcp/config.ts';
export { MCP_SERVERS_SECTION, renderServersSection } from '../pi/packages/coding-agent/src/extensions/mcp/index.ts';
// pi-mcp's similarly named validator omits Pi's exposure, callback and auth checks.
export { validateMcpServerConfig } from '../pi/packages/coding-agent/src/core/mcp-servers.ts';
export { NestedCallRecorder } from '../pi/packages/coding-agent/src/core/nested-tool-calls.ts';
export type LoadoutOptions = BeforeAgentStartEvent['systemPromptOptions'];

// Pi's public discovery API runs factories. Bundled adapters need the source
// loader and its exact virtual modules first, without executing any extension.
async function importExtensionLoader() {
  return Object.freeze(await Promise.all([
    import('../pi/packages/coding-agent/src/core/extensions/jiti-loader.ts'),
    import('../pi/packages/coding-agent/src/core/extensions/virtual-modules.ts'),
  ]));
}

// Prewarm, search and timeout can request these concurrently. Share only
// the imports, never a Jiti instance, module overrides or extension state.
let extensionLoader: ReturnType<typeof importExtensionLoader> | undefined;
export function extensionLoaderModules() {
  return extensionLoader ??= importExtensionLoader().catch(error => {
    extensionLoader = undefined;
    throw error;
  });
}

// Source spares and the read-only Graph cache can pay the SDK import cost early.
// Only import code: no client, model selection, credentials or extension factories.
// A broken optional transport must not prevent a different provider from binding.
export async function prepareHostImports() {
  await Promise.allSettled([
    extensionLoaderModules(),
    import('../pi/packages/ai/src/api/openai-completions.ts'),
    import('../pi/packages/ai/src/api/openai-responses.ts'),
    import('../pi/packages/ai/src/api/openai-codex-responses.ts'),
  ]);
}

export async function loadPlannerFactory(path: string) {
  // Use the same Pi virtual modules even when the embedded Planner is
  // materialized in the Run directory outside the installation tree.
  const [{ createJiti }, { VIRTUAL_MODULES }] = await extensionLoaderModules();
  return createJiti(import.meta.url, { moduleCache: false, virtualModules: VIRTUAL_MODULES, tsconfigPaths: true })
    .import<ExtensionFactory>(path, { default: true });
}
