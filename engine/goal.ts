import { bundled } from './extension-manifest.mjs';

export const bundledGoalRail: string = bundled.goal.path;

// Keep the durable Planner prefix in its normal place so edits and history
// can strip it just like any other follow-up. Only dispatch the exact note.
const rework = "Modifying the task of a node marked completed or awaiting_integration re-runs that node in a fresh session and invalidates all its downstream dependents (they re-run their previous tasks with the updated dependencies' workspace states); unrelated branches keep their work.\n\n";

const sharedRework = rework.replace(' or awaiting_integration', '').replace(" with the updated dependencies' workspace states", '');

export function goalTask(text: string, planner: boolean): string | undefined {
  const prefix = planner ? [rework, sharedRework].find(note => text.startsWith(note)) ?? '' : '';
  const instruction = text.slice(prefix.length);
  if (!/^\/goal(?:\s|$)/.test(instruction)) return undefined;
  const task = instruction.slice('/goal'.length).trim();
  return task && prefix + task;
}

// Only project turns marked by the bundled command, never literal slash text.
export function goalContext<T extends { role: string; content?: unknown; piNGoal?: boolean }>(messages: T[]): T[] {
  if (!messages.some(message => message.piNGoal)) return messages;
  return messages.map(message => {
    if (message.role !== 'user' || !message.piNGoal || !Array.isArray(message.content)) return message;
    const [first, ...rest] = message.content;
    if (first?.type !== 'text') return message;
    const task = goalTask(first.text, true);
    if (!task) return message;
    const { piNGoal, ...user } = message;
    return { ...user, content: [{ ...first, text: task }, ...rest] } as T;
  });
}
