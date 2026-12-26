// A tool has one caller until a receipt transfers the wait to the session.
// Only the transition winner may perform the corresponding side effect.
export type LaunchPolicy = 'steer' | 'window';
export type LogPolicy = 'inline' | 'keep-receipt' | 'keep-live' | 'publish' | 'discard';
type Phase = 'running' | 'detached' | 'returning' | 'draining' | 'reviewing' |
  'stopping' | 'stopping-review' | 'aborting' | 'closed';

export class ToolLifecycle {
  readonly policy: LaunchPolicy;
  private phase: Phase = 'running';

  constructor(policy: LaunchPolicy) { this.policy = policy; }

  get background() { return this.phase === 'detached' || this.phase === 'draining' || this.phase === 'reviewing'; }
  get transferred() { return this.background || this.phase === 'stopping' || this.phase === 'stopping-review'; }
  get running() { return this.phase === 'running'; }

  detach(reason: LaunchPolicy) {
    if (!this.running || this.policy !== reason) return false;
    this.phase = 'detached';
    return true;
  }

  // Seal the caller before any asynchronous cleanup. A steer that arrives
  // while children are draining cannot claim a finished foreground result.
  settle() {
    if (this.phase === 'running') {
      this.phase = 'returning';
      return 'inline';
    }
    if (this.phase === 'detached') {
      this.phase = 'draining';
      return 'deliver';
    }
    return 'discard';
  }

  // Child cleanup may outlive execution. A stop before review still owns the
  // receipt, while a stop during review releases unpublished placeholders.
  beginReview() {
    if (this.phase !== 'draining') return false;
    this.phase = 'reviewing';
    return true;
  }

  get logPolicy(): LogPolicy {
    switch (this.phase) {
      case 'returning': return 'inline';
      case 'stopping': return 'keep-receipt';
      case 'stopping-review': return 'keep-live';
      case 'reviewing': return 'publish';
      default: return 'discard';
    }
  }

  stop(source: 'caller' | 'job' | 'shutdown') {
    if (!(this.running && source !== 'job') && !(this.background && source !== 'caller')) return false;
    this.phase = this.running ? 'aborting' : this.phase === 'reviewing' ? 'stopping-review' : 'stopping';
    return true;
  }

  // A job stays stoppable during filtering and file I/O. No async work
  // may separate this decision from publication.
  close() {
    const terminal = this.phase;
    this.phase = 'closed';
    if (terminal === 'returning') return 'inline';
    if (terminal === 'draining' || terminal === 'reviewing') return 'deliver';
    if (terminal === 'stopping' || terminal === 'stopping-review') return 'stopped';
    if (terminal === 'aborting') return 'aborted';
    return 'discard';
  }
}
