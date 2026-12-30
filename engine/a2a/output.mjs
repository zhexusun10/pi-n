// Model-facing projection only. The CLI and protocol keep the validated wire objects.
const text = value => value?.parts?.map(part => part.text).join('') ?? '';
const string = value => typeof value === 'string' ? value : undefined;
const state = status => status.state.replace(/^TASK_STATE_/, '').toLowerCase();

function taskFields(task) {
  return { taskId: task.id ?? task.taskId, contextId: task.contextId, state: state(task.status) };
}

export function projectReply(action, result) {
  if (action === 'list') return { output: JSON.stringify(result) };
  if (action === 'card') {
    const skills = Array.isArray(result.skills) ? result.skills.map(skill => ({
      id: string(skill?.id), name: string(skill?.name), description: string(skill?.description),
    })) : [];
    return { output: JSON.stringify({ name: string(result.name), description: string(result.description),
      streaming: result.capabilities?.streaming === true, skills }) };
  }
  if (action === 'tasks') {
    return { output: JSON.stringify(result.tasks.map(taskFields)), nextPageToken: result.nextPageToken || undefined };
  }
  if (result.message) {
    const { taskId, contextId } = result.message;
    return { taskId, contextId, output: text(result.message) };
  }
  const task = result.task ?? result;
  const message = text(task.status.message);
  const answer = action === 'cancel' ? '' : task.artifacts?.map(text).join('\n\n') ?? '';
  // Bash keeps the tail. On unfinished or failed tasks the status can be
  // a question or recovery instruction, not a preamble to the partial work.
  const fields = taskFields(task);
  const parts = fields.state === 'completed' ? [message, answer] : [answer, message];
  return { ...fields, output: message === answer ? answer : parts.filter(Boolean).join('\n\n') };
}

// The final GetTask contains the assembled artifacts. Do not repeat their
// chunks or the initial snapshot's history in progress updates.
export function projectProgress(event) {
  const task = event.task ?? event.statusUpdate;
  if (task) return { ...taskFields(task), output: text(task.status.message) };
}
