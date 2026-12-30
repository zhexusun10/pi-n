// One flat tool for providers that cannot express conditional required fields.
// Check the same contract before Pi asks for approval and at the client boundary.
const task = { required: ['agent', 'taskId'], optional: ['contextId'] };
const actions = {
  list: { required: [], optional: [] },
  card: { required: ['agent'], optional: [] },
  send: { required: ['agent', 'text'], optional: ['taskId', 'contextId', 'messageId', 'returnImmediately'] },
  tasks: { required: ['agent'], optional: ['contextId', 'pageToken'] },
  get: task, cancel: task, subscribe: task,
};

export const actionNames = Object.keys(actions);

export function validateRequest(request) {
  const action = request?.action;
  if (typeof action !== 'string' || !Object.hasOwn(actions, action)) throw new Error('Unknown A2A action');
  const { required, optional } = actions[action];
  for (const key of required) {
    if (request[key] == null) throw new Error(`A2A ${action}: ${key} is required`);
  }
  for (const [key, value] of Object.entries(request)) {
    // Pi drops nulls for omitted optional fields during schema validation.
    if (key === 'action' || value == null) continue;
    if (!required.includes(key) && !optional.includes(key)) {
      throw new Error(`A2A ${action}: unexpected parameter ${key}`);
    }
    if (key === 'returnImmediately') {
      if (typeof value !== 'boolean') throw new Error('A2A send: returnImmediately must be boolean');
    } else if (typeof value !== 'string' || !value.trim()) {
      throw new Error(`A2A ${action}: expected a nonempty ${key}`);
    }
  }
  return request;
}
