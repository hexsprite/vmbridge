// The prompt under a launch's steps: the user writes the first message while the VM gets ready, and the agent gets it
// the moment it can take one.
import { edit, keysOf, plain, type Line } from "./line-edit.ts";

/** What was typed by the time the agent could take it. */
export interface Draft {
  text: string;
  /** Where in the text the cursor is. */
  cursor: number;
  /** Whether Enter was pressed, so it goes out as it is. */
  send: boolean;
  /** Opens a paste again that has not ended, and starts a key that came in half: the agent gets what follows. */
  rest: string;
}

const pasteStart = "\x1b[200~";
const pasteEnd = "\x1b[201~";
/** A key cut in two by the end of a read. */
const cutKey = /\x1b(?:\[[0-?]*[ -/]*|O)?$/;
/** How many lines of a long prompt show, the last ones. */
const shownLines = 6;

export class Composer {
  private line: Line = { before: "", after: "" };
  private queued = false;
  private pasting = false;
  /** The start of a key whose end has not come yet. */
  private cut = "";
  private first = true;
  private readonly decoder = new TextDecoder();

  constructor(
    /** An agent that cannot take a text to go on with, or a command, gets a prompt only once it is finished. */
    readonly takesDrafts: boolean,
    private readonly on: { change(): void; cancel(): void },
  ) {}

  get draft(): Draft {
    const { before, after } = this.line;
    // Outside a paste, a single Esc is most likely the key, which does nothing here.
    const cut = this.pasting || this.cut !== "\x1b" ? this.cut : "";
    return { text: before + after, cursor: before.length, send: this.queued, rest: (this.pasting ? pasteStart : "") + cut };
  }

  /** Whether the agent can open now, with what is here. */
  get settled() {
    // The rest of a paste or key that came in half would go to the agent alone. A single Esc, or one with a bracket, can
    // be all there is.
    const partial = this.pasting || this.cut.length > 2;
    return this.takesDrafts || (!partial && (this.queued || !this.draft.text.trim()));
  }

  read(bytes: Buffer) {
    let data = this.decoder.decode(bytes, { stream: true });
    // Typed before this read the keys, which made a new line of Enter.
    if (this.first) data = data.replaceAll("\n", "\r");
    this.first = false;
    // After the Esc key comes another key, while the rest of a cut one is two characters or more.
    if (this.cut !== "\x1b" || /^[[O]./.test(data)) data = this.cut + data;
    this.cut = cutKey.exec(data)?.[0] ?? "";
    for (const key of keysOf(data.slice(0, data.length - this.cut.length))) this.key(key);
    this.on.change();
  }

  private insert(text: string) {
    this.line = { ...this.line, before: this.line.before + text };
    this.queued = false;
  }

  private key(key: string) {
    if (key === pasteStart) {
      this.pasting = true;
      this.queued = false;
    } else if (key === pasteEnd) this.pasting = false;
    else if (this.pasting) this.insert(key.replace("\r", "\n"));
    else if (key === "\n" || key === "\x1b\r") this.insert("\n");
    else if (key === "\r") this.enter();
    else if (plain(key) === "\x03") {
      if (!this.draft.text) return this.on.cancel();
      this.line = { before: "", after: "" };
      this.queued = false;
    } else {
      const next = edit(this.line, key);
      if (!next) return;
      this.line = next;
      this.queued = false;
    }
  }

  private enter() {
    const { before, after } = this.line;
    if (before.endsWith("\\")) {
      this.line = { before: before.slice(0, -1), after };
      return this.insert("\n");
    }
    const text = (before + after).trim();
    // As a prompt, Codex would pass a command on to the model.
    this.queued = text !== "" && (this.takesDrafts || !text.startsWith("/"));
  }

  /** The prompt as lines of at most `width` cells, with where the cursor is. Empty text has one line. */
  lines(width: number) {
    const lines = [""];
    let cursor = { x: 0, y: 0 };
    let cells = 0;
    let at = 0;
    const { before, after } = this.line;
    for (const { segment } of new Intl.Segmenter().segment(before + after)) {
      if (at === before.length) cursor = { x: cells, y: lines.length - 1 };
      at += segment.length;
      const char = segment === "\t" ? " " : segment;
      const wide = Bun.stringWidth(char);
      if (char === "\n" || cells + wide > width) {
        lines.push("");
        cells = 0;
      }
      if (char === "\n") continue;
      lines[lines.length - 1] += char;
      cells += wide;
    }
    if (at === before.length) cursor = { x: cells, y: lines.length - 1 };
    const first = Math.max(0, Math.min(cursor.y, lines.length - shownLines));
    return { lines: lines.slice(first, first + shownLines), cursor: { x: cursor.x, y: cursor.y - first } };
  }
}
