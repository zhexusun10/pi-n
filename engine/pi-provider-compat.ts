// Narrow binding to the pinned Pi provider runtime. Import its defining
// module, not the coding-agent SDK barrel: catalog/readiness need no Agent
// sessions, CLI, TUI, tools, or extension loading. Keep these upstream paths
// here so a Pi upgrade can verify this binding independently.
import { join } from 'node:path';
import {
  clampThinkingLevel, getSupportedThinkingLevels, isModelType,
  type AnyModel, type Api, type Model, type ModelThinkingLevel,
} from '../pi/packages/ai/src/index.ts';
import { ModelConfig } from '../pi/packages/coding-agent/src/core/model-config.ts';
import { ModelRuntime } from '../pi/packages/coding-agent/src/core/model-runtime.ts';
import { guardPiSettingsStorage } from './pi-storage-compat.ts';
import { resolveAgentDir } from './agent-dir.mjs';
import { modelContextWindow } from './model-context.mjs';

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
  const runtime = await createProviderRuntime({ allowModelNetwork: false, signal: AbortSignal.timeout(15000) }, agentDir);
  try {
    const initial = await findInitialModel({
      modelRuntime: runtime, scopedModels: [], isContinuing: false, modelThinkingLevels,
      defaultProvider: settings.getDefaultProvider(), defaultModelId: settings.getDefaultModel(),
      defaultThinkingLevel: settings.getDefaultThinkingLevel(),
    });
    return { models: runtime.getAvailableSnapshot().map(projectModel),
      initial: { ...initial, model: projectModel(initial.model) }, modelThinkingLevels, skills, templates };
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

type RuntimeOptions = Parameters<typeof ModelRuntime.create>[0];

// Discovery and sign-in need the validated overlay, not an instrumented
// execution runtime. Catalog windows are projected on the outgoing DTO.
export async function createProviderRuntime(options: RuntimeOptions = {}, agentDir = resolveAgentDir()) {
  const { overlayRuntimeOptions } = await import('./model-config-overlay.mjs');
  return ModelRuntime.create(await overlayRuntimeOptions(options, agentDir, loadProviders));
}

function projectModel<T extends AnyModel | undefined>(model: T): T {
  // Classifiers have windows too, but do not use chat compaction.
  if (!model || !isModelType(model, 'chat')) return model;
  const contextWindow = modelContextWindow(model);
  return contextWindow === model.contextWindow ? model : { ...model, contextWindow };
}

// Pi exposes no single post-composition projection: typed, mixed, physical
// and available catalogs can each bypass the others. A new public reader
// returning a model (or list) must fail the pin's type check until reviewed.
type CatalogReaders = {
  [K in keyof ModelRuntime as ModelRuntime[K] extends (...args: never[]) => infer R
    ? [Extract<Awaited<R>, AnyModel | readonly AnyModel[]>] extends [never] ? never : K
    : never]: ModelRuntime[K];
};

export type ModelStream = ModelRuntime['streamSimple'];

export async function createPiNModelRuntime(options: RuntimeOptions = {}, adapt?: (stream: ModelStream) => ModelStream) {
  const agentDir = resolveAgentDir();
  const { promptCachePolicy } = await import('./model-visibility.mjs');
  const cachePolicy = promptCachePolicy(agentDir);
  const runtime = await createProviderRuntime(options, agentDir);

  // Keep the real receiver for internal calls (notably virtual routing) and
  // project only after Pi applies refreshes, local overrides and extensions.
  const one = <A extends unknown[], M extends AnyModel | undefined>(read: (...args: A) => M) =>
    (...args: A) => projectModel(read.call(runtime, ...args));
  const many = <A extends unknown[], M extends AnyModel>(read: (...args: A) => readonly M[]) =>
    (...args: A) => read.call(runtime, ...args).map(projectModel);
  const available = <A extends unknown[], M extends AnyModel>(read: (...args: A) => Promise<readonly M[]>) =>
    async (...args: A) => (await read.call(runtime, ...args)).map(projectModel);

  Object.assign(runtime, {
    getModel: one(runtime.getModel),
    getPhysicalModel: one(runtime.getPhysicalModel),
    getModelOfType: one(runtime.getModelOfType),
    getModels: many(runtime.getModels),
    getModelsOfType: many(runtime.getModelsOfType),
    getAllModels: many(runtime.getAllModels),
    getAvailableSnapshot: many(runtime.getAvailableSnapshot),
    getAvailable: available(runtime.getAvailable),
    getAvailableOfType: available(runtime.getAvailableOfType),
    getAllAvailable: available(runtime.getAllAvailable),
  } satisfies CatalogReaders);

  // Only at request time, once Pi has selected a physical model.
  const send = runtime.streamSimple.bind(runtime);
  const streamSimple = adapt ? adapt(send) : send;
  runtime.streamSimple = (model, context, options) => streamSimple(cachePolicy(model), context, options);
  return runtime;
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
