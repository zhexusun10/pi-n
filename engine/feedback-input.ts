// Turn and feedback receipts are private session evidence. Never inspect, strip or reconstruct
// the user's text: even a verbatim copy of a control token is ordinary input.
import { SESSION } from './contracts/execution.generated.ts';

export function feedbackInputContext<T extends { role: string }>(messages: T[]): T[] {
  return messages.map(message => {
    if (message.role !== 'user' || (!(SESSION.feedbackId in message) && !(SESSION.turnId in message))) return message;
    const user = { ...message };
    Reflect.deleteProperty(user, SESSION.feedbackId);
    Reflect.deleteProperty(user, SESSION.turnId);
    return user;
  });
}
