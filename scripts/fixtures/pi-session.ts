// Exercise the same explicit session boundary as the CLI. Upstream's harness
// creates and subscribes an independent SDK observer before returning, so
// record the Piⁿ-facing events through a separate, pre-bind subscriber.
import { createHarness as createSdkHarness, type Harness, type HarnessOptions } from '../../pi/packages/coding-agent/test/suite/harness.ts';
import { bindHostSession, type HostBinding } from '../../engine/host-session.ts';
import type { AgentSessionEvent } from '../../engine/pi-compat.ts';

export * from '../../pi/packages/coding-agent/test/suite/harness.ts';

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
  } satisfies Harness;
}
