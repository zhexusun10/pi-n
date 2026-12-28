export class ExecutionTurn {
  cancellation = new AbortController();
  settled = Promise.withResolvers();
  // Mirror the native run_turn background hold: the turn stays open while jobs
  // are pending or a wake is in flight, across agent_settled and wake turns.
  bgPending = false;
  bgWaking = false;
  agentSettled = false;
  settledAborted = false;
  toolFailed = false;
  providerFailed = false;

  holdsBackground() {
    const failed = this.settledAborted || this.providerFailed || this.last?.stopReason === 'error';
    return this.bgWaking || (this.bgPending && !failed);
  }

  maybeSettle() {
    if (this.agentSettled && !this.holdsBackground()) this.settled.resolve(this.settledAborted);
  }

  observe(event) {
    const { type, message } = event;
    if (type === 'pi_n_bash_jobs') {
      this.bgPending = event.pending != 0;
      this.bgWaking = event.waking === true;
      this.maybeSettle();
      return;
    }
    if (type === 'agent_start') {
      this.agentSettled = false;
      this.last = undefined;
    }
    if (type === 'error') this.providerFailed = true;
    // A failed provider can end a turn without closing the streamed
    // assistant message. Never reuse an earlier answer in that case.
    if (type === 'turn_end' || type === 'agent_end') {
      const final = type === 'turn_end' ? message : event.messages?.findLast(m => m.role === 'assistant');
      if (final?.stopReason === 'error' || final?.stopReason === 'aborted') this.last = final;
    }
    if (type === 'message_end' && message.role === 'assistant') {
      this.last = message;
      this.providerFailed = false;
    } else if (type === 'tool_execution_end') {
      if (this.last?.stopReason === 'stop') this.last = undefined;
      this.toolFailed ||= event.isError === true;
    } else if (type === 'agent_settled') {
      this.agentSettled = true;
      this.settledAborted = event.aborted;
      this.maybeSettle();
    }
  }
}
