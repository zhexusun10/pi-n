export class ExecutionTurn {
  cancellation = new AbortController();
  settled = Promise.withResolvers();
  // Mirror the native run_turn background hold: the turn stays open while jobs
  // are pending or a wake is in flight, across agent_settled and wake turns.
  bgPending = false;
  bgWaking = false;
  bgDeliveryFailed = false;
  bgStorageFailed = false;
  agentSettled = false;
  settledAborted = false;
  toolFailed = false;
  providerFailed = false;

  get backgroundActive() { return this.bgPending || this.bgWaking; }

  holdsBackground() {
    const failed = this.settledAborted || this.bgDeliveryFailed || this.providerFailed || this.last?.stopReason === 'error';
    return this.bgWaking || (this.bgPending && !failed);
  }

  maybeSettle() {
    // Pi's abort targets the agent loop, not a detached shell. A cancelled
    // job must go through worker shutdown, even if its launch raced abort.
    if (this.cancellation.signal.aborted && this.backgroundActive) this.settled.resolve(true);
    else if (this.agentSettled && !this.holdsBackground()) this.settled.resolve(this.settledAborted);
  }

  observe(event) {
    const { type, message } = event;
    if (type === 'pi_n_bash_jobs') {
      this.bgPending = event.pending != 0;
      this.bgWaking = event.waking === true;
      // A later successful wake cannot recover a different job's lost result.
      this.bgDeliveryFailed ||= event.failed === true;
      this.bgStorageFailed ||= event.storageFailed === true;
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
