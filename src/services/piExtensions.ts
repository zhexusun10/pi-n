import type { WebSearchSettings } from './webSearchSettings';
import { jsonRequest, type ApiRequestOptions } from './apiClient';
import { ApiRequestError } from './apiErrors';
import { createUuid } from '../lib/uuid';

export const MCP_AUTO_CODEMODE_ID = 'pi-n:mcp-auto-codemode';
export const OPENAI_CODEMODE_ONLY_ID = 'pi-n:openai-codemode-only';
export type CodeMode = 'off' | 'auto' | 'on' | 'only';

export const FAST_ID = 'pi-n:fast';
export type FastScope = 'session' | 'global';
export type FastMode = 'off' | 'fast' | 'ultra';

type McpScope = 'global' | 'dedicated' | 'project';
export interface ProjectMcpCatalog {
  servers: Array<{
    name: string;
    enabled: boolean;
    sources: McpScope[];
    exposure: 'codemode' | 'deferred' | 'direct' | 'hidden';
    hasToolOverrides: boolean;
  }>;
  errorCount: number;
  autoEnableCodemode: boolean;
  policySource?: McpScope;
  needsManualDiscovery: boolean;
}

export interface PiExtension {
  id: string;
  name: string;
  source: string;
  path: string;
  enabled: boolean;
  bundled: boolean;
  required: boolean;
  fastScope?: FastScope;
}
export interface WebSearchExtensionStatus {
  keenablePublic: boolean;
  hasDedicatedApi: boolean;
}
export interface ExtensionCatalog {
  globalDirectory: string;
  extensions: PiExtension[];
  codeMode?: CodeMode;
  mcpAutoCodemode?: boolean;
  openaiCodeModeOnly?: boolean;
  webSearch?: WebSearchExtensionStatus;
  searchSettings?: WebSearchSettings;
}
export function catalogCodeMode(catalog: ExtensionCatalog): CodeMode | undefined {
  if (catalog.codeMode !== undefined) return catalog.codeMode;
  if (catalog.mcpAutoCodemode !== undefined) return catalog.mcpAutoCodemode ? 'auto' : 'off';
}
function call(operation: string, fields: Record<string, unknown> = {}, options: ApiRequestOptions<ExtensionCatalog> = {}) {
  return jsonRequest<ExtensionCatalog>('pi_extensions', { version: 1, operation, ...fields }, { timeoutMs: 15_000, ...options });
}
// Settings unmounts while it is closed, so every reopen started from a one-line
// "reading extensions" placeholder and only then built the real rows. That late
// height change moved the Settings pane under a reader who had already scrolled
// to the bottom: the pane stopped at the shorter content edge and was corrected
// once the rows landed. Remember the page-session catalog instead (the way the
// provider card already does) so a reopen paints the final rows immediately and
// refreshes behind them without changing the pane's height.
let cachedCatalog: ExtensionCatalog | null = null;
let inFlightCatalog: Promise<ExtensionCatalog> | null = null;
let catalogGeneration = 0;
let selectionRevision = 0;
let selectionFingerprint = '';
const selectionListeners = new Set<() => void>();

export type ExtensionOptions = {
  keenablePublic?: boolean;
  fastScope?: FastScope;
  codeMode?: CodeMode;
};
type SelectionChange = ExtensionOptions & {
  enabled: boolean;
  operationKey: string;
  error?: string;
  retryable?: boolean;
  operationId?: string;
};
// Settings can close mid-write. Keep its pending rows separate from the durable
// catalog consumed by the command palette, and publish both across remounts.
const settingsListeners = new Set<() => void>();
let settings: { catalog: ExtensionCatalog | null; changes: ReadonlyMap<string, SelectionChange> } = {
  catalog: null, changes: new Map(),
};
let writeQueue = Promise.resolve();
function publish(changes: ReadonlyMap<string, SelectionChange>) {
  settings = { catalog: cachedCatalog, changes };
  settingsListeners.forEach(listener => listener());
}
function changeRow(id: string, change: SelectionChange) {
  publish(new Map(settings.changes).set(id, change));
}

const remember = (catalog: ExtensionCatalog, settled?: SelectionChange) => {
  cachedCatalog = catalog;
  const codeMode = catalogCodeMode(catalog);
  const openaiCodeModeOnly = catalog.openaiCodeModeOnly ?? true;
  const changes = new Map(settings.changes);
  for (const [id, change] of changes) {
    const row = catalog.extensions.find(item => item.id === id);
    const resolved = id === MCP_AUTO_CODEMODE_ID
      ? codeMode === undefined || codeMode === change.codeMode
      : id === OPENAI_CODEMODE_ONLY_ID
        ? openaiCodeModeOnly === change.enabled
        : !row || (row.enabled === change.enabled && (change.fastScope === undefined || row.fastScope === change.fastScope));
    if (change === settled || (change.error && resolved)) changes.delete(id);
  }
  publish(changes);
  const fingerprint = JSON.stringify([codeMode, openaiCodeModeOnly, catalog.extensions.map(({ id, path, enabled, fastScope }) => [id, path, enabled, fastScope])]);
  if (fingerprint !== selectionFingerprint) {
    selectionFingerprint = fingerprint;
    selectionRevision++;
    for (const listener of selectionListeners) listener();
  }
  return catalog;
};

export const piExtensions = {
  fastStatus: (runId: string | undefined, sessionId: string | undefined, draftId: string | undefined, signal: AbortSignal) =>
    jsonRequest<{ mode: FastMode | null }>('pi_extensions', {
      version: 1, operation: 'fast_status', runId, sessionId, draftId,
    }, { signal, timeoutMs: 5_000 }),
  projectMcpCatalog: (repository: string, signal: AbortSignal) => jsonRequest<ProjectMcpCatalog>('pi_extensions', {
    version: 1, operation: 'mcp_catalog', repository,
  }, { signal, timeoutMs: 15_000 }),
  rememberSearchSettings: (searchSettings: WebSearchSettings) => {
    if (cachedCatalog) {
      catalogGeneration++;
      inFlightCatalog = null;
      remember({ ...cachedCatalog, searchSettings });
    }
  },
  getCachedCatalog: () => cachedCatalog,
  getSettingsSnapshot: () => settings,
  subscribeSettings: (listener: () => void) => {
    settingsListeners.add(listener);
    return () => { settingsListeners.delete(listener); };
  },
  getSelectionRevision: () => selectionRevision,
  subscribeSelection: (listener: () => void) => {
    selectionListeners.add(listener);
    return () => { selectionListeners.delete(listener); };
  },
  // `refresh` bypasses the page-session catalog; the refresh control and a mount
  // that already had cached rows use it to pick up edits made outside Pi^n.
  catalog: (refresh = false): Promise<ExtensionCatalog> => {
    if (!refresh && cachedCatalog) return Promise.resolve(cachedCatalog);
    if (inFlightCatalog) return inFlightCatalog;
    const generation = catalogGeneration;
    const task: Promise<ExtensionCatalog> = call('catalog').then(
      value => generation === catalogGeneration ? remember(value) : piExtensions.catalog(),
      error => {
        if (generation !== catalogGeneration) return piExtensions.catalog();
        throw error;
      },
    ).finally(() => { if (inFlightCatalog === task) inFlightCatalog = null; });
    inFlightCatalog = task;
    return task;
  },
  setEnabled: (id: string, enabled: boolean, options?: ExtensionOptions) => {
    const previous = settings.changes.get(id);
    const retry = previous?.retryable && previous.enabled === enabled && previous.keenablePublic === options?.keenablePublic
      && previous.fastScope === options?.fastScope && previous.codeMode === options?.codeMode ? previous : undefined;
    const operationKey = retry?.operationKey ?? `extension:${createUuid()}`;
    const change = { enabled, keenablePublic: options?.keenablePublic, fastScope: options?.fastScope, codeMode: options?.codeMode, operationKey };
    changeRow(id, change);
    // The backend serializes edits to one settings file and returns the *whole*
    // catalog. Queue only the writes, not the user's clicks or their previews.
    const task = writeQueue.then(async () => {
      const value = await call('set_enabled', {
        id, enabled, keenablePublic: change.keenablePublic, fastScope: change.fastScope, codeMode: change.codeMode,
      }, { operationKey, operationId: retry?.operationId, revalidateReplay: (_, signal) => call('catalog', {}, { signal }) });
      catalogGeneration++;
      inFlightCatalog = null;
      return remember(value, change);
    });
    writeQueue = task.then(() => {}, error => {
      if (settings.changes.get(id) === change) changeRow(id, {
        ...change, error: String(error), retryable: error instanceof ApiRequestError && error.retryable,
        operationId: error instanceof ApiRequestError ? error.operationId : undefined,
      });
    });
    return task;
  },
};
