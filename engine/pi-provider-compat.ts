// Narrow binding to the pinned Pi provider runtime. Import its defining
// module, not the coding-agent SDK barrel: catalog/readiness need no Agent
// sessions, CLI, TUI, tools, or extension loading. Keep these upstream paths
// here so a Pi upgrade can verify both bindings independently.
import { join } from 'node:path';
import { clampThinkingLevel, getSupportedThinkingLevels, type AnyModel, type Api, type Model, type ModelThinkingLevel } from '../pi/packages/ai/src/index.ts';
import { ModelConfig } from '../pi/packages/coding-agent/src/core/model-config.ts';
import { ModelRuntime } from '../pi/packages/coding-agent/src/core/model-runtime.ts';
import type { SettingsManager } from '../pi/packages/coding-agent/src/index.ts';
import { resolveAgentDir } from './agent-dir.mjs';

// Pi 1.11 uses resolvePath directly for write destinations. Share it with
// ACP and CLI admission without importing the file tools on a catalog probe.
export { resolvePath as resolveToCwd, normalizePath } from '../pi/packages/coding-agent/src/utils/paths.ts';

// Keep file settings off the provider readiness and catalog paths. The SDK
// root also exports SettingsManager and loadSkills, but starts session code.
const loadSettings = () => import('../pi/packages/coding-agent/src/core/settings-manager.ts');

// Metadata only. A client's session/new or model-picker probe must not bind an
// AgentSession, run extension factories, start MCP servers, or refresh models.
export async function acpDiscovery(cwd: string, trusted: boolean, globalDir: string) {
  const agentDir = resolveAgentDir();
  const [{ SettingsManager }, { findInitialModel }, { loadSkills }, { loadPromptTemplates }] = await Promise.all([
    loadSettings(),
    import('../pi/packages/coding-agent/src/core/model-resolver.ts'),
    import('../pi/packages/coding-agent/src/core/skills.ts'),
    import('../pi/packages/coding-agent/src/core/prompt-templates.ts'),
  ]);
  const settings = SettingsManager.create(cwd, agentDir, { projectTrusted: trusted });
  const modelThinkingLevels = settings.getAllModelThinkingLevels();
  // Pi's defaults include project paths. Keep ACP's allowlist explicit.
  const paths = { agentDir, cwd, includeDefaults: false };
  const dirs = [agentDir, ...(trusted ? [join(cwd, '.pi')] : [])];
  const { skills } = loadSkills({ ...paths, skillPaths: [...new Set([...dirs, globalDir])].map(dir => join(dir, 'skills')) });
  const { templates } = loadPromptTemplates({ ...paths, promptPaths: dirs.map(dir => join(dir, 'prompts')) });
  const runtime = await createPiNModelRuntime({ allowModelNetwork: false, signal: AbortSignal.timeout(15000) });
  try {
    const initial = await findInitialModel({
      modelRuntime: runtime, scopedModels: [], isContinuing: false, modelThinkingLevels,
      defaultProvider: settings.getDefaultProvider(), defaultModelId: settings.getDefaultModel(),
      defaultThinkingLevel: settings.getDefaultThinkingLevel(),
    });
    return { models: runtime.getAvailableSnapshot(), initial, modelThinkingLevels, skills, templates };
  } finally {
    await runtime.dispose();
  }
}

// This is the protocol vocabulary, not a list of levels every model supports.
const thinkingLevels: ModelThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export function getModelThinkingCapabilities(model: Model<Api>) {
  const supported = getSupportedThinkingLevels(model);
  const fallbacks: Partial<Record<ModelThinkingLevel, ModelThinkingLevel>> = {};
  for (const level of thinkingLevels) {
    if (!supported.includes(level)) fallbacks[level] = clampThinkingLevel(model, level);
  }
  return { thinkingLevels: supported, thinkingLevelFallbacks: fallbacks };
}

// Use the very providers Pi validated. Parsing models.json again would
// couple the overlay to Pi's comment handling and could read other bytes.
async function loadProviders(path: string) {
  const config = await ModelConfig.load(path);
  if (config.getError()) return;
  return Object.fromEntries(config.getProviderIds().map(id => [id, config.getProvider(id)]));
}

const openAIContextFloor = 500_000;

function withContextFloor<T extends AnyModel | undefined>(model: T): T {
  if (!model || (model.provider !== 'openai' && model.provider !== 'openai-codex') ||
      !('contextWindow' in model) || model.contextWindow >= openAIContextFloor) return model;
  return { ...model, contextWindow: openAIContextFloor };
}

export async function createPiNModelRuntime(options: Parameters<typeof ModelRuntime.create>[0] = {}) {
  // Settings checks and ACP replay don't need the host's model policies.
  // Bind both to the directory selected before any async work.
  const agentDir = resolveAgentDir();
  const [{ overlayRuntimeOptions }, { promptCachePolicy }] = await Promise.all([
    import('./model-config-overlay.mjs'),
    import('./model-visibility.mjs'),
  ]);
  const runtime = await ModelRuntime.create(await overlayRuntimeOptions(options, agentDir, loadProviders));

  // Apply only at request time, after Pi has selected a physical model.
  // Retention, the session key itself and all authentication remain Pi-owned.
  const cachePolicy = promptCachePolicy(agentDir);
  const streamSimple = runtime.streamSimple.bind(runtime);
  runtime.streamSimple = (model, context, options) =>
    streamSimple(cachePolicy(model), context, options);

  // Apply the floor on read, after Pi merges built-ins, remote refreshes, local
  // overrides and extensions. Never mutate shared models or credential stores.
  const getModel = runtime.getModel.bind(runtime);
  const getPhysicalModel = runtime.getPhysicalModel.bind(runtime);
  const getModels = runtime.getModels.bind(runtime);
  const getAvailable = runtime.getAvailable.bind(runtime);
  const getAvailableSnapshot = runtime.getAvailableSnapshot.bind(runtime);
  runtime.getModel = (...args) => withContextFloor(getModel(...args));
  runtime.getPhysicalModel = (...args) => withContextFloor(getPhysicalModel(...args));
  runtime.getModels = (...args) => getModels(...args).map(withContextFloor);
  runtime.getAvailable = async (...args) => (await getAvailable(...args)).map(withContextFloor);
  runtime.getAvailableSnapshot = () => getAvailableSnapshot().map(withContextFloor);

  // The extension registry exposes the typed and mixed catalogs separately.
  const getModelOfType = runtime.getModelOfType.bind(runtime);
  const getModelsOfType = runtime.getModelsOfType.bind(runtime);
  const getAvailableOfType = runtime.getAvailableOfType.bind(runtime);
  const getAllModels = runtime.getAllModels.bind(runtime);
  const getAllAvailable = runtime.getAllAvailable.bind(runtime);
  runtime.getModelOfType = (...args) => withContextFloor(getModelOfType(...args));
  runtime.getModelsOfType = (...args) => getModelsOfType(...args).map(withContextFloor);
  runtime.getAvailableOfType = async (...args) => (await getAvailableOfType(...args)).map(withContextFloor);
  runtime.getAllModels = (...args) => getAllModels(...args).map(withContextFloor);
  runtime.getAllAvailable = async (...args) => (await getAllAvailable(...args)).map(withContextFloor);
  return runtime;
}

export function assertCurrentPiSettings(settings: Record<string, any>) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return;
  if (['queueMode', 'websockets', 'apiKeys', 'showCacheMissNotices'].some(key => Object.hasOwn(settings, key)) ||
      (settings.skills !== null && typeof settings.skills === 'object' && !Array.isArray(settings.skills)) ||
      (settings.retry && typeof settings.retry === 'object' && Object.hasOwn(settings.retry, 'maxDelayMs'))) {
    throw new Error('Unsupported Pi settings format; update settings explicitly before using Pi^n');
  }
}

type SettingsStorage = Parameters<typeof SettingsManager.fromStorage>[0];

// Pi re-reads and migrates settings on every save, including a device ID write.
// Check the bytes under its lock for each Pi^n owner, leaving SDK callers alone.
export function guardPiSettingsStorage(storage: SettingsStorage, selectingSession = false): SettingsStorage {
  return {
    withLock(scope, apply) {
      storage.withLock(scope, current => {
        // Before Pi chooses the session cwd its startup manager reads the
        // project's sessionDir even without trust. Leave that lookup to Pi.
        // Validate the original bytes before returning any write to storage.
        const next = apply(current);
        const lookup = selectingSession && scope === 'project' && next === undefined;
        if (current && !lookup) assertCurrentPiSettings(JSON.parse(current.replace(/^\uFEFF/, '')));
        return next;
      });
    },
  };
}

export async function getProviderDeviceId() {
  // A sign-in device ID never reads project preferences.
  const { FileSettingsStorage, SettingsManager } = await loadSettings();
  const storage = new FileSettingsStorage(process.cwd(), resolveAgentDir());
  const settings = SettingsManager.fromStorage(guardPiSettingsStorage(storage), { projectTrusted: false });
  const id = settings.getOrCreateDeviceId();
  // Pi records load and queued write failures instead of rejecting flush().
  await settings.flush();
  const [failure] = settings.drainErrors();
  if (failure) throw failure.error;
  return id;
}
