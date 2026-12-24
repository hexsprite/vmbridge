// What differs between the agents whose own app runs in a terminal on a VM. `vm-terminal.ts` shows such an app here and
// `typing.ts` predicts what is typed in it. To add another agent, describe it as `claude.ts`, `pi.ts`, `grok.ts` and `droid.ts` do.
import type { Draft } from "./composer.ts";
import type { Line } from "./line-edit.ts";

/** The app's screen. Rows and columns count from 0. */
export interface View {
  cols: number;
  rows: number;
  cursorX: number;
  cursorY: number;
  /** A row's text with the blanks the app wrote, and empty for one that is not there. */
  text(row: number): string;
}

/** Where the app's input is. */
export interface Box {
  /** The row its text starts in. */
  top: number;
  /** The columns its text starts in and ends before. */
  left: number;
  right: number;
  /** The column that text can reach without a new row. */
  wraps: number;
  /** Whether Enter does, or may do, something else than send the text, as with a list open. */
  picking?: boolean;
  /** Cells with the colors of typed text and of a suggestion, for an app that paints both. Others leave text as it is and dim suggestions. */
  looks?: { text: Point; suggestion: Point };
}

export interface Point {
  x: number;
  y: number;
}

/** Letters that can end an app together with Ctrl. */
export type QuitLetter = "c" | "d" | "q";

export interface TerminalApp {
  /** As people know it. */
  label: string;
  /**
   * What it switches on as it starts and does not again when asked to draw its screen: see `TerminalModes`. `history` is
   * the end of what it wrote since.
   */
  startModes(history: string): string;
  /** It writes this as it starts to read keys. Any sent before could get lost, or be taken for one text with their Enter. */
  readsKeys: string;
  /** It writes this once it takes an Enter, when that is later. One that comes before leaves the text in its input unsent. */
  takesEnter?: string;
  /**
   * What it asks the terminal as it starts and as it ends, for an app that waits for the answer. The terminal's own would
   * come from far away, so `answer` is sent ahead. `modes` are what it would switch on after the real one.
   */
  asks?: { question: string; answer: string; modes: string };
  /** What to send between an Enter and the next key, for an app that takes them as a new line and more text when they arrive together. */
  afterEnter?: string;
  /** The keys that put a prompt into its input. */
  draftKeys(draft: Draft): string[];
  /** The letters that can end it. C and D when not given. */
  quitLetters?: QuitLetter[];
  /**
   * Whether Ctrl and this letter end it now. `shows` tells whether something is right under the input, `input` is what
   * that holds, or null when that is not certain, and `since` is how long ago it last got the same key there.
   */
  quits(letter: QuitLetter, now: { shows(text: RegExp): boolean; input: string | null; since: number }): boolean;
  /** Set when it prints something for the user as it ends: the first words of its advice on how to come back, which `vb` gives itself. Nothing follows that. */
  advice?: string;
  /**
   * Its input, when the cursor is in the last row of it. Null in menus, dialogs, questions and everywhere else. `last` is
   * where it was before, null when it was gone meanwhile.
   */
  box(view: View, last: Box | null): Box | null;
  /** Whether this key leaves the input empty, as Enter does when it sends the text. `row` is how many rows into the input the cursor is. */
  empties(key: string, line: Line, row: number, box: Box): boolean;
  /** Whether letters go into the input whenever it can be seen, also after this key. Otherwise it has to draw one first after anything unexpected. */
  takesLetters?(after: string): boolean;
  /** A pasted text that goes into the input as it is, with that text as its first group. */
  pasted: RegExp;
  /** What means something else as the first character of a message. */
  special?: RegExp;
  /** What the bottom of the screen says while vim's insert mode is on. */
  insertMode?: string;
  /** Whether it takes its cursor off while the user is in another window. */
  hidesCursor?: boolean;
  /** What it puts before text and does not mark in a selection. Without this it marks all it wrote, blanks too. */
  margin?: RegExp;
  /** The text of a row, as the second group, after what the first one holds. For an app that marks no more than that in a selection, by swapping its two colors. */
  marksText?: RegExp;
}
