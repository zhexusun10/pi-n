import { randomUUID } from 'node:crypto';
import { BROWSER_API_MEDIA_TYPE } from '../../src/services/apiContract.generated.ts';
import { findContract } from '../../src/services/apiPolicy.ts';

// Stateless loopback client for native fixtures. No browser globals, shared
// epoch across backend restarts, or automatic re-dispatch after a lost reply.
export async function apiPost(port: number | string, command: string, body: Record<string, unknown> = {}, signal?: AbortSignal) {
  const policy = findContract(command, body)?.policy;
  if (!policy) throw new Error('Invalid operation: ' + command);
  const base = 'http://127.0.0.1:' + port + '/api/';
  const headers: Record<string, string> = { 'Content-Type': BROWSER_API_MEDIA_TYPE, 'X-Pi-N-Request-Id': randomUUID() };
  const payload = JSON.stringify(body);
  if (policy.identity === 'connectionToken') {
    const probe = await fetch(base + 'operation_epoch', { method: 'POST', headers, body: '{}', signal });
    const epoch = probe.headers.get('X-Pi-N-Instance');
    await probe.body?.cancel();
    if (!probe.ok || !epoch) throw new Error('Cannot identify backend: ' + probe.status);
    headers['X-Pi-N-Request-Id'] = randomUUID();
    headers['X-Pi-N-Operation'] = epoch + ':' + Date.now() + ':' + randomUUID();
  }
  return fetch(base + command, { method: 'POST', headers, body: payload, signal });
}
