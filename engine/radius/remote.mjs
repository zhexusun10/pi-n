import { RadiusSettings } from './settings.mjs';
import { readFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket from 'ws';
import { relayChannels } from './channels.mjs';

const gateway = 'https://radius.pi.dev';
const shell = 'https://radius.earendil.com';
const off = { enabled: false, status: 'off' };

// Only this adapter knows about Pi credentials. Use the built-in provider
// without project/model overrides, API keys or a second token store.
export function radiusToken(adapter, disabled, signal) {
  if (disabled().has('radius')) return;
  return adapter.withRuntime({ modelsPath: null, refreshOnCreate: false, signal }, async runtime => {
    if ((await runtime.checkAuth('radius', { signal }))?.type !== 'oauth') return;
    const result = await runtime.getAuth('radius', { signal });
    if (result?.source === 'OAuth') return result.auth.apiKey;
  });
}

async function identify(token, signal) {
  const response = await fetch(gateway + '/v1/context', {
    redirect: 'error', signal, headers: { authorization: 'Bearer ' + token },
  });
  if (response.status === 401 || response.status === 403) return;
  if (!response.ok) throw Error('Radius unavailable');
  const { actor, organization } = await response.json();
  const user = actor?.principal_id, org = organization?.id;
  if (typeof user !== 'string' || !user || typeof org !== 'string' || !org) return;
  return { user, org };
}

export function radiusHostUrl(id, host = hostname(), replace = true) {
  // Radius caps the complete display name at 63 Unicode characters.
  const name = Array.from('Piⁿ - ' + host.trim()).slice(0, 63).join('').trimEnd();
  const url = new URL('/v1/servers/' + id + '/connect', gateway);
  url.protocol = 'wss:';
  // The v6 handshake requires a join prefix; this host offers no invites.
  url.search = new URLSearchParams({ name, bridge: 'pi-host', channel_tickets: '1',
    join_prefix: '/_pi-roam/invite/' });
  if (replace) url.searchParams.set('replace', '1');
  return url;
}

function dial(id, token, replace) {
  return new WebSocket(radiusHostUrl(id, hostname(), replace), 'pi-server.host.v6', {
    headers: { authorization: 'Bearer ' + token }, followRedirects: false,
    handshakeTimeout: 10000, perMessageDeflate: false, maxPayload: 1024 * 1024,
  });
}

function host(socket, target, signal, online) {
  return new Promise(resolve => {
    let origin, channels, timer, rejection, heard = Date.now();
    const stop = () => {
      clearInterval(timer);
      channels?.close();
      channels = undefined;
      socket.terminate();
    };
    signal.addEventListener('abort', stop, { once: true });
    socket.on('unexpected-response', (_, response) => {
      if (response.statusCode === 409) rejection = 'replaced';
      else if ([401, 403].includes(response.statusCode)) rejection = 'denied';
      else if (response.statusCode !== 429 && response.statusCode < 500) rejection = 'failed';
      response.destroy();
      stop();
    });
    socket.on('upgrade', response => { origin = response.headers['x-radius-origin']; });
    socket.on('open', () => {
      if (signal.aborted) return stop();
      if (!URL.canParse(origin) || new URL(origin).protocol !== 'https:' ||
          new URL(origin).origin !== origin || socket.protocol !== 'pi-server.host.v6') {
        rejection = 'failed';
        return stop();
      }
      channels = relayChannels(socket, { ...target, origin });
      timer = setInterval(() => {
        if (Date.now() - heard > 60000) return stop();
        if (socket.readyState === WebSocket.OPEN) socket.send('{"version":2,"type":"ping"}');
      }, 20000);
      online();
    });
    socket.on('message', (data, binary) => {
      if (!channels || signal.aborted) return;
      heard = Date.now();
      try { channels.receive(data, binary); }
      catch { stop(); }
    });
    socket.on('error', stop);
    socket.once('close', (code, reason) => {
      signal.removeEventListener('abort', stop);
      clearInterval(timer);
      channels?.close();
      resolve(code === 1012 && reason.toString() === 'Server host replaced' ? 'replaced' : rejection);
    });
  });
}

// A preference is not a live authorization. Shutdown and sign-in changes
// revoke every channel immediately, without altering the user's switch.
export class RadiusAccess {
  #active;
  #build;
  #view = off;
  #settings;
  #workbench;
  #changing = false;

  constructor(token, { workbench, identity = identify, connect = dial,
    build = () => readFile(new URL('../../dist/api-media-type.txt', import.meta.url), 'utf8') }) {
    const { port, mediaType, settings } = workbench;
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !mediaType || !settings) throw Error('Invalid workbench');
    this.#workbench = { port, mediaType };
    this.#settings = new RadiusSettings(settings);
    this.#build = build;
    this.token = token;
    this.identity = identity;
    this.connect = connect;
    this.#resume();
  }

  view() { return this.#view; }

  stop() {
    this.#active?.abort();
    this.#active = undefined;
    this.#view = this.#settings.enabled ? { enabled: true, status: 'login' } : off;
  }

  credentialsChanging(changing) {
    this.#changing = changing;
    this.stop();
    this.#resume();
  }

  configure(enabled) {
    this.#settings.setEnabled(enabled);
    if (!enabled) this.stop();
    else this.#resume();
    return this.view();
  }

  #resume() {
    if (!this.#settings.enabled || this.#active) return;
    if (this.#changing) return this.stop();
    const controller = this.#active = new AbortController();
    this.#view = { enabled: true, status: 'connecting' };
    void this.#run(controller.signal).catch(() => {
      if (controller.signal.aborted) return;
      this.#active = undefined;
      this.#view = { enabled: true, status: 'failed' };
    });
  }

  async #run(signal) {
    let delay = 1000, displaced;
    while (!signal.aborted) {
      let reason = 'retrying';
      try {
        const built = await this.#build().catch(() => '');
        signal.throwIfAborted();
        if (built.trim() !== this.#workbench.mediaType) reason = 'build';
        else {
          const timeout = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
          const token = await this.token(timeout);
          const owner = token && await this.identity(token, timeout);
          timeout.throwIfAborted();
          if (!owner) reason = 'login';
          else {
            const id = this.#settings.serverId(owner);
            const url = shell + '/pi/' + encodeURIComponent(owner.org) + '/' + id;
            // Reclaim a stale connection after network loss, but never evict
            // a newer host on each retry. Wait until it releases this ID.
            const socket = this.connect(id, token, id !== displaced);
            const rejection = await host(socket, { ...this.#workbench, ...owner }, signal, () => {
              displaced = undefined;
              delay = 1000;
              this.#view = { enabled: true, status: 'online', url };
            });
            if (rejection === 'replaced') displaced = id;
            else if (rejection) reason = rejection;
          }
        }
      } catch {
        // Network and token refresh can both fail during startup or wake.
        // Never propagate upstream errors containing credentials to the UI.
      }
      if (signal.aborted) return;
      this.#view = { enabled: true, status: reason };
      await sleep(reason === 'retrying' ? delay : 30000, undefined, { signal });
      delay = Math.min(30000, delay * 2);
    }
  }
}
