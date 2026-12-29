// Decode the private Piⁿ envelope exactly once, before Pi sees any text.
// Native RPC and peer transports do not enable this adapter.
import { EXECUTION, type PlannerContext } from './contracts/execution.generated.ts';
import { isQueueRequestId } from './contracts/planner-steer.ts';

type Grammar = typeof EXECUTION.commands;
type Fields = { text: string; flag: boolean; uuid: string; object: Record<string, unknown>;
  note: string; queueId: string | null };
type MailboxFrame = {
  [Kind in keyof Grammar]: { kind: Kind } & {
    [Key in keyof Grammar[Kind]]: Fields[Grammar[Kind][Key] & keyof Fields]
  }
}[keyof Grammar];
export type MailboxInput = Extract<MailboxFrame, { kind: 'text' | 'nodeTurn' | 'plannerTurn' | 'mergerTurn' | 'queue' | 'feedback' }> & {
  plannerContext?: PlannerContext;
};
export type MailboxAction = Extract<MailboxFrame, { kind: 'send' | 'withdraw' }>;

export function isHomeControl(frame: MailboxFrame | undefined) {
  return frame?.kind === 'reserveInput' || frame?.kind === 'rollbackInput' ||
    frame?.kind === 'promoteInput' || frame?.kind === 'refresh';
}

// JSON.parse has already checked the grammar, but silently overwrites duplicate
// properties. Check keys (including escapes) without interpreting text values.
function uniqueKeys(json: string) {
  const stack: Set<string>[] = [];
  for (let i = 0; i < json.length; i++) {
    if (json[i] === '{') stack.push(new Set());
    else if (json[i] === '}') stack.pop();
    else if (json[i] === '"') {
      const start = i++;
      while (json[i] !== '"') {
        if (json[i] === '\\') i++;
        i++;
      }
      let j = i + 1;
      while (j < json.length && /\s/.test(json[j])) j++;
      if (json[j] !== ':') continue;
      const key = JSON.parse(json.slice(start, i + 1));
      const keys = stack.at(-1)!;
      if (keys.has(key)) return false;
      keys.add(key);
    }
  }
  return true;
}

const valid: { [K in keyof Fields]: (value: unknown) => boolean } = {
  text: value => typeof value === 'string',
  flag: value => typeof value === 'boolean',
  uuid: isQueueRequestId,
  queueId: value => value === null || isQueueRequestId(value),
  note: value => typeof value === 'string' && !!value.trim(),
  object: value => !!value && typeof value === 'object' && !Array.isArray(value),
};

export function decodeMailboxFrame(text: string): MailboxFrame | undefined {
  if (!text.startsWith(EXECUTION.reserved)) return;
  if (!text.startsWith(EXECUTION.prefix)) throw new Error('Unsupported Piⁿ execution protocol');
  const json = text.slice(EXECUTION.prefix.length);
  const frame = JSON.parse(json);
  const kind = frame?.kind;
  if (typeof kind === 'string' && Object.hasOwn(EXECUTION.commands, kind)) {
    const fields = Object.entries(EXECUTION.commands[kind as keyof Grammar]) as [string, keyof Fields][];
    if (Object.keys(frame).length === fields.length + 1 &&
        fields.every(([name, type]) => Object.hasOwn(frame, name) && valid[type](frame[name])) &&
        uniqueKeys(json)) return frame;
  }
  throw new Error(kind === 'queue' ? 'Invalid Pi queue receipt' : 'Invalid Pi mailbox frame');
}
