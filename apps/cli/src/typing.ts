// Shows typed letters in Claude Code's input at once, before the VM answers, and corrects them when it does.
//
// The VM's output goes to the terminal as it is. A copy of its screen is kept here (the terminal cannot be asked what it
// shows), and predicted letters are drawn over the end of the input line. Before any more output they are taken off
// again, so Claude Code, which only sends what changed, always draws on the screen it expects.
import { Terminal, type IBufferCell } from "@xterm/headless";

/**
 * Below this round trip, in milliseconds, the VM's own answer is quick enough. It only covers the VM taking a key: with
 * 26 ms for that, Claude Code's letter shows after 60.
 */
const noticeableMs = 10;
/** Claude Code has drawn a key this long after the VM took it, unless it is busy. */
const settleMs = 60;
/** A letter still not on the screen this long after the VM took it went somewhere else. */
const lateMs = 400;
/** Claude Code wraps its input a little before the right edge. Letters near it are not predicted. */
const edge = 4;

const backspace = "\x7f";
const letter = /^[ -~]$/;
/** A control sequence cut off by the end of some output. */
const unfinished = /\x1b(?:\[[0-?]*[ -/]*|[\]PX^_][^\x07\x1b]*|[ -/]*)$/;
/** How long the input line may look unlike anything expected before that counts: a big change arrives in pieces. */
const oddMs = 50;

/** Claude Code's input line where the cursor is: its text up to the cursor, and how many lines into the input it is. */
interface Line {
  text: string;
  row: number;
  /** Whether Claude Code draws its own cursor there. */
  block: boolean;
}

interface Key {
  id: number;
  /** The letter, or a backspace. Null for a key whose effect on the line is not known. */
  text: string | null;
  sentAt: number;
  /** When the VM's terminal took it. Claude Code draws it after. */
  takenAt?: number;
}

export class Typing {
  private readonly screen: Terminal;
  /** Keys sent and not seen on the screen yet, oldest first. */
  private keys: Key[] = [];
  /** The line before `keys`, or null while that is not known. */
  private base: Line | null = null;
  /** Whether Claude Code drew a predicted letter where it was expected, since the last key with an unknown effect. */
  private confirmed = false;
  /** Predicted letters on the terminal: they start at column `from` of the line and cover `to`, with the cursor at `at`. */
  private drawn: { from: number; to: number; at: number } | null = null;
  private roundTrip = 0;
  private cutOff = "";
  private oddSince: number | null = null;
  private work = Promise.resolve();
  private stopped = false;

  constructor(
    size: { cols: number; rows: number },
    private readonly write: (text: string) => void,
  ) {
    this.screen = new Terminal({ ...size, allowProposedApi: true, scrollback: 0 });
  }

  /** Output from the VM. */
  output(data: string) {
    return this.next(async () => {
      // Half a sequence waits for its other half, so predicted letters are never drawn inside one.
      const text = this.cutOff + data;
      const end = text.search(unfinished);
      const whole = end < 0 ? text : text.slice(0, end);
      this.cutOff = text.slice(whole.length);
      if (!whole) return;
      // Taking letters off reads the screen as it was before this output.
      const before = this.takeOff();
      await new Promise<void>((resolve) => this.screen.write(whole, resolve));
      this.write(before + whole + this.update());
    });
  }

  /** A key was sent as `id`. `text` is null unless it is one plain letter or a backspace. */
  sent(id: number, text: string | null) {
    const at = performance.now();
    return this.next(() => {
      this.keys.push({ id, text: text !== null && (letter.test(text) || text === backspace) ? text : null, sentAt: at });
      this.redraw();
    });
  }

  /** The VM's terminal took the key sent as `id`. */
  taken(id: number) {
    const at = performance.now();
    return this.next(() => {
      const key = this.keys.find((entry) => entry.id === id);
      if (key) {
        key.takenAt = at;
        this.roundTrip = this.roundTrip ? this.roundTrip * 0.8 + (at - key.sentAt) * 0.2 : at - key.sentAt;
      }
      this.redraw();
      this.later(settleMs);
      this.later(lateMs);
    });
  }

  /** The connection dropped or the screen is about to be drawn again: predicts nothing until Claude Code answers anew. */
  forget() {
    return this.next(() => {
      this.write(this.takeOff());
      this.keys = [];
      this.unknown();
    });
  }

  resize(cols: number, rows: number) {
    return this.next(() => {
      // The terminal has already moved its text around. Claude Code draws everything again.
      this.drawn = null;
      this.unknown();
      this.screen.resize(cols, rows);
    });
  }

  /** What moves the cursor from the input to a new line under everything Claude Code drew. */
  pastEnd() {
    const buffer = this.screen.buffer.active;
    let last = this.screen.rows - 1;
    while (last > buffer.cursorY && !buffer.getLine(buffer.baseY + last)?.translateToString(true)) last--;
    return "\r\n".repeat(last - buffer.cursorY + 1);
  }

  /** Takes predicted letters off for good. */
  async stop() {
    await this.forget();
    this.stopped = true;
  }

  /** One thing at a time: the terminal and the copy of the VM's screen must not get ahead of each other. */
  private next(step: () => void | Promise<void>) {
    return (this.work = this.work.then(() => (this.stopped ? undefined : step())));
  }

  private later(ms: number) {
    setTimeout(() => void this.next(() => this.redraw()), ms + 1).unref();
  }

  private redraw() {
    const text = this.takeOff() + this.update();
    if (text) this.write(text);
  }

  private unknown() {
    this.base = null;
    this.oddSince = null;
    this.confirmed = false;
  }

  /**
   * Claude Code's input line, when the cursor is at the end of what is typed in it. Null in menus, dialogs, questions,
   * shell mode and everywhere else: only the input is a `❯` between two rules.
   */
  private line(): Line | null {
    const buffer = this.screen.buffer.active;
    const at = (y: number) => buffer.getLine(buffer.baseY + y);
    const text = (y: number) => at(y)?.translateToString(true) ?? "";
    const { cursorX, cursorY } = buffer;
    let top = cursorY;
    while (top > 0 && text(top).startsWith("  ")) top--;
    if (!text(top).startsWith("❯\u00a0") || !text(top - 1).startsWith("─") || !text(cursorY + 1).startsWith("─")) return null;
    const line = at(cursorY)!;
    if (cursorX < 2 || line.translateToString(true, cursorX).trim()) return null;
    const typed = line.translateToString(false, 2, cursorX);
    // Commands and file names open a menu under the input.
    if (text(top).startsWith("❯\u00a0/") || /(^|\s)@\S*$/.test(typed)) return null;
    return { text: typed, row: cursorY - top, block: Boolean(line.getCell(cursorX)?.isInverse()) };
  }

  /** The line after each key in turn, up to the first whose effect is not known. The first entry is the line before any. */
  private expected(base: Line) {
    const lines = [base.text];
    for (const { text } of this.keys) {
      const last = lines.at(-1)!;
      if (text === null) break;
      // Not a backspace into a pasted text, which shows as one block in brackets and goes at once, nor into the first word
      // of a wrapped line, which can move back up.
      if (text === backspace && (!/[ -\\^-~]$/.test(last) || (base.row > 0 && !last.slice(0, -1).includes(" ")))) break;
      lines.push(text === backspace ? last.slice(0, -1) : last + text);
    }
    return lines;
  }

  /** Compares the screen with what was predicted. Answers what draws the letters Claude Code has yet to show. */
  private update(): string {
    const now = performance.now();
    const line = this.line();
    if (!this.base) {
      // Starts from a moment when every key the VM took is drawn. The keys after it are still on their way.
      const last = this.keys.findLastIndex((key) => key.takenAt !== undefined);
      if (last >= 0 && now - this.keys[last]!.takenAt! < settleMs) return "";
      this.keys.splice(0, last + 1);
      if (!line) return "";
      this.base = line;
    }
    const lines = this.expected(this.base);
    // A line can come up twice, as when a letter is typed, removed and typed again. The last one the VM can have drawn counts.
    const drawn = line?.row === this.base.row ? lines.map((text, index) => (text === line.text ? index : -1)).filter((index) => index >= 0) : [];
    if (!line || !drawn.length) {
      this.oddSince ??= now;
      if (now - this.oddSince < oddMs) this.later(oddMs);
      else this.unknown();
      return "";
    }
    this.oddSince = null;
    const shown = drawn.findLast((index) => index === 0 || this.keys[index - 1]!.takenAt !== undefined);
    // Undefined when Claude Code drew it before the VM said it took the key, whose answer is right behind.
    if (shown !== undefined) {
      const oldest = this.keys[shown];
      if (oldest?.takenAt !== undefined && now - oldest.takenAt >= (oldest.text === null ? settleMs : lateMs)) {
        this.unknown();
        return "";
      }
      if (shown > 0) this.confirmed = true;
      this.keys.splice(0, shown);
      this.base = line;
    }
    if (!this.confirmed || this.roundTrip < noticeableMs || this.screen.modes.synchronizedOutputMode) return "";
    const room = this.screen.cols - edge - this.screen.buffer.active.cursorX + line.text.length;
    const wanted = lines.slice(shown ?? drawn[0]).findLast((text) => text.length <= room) ?? line.text;
    return wanted === line.text ? "" : this.draw(line, wanted);
  }

  /** Draws `wanted` over `line`, with the cursor after it. Moves only sideways: the terminal may have scrolled differently. */
  private draw(line: Line, wanted: string) {
    let same = 0;
    while (same < wanted.length && wanted[same] === line.text[same]) same++;
    const from = this.screen.buffer.active.cursorX - (line.text.length - same);
    const at = from + wanted.length - same;
    const to = Math.max(at, this.screen.buffer.active.cursorX) + 1;
    this.drawn = { from, to, at };
    const cursor = line.block ? "\x1b[7m \x1b[27m" : " ";
    return `${across(from - this.screen.buffer.active.cursorX)}${wanted.slice(same)}${cursor}${" ".repeat(to - at - 1)}${across(at - to)}`;
  }

  /** Puts back what the predicted letters cover, and the cursor where Claude Code left it. */
  private takeOff() {
    if (!this.drawn) return "";
    const { from, to, at } = this.drawn;
    this.drawn = null;
    const buffer = this.screen.buffer.active;
    const line = buffer.getLine(buffer.baseY + buffer.cursorY)!;
    let cells = "";
    for (let x = from; x < to; x++) cells += styled(line.getCell(x)!);
    return `${across(from - at)}${cells}\x1b[0m${across(buffer.cursorX - to)}`;
  }
}

/** Moves the cursor right, or left when negative. */
const across = (columns: number) => (columns ? `\x1b[${Math.abs(columns)}${columns < 0 ? "D" : "C"}` : "");

/** A cell with its colors, as it is written to a terminal. */
function styled(cell: IBufferCell) {
  const codes = [0];
  if (cell.isBold()) codes.push(1);
  if (cell.isDim()) codes.push(2);
  if (cell.isItalic()) codes.push(3);
  if (cell.isUnderline()) codes.push(4);
  if (cell.isInverse()) codes.push(7);
  if (cell.isFgRGB()) codes.push(38, 2, ...rgb(cell.getFgColor()));
  else if (cell.isFgPalette()) codes.push(38, 5, cell.getFgColor());
  if (cell.isBgRGB()) codes.push(48, 2, ...rgb(cell.getBgColor()));
  else if (cell.isBgPalette()) codes.push(48, 5, cell.getBgColor());
  return `\x1b[${codes.join(";")}m${cell.getChars() || " "}`;
}

const rgb = (color: number) => [color >> 16, (color >> 8) & 255, color & 255];
