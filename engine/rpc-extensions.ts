// Inline extensions shared by RPC hosts. Pi owns the agent queues and all
// commands continue to use the active session's extension context.
import { usesRpc } from './session-transport.ts';
import { syncQueueMode } from './session-owner.ts';
import { writeRawStdout, type InlineExtension } from './pi-compat.ts';

// All RPC conversations share the mailbox, including Merger sessions
// which deliberately omit the interactive composer commands.
export const rpcQueueExtension: InlineExtension = {
  name: 'pi-n-rpc-queue', hidden: true,
  factory: pi => {
    pi.on('session_start', (_, ctx) => syncQueueMode(ctx));
  },
};

// RPC does not dispatch interactive-mode builtins. Delegate command actions
// through the SDK, keeping their idle/settle boundaries inside Pi.
export const composerCommandsExtension: InlineExtension = {
  name: 'pi-n-composer-commands',
  factory: pi => {
    // Reconcile old/missed cache refreshes once per loaded conversation, not
    // on every prompt. A fork contains its parent's entries, not its charges.
    let reconciled: string | undefined;
    pi.on('agent_start', (_event, ctx) => {
      if (!usesRpc(ctx)) return;
      const session = ctx.sessionManager;
      const header = session.getHeader();
      if (!header || header.id === reconciled) return;
      const { piNRunId: run, piNInheritedEntries } = header as typeof header & { piNRunId?: string; piNInheritedEntries?: number };
      if (!run || (process.env.PI_N_ACTIVE_RUN_ID && run !== process.env.PI_N_ACTIVE_RUN_ID)) return;
      // A copied prefix is history, not a new charge. Never guess its size.
      const start = header.parentSession ? piNInheritedEntries : 0;
      if (start === undefined || !Number.isSafeInteger(start) || start < 0) {
        throw new Error('Invalid Pi session inheritance boundary');
      }
      reconciled = header.id;
      const entries: unknown[] = [];
      const flush = () => {
        writeRawStdout(`${JSON.stringify({ type: 'pi_n_warm_replay', run, session: header.id, entries })}\n`);
        entries.length = 0;
      };
      const history = session.getEntries();
      for (let i = start; i < history.length; i++) {
        const entry = history[i];
        if (entry.type !== 'usage' || entry.kind !== 'cache_warm') continue;
        const { id, type, kind, usage } = entry;
        entries.push({ id, type, kind, usage });
        if (entries.length === 64) flush();
      }
      if (entries.length) flush();
    });
    if (process.env.PI_N_RUNTIME_TRACE === '1') {
      let active = false, first = false;
      const mark = (phase: string) => writeRawStdout(`${JSON.stringify({ type: 'pi_n_trace', phase })}\n`);
      pi.on('agent_start', () => { active = true; first = false; });
      pi.on('before_provider_request', () => { if (active) mark('provider_request'); });
      pi.on('after_provider_response', () => { if (active) mark('provider_headers'); });
      pi.on('provider_stream_event', () => {
        if (active && !first) { first = true; mark('provider_stream'); }
      });
      pi.on('agent_settled', () => { active = false; });
    }
    pi.on('session_start', (_event, ctx) => {
      if (ctx.mode !== 'rpc') return;
      // A plain RPC client has no terminal renderer. An embedded TUI
      // owns custom() even when its session uses the same RPC transport.
      ctx.ui.custom = async () => {
        ctx.ui.notify('This extension requires a terminal-only custom UI. Use its text commands or subcommands in Pi^n.', 'warning');
        return undefined as never;
      };
    });
    pi.registerCommand('reload', {
      description: 'Reload Pi extensions, skills, prompts and context files',
      handler: async (_args, ctx) => { await ctx.waitForIdle(); await ctx.reload(); },
    });
    pi.registerCommand('compact', {
      description: 'Compact the session context after the current turn finishes',
      handler: async (args, ctx) => {
        // The raw compact RPC aborts the current agent turn. Keep the command
        // pending while waiting, then through compaction's callback completion.
        await ctx.waitForIdle();
        await new Promise<void>((resolve, reject) => ctx.compact({
          customInstructions: args.trim() || undefined,
          onComplete: () => resolve(),
          onError: reject,
        }));
      },
    });
  },
};
