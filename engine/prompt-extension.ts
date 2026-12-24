import { createWorkspacePaths } from './workspace-paths.mjs';
import { plannerSteerContext } from './planner-steer.ts';
import { feedbackInputContext } from './feedback-input.ts';
import { goalContext } from './goal.ts';
import { createTrackedWriteToolDefinition, registerWorkspaceTools } from './workspace-tools.ts';
import { registerToolFileEvidence } from './tool-file-evidence.ts';
import { executionFacts } from './tool-outcome.ts';
import { launchId, undeliveredJobs } from './job-events.ts';
import { managedLaunch, managedBashOptions, managedBashCommand } from './launch-binding.mjs';
import { canAdaptBash, piBashOptions, registerWorkspaceAdapters } from './tool-registry.ts';
import {
  createBashToolDefinition, createLocalBashOperations, type BashToolOptions, type ExtensionAPI,
  type ExtensionContext,
} from './pi-compat.ts';
import { stoppedBackgroundJobs } from './session-owner.ts';
import type { BashTimeoutBridge, BashTimeoutPolicy } from './bash-timeout.ts';

const INTERRUPTED_CONTINUATION = '__pi_n_continue_interrupted__';
const NODE_HANDOFF_RULE = 'Be concise in your responses. Whoever picks up the work can see the files but not this conversation. Document decisions, constraints, or known issues they need to understand your work in the relevant files.';
const FEEDBACK_RULE = 'End your response with exactly one standalone final line:\n<ACCEPT>\nor\n<FEEDBACK>\nIf sending <FEEDBACK>, clearly describe the additional instruction for the target before the marker.';

function findLastIndex<T>(items: readonly T[], predicate: (item: T) => boolean): number {
  for (let index = items.length - 1; index >= 0; index--) {
    if (predicate(items[index])) return index;
  }
  return -1;
}

/** Pi's model section names the catalog ID and provider; render only the display name. */
function applyModelNameSection(options: any) {
  if (!options.model || options.sections?.model) return;
  const name = options.model.name || options.model.id;
  if (name) options.sections = { ...options.sections, model: `You are powered by the model ${name}.` };
}

export function createWorkspacePolicy(bashTimeoutBridge?: BashTimeoutBridge) {
  return function workspacePolicy(pi: ExtensionAPI, phase?: 'bound') {
  // Pi resolves built-ins and replacements after loading the factories. An
  // earlier extension can start a turn inside session_start. Bind before Pi
  // snapshots that turn's tools, even if our session_start is still waiting.
  type Registry = ExtensionContext['modelRegistry'];
  const adapters: ((registry?: Registry) => void)[] = [];
  function bindTools(registry?: Registry) {
    for (const install of adapters) install(registry);
  }
  let startup: 'pending' | 'early' | 'bound' = phase ?? 'pending';
  const stopEarlyBind = startup === 'pending' ? pi.on('before_agent_start', (_, ctx) => {
    if (startup !== 'pending') return;
    bindTools(ctx.modelRegistry);
    startup = 'early';
  }) : undefined;
  pi.on('session_start', (_, ctx) => {
    // A later rebind refreshes the session's shell settings.
    if (startup !== 'early') bindTools(ctx.modelRegistry);
    startup = 'bound';
    stopEarlyBind?.();
  });
  const continuation = process.env.PI_N_CONTINUE_INTERRUPTED === 'true';
  const cwd = process.cwd();
  registerToolFileEvidence(pi);
  // This is Pi^n's workspace policy: a Pi^n role always carries PI_N_MODE
  // (node/planner/merger/result) and/or PI_N_EXECUTION_KIND. Capture
  // that once at factory time so the shell scrub still applies after any tool-time
  // env restoration, while the unmanaged compatibility process stays a no-op.
  const managedShell = !!process.env.PI_N_MODE || !!process.env.PI_N_EXECUTION_KIND;
  if (continuation) {
    // The host sends a private RPC marker. Intercept it before Pi appends a
    // user message, then start an empty custom turn. The context hook below
    // preserves completed tool exchanges and makes incomplete outcomes
    // explicit; pi-continuity and Pi's public session boundary continue the
    // existing task without a synthetic "continue" instruction.
    pi.on('input', event => {
      if (event.text !== INTERRUPTED_CONTINUATION) return { action: 'continue' };
      pi.sendMessage({
        customType: 'pi-n-interrupted-continuation',
        content: [],
        display: false,
        details: { reason: process.env.PI_N_MODE === 'planner' ? 'pi-n-interrupted-planner' : 'pi-n-interrupted-node' },
      }, { triggerTurn: true });
      return { action: 'handled' };
    });
  }
  if (continuation || process.env.PI_N_MODE === 'node' || process.env.PI_N_MODE === 'planner') {
    // bindExtensions emits session_start again even for the same live owner.
    // Only receipts inherited at startup can represent a lost process.
    let inherited: { manager: ExtensionContext['sessionManager']; jobs: ReturnType<typeof undeliveredJobs> } | undefined;
    pi.on('session_start', (_, ctx) => {
      const manager = ctx?.sessionManager;
      if (manager && inherited?.manager !== manager) inherited = { manager, jobs: undeliveredJobs(manager) };
    });
    pi.on('session_shutdown', () => { inherited = undefined; });
    pi.on('context', (event, ctx) => {
      const stopped = ctx && stoppedBackgroundJobs(ctx.modelRegistry);
      // Match Pi's interrupted-response retry: omit a failed assistant and
      // its associated tool results from this request, not from saved history.
      // Leave ordinary tool-use turns, including missing results, untouched so
      // Pi's provider adapter performs its own native normalization.
      const messages = plannerSteerContext(feedbackInputContext(goalContext(event.messages))).filter(message =>
        !(message.role === 'custom' && message.customType === 'pi-n-interrupted-continuation'));
      const lastAssistant = findLastIndex(messages, message => message.role === 'assistant');
      const lastUser = findLastIndex(messages, message => message.role === 'user');
      const projected: typeof messages = [];
      let omittedCalls = new Set<string>();
      for (let index = 0; index < messages.length; index++) {
        const message = messages[index];
        if (message.role === 'assistant') {
          omittedCalls = new Set();
          const interrupted = ['error', 'aborted'].includes(message.stopReason) ||
            (continuation && message.stopReason === 'length' && index === lastAssistant && index > lastUser);
          if (interrupted) {
            if (Array.isArray(message.content)) {
              for (const block of message.content) {
                if (block.type === 'toolCall' && typeof block.id === 'string') omittedCalls.add(block.id);
              }
            }
            continue;
          }
        }
        if (message.role === 'toolResult') {
          if (omittedCalls.has(message.toolCallId)) continue;
          const id = launchId(message);
          const live = id ? stopped?.get(id) : undefined;
          const saved = id ? inherited?.jobs.get(id) : undefined;
          const job = live ?? (saved?.timestamp === message.timestamp ? saved : undefined);
          if (job && job.toolName === message.toolName && job.toolCallId === message.toolCallId) {
            // The worker finished, but the previous loop stopped before Pi
            // consumed the notification. Restore only the reviewed body.
            if (!live && saved?.result) {
              projected.push({ ...message, isError: saved.result.isError, content: [{ type: 'text', text: saved.result.text }] });
              continue;
            }
            const text = live || saved?.stopped ? 'Background job stopped. No completion notification will follow.'
              : 'Background job interrupted. The outcome is unknown. Check for side effects before retrying.';
            projected.push({ ...message, isError: true, content: [{ type: 'text', text }] });
            continue;
          }
        }
        projected.push(message);
      }
      return { messages: projected };
    });
  }

  const planner = process.env.PI_N_MODE === 'planner';
  if (planner) {
    pi.on('context_with_system', ({ messages }, ctx) => {
      // A Direct transfer retains the conversation but not its old system
      // messages. Pi writes the first Planner loadout just before the new
      // prompt. Send it at the head, even on APIs that support later updates.
      if (messages[0]?.role === 'system') return;
      const header = ctx.sessionManager.getHeader();
      if (!header?.parentSession || !('piNInheritedEntries' in header)) return;
      const first = messages.findIndex(message => message.role === 'system');
      if (first < 1) return;
      return { messages: [messages[first], ...messages.slice(0, first), ...messages.slice(first + 1)] };
    });
  }
  const graph = process.env.PI_N_EXECUTION_KIND === 'graph';
  const project = process.env.PI_N_ORIGINAL_ROOT || (planner && !graph ? cwd : undefined);
  const activePaths = (planner || graph) && project
    ? createWorkspacePaths(cwd, project, process.env.PI_N_SOURCE_ALIAS || project)
    : undefined;
  const view = (value: any): any => activePaths ? activePaths.view(value) : value;
  const pathGuideline = 'Use project-root-relative paths when working with files';
  const graphNode = process.env.PI_N_MODE === 'node' &&
    (graph || process.env.PI_N_AGENT_KIND === 'node');
  const nodePathGuidance = graphNode && process.env.PI_N_ISOLATE_PARALLEL_NODES !== 'false';
  const merger = process.env.PI_N_MODE === 'merger';
  if (graphNode) {
    // Project Node rules into model requests, including mid-session updates,
    // without rewriting Pi's stored rules or project context.
    pi.on('context_with_system', event => {
      let changed = false;
      const messages = event.messages.map(message => {
        if (message.role !== 'system' || typeof message.sections?.rules !== 'string') return message;
        let rules = message.sections.rules.replace(/^- Be concise in your responses(?=\r?$)/gm, `- ${NODE_HANDOFF_RULE}`);
        if (nodePathGuidance) {
          rules = rules.replace(/^- Show file paths clearly when working with files\r?$/gm, `- ${pathGuideline}`);
        }
        if (rules === message.sections.rules) return message;
        changed = true;
        return { ...message, sections: { ...message.sections, rules } };
      });
      return changed ? { messages } : undefined;
    });
  }
  if (activePaths || !planner) {
    pi.on('before_agent_start', async event => {
      // Returning systemPrompt here would overwrite pi-trim's request-time edits.
      // Keep ordinary prompts structured so the upstream extension can trim them.
      const options = event.systemPromptOptions;
      applyModelNameSection(options);
      if (activePaths) Object.assign(options, activePaths.view(options));
      // Normalize existing prompt paths only. Planner gets no extra addendum,
      // cwd announcement, environment hint or instruction to re-read files.
      if (planner) return;
      // Serial is the ordinary source-project Pi session. It has no path
      // adapter, so its prompt stays exactly as Pi and the project defined it.
      if (!graphNode && !merger) return;
      if (process.env.PI_N_MODE === 'node' && process.env.PI_N_FEEDBACK_SOURCE === 'true') {
        // A custom rules section replaces Pi's generated rules, even when the
        // preamble is the default. Inject there rather than into guidelines
        // that Pi would discard. Forced prompts are opaque and need a block.
        if (options.forceSystemPrompt !== undefined) {
          if (!options.forceSystemPrompt.includes(FEEDBACK_RULE)) {
            options.forceSystemPrompt = `${options.forceSystemPrompt.trimEnd()}\n\n<rules>\n- ${FEEDBACK_RULE}\n</rules>`;
          }
        } else if (options.customPrompt || options.sections?.rules) {
          options.sections ??= {};
          const existing = options.sections.rules?.trimEnd();
          if (!existing?.includes(FEEDBACK_RULE)) {
            options.sections.rules = `${existing ? `${existing}\n` : ''}- ${FEEDBACK_RULE}`;
          }
        } else {
          options.promptGuidelines ??= [];
          options.promptGuidelines.push(FEEDBACK_RULE);
        }
      }
      // Extension-supplied rules replace Pi's defaults entirely. In that case
      // the request-time default-rule replacement has nothing to match.
      if (nodePathGuidance && !options.customPrompt && options.forceSystemPrompt === undefined && options.sections?.rules) {
        let rules = options.sections.rules.replace(
          /^- Show file paths clearly when working with files\r?$/gm, `- ${pathGuideline}`,
        );
        if (!rules.split(/\r?\n/).includes(`- ${pathGuideline}`)) {
          const existing = rules.trimEnd();
          rules = `${existing ? `${existing}\n` : ''}- ${pathGuideline}`;
        }
        options.sections.rules = rules;
      }
      const rawHints = process.env.PI_N_PREVIOUS_AGENT_ENVIRONMENT_HINTS?.trim();
      const hints = rawHints && activePaths ? activePaths.visible(rawHints) : rawHints;
      // Merger and custom/forced Node prompts receive path guidance as an addendum.
      const appendPathGuidance = merger || (nodePathGuidance && (options.customPrompt || options.forceSystemPrompt !== undefined));
      const guidance = appendPathGuidance ? [pathGuideline, hints].filter(Boolean).join('\n') : hints;
      if (!guidance) return;
      if (options.forceSystemPrompt !== undefined) {
        // Respect an explicit override supplied by another extension. Such
        // overrides require separate compatibility review with Pi's projection.
        const preceding = options.forceSystemPrompt.trimEnd();
        options.forceSystemPrompt = `${preceding}${preceding ? '\n' : ''}${guidance}`;
      } else {
        const preceding = (options.appendSystemPrompt ?? '').trimEnd();
        options.appendSystemPrompt = `${preceding}${preceding ? '\n' : ''}${guidance}`;
      }
    });
  } else {
    // A home Planner has no workspace adapter hook; still shorten its model section.
    pi.on('before_agent_start', event => {
      if (event.systemPromptOptions) applyModelNameSection(event.systemPromptOptions);
    });
  }
  // Pi filters the adapters and builtins together, including the Planner's
  // --exclude-tools write,edit. Path mapping never grants a tool.
  if (graph && !project) throw new Error('Graph execution is missing its host-owned project binding');
  if (activePaths && project) {
    const alias = process.env.PI_N_SOURCE_ALIAS || project;
    adapters.push(() => registerWorkspaceTools(pi, activePaths.root, project, alias, view));

    // Normalize model-facing paths only; never change stored files, tool input
    // contents, provider signatures, or image bytes.
    pi.on('context', async event => ({ messages: view(event.messages) }));
    // Pi drops structuredContent if an extension replaces content alone. Map
    // both views so scripts keep typed Bash, image and MCP results.
    pi.on('tool_result', event => ({
      content: view(event.content),
      details: view(event.details),
      structuredContent: view(event.structuredContent),
    }));
    // Pi emits message_end before dispatching the assistant's tool calls.
    // Normalize displayed content, but preserve live and replayed call blocks.
    pi.on('message_end', event => {
      const message = event.message;
      if (message.role !== 'assistant') return;
      const content = view(message.content);
      if (content !== message.content) return { message: { ...message, content } };
    });
  } else if (process.env.PI_N_MODE === 'node') {
    adapters.push(() => {
      // The source session may supply its own write tool. Only wrap Pi's
      // built-in, and inherit the session's existing tool selection.
      if (pi.getAllTools().some(tool => tool.name === 'write' && tool.sourceInfo.source === 'builtin')) {
        const write = createTrackedWriteToolDefinition(cwd);
        const render = write.renderResult;
        // The native renderer expects no details. The creation flag belongs
        // to the file activity record, including when writes overlap Bash.
        registerWorkspaceAdapters<typeof write.parameters, { piNCreatedFile: boolean } | undefined>(pi, {
          ...write,
          renderResult: render && ((result, ...rest) => render({ ...result, details: undefined }, ...rest)),
        });
      }
    });
  }

  // Serial and Node Agent are distinct execution agents. Rust binds this identity
  // before factories run, including when a prepared host is claimed.
  const serialAgent = process.env.PI_N_AGENT_KIND === 'serial';
  const launch = managedLaunch();
  if (!serialAgent && (managedShell || launch)) {
    // Pi expands its command prefix first. Map the complete command once at
    // spawn, including when the timeout extension runs it in the background.
    const spawnHook: NonNullable<BashToolOptions['spawnHook']> = ({ command, cwd, env }) => {
      const workspace = activePaths?.root ?? cwd;
      return {
        command: managedBashCommand(activePaths ? activePaths.command(command) : command, workspace),
        cwd: workspace,
        env: managedBashOptions({ env }, managedShell).env,
      };
    };
    const scope: BashToolOptions = launch ? { spawnHook, shellPath: launch.shell } : { spawnHook };
    if (launch || graph || planner) {
      // Pi's user_bash path already applies the session command prefix and
      // accepts operations instead of BashToolOptions.
      pi.on('user_bash', () => {
        const local = createLocalBashOperations({ shellPath: launch?.shell ?? piBashOptions(pi).shellPath });
        return { operations: {
          exec(command, cwd, options) {
            const scoped = spawnHook({ command, cwd, env: options.env ?? process.env });
            return local.exec(scoped.command, scoped.cwd, { ...options, env: scoped.env });
          },
        } };
      });
    }

    const registerBashTool = (policy?: BashTimeoutPolicy) => {
      const tool = policy?.(scope, view) ?? createBashToolDefinition(cwd, { ...piBashOptions(pi), ...scope });
      registerWorkspaceAdapters(pi, {
        ...tool,
        async execute(...[id, params, signal, onUpdate, ctx]: Parameters<typeof tool.execute>) {
          try {
            const result = await tool.execute(id, params, signal,
              onUpdate ? update => onUpdate(view(update)) : undefined, ctx);
            // Pi supplies the exit code in structuredContent. Project it for
            // display without claiming another extension's tool_result.
            const { exitCode, truncated = false } = executionFacts('bash', result, !!result.isError);
            return view({ ...result, details: { ...result.details, exitCode, command: params.command, truncated } });
          } catch (error) {
            if (error instanceof Error && activePaths) error.message = view(error.message);
            throw error;
          }
        },
      });
    };
    adapters.push(registry => {
      if (!canAdaptBash(pi, registry)) return;
      registerBashTool(bashTimeoutBridge?.getPolicy());
      bashTimeoutBridge?.setBashHost(registerBashTool);
    });
  }
  // A home Planner receives its workspace after startup, on Run admission.
  if (phase === 'bound') bindTools();
  };
}

const defaultWorkspacePolicy = createWorkspacePolicy();
export default defaultWorkspacePolicy;
