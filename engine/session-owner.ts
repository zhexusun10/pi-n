// Pi gives extensions a manager. Only the session host can index the owning
// session, and disposing an old owner cannot erase a later binding.
import type { AgentSession } from './pi-compat.ts';

const owners = new WeakMap<object, AgentSession>();

export function sessionFor(manager: object | undefined) {
  return manager && owners.get(manager);
}

export function indexSession(session: AgentSession) {
  const manager = session.sessionManager;
  owners.set(manager, session);
  return () => {
    if (owners.get(manager) === session) owners.delete(manager);
  };
}
