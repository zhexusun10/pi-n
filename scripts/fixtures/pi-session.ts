// Exercise the same explicit session boundary as the CLI. Upstream's harness
// creates and subscribes an independent SDK observer before returning, so
// record the Piⁿ-facing events through a separate, pre-bind subscriber.
import { rmSync } from 'node:fs';
import { createHarness as createSdkHarness, type Harness, type HarnessOptions } from '../../pi/packages/coding-agent/test/suite/harness.ts';
import { bindHostSession, type HostBinding } from '../../engine/host-session.ts';
import type { AgentSessionEvent } from '../../engine/pi-compat.ts';

export * from '../../pi/packages/coding-agent/test/suite/harness.ts';

// fs.rmSync's maxRetries does not retry the EPERM Windows raises while a
// just-closed child still holds the directory; poll briefly for it to exit.
function removeTempDir(path: string) {
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      rmSync(path, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (Date.now() >= deadline || !code || !['EPERM', 'EBUSY', 'ENOTEMPTY'].includes(code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

export async function createHarness({ host, ...options }: HarnessOptions & { host?: HostBinding } = {}): Promise<Harness> {
  const harness = await createSdkHarness(options);
  bindHostSession(harness.session, host);
  const events: AgentSessionEvent[] = [];
  harness.session.subscribe(event => { events.push(event); });
  return {
    ...harness, events,
    eventsOfType<T extends AgentSessionEvent['type']>(type: T) {
      return events.filter((event): event is Extract<AgentSessionEvent, { type: T }> => event.type === type);
    },
    // Windows can keep a handle or child cwd in the session directory for a
    // moment after dispose; retry the recursive removal instead of failing the
    // test's cleanup hook with a transient EPERM.
    cleanup() {
      harness.session.dispose();
      harness.faux.unregister();
      removeTempDir(harness.tempDir);
    },
  } satisfies Harness;
}
