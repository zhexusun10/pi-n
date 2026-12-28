// Mount extension components inside the existing Pi session. Pi renders each
// surface and dispatches keys. The workbench keeps its text editor and dialogs.
import { Container, FooterDataProvider, type AgentSession, type ExtensionUIContext as UI, type PiKeybindings,
  type Component, type OverlayHandle } from './pi-compat.ts';
import { createSessionScreen, type Area } from './virtual-terminal.ts';

type Screen = ReturnType<typeof createSessionScreen>;
type SurfaceMethods = Pick<UI, 'setStatus' | 'setWidget' | 'setHeader' | 'setFooter' | 'custom'>;
type Mounted = Component & { dispose?(): void };
type Listener = Parameters<UI['onTerminalInput']>[0];

function dispose(component?: Mounted) {
  try { component?.dispose?.(); } catch { /* Pi isolates extension cleanup errors. */ }
}

export function createSessionTui(session: AgentSession, ui: Pick<UI, 'notify' | 'theme' | 'setStatus' | 'setWidget'>,
  bindings: PiKeybindings, listen: Listener) {
  const screens = new Map<Area, Screen>();
  const widgets = new Map<string, { area: Area; component: Mounted }>();
  const dialogs = new Set<Mounted>();
  const pending = new Set<() => void>();
  const statuses = new Map<string, string>();
  const header = new Container(), upper = new Container(), lower = new Container();
  const footer = new Container(), dialog = new Container();
  let footerData: FooterDataProvider | undefined;
  let unsubscribe: (() => void) | undefined;
  let closed = false;

  function clear(area: Area) {
    const screen = screens.get(area);
    screens.delete(area);
    if (area === 'above') {
      for (const cancel of [...pending]) cancel();
      dispose(header.children[0]);
      header.clear();
      dialog.clear();
      upper.clear();
    } else {
      dispose(footer.children[0]);
      footer.clear();
      lower.clear();
      footerData?.dispose();
      footerData = undefined;
    }
    for (const [key, widget] of widgets) {
      if (widget.area !== area) continue;
      widgets.delete(key);
      dispose(widget.component);
    }
    screen?.dispose();
  }

  function get(area: Area) {
    let screen = screens.get(area);
    if (!screen) {
      screen = createSessionScreen(area, error => {
        clear(area);
        ui.notify(error instanceof Error ? error.message : String(error), 'error');
      });
      screens.set(area, screen);
      // A component can read live session state during render. Mirror Pi's
      // redraw on session activity, leaving throttling to TuiMainScreen.
      unsubscribe ??= session.subscribe(() => {
        if (header.children.length || upper.children.length || pending.size) screens.get('above')?.tui.requestRender();
        if (footer.children.length || lower.children.length) screens.get('below')?.tui.requestRender();
      });
      for (const slot of area === 'above' ? [header, upper, dialog] : [lower, footer]) screen.tui.addChild(slot);
      screen.tui.addInputListener(listen);
      screen.tui.start();
    }
    return screen.tui;
  }

  function unmount(area: Area, component?: Mounted) {
    const screen = screens.get(area)?.tui;
    if (component && screen?.getFocusedComponent() === component) screen.setFocus(null);
    dispose(component);
    screen?.requestRender();
  }

  function replace(slot: Container, area: Area, factory?: (screen: Screen['tui']) => Mounted) {
    if (closed) return;
    const old = slot.children[0];
    slot.clear();
    unmount(area, old);
    if (factory) slot.addChild(factory(get(area)));
  }

  const methods: SurfaceMethods = {
    setStatus(key, value) {
      if (closed) return;
      if (value === undefined) statuses.delete(key);
      else statuses.set(key, value);
      footerData?.setExtensionStatus(key, value);
      screens.get('below')?.tui.requestRender();
      ui.setStatus(key, value);
    },
    setWidget(key, content, options) {
      if (closed) return;
      const old = widgets.get(key);
      if (old) {
        widgets.delete(key);
        (old.area === 'above' ? upper : lower).removeChild(old.component);
        unmount(old.area, old.component);
      }
      if (typeof content !== 'function') return ui.setWidget(key, content, options);
      // One namespace for GUI and native widgets, including placement changes.
      if (!old) ui.setWidget(key, undefined);
      const area = options?.placement === 'belowEditor' ? 'below' : 'above';
      const screen = get(area);
      const component = content(screen, ui.theme);
      (area === 'above' ? upper : lower).addChild(component);
      widgets.set(key, { area, component });
      screen.requestRender();
    },
    setHeader(factory) {
      replace(header, 'above', factory && (screen => factory(screen, ui.theme)));
    },
    setFooter(factory) {
      replace(footer, 'below', factory && (screen => {
        if (!footerData) {
          footerData = new FooterDataProvider(session.sessionManager.getCwd());
          for (const [key, text] of statuses) footerData.setExtensionStatus(key, text);
          footerData.onBranchChange(() => screen.requestRender());
        }
        const models = session.scopedModels.length ? session.scopedModels.map(m => m.model)
          : session.modelRuntime.getAvailableSnapshot();
        footerData.setAvailableProviderCount(new Set(models.map(model => model.provider)).size);
        return factory(screen, ui.theme, footerData);
      }));
      if (!factory) { footerData?.dispose(); footerData = undefined; }
    },
    custom(factory, options) {
      if (closed) return Promise.resolve(undefined as never);
      const screen = get('above');
      type Result = Parameters<Parameters<typeof factory>[3]>[0];
      return new Promise<Result>((resolve, reject) => {
        let component: Mounted | undefined, overlay: OverlayHandle | undefined;
        const cancel = () => done(undefined as never);
        function clean() {
          if (!pending.delete(cancel)) return false;
          overlay?.hide();
          if (component && dialogs.delete(component) && dialog.children[0] === component) {
            dialog.clear();
            const previous = [...dialogs].at(-1);
            if (previous) {
              previous.invalidate();
              dialog.addChild(previous);
            }
            if (screen.getFocusedComponent() === component) screen.setFocus(previous ?? null);
          }
          dispose(component);
          screen.requestRender();
          return true;
        }
        const done: Parameters<typeof factory>[3] = result => { if (clean()) resolve(result); };
        pending.add(cancel);
        const mount = async () => {
          const next = await factory(screen, ui.theme, bindings, done);
          // A factory can call done synchronously, or settle after reload.
          if (!pending.has(cancel)) return dispose(next);
          component = next;
          if (options?.overlay) {
            const opts = options.overlayOptions;
            const width = (next as { width?: number }).width;
            overlay = screen.showOverlay(next, typeof opts === 'function' ? opts() : opts ?? (width ? { width } : undefined));
            options.onHandle?.(overlay);
          } else {
            next.invalidate();
            dialogs.add(next);
            dialog.clear();
            dialog.addChild(next);
            screen.setFocus(next);
            screen.requestRender();
          }
        };
        void mount().catch(error => { if (clean()) reject(error); });
      });
    },
  };
  return {
    methods,
    request(request?: Record<string, unknown>) {
      if (!request) { for (const cancel of [...pending]) cancel(); return; }
      for (const screen of screens.values()) screen.accept(request);
    },
    dispose() {
      closed = true;
      unsubscribe?.();
      clear('above');
      clear('below');
      statuses.clear();
    },
  };
}
