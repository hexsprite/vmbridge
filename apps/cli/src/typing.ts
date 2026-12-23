// Shows what is typed in the input of an app on a VM at once, before the VM answers, and corrects it when it does.
//
// The VM's output goes to the terminal as it is. A copy of its screen is kept here (the terminal cannot be asked what it
// shows), and the predicted text is drawn over the input line. Before any more output it is taken off again, so the app,
// which only sends what changed, always draws on the screen it expects. What is special about each app is in `TerminalApp`.
import { Terminal, type IBufferCell } from "@xterm/headless";
import { blank, lookOf, nextColors, written, type Look } from "./cells.ts";
import { claudeApp } from "./claude.ts";
import { edit, keysOf, plain, type Line } from "./line-edit.ts";
import { Selecting, settledMs } from "./selecting.ts";
import type { Box, Point, TerminalApp, View } from "./terminal-app.ts";

/** The app has drawn a key this long after the VM took it, unless it is busy. */
const settleMs = 60;
/** A key whose effect is still not on the screen this long after the VM took it did something else. */
const lateMs = 400;

/** Letters that take one cell each. */
const narrow = /^[ -~\u00a1-\u00ac\u00ae-\u024f]+$/;
/** A long pasted text or a picture, as in `[Pasted text #1 +9 lines]`. The cursor passes one in a single step, and a backspace deletes all of it. */
const blocks = /\[[^[\]]*#\d+[^[\]]*\]/g;
/** A control sequence cut off by the end of some output. */
const unfinished = /(?:\x1b(?:\[[0-?]*[ -/]*|[\]PX^_][^\x07\x1b\x9c]*\x1b?|[ -/]*)|\x9d[^\x07\x1b\x9c]*\x1b?)$/;
/** The start of one that carries text, which only these end. */
const carriesText = /^(?:\x1b[\]PX^_]|\x9d)/;
const mayEnd = /[\x07\x1b\x9c]/;
/** The longest one waited for, in letters. Terminals take none this long, and what holds it back is the VM's to send. */
const longest = 16_000_000;
/** A request to copy, or to read the clipboard. The terminal never gets the VM's own: `copy` decides about it. */
const clipboard = /(?:\x1b\]|\x9d)0*52;[^\x07\x18\x1a\x1b\x9c]*(?:\x07|\x9c|\x1b\\|(?=[\x18\x1a\x1b]))/g;
/** How long the input line may look unlike anything expected before that counts: a big change arrives in pieces. */
const oddMs = 50;

/** The app's input line where the cursor is. */
interface Shown extends Line {
  /** The input it is in, and how many lines into it. */
  box: Box;
  row: number;
  /** Whether the app draws a cursor of its own there. */
  block: boolean;
  /** How many cells after the text hold a suggestion, which typing replaces. */
  ghost: number;
  /** How a cell without text looks. */
  empty: Look;
}

interface Key {
  id: number;
  /** One key as the terminal sent it here, or a short pasted text. */
  data: string;
  /** When the VM's terminal took it. The app draws it after. */
  takenAt?: number;
}

const textOf = ({ before, after }: Line) => before + after;
/** Spaces at the end of a line cannot be seen. */
const same = (a: Line, b: Line) => a.before === b.before && a.after.trimEnd() === b.after.trimEnd();

/** The input line after one key, or null when the app may do something else with it. */
function afterKey(app: TerminalApp, line: Line, { row, box }: Shown, key: string): Line | null {
  const text = textOf(line);
  if (app.empties(plain(key), line, row, box)) return { before: "", after: "" };
  const next = edit(line, key);
  if (!next) return null;
  // Characters of two cells are only left alone: columns are counted in letters here.
  const touched = textOf(line).slice(Math.min(line.before.length, next.before.length));
  if (touched && !narrow.test(touched)) return null;
  if (textOf(next).length > text.length) return narrow.test(key) && (text || !app.special?.test(key)) ? next : null;
  const from = Math.min(line.before.length, next.before.length);
  const to = textOf(next).length === text.length ? Math.max(line.before.length, next.before.length) : from + text.length - textOf(next).length;
  for (const block of text.matchAll(blocks)) if (block.index < to && block.index + block[0].length > from) return null;
  // The first word of a wrapped line can move back up, and the cursor can leave it.
  if (row > 0 && !next.before.includes(" ")) return null;
  return next;
}

export class Typing {
  private readonly screen: Terminal;
  private readonly selecting: Selecting;
  /** Keys sent and not seen on the screen yet, oldest first. */
  private keys: Key[] = [];
  /** The line before `keys`, or null while that is not known. */
  private base: Shown | null = null;
  /** Whether typed letters go into the input, rather than to a list, or to vim's commands. */
  private confirmed = false;
  /** Whether the input has vim's modes. */
  private vim = false;
  /** Where the input was last seen. */
  private box: Box | null = null;
  /** Predicted text on the terminal: it starts at column `from` of the line and covers up to `to`, with the cursor at `at`. */
  private drawn: { from: number; to: number; at: number } | null = null;
  /** What to say after a prompt that waits for the VM. Null while the VM can be reached. */
  private waiting: string | null = null;
  /** Whether a narrower window wrapped the lines while the VM was away. Where the cursor went is not known until the app draws again. */
  private wrapped = false;
  /** Whether the user is in this window, once the terminal has said so. */
  private focused = false;
  private cutOff = "";
  /** Whether `cutOff` is in the middle of text that only `mayEnd` ends. */
  private midText = false;
  private oddSince: number | null = null;
  private work = Promise.resolve();
  /** Steps that wait for the one before them. */
  private waitingSteps = 0;
  private stopped = false;

  constructor(
    size: { cols: number; rows: number },
    private readonly write: (text: string) => void,
    /** Gets what the app asks the terminal to copy: see `copyFromSequence`. */
    copy: (sequence: string) => void = () => {},
    private readonly app: TerminalApp = claudeApp,
  ) {
    this.screen = new Terminal({ ...size, allowProposedApi: true, scrollback: 0 });
    this.selecting = new Selecting(this.screen, app);
    this.unknown();
    this.screen.parser.registerOscHandler(52, (data) => {
      copy(data);
      return true;
    });
  }

  /** Output from the VM. */
  output(data: string) {
    return this.next(async () => {
      // Half a sequence waits for its other half, so predicted text is never drawn inside one. A long copy comes in
      // many pieces, which are searched only once it may be whole. Until then nothing reads `cutOff`: each look at a
      // text that was just added to copies all of it.
      if (this.cutOff.length > longest) {
        this.cutOff = "";
        this.midText = false;
      }
      if (this.midText && !mayEnd.test(data)) {
        this.cutOff += data;
        return;
      }
      const text = this.cutOff + data;
      const end = text.search(unfinished);
      const whole = end < 0 ? text : text.slice(0, end);
      this.cutOff = text.slice(whole.length);
      this.midText = carriesText.test(this.cutOff) && !this.cutOff.endsWith("\x1b");
      if (!whole) return;
      // Taking it off reads the screen as it was before this output.
      const before = this.takeAllOff();
      await new Promise<void>((resolve) => this.screen.write(whole, resolve));
      this.write(before + whole.replace(clipboard, "") + this.overlay());
    });
  }

  /** The user typed `data`, sent or to be sent as `id`. */
  sent(id: number, data: string) {
    return this.next(() => {
      // What is typed fast comes in one piece, also a prompt's last letter and its Enter.
      for (const key of this.app.pasted.exec(data)?.slice(1) ?? keysOf(data)) this.keys.push({ id, data: key });
      this.redraw();
    });
  }

  /** What was sent as `id` never got to the VM and is not sent again. */
  dropped(id: number) {
    return this.next(() => {
      this.keys = this.keys.filter((key) => key.id !== id);
      this.redraw();
    });
  }

  /** The user came to this window or left it. Some apps show their cursor only while they are in it. */
  focus(focused: boolean) {
    return this.next(() => {
      this.focused = focused;
      this.redraw();
    });
  }

  /** The mouse was moved or pressed: `data` is what the terminal said about it. */
  pointed(data: string) {
    return this.next(() => {
      // Without a margin it marks other things in and below its input than above.
      const end = this.app.margin || this.app.marksText ? this.screen.rows : (this.box?.top ?? 1) - 1;
      if (!this.selecting.pointed(data, end)) return;
      this.redraw();
      this.later(settledMs);
    });
  }

  /** The VM's terminal took what was sent as `id`. */
  taken(id: number) {
    const at = performance.now();
    return this.next(() => {
      for (const key of this.keys) if (key.id === id) key.takenAt = at;
      this.redraw();
      this.later(settleMs);
      this.later(lateMs);
    });
  }

  /** The app just started, so letters go into its input. */
  started() {
    return this.next(() => {
      this.write(this.takeAllOff());
      this.unknown();
      this.confirmed = true;
    });
  }

  /** While the VM cannot be reached, typing goes on, and `note` shows after a prompt that waits. Null once it is back. */
  offline(note: string | null) {
    return this.next(() => {
      this.waiting = note;
      if (note === null) this.wrapped = false;
      this.trustInput();
      this.redraw();
    });
  }

  /** Keys may have been lost, or the screen is about to be drawn again: predicts nothing until the app answers anew. */
  forget() {
    return this.next(() => {
      this.write(this.takeAllOff());
      this.keys = [];
      this.unknown();
    });
  }

  resize(cols: number, rows: number) {
    return this.next(() => {
      // The terminal has already moved its text around. The app draws everything again, unless its VM is away. Then what
      // was typed stays as it is in a narrower window.
      if (this.waiting !== null && cols < this.screen.cols) this.wrapped = true;
      if (this.waiting !== null && !this.wrapped) this.write(this.takeAllOff());
      this.drawn = null;
      this.selecting.forget();
      this.unknown();
      if (!this.wrapped) this.trustInput();
      this.screen.resize(cols, rows);
      if (this.waiting !== null) this.redraw();
    });
  }

  /** Whether the VM's screen shows this under the cursor or at its bottom. */
  shows(text: RegExp) {
    const { cursorY, rows, text: row } = this.view();
    return [1, 2, 3, 4].map((below) => cursorY + below).concat(rows - 2, rows - 1).some((y) => text.test(row(y)));
  }

  /** What the input holds with all that was typed, or null when that is not certain. */
  input() {
    if (this.waitingSteps || !this.base || this.base.row > 0 || this.oddSince !== null) return null;
    const lines = this.expected(this.base);
    return lines.length > this.keys.length ? textOf(lines.at(-1)!) : null;
  }

  /** What moves the cursor from the input to a new line under everything the app drew. */
  pastEnd() {
    const { text, rows, cursorX, cursorY } = this.view();
    let last = rows - 1;
    while (last > cursorY && !text(last)) last--;
    // An app that said goodbye has left it there.
    if (last === cursorY && cursorX === 0 && !text(cursorY)) return "";
    return "\r\n".repeat(last - cursorY + 1);
  }

  /** Takes predicted text off for good. */
  async stop() {
    await this.forget();
    this.stopped = true;
  }

  /** One thing at a time: the terminal and the copy of the VM's screen must not get ahead of each other. */
  private next(step: () => void | Promise<void>) {
    this.waitingSteps++;
    return (this.work = this.work.then(() => (this.stopped ? undefined : step())).finally(() => void this.waitingSteps--));
  }

  private later(ms: number) {
    setTimeout(() => void this.next(() => this.redraw()), ms + 1).unref();
  }

  private redraw() {
    const text = this.takeAllOff() + this.overlay();
    if (text) this.write(text);
  }

  /** What to draw over the VM's screen. A fault in it must not stop the VM's output, or giving the terminal back. */
  private overlay() {
    if (this.wrapped) return "";
    try {
      return this.selecting.update() + this.update();
    } catch {
      this.drawn = null;
      this.keys = [];
      this.unknown();
      return "";
    }
  }

  private unknown(after = "") {
    this.base = null;
    this.oddSince = null;
    this.confirmed = this.app.takesLetters?.(after) ?? false;
  }

  /** A VM that is away cannot confirm where letters go by drawing one. An input on the screen is enough then, unless vim's commands could take them. */
  private trustInput() {
    if (this.waiting !== null && !this.vim) this.confirmed = true;
  }

  /** The screen names vim's insert mode under the input while letters go into it. */
  private inserting() {
    const { insertMode } = this.app;
    const { text, rows, cursorY } = this.view();
    for (let y = cursorY + 1; insertMode && y < rows; y++) if (text(y).includes(insertMode)) return true;
    return false;
  }

  private view(): View {
    const { cols, rows, buffer } = this.screen;
    const { baseY, cursorX, cursorY } = buffer.active;
    return { cols, rows, cursorX, cursorY, text: (row) => (row < 0 ? "" : (buffer.active.getLine(baseY + row)?.translateToString(true) ?? "")) };
  }

  /** The app's input line, when the cursor is in its last one. */
  private line(): Shown | null {
    const buffer = this.screen.buffer.active;
    const { cursorX, cursorY } = buffer;
    const box = this.app.box(this.view(), this.box);
    // Half a frame says nothing about where the input is.
    if (!this.screen.modes.synchronizedOutputMode) this.box = box;
    if (!box) return null;
    const line = buffer.getLine(buffer.baseY + cursorY)!;
    // Spaces at its end cannot be told from the blank cell the app's cursor is on.
    const rest = line.translateToString(true, cursorX, box.right);
    const block = Boolean(line.getCell(cursorX)?.isInverse());
    const at = ({ x, y }: Point) => lookOf(buffer.getLine(buffer.baseY + y)!.getCell(x)!);
    const empty = box.looks ? { ...at(box.looks.text), text: " " } : blank;
    const color = box.looks && at(box.looks.suggestion).color;
    /** Suggestions are dim. An app that paints text has a color for them, or writes them in italics. */
    const isSuggested = (cell: IBufferCell) => Boolean(cell.isDim()) || (color !== undefined && (Boolean(cell.isItalic()) || (color !== empty.color && lookOf(cell).color === color)));
    // The cursor can be on their first letter.
    const cells = Array.from({ length: box.right - cursorX }, (_, index) => line.getCell(cursorX + index)!);
    const suggested = cells.filter((cell, index) => cell.getChars().trim() && (index > 0 || !block));
    const ghost = suggested.length > 0 && suggested.every(isSuggested);
    // A wide character's second cell has no text and no width.
    const end = cells.findLastIndex((cell) => cell.getChars().trim() || !cell.getWidth()) + 1;
    return { before: line.translateToString(false, box.left, cursorX), after: ghost ? "" : rest.trimEnd(), box, row: cursorY - box.top, block, ghost: ghost ? end : 0, empty };
  }

  /** The line after each key in turn, up to the first whose effect is not known. The first entry is the line before any. */
  private expected(base: Shown) {
    const lines: Line[] = [base];
    for (const { data } of this.keys) {
      // A prompt that waits for the VM stays in sight.
      if (this.waiting !== null && plain(data) === "\r") break;
      const line = afterKey(this.app, lines.at(-1)!, base, data);
      if (!line) break;
      lines.push(line);
    }
    return lines;
  }

  /** Compares the screen with what was predicted. Answers what draws the keys the app has yet to show. */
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
    if (line && this.inserting()) this.vim = this.confirmed = true;
    const lines = this.expected(this.base);
    // A line can come up twice, as when a letter is typed, removed and typed again. The last one the VM can have drawn counts.
    const drawn = line?.row === this.base.row ? lines.flatMap((expected, index) => (same(expected, line) ? [index] : [])) : [];
    if (!line || !drawn.length) {
      this.oddSince ??= now;
      if (now - this.oddSince >= oddMs) {
        this.unknown();
        return "";
      }
      this.later(oddMs);
      // Until then the predicted text stays, unless something else took the input's place.
      if (line?.row !== this.base.row) return "";
    } else this.oddSince = null;
    const shown = drawn.findLast((index) => index === 0 || this.keys[index - 1]!.takenAt !== undefined);
    // Undefined when the app drew it before the VM said it took the key, whose answer is right behind.
    if (shown !== undefined) {
      const oldest = this.keys[shown];
      const known = shown + 1 < lines.length;
      if (oldest?.takenAt !== undefined && now - oldest.takenAt >= (known ? lateMs : settleMs)) {
        // Esc leaves the input as it is, but for vim's modes, unless the app says something else about it.
        const inInput = !this.app.takesLetters && this.confirmed && plain(oldest.data) === "\x1b" && !this.vim;
        this.unknown(oldest.data);
        this.confirmed ||= inInput;
        return "";
      }
      if (shown > 0) this.confirmed = true;
      this.keys.splice(0, shown);
      // The screen does not show spaces at the end.
      this.base = { ...line, after: lines[shown]!.after };
    }
    if (this.screen.modes.synchronizedOutputMode) return "";
    // The app took its cursor off when the user left, and cannot hear that they are back.
    const missing = Boolean(this.app.hidesCursor) && !line.block && this.waiting !== null && this.focused;
    if (!this.confirmed) return missing ? this.drawCursor() : "";
    // In letters, so less what the wide ones left of the cursor take beyond that.
    const room = line.box.wraps - (this.screen.buffer.active.cursorX - line.before.length);
    const index = lines.findLastIndex((expected, index) => index >= (shown ?? drawn[0] ?? 0) && textOf(expected).length <= room);
    const wanted = lines[index] ?? line;
    const next = this.keys[index - (shown ?? 0)];
    const note = this.waiting !== null && next && plain(next.data) === "\r" && textOf(wanted).trim() && textOf(wanted).length + this.waiting.length <= room ? this.waiting : "";
    const drawing = same(wanted, line) && !note ? null : this.draw({ ...line, block: line.block || missing }, wanted, note);
    return drawing ?? (missing ? this.drawCursor() : "");
  }

  /** Draws the cursor on what is there. */
  private drawCursor() {
    const buffer = this.screen.buffer.active;
    const x = buffer.cursorX;
    const look = lookOf(buffer.getLine(buffer.baseY + buffer.cursorY)!.getCell(x)!);
    this.drawn = { from: x, to: x + look.width, at: x };
    return `${written({ ...look, inverse: true })}\x1b[0m${across(-look.width)}`;
  }

  /**
   * Draws `wanted` over `line`, with the cursor where it belongs. Moves only sideways: the terminal may have scrolled
   * differently. Null when that would cover text whose cells cannot be counted in letters.
   */
  private draw(line: Shown, wanted: Line, note: string) {
    const buffer = this.screen.buffer.active;
    const cells = buffer.getLine(buffer.baseY + buffer.cursorY)!;
    const [old, text] = [textOf(line), textOf(wanted)];
    const left = buffer.cursorX - line.before.length;
    const cursor = wanted.before.length;
    let start = 0;
    while (start < text.length && text[start] === old[start]) start++;
    let end = 0;
    while (end < Math.min(text.length, old.length) - start && text.at(-1 - end) === old.at(-1 - end)) end++;
    const from = line.block ? Math.min(start, cursor, line.before.length) : start;
    const covered = old.slice(from) + text.slice(from);
    if (covered && !narrow.test(covered)) return null;
    const to = Math.min(Math.max(text.length + note.length, line.before.length + Math.max(line.after.length, line.ghost)) + 1, line.box.right - left);
    let drawn = "";
    for (let x = from; x < to; x++) {
      // Text that stays keeps its colors, and a new letter takes those of the one before it.
      const source = x < start ? x : x >= text.length - end ? x - text.length + old.length : start - 1;
      const cell = x < text.length && source >= 0 ? cells.getCell(left + source) : undefined;
      const inNote = x >= text.length + 1 && note !== "";
      const letter = inNote ? note[x - text.length - 1] : text[x];
      drawn += written({ ...(cell ? lookOf(cell) : line.empty), text: letter ?? " ", inverse: line.block && x === cursor, dim: inNote });
    }
    this.drawn = { from: left + from, to: left + to, at: left + cursor };
    return `${across(from - line.before.length)}${drawn}\x1b[0m${this.back(left + to, left + cursor)}`;
  }

  /** Predicted text is drawn last, and it comes off first. */
  private takeAllOff() {
    return this.takeOff() + this.selecting.takeOff();
  }

  /** Puts back what the predicted text covers, and the cursor and colors as the app left them. */
  private takeOff() {
    if (!this.drawn) return "";
    const { from, to, at } = this.drawn;
    this.drawn = null;
    const buffer = this.screen.buffer.active;
    const line = buffer.getLine(buffer.baseY + buffer.cursorY)!;
    let cells = "";
    for (let x = from; x < to; x++) {
      const look = lookOf(line.getCell(x)!);
      if (look.width) cells += written(look);
    }
    return `${across(from - at)}${cells}${nextColors(this.screen)}${this.back(to, buffer.cursorX)}`;
  }

  /** Moves the cursor from where text ended. After the last column it still waits there, as the next letter would go to a new row. */
  private back(from: number, to: number) {
    return from < this.screen.cols ? across(to - from) : `\x1b[${to + 1}G`;
  }
}

/** Moves the cursor right, or left when negative. */
const across = (columns: number) => (columns ? `\x1b[${Math.abs(columns)}${columns < 0 ? "D" : "C"}` : "");
