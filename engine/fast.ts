// Pi^n speed controls adapted from @hk-vk/pi-openai-fast (see fast.LICENSE).
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { bundled } from './extension-manifest.mjs';
import { enabledFor, fastId, readExtensionPreferences } from './extension-preferences.mjs';
import type { ExtensionAPI } from './pi-compat.ts';
import { renameWithRetry } from './atomic-file.mjs';

type Mode = 'fast' | 'ultra';
type Selection = Mode | 'off';
type Override = { mode: Selection; revision: string };
type Payload = Record<string, unknown>;

function isRecord(value: unknown): value is Payload {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
}

// Planner, workers (including isolated workspaces) and resumed sessions have
// separate Pi processes but share Pi^n's agent directory and Run identity.
function readSelection(path: string): Override | undefined {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof value?.revision === 'string' && ['fast', 'ultra', 'off'].includes(value.mode)) return value;
    throw new Error('Invalid Pi^n Fast selection');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function writeSelection(path: string, mode: Selection, revision: string = randomUUID()) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify({ mode, revision }), { mode: 0o600, flag: 'wx' });
    renameWithRetry(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

// Pick the request format by protocol, without restricting provider names,
// model IDs or sign-in methods. Native Fast-only APIs have no Ultra tier.
function speed(api: string, mode: Mode) {
  switch (api) {
    case 'anthropic-messages':
      return mode === 'fast' ? 'fast' : undefined;
    case 'google-generative-ai':
    case 'google-vertex':
    case 'google-interactions':
    case 'bedrock-converse-stream':
      return mode === 'fast' ? 'priority' : undefined;
    default:
      return mode === 'fast' ? 'priority' : 'ultrafast';
  }
}

export default function fastExtension(pi: ExtensionAPI) {
  if (process.env.PI_N_MODE === 'merger') return;
  // Only unbound drafts are process-local. A resumed node gets a new manager
  // but keeps its Pi session ID, independent of the execution/attempt ID.
  const drafts = new WeakMap<object, Selection>();
  pi.on('session_start', (_event, ctx) => { drafts.delete(ctx.sessionManager); });

  function selection(manager: { getHeader(): unknown }, onDraftChange?: (mode: Selection) => void):
    { mode: Selection; set(next: Selection): void } | undefined {
    const directory = process.env.PI_CODING_AGENT_DIR;
    const settings = directory ? readExtensionPreferences(directory) : undefined;
    if (settings && !enabledFor(bundled.fast, settings.overrides)) return;
    const standalone = process.env.PI_N_COMMAND_PROJECT !== undefined;
    const node = !standalone && process.env.PI_N_MODE === 'node' && process.env.PI_N_AGENT_KIND === 'node';
    // A warmed Direct process has the saved session header before Run binding.
    const header = manager.getHeader();
    const run = standalone ? process.env.PI_N_COMMAND_RUN_ID
      : process.env.PI_N_ACTIVE_RUN_ID || (isRecord(header) && header.piNRunId);
    const draft = drafts.get(manager);
    if (!directory || !run) {
      if (standalone) return;
      return {
        mode: draft ?? (settings?.fastScope === 'global' ? 'fast' : 'off'),
        set(next: Selection) {
          drafts.set(manager, next);
          // Home has no on-disk selection until the first provider request.
          onDraftChange?.(next);
        },
      };
    }
    if (!validId(run)) return;
    const sessions = join(directory, 'fast-sessions');
    const path = join(sessions, `${run}.json`);
    // Promotion keeps this manager. An explicit draft choice wins over the
    // default seeded by the backend when the Run was created.
    if (draft && !node) {
      writeSelection(path, draft);
      drafts.delete(manager);
    }
    // An absent record means off, including for Runs predating the extension.
    // Never apply today's global default to an existing conversation.
    const shared = readSelection(path);
    const revision = shared?.revision ?? '';
    const session = isRecord(header) && header.id;
    const nodePath = node && validId(session) ? join(sessions, run, `${session}.json`) : undefined;
    const override = nodePath ? readSelection(nodePath) : undefined;
    return {
      mode: override?.revision === revision ? override.mode : shared?.mode ?? 'off',
      set(next: Selection) {
        if (!node) writeSelection(path, next);
        else if (nodePath) writeSelection(nodePath, next, revision);
        else throw new Error('Missing Pi session identity for node Fast command');
      },
    };
  }

  pi.on('before_provider_request', ({ payload }, ctx) => {
    const mode = selection(ctx.sessionManager)?.mode;
    const model = ctx.model;
    if (!mode || mode === 'off' || !model || !isRecord(payload)) return;
    // Azure sends the deployment name in place of the selected model ID.
    const target = model.api === 'bedrock-converse-stream' ? payload.modelId : payload.model;
    if (typeof target !== 'string' || (target !== model.id && model.api !== 'azure-openai-responses')) return;
    const tier = speed(model.api, mode);
    if (!tier) return;
    switch (model.api) {
      case 'anthropic-messages':
        return { ...payload, speed: tier };
      case 'google-generative-ai':
      case 'google-vertex':
        return { ...payload, config: { ...(isRecord(payload.config) ? payload.config : {}), serviceTier: tier } };
      case 'bedrock-converse-stream':
        return { ...payload, serviceTier: { type: tier } };
      default:
        return { ...payload, service_tier: tier };
    }
  });

  for (const name of ['fast', 'ultra'] as const) {
    pi.registerCommand(name, {
      description: `Toggle ${name === 'fast' ? 'Fast' : 'Ultra Fast'} for this session [on|off|status]`,
      handler: async (args, ctx) => {
        const action = args.trim();
        if (action && !['on', 'off', 'status'].includes(action)) {
          return ctx.ui.notify(`Usage: /${name} [on|off|status]`, 'warning');
        }
        const state = selection(ctx.sessionManager, mode => ctx.ui.setStatus?.(fastId, mode));
        if (!state || !ctx.model) {
          return ctx.ui.notify('Choose a Fast scope in Settings and select a project or an active session.', 'warning');
        }
        const model = ctx.model;
        const mode = action === 'status' ? state.mode
          : action === 'off' || (!action && state.mode === name) ? 'off' : name;
        const label = `${model.provider}/${model.id}`;
        if (mode === 'off') {
          if (action !== 'status') state.set(mode);
          return ctx.ui.notify(`Fast and Ultra Fast off (${label}).`, 'info');
        }
        const tier = speed(model.api, mode);
        if (!tier) return ctx.ui.notify(`Ultra Fast is unavailable on ${model.api} (${label}).`, 'warning');
        if (action !== 'status') state.set(mode);
        ctx.ui.notify(`${mode === 'fast' ? 'Fast' : 'Ultra Fast'} (${label}) will request ${tier}. Provider support and pricing apply.`, 'info');
      },
    });
  }
}
