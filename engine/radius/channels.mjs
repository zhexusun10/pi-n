// Radius pi-server.host.v6, HTTP subset. No Pi session protocol or Roam
// plugin dependencies. A link is confined to one owner and one loopback port.
import { request } from 'node:http';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const windowSize = 256 * 1024;
const allowedHeaders = new Set(['content-type', 'x-pi-n-request-id', 'x-pi-n-operation']);

function route(open, target) {
  const p = open.principal;
  if (open.kind !== 'http' || open.forward !== undefined || open.public_origin !== target.origin ||
      p?.kind !== 'user' || p.joining !== undefined || p.id !== target.user || p.organization_id !== target.org) return;
  const { method, path, headers } = open.request ?? {};
  if (typeof path !== 'string' || path.length > 8192 || !/^\/(?!\/)[!-~]*$/.test(path) ||
      path.includes('\\') || !Array.isArray(headers) || headers.length > 256) return;
  const name = path.split('?')[0];
  const api = name.startsWith('/api/');
  if (name.startsWith('/internal/') || name.startsWith('/ambient/') || name.startsWith('/_pi-roam/') ||
      (api && !/^\/api\/[a-z0-9_]+$/.test(name))) return;
  if (method !== (api && name !== '/api/events' ? 'POST' : 'GET')) return;
  const pass = { 'x-pi-n-relay': 'radius' };
  let origin;
  for (const pair of headers) {
    if (!Array.isArray(pair) || pair.length !== 2 || pair.some(v => typeof v !== 'string')) return;
    const key = pair[0].toLowerCase();
    if (key === 'origin') {
      if (origin !== undefined || pair[1] !== target.origin) return;
      origin = pair[1];
    }
    if (allowedHeaders.has(key)) {
      if (key in pass) return;
      pass[key] = pair[1];
    }
  }
  // No ambient cookie, forwarded host, bearer, length or hop-by-hop
  // framing crosses this boundary. Keep Rust's exact Host/Origin checks.
  if (method === 'POST' && (!origin || pass['content-type'] !== target.mediaType)) return;
  if (api) pass.origin = 'http://127.0.0.1:' + target.port;
  return { host: '127.0.0.1', port: target.port, method, path, headers: pass, agent: false };
}

function frame(id, type, payload) {
  const head = Buffer.alloc(18);
  head[0] = 2;
  head[1] = type;
  head.write(id.replaceAll('-', ''), 2, 'hex');
  return payload ? Buffer.concat([head, payload]) : head;
}

export function relayChannels(socket, target) {
  const channels = new Map();
  function send(data) {
    if (socket.readyState !== 1) return;
    if (socket.bufferedAmount > 16 * 1024 * 1024) return socket.terminate();
    socket.send(data);
  }
  const control = (type, id, fields) => send(JSON.stringify({ version: 2, type, connection_id: id, ...fields }));
  const refuse = (id, code = 1008) => control('connection_close', id, { code });

  function start(open, id) {
    const options = route(open, target);
    let available = open.window ?? windowSize;
    if (!options || channels.size >= 64 || !Number.isSafeInteger(available) || available <= 0) return refuse(id);
    let pending, response, ended = false, inputEnded = false, queued = 0, closed = false;
    const close = code => {
      if (closed) return;
      closed = true;
      channels.delete(id);
      upstream.destroy();
      if (code) refuse(id, code);
    };
    // One paused HTTP chunk at most per channel. Never buffer a whole
    // transcript, file, or the open-ended /api/events stream.
    const flush = () => {
      if (closed) return;
      while (pending?.length && available > 0) {
        const size = Math.min(pending.length, available, windowSize);
        send(frame(id, 1, pending.subarray(0, size)));
        pending = pending.subarray(size);
        available -= size;
      }
      if (pending?.length) response.pause();
      else if (ended) {
        send(frame(id, 3));
        close();
      } else response?.resume();
    };
    const upstream = request(options, res => {
      if (closed) return res.destroy();
      response = res;
      const headers = [['cache-control', 'no-store'], ['referrer-policy', 'no-referrer'],
        ['content-security-policy', "frame-ancestors https://radius.earendil.com"]];
      for (const [key, value] of Object.entries(res.headers)) {
        if (key === 'content-type' || key.startsWith('x-pi-n-')) headers.push([key, value]);
      }
      control('response', id, { status: res.statusCode, headers });
      res.on('error', () => close(1011));
      res.on('data', chunk => { pending = chunk; flush(); });
      res.on('end', () => { ended = true; flush(); });
    });
    upstream.on('error', () => close(1011));
    channels.set(id, {
      close,
      credit(bytes) {
        if (!Number.isSafeInteger(bytes) || bytes <= 0 || !Number.isSafeInteger(available + bytes)) return close(1008);
        available += bytes;
        flush();
      },
      data(type, bytes) {
        if (inputEnded) return close(1008);
        if (type === 3 && !bytes.length) {
          inputEnded = true;
          upstream.end();
          return;
        }
        if (type !== 1 || options.method !== 'POST' || (queued += bytes.length) > 4 * windowSize) return close(1008);
        if (bytes.length) upstream.write(bytes, () => {
          queued -= bytes.length;
          if (!closed) control('credit', id, { bytes: bytes.length });
        });
      },
    });
  }

  return {
    receive(data, binary) {
      if (binary) {
        if (data.length < 18 || data[0] !== 2) throw Error('Invalid Radius frame');
        const hex = data.toString('hex', 2, 18);
        const id = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
        channels.get(id)?.data(data[1], data.subarray(18));
        return;
      }
      if (data.length > 16384) throw Error('Oversized Radius control');
      const message = JSON.parse(data.toString());
      if (message.version !== 2) throw Error('Invalid Radius protocol');
      if (message.type === 'ping') return control('pong');
      if (message.type === 'pong') return;
      const id = message.connection_id;
      if (typeof id !== 'string' || !uuid.test(id)) throw Error('Invalid Radius channel');
      switch (message.type) {
        case 'connection_open':
          if (channels.has(id)) throw Error('Duplicate Radius channel');
          try { start(message, id); } catch { refuse(id); }
          break;
        case 'credit': channels.get(id)?.credit(message.bytes); break;
        case 'connection_close': channels.get(id)?.close(); break;
      }
    },
    close() { for (const channel of channels.values()) channel.close(); },
  };
}
