// Pi owns layout, cursor placement, overlays and input dispatch. A view can
// reconnect at any paint, so capture a complete repaint, including the real
// cursor writes (captureRenderState alone has no hardware cursor column).
import { randomUUID } from 'node:crypto';
import { EXECUTION } from './contracts/execution.generated.ts';
import { TuiMainScreen, writeRawStdout, type Component, type Terminal } from './pi-compat.ts';

const maxFrame = 256 * 1024;
export type Area = 'above' | 'below';

// Forward only text and display controls. Consume whole OSC/DCS/APC strings
// (including hyperlinks, clipboard and graphics) before they reach xterm.
export function displayAnsi(input: string) {
  let result = '';
  for (let i = 0; i < input.length;) {
    const start = i;
    while (i < input.length) {
      const code = input.charCodeAt(i);
      if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || (code >= 127 && code <= 159)) break;
      i++;
    }
    result += input.slice(start, i);
    if (i >= input.length) break;
    const code = input.charCodeAt(i++);
    const esc = code === 27;
    if (!esc && code < 128) continue;
    const command = esc ? input[i++] : String.fromCharCode(code - 64);
    if (command === '[') {
      const first = i;
      while (i < input.length && input.charCodeAt(i) >= 32 && input.charCodeAt(i) <= 63) i++;
      if (i === input.length || input.charCodeAt(i) < 64 || input.charCodeAt(i) > 126) continue;
      const sequence = input.slice(first, ++i);
      if (sequence.length < 256 && /^(?:[\d;:]*[mABCDEFGHJKSTdfsu]|\?25[hl])$/.test(sequence)) {
        result += '\x1b[' + sequence;
      }
    } else if (command && ']PX^_'.includes(command)) {
      while (i < input.length) {
        const ch = input[i++];
        if (ch === '\x9c' || (ch === '\x07' && command === ']')) break;
        if (ch === '\x1b' && input[i] === '\\') { i++; break; }
      }
    }
  }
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

export class SessionScreen extends TuiMainScreen {
  readonly generation = randomUUID();
  private readonly device: VirtualTerminal;
  private previous = '';
  private target: Component | null = null;
  private token: string | null = null;

  readonly area: Area;
  private readonly fail: (error: unknown) => void;

  constructor(area: Area, fail: (error: unknown) => void) {
    const device = new VirtualTerminal();
    super(device, true);
    this.area = area;
    this.fail = fail;
    this.device = device;
  }

  private hide() {
    if (!this.previous) return;
    this.previous = '';
    this.token = null;
    this.target = null;
    writeRawStdout(JSON.stringify({ type: EXECUTION.tui, generation: this.generation, area: this.area, closed: true }) + '\n');
  }

  protected override doRender() {
    if (this.stopped) return;
    const device = this.device;
    try {
      device.output = '';
      this.resetRenderState();
      super.doRender();
      const focus = this.getFocusedComponent();
      const rows = Math.min(device.rows, Math.max(focus ? 1 : 0, this.captureRenderState().previousLines.length));
      if (!rows) return this.hide();
      if (focus !== this.target) {
        this.target = focus;
        this.token = focus ? randomUUID() : null;
      }
      const data = displayAnsi(device.output);
      if (Buffer.byteLength(data) > maxFrame) throw new Error('Pi component exceeds the display limit');
      const line = JSON.stringify({ type: EXECUTION.tui, area: this.area, generation: this.generation,
        focus: this.token, cols: device.columns, rows, data });
      if (line !== this.previous) {
        this.previous = line;
        writeRawStdout(line + '\n');
      }
    } catch (error) { this.fail(error); }
    finally { device.output = undefined; }
  }

  accept(request: Record<string, unknown>) {
    if (this.stopped || request.generation !== this.generation) return;
    const { cols, rows, focus, data } = request;
    const device = this.device;
    try {
      if (typeof data === 'string') {
        if (this.token && focus === this.token && this.getFocusedComponent() === this.target) device.input?.(data);
      } else if (typeof cols === 'number' && Number.isInteger(cols) && cols >= 8 && cols <= 240 &&
                 typeof rows === 'number' && Number.isInteger(rows) && rows >= 1 && rows <= 64 &&
                 (cols !== device.columns || rows !== device.rows)) {
        device.columns = cols;
        device.rows = rows;
        device.resize?.();
      }
    } catch (error) { this.fail(error); }
  }

  dispose() {
    this.stop({ preserveScreen: true });
    this.hide();
  }
}
