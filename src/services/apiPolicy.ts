import { COMMAND_CONTRACTS } from './apiContract.generated.ts';
import type { ApiContract } from './apiTypes';

// The empty key means omission, never an explicit value or a fallback.
// Only own properties can select a command or operation.
const contracts = new Map(Object.entries(COMMAND_CONTRACTS).map(([command, entries]) =>
  [command, new Map<string, ApiContract>(Object.entries(entries))] as const));

export function findContract(command: string, body: Record<string, unknown>): ApiContract | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return;
  const entries = contracts.get(command);
  if (!Object.hasOwn(body, 'operation')) return entries?.get('');
  const name = body.operation;
  return typeof name === 'string' && name ? entries?.get(name) : undefined;
}
