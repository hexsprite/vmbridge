// Shows a selection in an app on a VM as the pointer moves, rather than once the VM has drawn it.
//
// The app marks what is dragged over, and copies it when the button is let go. Both stay its own. This only draws
// the part of the mark that the VM's screen does not have yet, and takes it off again before any more output, as
// `Typing` does with predicted text. What a mark looks like is learned from the app's first one.
import type { Terminal } from "@xterm/headless";
import { lookOf, nextColors, written, type Look } from "./cells.ts";
import type { Point, TerminalApp } from "./terminal-app.ts";

/** This long after the last move, the VM's screen is right. */
export const settledMs = 400;
/** A second press this soon at the same place selects a word, and a third one a line. */
const doubleMs = 500;
/** The terminal's report of a button or a move, while an app has asked for them. */
const mouse = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;

interface Cell extends Point {
  look: Look;
}

interface Drag {
  from: Point;
  to: Point;
  /** The rows the pointer has been in, and those of the selection before. */
  top: number;
  bottom: number;
  movedAt: number;
}

/** The two colors of a cell, the other way round. */
const swapped = (look: Look): Look => ({ ...look, color: look.background.replace(";48", ";38"), background: look.color.replace(";38", ";48") });

/**
 * Whether the cells of a row are where the user's terminal has them. Terminals differ in how wide some emoji are, such
 * as a warning sign or a family, and what is drawn behind one of those would land beside its place.
 */
function isSure(row: Look[]) {
  const cells = row.filter(({ width }) => width);
  return Bun.stringWidth(cells.map(({ text }) => text).join("")) === cells.reduce((columns, { width }) => columns + width, 0);
}

const isBefore = (a: Point, b: Point) => a.y < b.y || (a.y === b.y && a.x < b.x);

export class Selecting {
  private drag: Drag | null = null;
  private pressed = { x: -1, y: -1, at: -Infinity };
  /** The screen at the last press, without marks. */
  private before: Look[][] = [];
  /** Where the text starts and ends in each of its rows, for an app that marks only text. */
  private texts: { start: number; end: number }[] = [];
  /** Cells the last selection marked, until the VM's screen shows that the press took them off. */
  private stale: Point[] = [];
  /** What a mark changes in a cell. Null until the app drew one. */
  private mark: Partial<Look> | null = null;
  /** The cells drawn over the VM's. */
  private drawn: Point[] = [];

  constructor(
    private readonly screen: Terminal,
    /** What the app marks in a row. */
    private readonly app: Pick<TerminalApp, "margin" | "marksText">,
  ) {}

  /** Mouse reports from the terminal. `end` is the row where the text ends that can be selected. Answers whether the selection has to be drawn again. */
  pointed(data: string, end: number) {
    let dragged = false;
    for (const [, button, column, row, kind] of data.matchAll(mouse)) {
      const point = { x: Number(column) - 1, y: Math.min(Number(row), this.screen.rows) - 1 };
      // Neither letting go nor moving on changes what is marked.
      if (kind === "m" || button === "35") continue;
      if (button === "0") this.press(point, end);
      // How far one goes that leaves the text is for the app to say.
      else if (button === "32" && this.drag && point.y >= end) dragged = true;
      else if (button === "32" && this.drag) {
        const { from, top, bottom } = this.drag;
        this.drag = { from, to: point, top: Math.min(top, point.y), bottom: Math.max(bottom, point.y), movedAt: performance.now() };
        dragged = true;
      } else this.drag = null;
    }
    return dragged;
  }

  private press(point: Point, end: number) {
    const now = performance.now();
    const again = point.x === this.pressed.x && point.y === this.pressed.y && now - this.pressed.at < doubleMs;
    this.pressed = { ...point, at: now };
    const last = this.before;
    this.stale = [];
    this.before = Array.from({ length: this.screen.rows }, (_, y) => {
      const row = this.row(y);
      // Text that came with its mark is no selection, but a note such as the one that something was copied.
      if (row.some((look, x) => this.isMarked(look, last[y]?.[x]) && last[y]?.[x]?.text !== look.text)) return row;
      return row.map((look, x) => {
        if (!this.isMarked(look, last[y]?.[x]) || this.isMarked(last[y]![x]!)) return look;
        this.stale.push({ x, y });
        return last[y]![x]!;
      });
    });
    this.texts = this.app.marksText ? this.before.map((row) => this.textIn(row)) : [];
    // Apps only select on a screen of their own. Elsewhere the terminal does. One without a margin can have a scroll bar at the right.
    const active = point.y < end && (this.app.marksText ? this.isText(point) : this.app.margin || point.x < this.screen.cols - 1);
    const selects = !again && active && this.screen.buffer.active.type === "alternate" && this.screen.modes.mouseTrackingMode !== "none";
    const rows = [point, ...this.stale].map(({ y }) => y);
    this.drag = selects ? { from: point, to: point, top: Math.min(...rows), bottom: Math.max(...rows), movedAt: -Infinity } : null;
  }

  private row(y: number) {
    const line = this.screen.buffer.active.getLine(y);
    return line ? Array.from({ length: this.screen.cols }, (_, x) => lookOf(line.getCell(x)!)) : [];
  }

  /** Where the text of a row starts and ends that `marksText` finds in it. */
  private textIn(row: Look[]) {
    // With one letter for each column, so places in it are columns.
    const letters = row.map(({ text, width }) => (width === 1 && text.length === 1 ? text : "x")).join("");
    const [, before = "", text = ""] = this.app.marksText?.exec(letters) ?? [];
    return { start: before.length, end: before.length + text.length };
  }

  private isText({ x, y }: Point) {
    const { start, end } = this.texts[y]!;
    return x >= start && x < end;
  }

  /** Whether this cell is marked, which had the look `old` before. */
  private isMarked(look: Look, old?: Look) {
    if (this.app.marksText) return Boolean(old?.color) && look.color === swapped(old!).color && look.background === swapped(old!).background;
    if (!this.mark) return false;
    return this.mark.background === undefined ? look.inverse : look.background === this.mark.background;
  }

  /** The screen is about to be another one. */
  forget() {
    this.drag = null;
    this.drawn = [];
    this.before = [];
    this.texts = [];
    this.stale = [];
  }

  /** Puts back what is drawn over the VM's screen. */
  takeOff() {
    const cells = this.drawn.map(({ x, y }) => ({ x, y, look: lookOf(this.screen.buffer.active.getLine(y)!.getCell(x)!) }));
    this.drawn = [];
    return this.paint(cells);
  }

  /** Marks what the VM's screen has not marked yet, and unmarks what the pointer has left. */
  update() {
    const { drag, before } = this;
    if (!drag || performance.now() - drag.movedAt >= settledMs || !isSure(this.row(this.screen.buffer.active.cursorY))) return "";
    const [first, last] = isBefore(drag.to, drag.from) ? [drag.to, drag.from] : [drag.from, drag.to];
    const isInside = (point: Point) => !isBefore(point, first) && !isBefore(last, point);

    const cells: Cell[] = [];
    for (let y = drag.top; y <= drag.bottom; y++) {
      const row = this.row(y);
      // The text has moved under the pointer. Only the app knows what is selected now.
      if (row.some(({ text }, x) => text !== before[y]?.[x]?.text)) {
        this.drag = null;
        return "";
      }
      if (isSure(row)) cells.push(...row.map((look, x) => ({ x, y, look })));
    }

    const { buffer } = this.screen;
    if (this.stale.some(({ x, y }) => !this.isMarked(lookOf(buffer.active.getLine(y)!.getCell(x)!), before[y]![x]))) this.stale = [];
    // The app has marked up to the furthest marked cell. What it skipped on the way there is not part of a selection.
    let [start, end] = [drag.from, drag.from];
    const marked = new Set<Cell>();
    let known = false;
    for (const cell of cells) {
      const { look } = cell;
      const old = before[cell.y]![cell.x]!;
      if (this.isMarked(old)) continue;
      if (!this.isMarked(look, old)) {
        if (this.app.marksText) continue;
        // The first mark, or one after the theme changed.
        if (look.inverse && !old.inverse) this.mark = { inverse: true };
        else if (look.background && look.background !== old.background) this.mark = { background: look.background, inverse: false };
        else continue;
      }
      marked.add(cell);
      if (this.stale.length) continue;
      known = true;
      if (isBefore(cell, start)) start = cell;
      if (isBefore(end, cell)) end = cell;
    }
    const { margin, marksText } = this.app;
    if (!this.mark && !marksText) return "";

    /** Where a row's text starts, or null when it has none. */
    const textAt = (y: number) => {
      const text = before[y]!.map((look) => look.text).join("");
      return text.trim() ? margin!.exec(text)![0].length : null;
    };
    // Lines next to each other mostly share a margin, and one that starts further in is indented.
    const usual = margin ? (textAt(drag.from.y) ?? 2) : 0;
    const margins = new Map<number, number>();
    for (let y = drag.top; margin && y <= drag.bottom; y++) margins.set(y, Math.min(textAt(y) ?? usual, usual));
    /** Whether the app marks this cell of a selection. Without a margin, that is one it wrote something in. */
    const marks = (point: Point) => {
      if (marksText) return this.isText(point) && before[point.y]![point.x]!.color !== "";
      return margin ? point.x >= margins.get(point.y)! : buffer.active.getLine(point.y)!.getCell(point.x)!.getCode() !== 0;
    };
    const changed: Cell[] = [];
    for (const cell of cells) {
      const { x, y } = cell;
      const old = before[y]![x]!;
      if (!isInside(cell)) {
        if (marked.has(cell)) changed.push({ x, y, look: old });
      } else if (!marked.has(cell) && marks(cell) && (!known || isBefore(cell, start) || isBefore(end, cell))) {
        changed.push({ x, y, look: marksText ? swapped(old) : { ...old, ...this.mark } });
      }
    }
    this.drawn = changed;
    return this.paint(changed);
  }

  /** Writes cells where they belong and puts the cursor and colors back. */
  private paint(cells: Cell[]) {
    if (!cells.length) return "";
    let text = "";
    let next = { x: -1, y: -1 };
    for (const { x, y, look } of cells) {
      if (!look.width) continue;
      if (x !== next.x || y !== next.y) text += `\x1b[${y + 1};${x + 1}H`;
      text += written(look);
      next = { x: x + look.width, y };
    }
    const { cursorX, cursorY } = this.screen.buffer.active;
    return `${text}${nextColors(this.screen)}\x1b[${cursorY + 1};${cursorX + 1}H`;
  }
}
