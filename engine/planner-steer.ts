/** Planner delivery belongs to the queued message, not to its editable
 * text. Keep the ID for session replay but omit it from provider input. */
export function plannerSteerContext<T extends { role: string }>(messages: T[]): T[] {
  return messages.map(message => {
    if (message.role !== 'user' || !('piNPlannerSteerId' in message)) return message;
    const user = { ...message };
    Reflect.deleteProperty(user, 'piNPlannerSteerId');
    return user;
  });
}
