// What differs between the agents whose own app runs in a terminal on a VM. `vm-terminal.ts` shows such an app here and
// `typing.ts` predicts what is typed in it. To add another agent, describe it as `claude.ts` and `pi.ts` do.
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
  /** Whether a list is open that takes the Enter. */
  picking?: boolean;
}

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
  /** The keys that put a prompt into its input. */
  draftKeys(draft: Draft): string[];
  /**
   * Whether Ctrl and this letter end it now. `shows` tells whether something is right under the input, `input` is what
   * that holds, or null when that is not certain, and `since` is how long ago it last got the same key there.
   */
  quits(letter: "c" | "d", now: { shows(text: RegExp): boolean; input: string | null; since: number }): boolean;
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
}
