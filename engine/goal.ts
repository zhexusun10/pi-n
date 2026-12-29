import { bundled } from './extension-manifest.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { AgentSession } from './pi-compat.ts';
import type { MailboxInput } from './rpc-prompt.ts';
import { isTaskRegistration } from './command-actions.ts';
import { defaultAction } from './contracts/command-actions.ts';

export const bundledGoalRail: string = bundled.goal.path;

function invocation(text: string) {
  const match = /^\/([^\s]+)(?:[ \t]+([\s\S]*))?$/.exec(text);
  if (match) return { name: match[1], task: match[2]?.trim() ?? '' };
}

export function goalTask(text: string): string | undefined {
  const parsed = invocation(text);
  if (parsed && defaultAction(parsed.name) === 'task') return parsed.task;
}

type Options = NonNullable<Parameters<AgentSession['prompt']>[1]>;
type Submit = (text: string, options?: Options, input?: MailboxInput) => Promise<void>;
type Launch = { original: string; task: string; started: () => void; run?: Promise<void>; turn?: MailboxInput };

// This bundled extension sends a nested prompt. Pi still dispatches its
// handler. Bind the outer acknowledgement to the nested model preflight.
export function bindTaskCommand(session: AgentSession, submit: Submit) {
  const launches = new AsyncLocalStorage<{ active?: Launch }>();
  return {
    record(user: { content: unknown } | undefined) {
      const launch = launches.getStore()?.active;
      if (!launch?.original || !user || !Array.isArray(user.content)) return;
      const first = user.content[0];
      // Another extension's rewrite is authoritative.
      if (first?.type === 'text' && first.text === launch.task) {
        first.text = launch.original;
        Object.assign(user, { piNGoal: true });
      }
      launch.original = '';
    },
    nested(text: string, options?: Options, input?: MailboxInput) {
      const launch = launches.getStore()?.active;
      if (!launch || launch.run || options?.source !== 'extension') return false;
      launch.run = submit(text, { ...options, preflightResult(disposition) {
        if (disposition !== 'started') throw new Error('Goal did not start');
        launch.started();
      } }, launch.turn ?? input);
      return true;
    },
    async dispatch(text: string, options: Options, input?: MailboxInput) {
      const parsed = input?.kind === 'feedback' || input?.literal ? undefined : invocation(text);
      const command = parsed && session.extensionRunner.getCommand(parsed.name);
      if (!parsed || !command || !isTaskRegistration(command)) return submit(text, options, input);
      if (options.streamingBehavior || !parsed.task) throw new Error(`Use /${parsed.name} <task> in an idle conversation`);
      if (options.images?.length) throw new Error('Goal commands cannot include attachments');
      const launch: Launch = {
        original: text, task: parsed.task, started: () => options.preflightResult?.('started'),
        turn: input && 'turnId' in input ? input : undefined,
      };
      const owner: { active?: Launch } = { active: launch };
      try {
        await launches.run(owner, () => submit(`/${parsed.name} ${parsed.task}`, { ...options, preflightResult: undefined }, input));
        if (!launch.run) throw new Error('Goal did not start');
        await launch.run;
      } finally {
        delete owner.active;
      }
    },
  };
}

// Only project turns marked by the bundled command, never literal slash text.
export function goalContext<T extends { role: string; content?: unknown; piNGoal?: boolean }>(messages: T[]): T[] {
  if (!messages.some(message => message.piNGoal)) return messages;
  return messages.map(message => {
    if (message.role !== 'user' || !message.piNGoal || !Array.isArray(message.content)) return message;
    const [first, ...rest] = message.content;
    if (first?.type !== 'text') return message;
    const task = invocation(first.text)?.task;
    if (!task) return message;
    const { piNGoal, ...user } = message;
    return { ...user, content: [{ ...first, text: task }, ...rest] } as T;
  });
}
