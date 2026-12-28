import { mkdirSync } from 'node:fs';
import { openAcpTranscriptWriter } from '../pi-history-compat.ts';

// Runtime owns Planner context, graph
// history, and all worker sessions in its own per-conversation store.
async function transcript(session, { message, images }, piNAcpMessageId) {
  const { plannerDirectory, plannerFile, cwd, id } = session.options;
  mkdirSync(plannerDirectory, { recursive: true, mode: 0o700 });
  const history = await openAcpTranscriptWriter(plannerFile, { cwd, id, directory: plannerDirectory });
  history.appendModelChange(session.model.provider, session.model.id);
  history.appendThinkingLevelChange(session.thinking);
  history.appendMessage({ role: 'user', content: [{ type: 'text', text: message }, ...images], timestamp: Date.now(), piNAcpMessageId });
  session.options.plannerFile = history.file;
  return history;
}

function record(history, event, turn, v2) {
  if (event.type === 'message_end') {
    const message = event.message;
    if (message.role === 'assistant') {
      const content = message.content.filter(Boolean);
      if (content.length) history.appendMessage({ ...message, content, piNAcpMessageId: v2 ? turn.messageId : undefined });
    } else if (message.role === 'toolResult' && message.piNResultBody) {
      history.appendMessage(message);
    }
  } else if (event.type === 'tool_execution_end') {
    // The native display stream keeps the body on the execution event, not
    // the duplicate Pi message. Nested calls have no assistant block at all.
    const { toolCallId, toolName, result, isError, durationMs } = event;
    appendResult(history, turn.calls.get(toolCallId), { toolCallId, toolName, isError, durationMs,
      content: result?.content ?? [], details: result?.details });
  }
}

function appendResult(history, call, result) {
  history.appendMessage({ role: 'toolResult', timestamp: Date.now(), ...result,
    ...(call?.parentToolCallId && { parentToolCallId: call.parentToolCallId,
      piNAcpArguments: call.rawInput, argsTruncated: call.argsTruncated }) });
}

function finishPlannerCalls(turn) {
  for (const call of turn.calls.values()) {
    // A pending argument stream is not evidence of execution.
    if (call.started) appendResult(turn.history, call, {
      toolCallId: call.toolCallId, toolName: call.name, isError: true, content: [],
      piNAcpCancelled: turn.cancellation.signal.aborted,
    });
  }
}

function publishPlan(session, turn, { phase, nodes }) {
  const interrupted = phase === 'failed' || phase === 'cancelled';
  const unfinished = interrupted && session.options.v2 ? 'cancelled' : 'pending';
  const entries = nodes.map(({ id, status }) => {
    const running = status === 'running';
    return { content: id + ' · ' + (running && interrupted ? 'interrupted' : status), priority: 'medium',
      status: status === 'completed' ? 'completed' : running && !interrupted ? 'in_progress' : unfinished };
  });
  entries.push({ content: 'Compile · ' + phase, priority: 'high',
    status: phase === 'completed' ? 'completed' : interrupted ? unfinished : 'in_progress' });
  turn.activePlan = phase === 'completed' || interrupted ? undefined : nodes;
  return session.update(session.options.v2
    ? { sessionUpdate: 'plan_update', plan: { type: 'items', planId: 'compile', entries } }
    : { sessionUpdate: 'plan', entries });
}

export async function finishPlannerTurn(session, turn) {
  // Cancellation and unexpected EOF can both cut the native stream short.
  if (turn.activePlan) {
    const phase = turn.cancellation.signal.aborted ? 'cancelled' : 'failed';
    await publishPlan(session, turn, { phase, nodes: turn.activePlan }).catch(() => {});
  }
  finishPlannerCalls(turn);
}

export async function plannerEvent(session, input, turn, event) {
  if (event.type === 'started') {
    turn.history = await transcript(session, input, turn.userMessageId);
    return;
  }
  if (event.type === 'progress') return publishPlan(session, turn, event);
  record(turn.history, event, turn, session.options.v2);
  for (const update of turn.updates(session.cwd, event)) await session.update(update);
}
