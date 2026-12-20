// A tool has one caller until a receipt transfers the wait to the session.
// Only the transition winner may perform the corresponding side effect.
export type LaunchPolicy = 'steer' | 'window';
type Phase = 'running' | 'detached' | 'returning' | 'delivering' | 'stopping' | 'aborting' | 'closed';

export class ToolLifecycle {
  readonly policy: LaunchPolicy;
  private phase: Phase = 'running';

  constructor(policy: LaunchPolicy) { this.policy = policy; }

  get background() { return this.phase === 'detached' || this.phase === 'delivering'; }
  get transferred() { return this.background || this.phase === 'stopping'; }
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
      this.phase = 'delivering';
      return 'deliver';
    }
    return 'discard';
  }

  stop(source: 'caller' | 'job' | 'shutdown') {
    if (!(this.running && source !== 'job') && !(this.background && source !== 'caller')) return false;
    this.phase = this.running ? 'aborting' : 'stopping';
    return true;
  }

  // A job stays stoppable during filtering and file I/O. No async work
  // may separate this decision from publication.
  close() {
    const terminal = this.phase;
    this.phase = 'closed';
    if (terminal === 'returning') return 'inline';
    if (terminal === 'delivering') return 'deliver';
    if (terminal === 'stopping') return 'stopped';
    if (terminal === 'aborting') return 'aborted';
    return 'discard';
  }
}
