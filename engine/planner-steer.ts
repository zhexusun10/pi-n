import { SESSION, type PlannerContext } from './contracts/execution.generated.ts';

// Run after goal expansion. The saved message, display text and queue label
// keep the user's words. Only a provider copy receives the host's guidance.
const field = SESSION.plannerContext.field;
export function plannerModelContext<T extends { role: string; content?: unknown; [field]?: PlannerContext }>(messages: T[]): T[] {
  return messages.map(message => {
    if (message.role !== 'user' || !(SESSION.plannerId in message || field in message)) return message;
    const user = { ...message };
    delete user[field];
    Reflect.deleteProperty(user, SESSION.plannerId);
    const context = message[field];
    if (!(field in message) || (context?.kind === 'review' && Object.keys(context).length === 1)) return user;
    if (context?.kind !== 'rework' || Object.keys(context).length !== 2 || typeof context.note !== 'string' || !context.note.trim()) {
      throw new Error('Unsupported Planner message context');
    }
    const prefix = context.note + '\n\n';
    if (typeof user.content === 'string') user.content = prefix + user.content;
    else if (Array.isArray(user.content)) {
      const [first, ...rest] = user.content;
      user.content = first?.type === 'text' && typeof first.text === 'string'
        ? [{ ...first, text: prefix + first.text }, ...rest]
        : [{ type: 'text', text: context.note }, ...user.content];
    } else throw new Error('Unsupported Planner user content');
    return user;
  });
}
