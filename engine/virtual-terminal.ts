// Pi owns layout, cursor placement, overlays and input dispatch. A view can
// reconnect at any paint, so capture a complete repaint, including the real
// cursor writes (captureRenderState alone has no hardware cursor column).
import { randomUUID } from 'node:crypto';
import { scanAnsi } from './contracts/ansi.ts';
import { EXECUTION } from './contracts/execution.generated.ts';
import { TuiMainScreen, writeRawStdout, type Component, type Terminal } from './pi-compat.ts';

const maxFrame = 256 * 1024;
export type Area = 'above' | 'below';

// A virtual screen also needs cursor movement and erase operations.
export function displayAnsi(input: string) {
  let result = '';
  scanAnsi(input, part => { result += part; }, sequence => {
    if (/^(?:[\d;:]*[mABCDEFGHJKSTdfsu]|\?25[hl])$/.test(sequence)) result += '\x1b[' + sequence;
  });
  return result;
}

class VirtualTerminal implements Terminal {
  columns = 80;
  rows = 20;
  kittyProtocolActive = false;
  input?: (data: string) => void;
  resize?: () => void;
  output?: string;
  start(input: (data: string) => void, resize: () => void) {
    this.input = input;
    this.resize = resize;
  }
  stop() { this.input = this.resize = undefined; }
  async drainInput() {}
  write(data: string) {
    if (this.output === undefined) return;
    if (this.output.length + data.length > maxFrame) throw new Error('Pi component exceeds the display limit');
    this.output += data;
  }
  moveBy(lines: number) {
    if (lines) this.write('\x1b[' + Math.abs(lines) + (lines > 0 ? 'B' : 'A'));
  }
  hideCursor() { this.write('\x1b[?25l'); }
  showCursor() { this.write('\x1b[?25h'); }
  clearLine() { this.write('\x1b[2K'); }
  clearFromCursor() { this.write('\x1b[J'); }
  clearScreen() { this.write('\x1b[2J\x1b[H'); }
  setTitle() {}
  setProgress() {}
  setProgramStatus() {}
}

// Only the Pi screen goes to component factories. The host keeps the
// transport, generation and focus tokens outside the extension's TUI.
export function createSessionScreen(area: Area, fail: (error: unknown) => void, write = writeRawStdout) {
  const generation = randomUUID();
  const device = new VirtualTerminal();
  let disposed = false;
  let previous = '';
  let target: Component | null = null;
  let token: string | null = null;

  function hide() {
    if (!previous) return;
    previous = '';
    token = null;
    target = null;
    write(JSON.stringify({ type: EXECUTION.tui, generation, area, closed: true }) + '\n');
  }

  function publish(focus: Component | null, height: number, output: string) {
    const rows = Math.min(device.rows, Math.max(focus ? 1 : 0, height));
    if (!rows) return hide();
    if (focus !== target) {
      target = focus;
      token = focus ? randomUUID() : null;
    }
    const data = displayAnsi(output);
    if (Buffer.byteLength(data) > maxFrame) throw new Error('Pi component exceeds the display limit');
    const line = JSON.stringify({ type: EXECUTION.tui, area, generation, focus: token, cols: device.columns, rows, data });
    if (line !== previous) {
      previous = line;
      write(line + '\n');
    }
  }

  class FrameScreen extends TuiMainScreen {
    override start() {
      // stop/start is reversible for a live Pi screen, not after the
      // host released this generation and its process listeners.
      if (!disposed) super.start();
    }

    protected override doRender() {
      if (disposed || !device.input) return;
      try {
        // Keep Pi's scheduler. renderNow(true) would re-enter this hook;
        // requestRender(true) would bypass normal frame throttling.
        device.output = '';
        super.resetRenderState();
        super.doRender();
        if (disposed || !device.input) return;
        publish(this.getFocusedComponent(), this.captureRenderState().previousLines.length, device.output);
      } catch (error) { if (!disposed) fail(error); }
      finally { device.output = undefined; }
    }
  }

  const tui: TuiMainScreen = new FrameScreen(device, true);
  return {
    tui,
    accept(request: Record<string, unknown>) {
      if (disposed || !device.input || request.generation !== generation) return;
      const { cols, rows, focus, data } = request;
      try {
        if (typeof data === 'string') {
          if (token && focus === token && tui.getFocusedComponent() === target) device.input(data);
        } else if (typeof cols === 'number' && Number.isInteger(cols) && cols >= 8 && cols <= 240 &&
                   typeof rows === 'number' && Number.isInteger(rows) && rows >= 1 && rows <= 64 &&
                   (cols !== device.columns || rows !== device.rows)) {
          device.columns = cols;
          device.rows = rows;
          device.resize?.();
        }
      } catch (error) { if (!disposed) fail(error); }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      tui.stop({ preserveScreen: true });
      hide();
    },
  };
}
