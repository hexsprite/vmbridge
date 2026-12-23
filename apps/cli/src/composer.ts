// The prompt under a launch's steps: the user writes the first message while the VM gets ready, and the agent gets it
// the moment it can take one.
import { edit, keysOf, plain, type Line } from "./line-edit.ts";

/** What was typed by the time the agent could take it. */
export interface Draft {
  text: string;
  /** Whether Enter was pressed, so it goes out as it is. */
  send: boolean;
}

const pasteStart = "\x1b[200~";
const pasteEnd = "\x1b[201~";
/** How many lines of a long prompt show, the last ones. */
const shownLines = 6;

export class Composer {
  private line: Line = { before: "", after: "" };
  private queued = false;
  private pasting = false;
  private first = true;
  private readonly decoder = new TextDecoder();

  constructor(
    /** An agent that cannot take a text to go on with, or a command, gets a prompt only once it is finished. */
    readonly takesDrafts: boolean,
    private readonly on: { change(): void; cancel(): void },
  ) {}

  get draft(): Draft {
    return { text: this.line.before + this.line.after, send: this.queued };
  }

  /** Whether the agent can open now, with what is here. */
  get settled() {
    return this.takesDrafts || this.queued || !this.draft.text.trim();
  }

  read(bytes: Buffer) {
    let data = this.decoder.decode(bytes, { stream: true });
    // Typed before this read the keys, which made a new line of Enter.
    if (this.first) data = data.replaceAll("\n", "\r");
    this.first = false;
    for (const key of keysOf(data)) this.key(key);
    this.on.change();
  }

  private insert(text: string) {
    this.line = { ...this.line, before: this.line.before + text };
    this.queued = false;
  }

  private key(key: string) {
    if (key === pasteStart) this.pasting = true;
    else if (key === pasteEnd) this.pasting = false;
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
