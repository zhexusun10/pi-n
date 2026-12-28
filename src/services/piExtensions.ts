import manifest from '../../engine/contracts/bundled-extensions.json' with { type: 'json' };
import type { WebSearchSettings } from './webSearchSettings';
import { jsonRequest, type ApiRequestOptions } from './apiClient';
import type { ApiRequest } from './apiTypes';
import type { WorkbenchSessionRef } from './apiContract.generated';
import { ApiRequestError } from './apiErrors';
import { createUuid } from '../lib/uuid';

export const MCP_AUTO_CODEMODE_ID = 'pi-n:mcp-auto-codemode';
export const OPENAI_CODEMODE_ONLY_ID = 'pi-n:openai-codemode-only';
export type CodeMode = 'off' | 'auto' | 'on' | 'only';

export const FAST_ID = manifest.extensions.fast.id;
export const WEB_SEARCH_ID = manifest.extensions.search.id;
export const bundledDescriptions = new Map(Object.values(manifest.extensions).map(item => [item.id, item.description]));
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
  extensionRevision?: string;
  globalDirectory: string;
  extensions: PiExtension[];
  codeMode?: CodeMode;
  openaiCodeModeOnly?: boolean;
  webSearch?: WebSearchExtensionStatus;
  searchSettings?: WebSearchSettings;
}
export function catalogCodeMode(catalog: ExtensionCatalog): CodeMode {
  const mode = catalog.codeMode;
  return mode === 'on' || mode === 'off' || mode === 'only' ? mode : 'auto';
}
// The same endpoint serves unrelated catalogs. Reject a mismatched result
// before it can poison the page-session cache or take down the entire dialog.
function extensionCatalog(value: unknown): ExtensionCatalog {
  const catalog = value as ExtensionCatalog;
  if (typeof catalog?.globalDirectory !== 'string' || !Array.isArray(catalog.extensions) ||
      !catalog.extensions.every(row => typeof row?.id === 'string' && !!row.id && typeof row.name === 'string' &&
        typeof row.source === 'string' && typeof row.path === 'string' && typeof row.enabled === 'boolean' &&
        typeof row.bundled === 'boolean' && typeof row.required === 'boolean')) {
    throw new Error('Invalid extension catalog');
  }
  return catalog;
}

function projectCatalog(value: unknown): ProjectMcpCatalog {
  const catalog = value as ProjectMcpCatalog;
  const scope = (key: unknown) => key === 'global' || key === 'dedicated' || key === 'project';
  if (!Array.isArray(catalog?.servers) || !Number.isSafeInteger(catalog.errorCount) || catalog.errorCount < 0 ||
      typeof catalog.autoEnableCodemode !== 'boolean' || typeof catalog.needsManualDiscovery !== 'boolean' ||
      (catalog.policySource !== undefined && !scope(catalog.policySource)) ||
      !catalog.servers.every(row => typeof row?.name === 'string' && typeof row.enabled === 'boolean' &&
        Array.isArray(row.sources) && row.sources.every(scope) && typeof row.hasToolOverrides === 'boolean' &&
        ['codemode', 'deferred', 'direct', 'hidden'].includes(row.exposure))) {
    throw new Error('Invalid project MCP catalog');
  }
  return catalog;
}

function call(body: ApiRequest<'pi_extensions', { result: 'ExtensionCatalog' }>, options: ApiRequestOptions<ExtensionCatalog> = {}) {
  return jsonRequest('pi_extensions', body, { timeoutMs: 15_000, ...options, validate: extensionCatalog });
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
      ? codeMode === change.codeMode
      : id === OPENAI_CODEMODE_ONLY_ID
        ? openaiCodeModeOnly === change.enabled
        : !row || (row.enabled === change.enabled && (change.fastScope === undefined || row.fastScope === change.fastScope));
    if (change === settled || (change.error && resolved)) changes.delete(id);
  }
  publish(changes);
  const fingerprint = JSON.stringify([catalog.extensionRevision, codeMode, openaiCodeModeOnly, catalog.extensions.map(({ id, path, enabled, fastScope }) => [id, path, enabled, fastScope])]);
  if (fingerprint !== selectionFingerprint) {
    selectionFingerprint = fingerprint;
    selectionRevision++;
    for (const listener of selectionListeners) listener();
  }
  return catalog;
};

export const piExtensions = {
  fastStatus: (runId: string | undefined, sessionId: string | undefined, workbench: WorkbenchSessionRef | undefined, signal: AbortSignal) =>
    jsonRequest('pi_extensions', {
      version: 1, operation: 'fast_status', ...(workbench ?? { runId, sessionId }),
    }, { signal, timeoutMs: 5_000 }),
  projectMcpCatalog: (repository: string, signal: AbortSignal) => jsonRequest('pi_extensions', {
    version: 1, operation: 'mcp_catalog', repository,
  }, { signal, timeoutMs: 15_000, validate: projectCatalog }),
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
    const task: Promise<ExtensionCatalog> = call({ version: 1, operation: 'catalog' }).then(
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
      const value = await call({ version: 1, operation: 'set_enabled',
        id, enabled, keenablePublic: change.keenablePublic, fastScope: change.fastScope, codeMode: change.codeMode,
      }, { operationKey, operationId: retry?.operationId, revalidateReplay: (_, signal) => call({ version: 1, operation: 'catalog' }, { signal }) });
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
