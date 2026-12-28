import { usageProviders, type UsageProvider } from "../../engine/contracts/provider-usage";
import { t } from "../i18n";
import type { ThinkingLevel } from "../types";
import { resolveBackendBaseUrl } from "./apiBase";
import { jsonRequest, requestPolicy } from "./apiClient";
import type { ApiRequest } from "./apiTypes";
import { isTauriDesktop } from "./desktopPlatform";
import { withRequestTimeout } from "./requestTimeout";
import { UsageSession } from "./providerUsage";

/**
 * Provider credentials are sent verbatim in HTTP header values, so anything
 * outside printable ASCII (Chinese, full-width symbols, line breaks) can never
 * authenticate. Reject it at entry instead of failing later inside a model
 * request, after the credential has already been stored.
 */
export function hasUnsupportedCredentialCharacters(value: string): boolean {
  return /[^\x20-\x7E]/.test(value);
}

interface ProviderMethod { id: "api_key" | "oauth"; name: string }
export interface ProviderInfo {
  id: string;
  name: string;
  methods: ProviderMethod[];
  configured: boolean;
  authType: string | null;
  authSource?: "stored" | "env" | null;
  authEnvVar?: string | null;
}
interface ModelInfo {
  provider: string; id: string; name: string; api: string; contextWindow: number; available: boolean;
  hidden?: boolean;
  // Provider capabilities come from the pinned host, including an empty set
  // when the provider cannot report capabilities.
  thinkingLevels: ThinkingLevel[];
  thinkingLevelFallbacks: Partial<Record<ThinkingLevel, ThinkingLevel>>;
}
export interface CacheKeyChange { provider: string; id: string; mode: 'auto' | 'enabled' | 'disabled' }
export interface ProviderCatalog { providers: ProviderInfo[]; models: ModelInfo[]; warning: string | null; hiddenModels?: string[]; promptCacheKeys?: CacheKeyChange[] }
export interface ModelVisibility { hiddenModels: string[]; promptCacheKeys?: CacheKeyChange[] }
export interface ModelVisibilityChange { model: string; hidden: boolean }
interface AuthPrompt { id: string; type: "text" | "secret" | "select" | "manual_code"; message: string; placeholder?: string; options?: { id: string; label: string; description?: string }[] }
interface AuthEvent { type: string; message?: string; url?: string; instructions?: string; userCode?: string; verificationUri?: string; links?: { url: string; label?: string }[] }
export interface LoginState { id: string; provider: string; status: "pending" | "complete" | "cancelled" | "failed"; events: AuthEvent[]; prompt: AuthPrompt | null; error: string | null }

async function call<const B extends ApiRequest<"provider_auth">>(body: B, owner?: AbortSignal) {
  const timedRead = requestPolicy("provider_auth", body).identity === "read";
  // Let desktop reads wait for sidecar readiness before starting their HTTP
  // deadline, and give cold catalog reads room for the bridge's 40s deadline.
  // Do not give interactive OAuth or credential writes a metadata deadline.
  if (timedRead) {
    const desktop = isTauriDesktop();
    if (desktop) await resolveBackendBaseUrl({ signal: owner });
    return withRequestTimeout(signal => callBody(body, signal),
      desktop && body.operation === "catalog" ? 50_000 : 15_000, t("后端响应超时，请稍后重试。"), owner);
  }
  return callBody(body, owner);
}

function callBody<const B extends ApiRequest<"provider_auth">>(body: B, signal?: AbortSignal) {
  return jsonRequest("provider_auth", body, { signal, timeoutMs: null });
}
const CATALOG_STORAGE_KEY = "pi_n_composer_model_hint_v1";

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(item => typeof item === "string");

// This is only a disposable browser hint, not the Provider/Auth authority.
// Discard malformed caches as a whole rather than publishing partial choices
// or allowing a parsed object to crash a composer before any refresh can run.
function validCachedCatalog(value: unknown): value is ProviderCatalog {
  if (!record(value) || !Array.isArray(value.providers) || !Array.isArray(value.models) ||
      (value.warning != null && typeof value.warning !== "string") ||
      (value.hiddenModels !== undefined && !strings(value.hiddenModels))) return false;
  return value.providers.every(provider => record(provider) &&
    typeof provider.id === "string" && typeof provider.name === "string" && typeof provider.configured === "boolean" &&
    Array.isArray(provider.methods) && provider.methods.every(method => record(method) &&
      ["api_key", "oauth"].includes(method.id as string) && typeof method.name === "string") &&
    ["authType", "authSource", "authEnvVar"].every(key => provider[key] == null || typeof provider[key] === "string")) &&
    value.models.every(model => record(model) && ["provider", "id", "name"].every(key => typeof model[key] === "string") &&
      typeof model.available === "boolean" &&
      typeof model.api === "string" &&
      typeof model.contextWindow === "number" && Number.isFinite(model.contextWindow) &&
      (model.hidden === undefined || typeof model.hidden === "boolean") &&
      strings(model.thinkingLevels) &&
      record(model.thinkingLevelFallbacks) &&
        Object.values(model.thinkingLevelFallbacks).every(level => typeof level === "string"));
}

export function loadStorageCatalog(storage?: Pick<Storage, "getItem">): ProviderCatalog | null {
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
    if (store) {
      const saved = store.getItem(CATALOG_STORAGE_KEY);
      if (saved) {
        const value: unknown = JSON.parse(saved);
        return validCachedCatalog(value) ? value : null;
      }
    }
  } catch {}
  return null;
}

function saveComposerHint(catalog: ProviderCatalog | null) {
  // Persist only model picker metadata, not Provider/Auth status or warnings.
  const models = catalog?.models.filter(model => model.available).map(model => {
    const { provider, id, name, api, contextWindow, available, hidden, thinkingLevels, thinkingLevelFallbacks } = model;
    return { provider, id, name, api, contextWindow, available, hidden, thinkingLevels, thinkingLevelFallbacks };
  });
  composerHint = models?.length
    ? { providers: [], models, hiddenModels: catalog?.hiddenModels, warning: null }
    : null;
  try {
    if (composerHint) localStorage.setItem(CATALOG_STORAGE_KEY, JSON.stringify(composerHint));
    else localStorage.removeItem(CATALOG_STORAGE_KEY);
  } catch {}
}

let composerHint = loadStorageCatalog();
let cachedCatalog: ProviderCatalog | null = null;
let inFlightCatalog: Promise<ProviderCatalog> | null = null;
let catalogGeneration = 0;
const usageSessions = new Map<UsageProvider, UsageSession>();
let nextSessionId = 0;

const catalogListeners = new Set<() => void>();
let visibilityRevision = 0;
let knownHiddenModels: string[] | undefined;
let knownCacheKeys: CacheKeyChange[] | undefined;
let visibilityRead: Promise<ModelVisibility> | null = null;
const VISIBILITY_KEY = "pi_n_model_visibility_changed";
const USAGE_LOGIN_KEY = "pi_n_usage_login_changed";

function withVisibility(catalog: ProviderCatalog, hiddenModels: string[]): ProviderCatalog {
  const hidden = new Set(hiddenModels);
  return { ...catalog, hiddenModels, promptCacheKeys: knownCacheKeys, models: catalog.models.map(model => ({
    ...model, hidden: hidden.has(`${model.provider}/${model.id}`),
  })) };
}

function acceptVisibility(value: ModelVisibility) {
  if (!Array.isArray(value?.hiddenModels) || !value.hiddenModels.every(id => typeof id === "string")) throw new Error("Invalid model visibility response");
  if (value.promptCacheKeys !== undefined && (!Array.isArray(value.promptCacheKeys) || value.promptCacheKeys.some(row =>
    !row || typeof row.provider !== 'string' || typeof row.id !== 'string' || !['enabled', 'disabled'].includes(row.mode)))) {
    throw new Error('Invalid prompt cache preferences');
  }
  visibilityRevision++;
  knownCacheKeys = value.promptCacheKeys;
  knownHiddenModels = value.hiddenModels;
  if (cachedCatalog) publishCatalog(withVisibility(cachedCatalog, value.hiddenModels));
  else if (composerHint) {
    saveComposerHint(withVisibility(composerHint, value.hiddenModels));
    for (const listener of catalogListeners) listener();
  }
  return value;
}

async function refreshModelVisibility() {
  if (visibilityRead) return visibilityRead;
  const revision = visibilityRevision;
  const task = call({ version: 1, operation: "model_visibility" }).then(result => {
    if (revision === visibilityRevision) return acceptVisibility(result);
    return { hiddenModels: knownHiddenModels ?? [] };
  }).finally(() => { if (visibilityRead === task) visibilityRead = null; });
  visibilityRead = task;
  return task;
}

if (typeof window !== "undefined") window.addEventListener("storage", event => {
  if (event.key === USAGE_LOGIN_KEY && event.newValue) {
    // Other tabs must not keep showing the old account during a cooldown.
    setCachedCatalog(null);
    void providerAuth.catalog().catch(() => {});
    return;
  }
  if (event.key !== VISIBILITY_KEY || !event.newValue) return;
  try { acceptVisibility(JSON.parse(event.newValue)); } catch { /* Ignore unrelated/corrupt browser data. */ }
});

// Only the live catalog can grant a session. Browser hints and model
// visibility edits cannot establish or replace an authenticated account.
function syncUsageSessions(catalog: ProviderCatalog | null, newLogin: boolean) {
  for (const provider of usageProviders) {
    const signedIn = catalog?.providers.some(p => p.id === provider && p.configured && p.authType === "oauth");
    const current = usageSessions.get(provider);
    if (current && (newLogin || !signedIn)) {
      current.close();
      usageSessions.delete(provider);
    }
    if (signedIn && !usageSessions.has(provider)) {
      const operation = provider === "anthropic" ? "claude_usage" : "codex_usage";
      usageSessions.set(provider, new UsageSession(++nextSessionId, provider,
        (options, signal) => call({ version: 1, operation, ...options }, signal)));
    }
  }
}

function setCachedCatalog(catalog: ProviderCatalog | null) {
  // Authentication may change while the first catalog is still loading (and
  // the cache is already null). Fence that read even without a cache change.
  catalogGeneration++;
  inFlightCatalog = null;
  publishCatalog(catalog, true);
}

function credentialsChanged(provider: string) {
  setCachedCatalog(null);
  if (provider === "anthropic" || provider === "openai-codex") {
    try { localStorage.setItem(USAGE_LOGIN_KEY, String(Date.now())); } catch { /* Local invalidation still applies. */ }
  }
}

function publishCatalog(catalog: ProviderCatalog | null, newLogin = false) {
  if (catalog === cachedCatalog && (catalog || !composerHint)) return;
  cachedCatalog = catalog;
  syncUsageSessions(catalog, newLogin);
  saveComposerHint(catalog);
  for (const listener of catalogListeners) listener();
}

export const providerAuth = {
  getCachedCatalog: () => cachedCatalog,
  usageSession: (provider: UsageProvider) => usageSessions.get(provider) ?? null,
  getComposerCatalog: () => cachedCatalog ?? composerHint,
  subscribeCatalog: (listener: () => void) => {
    catalogListeners.add(listener);
    return () => { catalogListeners.delete(listener); };
  },
  setCachedCatalog,
  // Only an explicit desktop restart can replace the sidecar. A transient
  // SSE probe must not reset an account's quota session and Retry-After.
  resetForBackend() {
    visibilityRevision++;
    visibilityRead = null;
    knownHiddenModels = undefined;
    knownCacheKeys = undefined;
    setCachedCatalog(null);
  },
  catalog: async (refresh = false): Promise<ProviderCatalog> => {
    if (!refresh && cachedCatalog) {
      // Re-read the global visibility list rather than reloading provider/model
      // runtimes on every picker opening.
      if (cachedCatalog.hiddenModels !== undefined) await refreshModelVisibility();
      if (cachedCatalog) return cachedCatalog;
    }
    if (inFlightCatalog) {
      return inFlightCatalog;
    }
    const revision = visibilityRevision;
    const generation = catalogGeneration;
    const task: Promise<ProviderCatalog> = call({ version: 1, operation: "catalog", refresh })
      .then((result) => {
        if (!validCachedCatalog(result)) throw new Error("Unsupported Provider/Auth catalog format");
        // Old callers must receive the current catalog too; otherwise a
        // Settings load can re-publish stale availability after logout/login.
        if (generation !== catalogGeneration) return providerAuth.catalog();
        const current = revision !== visibilityRevision && knownHiddenModels
          ? withVisibility(result, knownHiddenModels) : result;
        knownCacheKeys = current.promptCacheKeys;
        knownHiddenModels = current.hiddenModels;
        publishCatalog(current);
        return current;
      }, error => {
        if (generation !== catalogGeneration) return providerAuth.catalog();
        throw error;
      })
      .finally(() => {
        if (inFlightCatalog === task) inFlightCatalog = null;
      });
    inFlightCatalog = task;
    return task;
  },
  setModelVisibility: async (changes: ModelVisibilityChange[], reset = false, cacheChanges: CacheKeyChange[] = []): Promise<ModelVisibility> => {
    const result = await withRequestTimeout(signal => callBody({ version: 1, operation: "set_model_visibility",
      changes, reset, ...(cacheChanges.length ? { cacheChanges } : {}),
    }, signal),
      15_000, t("保存模型可见性超时，请刷新确认后再重试。"));
    acceptVisibility(result);
    try { localStorage.setItem(VISIBILITY_KEY, JSON.stringify({ ...result, updatedAt: Date.now() })); } catch {}
    return result;
  },
  login: (provider: string, method: string) => call({ version: 1, operation: "login", provider, method }),
  poll: async (id: string) => {
    const res = await call({ version: 1, operation: "poll", id });
    if (res.status === "complete") credentialsChanged(res.provider);
    return res;
  },
  respond: async (id: string, promptId: string, value: string) => {
    const res = await call({ version: 1, operation: "respond", id, promptId, value });
    if (res.status === "complete") credentialsChanged(res.provider);
    return res;
  },
  cancel: (id: string) => call({ version: 1, operation: "cancel", id }),
  logout: async (provider: string) => {
    const res = await call({ version: 1, operation: "logout", provider });
    credentialsChanged(provider);
    return res;
  },
};
