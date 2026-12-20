import { createWorkspacePaths } from './workspace-paths.mjs';
import { plannerSteerContext } from './planner-steer.ts';
import { feedbackInputContext } from './feedback-input.ts';
import { goalContext } from './goal.ts';
import { createTrackedWriteToolDefinition, registerWorkspaceTools } from './workspace-tools.ts';
import { registerToolFileEvidence } from './tool-file-evidence.ts';
import { managedLaunch, managedBashOptions, managedBashCommand } from './launch-binding.mjs';
import {
  createBashToolDefinition,
  createLocalBashOperations,
  executionToolCallId,
  isPromotedResult,
  toolCallState,
  stoppedBackgroundJobs,
  type BashOperations,
  type BashTimeoutBridge,
  type BashTimeoutPolicy,
  type ExtensionAPI,
  type ExtensionContext,
} from './pi-compat.ts';

const INTERRUPTED_CONTINUATION = '__pi_n_continue_interrupted__';
const NODE_HANDOFF_RULE = 'Be concise in your responses. Whoever picks up the work can see the files but not this conversation. Document decisions, constraints, or known issues they need to understand your work in the relevant files.';
const FEEDBACK_RULE = 'End your response with exactly one standalone final line:\n<ACCEPT>\nor\n<FEEDBACK>\nIf sending <FEEDBACK>, clearly describe the additional instruction for the target before the marker.';

function findLastIndex<T>(items: readonly T[], predicate: (item: T) => boolean): number {
  for (let index = items.length - 1; index >= 0; index--) {
    if (predicate(items[index])) return index;
  }
  return -1;
}

function launchId(message: { toolName: string; toolCallId: string; isError: boolean; details?: unknown }) {
  const details = message.details as { jobId?: string; backgroundStatus?: string; bashStatus?: string } | undefined;
  if (message.isError || !message.toolCallId || typeof details?.jobId !== 'string' || !details.jobId) return;
  if ((message.toolName === 'codemode' && details.backgroundStatus === 'launched') ||
      (message.toolName === 'bash' && details.bashStatus === 'background')) return details.jobId;
}

// A new RPC owner cannot deliver the previous owner's jobs. Snapshot Pi's
// retained branch once, before this session can launch any new jobs.
function undeliveredJobs(manager: ExtensionContext['sessionManager']) {
  const jobs = new Map<string, { toolName: string; toolCallId: string; timestamp: number; stopped?: boolean }>();
  const entries = manager?.buildContextEntries?.() ?? [];
  for (const entry of entries) {
    if (entry.type !== 'message' || entry.message.role !== 'toolResult') continue;
    const id = launchId(entry.message);
    if (!id) continue;
    const { toolName, toolCallId, timestamp } = entry.message;
    jobs.set(id, { toolName, toolCallId, timestamp });
  }
  // A stop can be appended while the launch receipt is still in a tool hook.
  for (const entry of entries) {
    if (!jobs.size) break;
    const stop = entry.type === 'custom' && entry.customType === 'pi-n:background-stop';
    if (!stop && (entry.type !== 'custom_message' || entry.display !== false)) continue;
    const data = (entry.type === 'custom' ? entry.data : entry.details) as {
      jobId?: string;
      piNJobResult?: { type: string; jobId?: string; toolName?: string; toolCallId: string;
        result?: { details?: { backgroundStatus?: string; bashStatus?: string } } };
    } | undefined;
    if (!data?.jobId) continue;
    const job = jobs.get(data.jobId);
    if (!job || (!stop && entry.customType !== `${job.toolName}-background-result`)) continue;
    const frame = data.piNJobResult;
    // Older deliveries have just the hidden message and its job ID.
    if ((stop || frame) && (frame?.type !== 'pi_n_bash_result' || frame.toolCallId !== job.toolCallId ||
        (frame.jobId !== undefined && frame.jobId !== data.jobId) || (frame.toolName ?? 'bash') !== job.toolName)) continue;
    // Unlike a hidden delivery, a stop is metadata only. The model never
    // sees it, so its launch receipt must no longer promise a wake-up.
    if (stop) {
      const details = frame?.result?.details;
      job.stopped = job.toolName === 'codemode' ? details?.backgroundStatus === 'stopped' : details?.bashStatus === 'cancelled';
    } else jobs.delete(data.jobId);
  }
  return jobs;
}

export function createWorkspacePolicy(bashTimeoutBridge?: BashTimeoutBridge) {
  return function workspacePolicy(pi: ExtensionAPI) {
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
      const stopped = ctx && stoppedBackgroundJobs(ctx.sessionManager);
      // Match Pi's interrupted-response retry: omit a failed assistant and
      // its associated tool results from this request, not from saved history.
      // Leave ordinary tool-use turns, including missing results, untouched so
      // Pi's provider adapter performs its own native normalization.
      const messages = feedbackInputContext(goalContext(event.messages)).filter(message =>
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
  // Correlation is retained in Pi's stored user turn for replay and recovery,
  // but must not change the prompt sent to the model on this or later turns.
  if (planner) {
    pi.on('context', event => ({ messages: plannerSteerContext(event.messages) }));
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
  const plannerWriteTools = process.env.PI_N_PLANNER_WRITE_TOOLS === 'true';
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
  }
  // Planner shares the execution path adapter and retains its read/bash
  // surface; write/edit are mounted only when enabled by settings, and
  // edit_graph/read_graph belong to the Planner extension.
  if (graph && !project) throw new Error('Graph execution is missing its host-owned project binding');
  if (activePaths && project) {
    registerWorkspaceTools(pi, activePaths.root, project, process.env.PI_N_SOURCE_ALIAS || project, view,
      planner ? (plannerWriteTools ? ['read', 'write', 'edit'] : ['read']) : undefined);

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
    pi.on('session_start', () => {
      // The source session may supply its own write tool. Only wrap Pi's
      // built-in, and inherit the session's existing tool selection.
      if (pi.getAllTools().some(tool => tool.name === 'write' && tool.sourceInfo.source === 'builtin')) {
        const write = createTrackedWriteToolDefinition(cwd);
        const render = write.renderResult;
        // The native renderer expects no details. The creation flag belongs
        // to the file activity record, including when writes overlap Bash.
        pi.registerTool<typeof write.parameters, { piNCreatedFile: boolean } | undefined>({
          ...write, defaultActive: false,
          renderResult: render && ((result, ...rest) => render({ ...result, details: undefined }, ...rest)),
        });
      }
    });
  }

  // Serial and Node Agent are distinct execution agents. Rust binds this identity
  // before factories run, including when a prepared host is claimed.
  const serialAgent = process.env.PI_N_AGENT_KIND === 'serial';
  const launch = managedLaunch();
  if (!serialAgent && (launch || graph || planner)) {
    const localOps = createLocalBashOperations(launch ? { shellPath: launch.shell } : undefined);
    pi.on('user_bash', async () => ({ operations: {
      exec: (command, workingDirectory, options) => {
        const workspaceCwd = activePaths?.root || workingDirectory;
        return localOps.exec(
          managedBashCommand(activePaths ? activePaths.command(command) : command, workspaceCwd),
          workspaceCwd,
          managedBashOptions(options, managedShell),
        );
      },
    } }));
  }
  // Serial leaves Pi's default Bash definition and execution path untouched.
  if (!serialAgent) {
    const toolCallExitCodes = toolCallState<{ exitCode: number | null; command: string; truncated?: boolean }>(pi);
    const localOps = createLocalBashOperations(launch ? { shellPath: launch.shell } : undefined);
    const baseBashTool = createBashToolDefinition(cwd);
    const registerBashTool = (timeoutPolicy?: BashTimeoutPolicy) => {
      const definition = timeoutPolicy?.definition ?? baseBashTool;
      pi.registerTool({
        ...definition,
        // Activation belongs to the workspace, not the plugin's Serial override.
        defaultActive: baseBashTool.defaultActive,
        async execute(
          toolCallId: string,
          rawParams: unknown,
          signal?: AbortSignal,
          onUpdate?: (update: any) => void,
          ctx?: any,
        ) {
          // Preserve native bash semantics. Callers can request errexit/pipefail
          // explicitly; injecting them changes otherwise valid shell programs.
          const params = rawParams as { command: string; timeout?: number; [key: string]: unknown };
          const rawCmd = params.command;

          let callExitCode: number | null = null;
          const scopedOps: BashOperations = {
            exec: async (command, cwd, options) => {
              const workspaceCwd = activePaths?.root || cwd;
              const res = await localOps.exec(
                managedBashCommand(command, workspaceCwd),
                workspaceCwd,
                managedBashOptions(options, managedShell),
              );
              callExitCode = res.exitCode;
              return res;
            },
          };

          const scopedBashTool = timeoutPolicy?.createScopedTool(cwd, scopedOps, view)
            ?? createBashToolDefinition(cwd, { operations: scopedOps });
          let result: any;
          let execError: any;
          try {
            const mapped = {
              ...params,
              command: activePaths ? activePaths.command(rawCmd) : rawCmd,
            };
            const toolContext = activePaths && ctx ? { ...ctx, cwd: activePaths.root } : ctx;
            result = view(await scopedBashTool.execute(toolCallId, mapped, signal,
              onUpdate ? update => onUpdate(view(update)) : undefined, toolContext));
          } catch (err) {
            execError = err;
          }

          const exitCode = callExitCode;
          const isTruncated = !!(result?.details?.truncation?.truncated || result?.details?.truncated || result?.structuredContent?.truncated);
          if (!result?.details?.jobId) {
            toolCallExitCodes.set(executionToolCallId(ctx?.sessionManager, toolCallId), { exitCode, command: rawCmd, truncated: isTruncated });
          }

          if (execError) {
            if (execError instanceof Error && activePaths) execError.message = view(execError.message);
            throw execError;
          }

          return {
            ...result,
            details: view({
              ...result?.details,
              exitCode,
              command: rawCmd,
              truncated: isTruncated,
            }),
          };
        },
      } as any);
    };
    registerBashTool(bashTimeoutBridge?.getPolicy());
    bashTimeoutBridge?.setBashHost(registerBashTool);

    pi.on("tool_result", async (event, ctx) => {
      if (event.toolName !== "bash" || isPromotedResult(ctx?.sessionManager, event.toolCallId)) return;
      const id = executionToolCallId(ctx?.sessionManager, event.toolCallId);
      const recorded = toolCallExitCodes.take(id);
      // Strictly preserve null when unknown; NEVER guess 0 without provenance
      const details: Record<string, unknown> = { ...((event.details || {}) as Record<string, unknown>) };
      details.exitCode = recorded ? recorded.exitCode : null;
      details.command = recorded?.command ?? event.input?.command;
      details.truncated = recorded?.truncated ?? !!(details.truncation as any)?.truncated;
      return { details: view(details), isError: event.isError };
    });
  }
  };
}

const defaultWorkspacePolicy = createWorkspacePolicy();
export default defaultWorkspacePolicy;
