// Radius owns the space occupied by its header and phone controls. Only
// layout and lifecycle notifications cross this boundary, never commands.
export function installRadiusShell() {
  if (window.parent === window || location.protocol !== 'https:') return;
  const shell = 'https://radius.earendil.com';
  const send = (message: object) => window.parent.postMessage({ channel: 'pi-host', message }, shell);
  const root = document.documentElement;
  // Keep navigation available while the shell negotiates its insets.
  root.dataset.radiusShell = '';
  const length = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : 0;
  let sequence = 0, visiting = true, accepted = false, pending = false;
  let frame = 0;
  let departure: MessagePort | undefined;
  function scheduleReady() {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        send({ kind: 'ready', version: 1, sequence });
        pending = false;
      });
    });
  }
  window.addEventListener('message', event => {
    if (!visiting || event.source !== window.parent || event.origin !== shell || event.data?.channel !== 'pi-host') return;
    const message = event.data.message;
    if (message?.version !== 1 || (message.kind !== 'hello' && !(accepted && message.kind === 'values')) ||
        !Number.isSafeInteger(message.sequence) || message.sequence < 1) return;
    // Each greeting needs a reply, but only newer values can change layout.
    if (message.kind === 'hello') {
      if (event.ports.length === 1) {
        departure?.close();
        departure = event.ports[0];
      }
      accepted = pending = true;
    }
    const newer = message.sequence > sequence;
    if (pending && (message.kind === 'hello' || newer)) scheduleReady();
    if (!newer) return;
    sequence = message.sequence;
    const { titlebarArea: area, insets: inset, regions, linkBase } = message.values ?? {};
    const top = Math.min(160, Math.max(length(inset?.top), length(area?.y) + length(area?.height)));
    root.style.setProperty('--radius-top', top + 'px');

    // pi-host v1 reserves 32px for navigation plus an 8px gap immediately
    // before the phone switcher. Without that reservation use the edge tab.
    const sharedBar = typeof linkBase === 'string' && !/[?#]/.test(linkBase) &&
      URL.canParse(linkBase) && new URL(linkBase).origin === shell;
    const switcher = sharedBar && Array.isArray(regions)
      ? regions.find(region => region?.id === 'pi-phone-switcher') : undefined;
    const x = length(switcher?.x) - 40;
    const y = length(switcher?.y) + length(switcher?.height) / 2 - 16;
    const reserved = x >= length(inset?.left) && x + 40 <= window.innerWidth && y >= 0 && y + 32 <= top;
    root.toggleAttribute('data-radius-phone-menu', reserved);
    if (reserved) {
      root.style.setProperty('--radius-menu-x', x + 'px');
      root.style.setProperty('--radius-menu-y', y + 'px');
    }
    for (const edge of ['left', 'bottom', 'right']) {
      root.style.setProperty('--radius-' + edge, Math.min(120, length(inset?.[edge])) + 'px');
    }
  });
  const hello = () => send({ kind: 'hello', version: 1, appearance: 'system' });
  window.addEventListener('pagehide', () => {
    visiting = accepted = pending = false;
    cancelAnimationFrame(frame);
    // The departing frame's window may already be gone when the host receives this.
    departure?.postMessage({ channel: 'pi-host', message: { kind: 'bye', version: 1 } });
  });
  window.addEventListener('pageshow', event => {
    if (event.persisted) { visiting = true; hello(); }
  });
  hello();
}
