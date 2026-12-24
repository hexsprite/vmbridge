// How `vmbridge opencode` and its like show a launch: a live step list in a terminal, with the prompt to write meanwhile
// where the agent takes one, and one plain line per step anywhere else.
import type { OpenCodeLaunchEvent } from "@vmbridge/contracts";
import { Composer, type Draft } from "./composer.ts";

export type Ready = Extract<OpenCodeLaunchEvent, { ready: unknown }>["ready"];
export type Update = Extract<OpenCodeLaunchEvent, { step: string } | { detail: string } | { notice: string }>;

interface Step {
  text: string;
  started: number;
  ended: number | null;
  /** What it is doing now, from the latest `detail`. */
  detail: string | null;
  failed: boolean;
}

type Row = { step: Step } | { notice: string };

/** The launch so far: its steps and notices in order, and the steps still to come. Times are in ms. */
export class Launch {
  readonly rows: Row[] = [];
  readonly started: number;
  /** Steps every launch ends with, shown as waiting until they start. Placement's own steps are not known ahead. */
  waiting: string[];

  constructor(started: number, waiting: string[]) {
    this.started = started;
    this.waiting = waiting;
  }

  get steps() {
    return this.rows.flatMap((row) => ("step" in row ? [row.step] : []));
  }

  /** The step running now, if any. */
  get current() {
    const last = this.steps.at(-1);
    return last && last.ended === null ? last : undefined;
  }

  update(event: Update, now: number) {
    if ("step" in event) {
      this.end(now);
      this.rows.push({ step: { text: event.step, started: now, ended: null, detail: null, failed: false } });
      const at = this.waiting.indexOf(event.step);
      if (at >= 0) this.waiting = this.waiting.slice(at + 1);
    } else if ("detail" in event) {
      const current = this.current;
      if (current) current.detail = event.detail;
    } else this.rows.push({ notice: event.notice });
  }

  /** Ends the running step. A failed launch marks it failed. */
  end(now: number, failed = false) {
    const current = this.current;
    if (!current) return;
    current.ended = now;
    current.detail = null;
    current.failed = failed;
  }
}

/** `4.2s` under a minute, `1m 04s` from then on. */
export function duration(ms: number) {
  const tenths = Math.max(0, Math.floor(ms / 100));
  if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`;
  const seconds = Math.floor(tenths / 10);
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

// VM Bridge's colours, from apps/web/src/styles.css, with the nearest of the 16 basic colours for older terminals.
const tones = {
  foreground: { hex: "#ededed", basic: 39 },
  muted: { hex: "#8f8f8f", basic: 37 },
  faint: { hex: "#5c5c5c", basic: 90 },
  primary: { hex: "#8b5cf6", basic: 95 },
  dim: { hex: "#3b2a66", basic: 35 },
  success: { hex: "#3ecf8e", basic: 32 },
  warning: { hex: "#f5b74e", basic: 33 },
  destructive: { hex: "#f2555a", basic: 31 },
} as const;

export type Tone = keyof typeof tones;
export type Segment = [tone: Tone, text: string];

/** Paints text for a terminal of this colour depth (as `getColorDepth` answers): 24 bits, a few colours, or none. */
export function painter(depth: number) {
  return (tone: Tone, text: string) => {
    if (depth < 4 || !text) return text;
    const { hex, basic } = tones[tone];
    if (depth < 24) return `\x1b[${basic}m${text}\x1b[39m`;
    const [r, g, b] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
    return `\x1b[38;2;${r};${g};${b}m${text}\x1b[39m`;
  };
}

export type Paint = ReturnType<typeof painter>;

/** Text that came from a VM, such as a prompt or an error, may hold control characters, which would act on this terminal. */
export const oneLine = (text: string) => text.replace(/\p{Cc}/gu, " ");

const graphemes = new Intl.Segmenter();

/** Text cut to `width` columns with an ellipsis. Emoji and many Asian letters take two. */
export function cut(text: string, width: number) {
  if (Bun.stringWidth(text) <= width) return text;
  let room = width - 1;
  let out = "";
  for (const { segment } of graphemes.segment(text)) {
    room -= Bun.stringWidth(segment);
    if (room < 0) break;
    out += segment;
  }
  return width > 0 ? `${out}…` : "";
}

/** Joins segments into one line no wider than `width`, cutting the text, never the colours, with an ellipsis. */
export function line(segments: Segment[], width: number, paint: Paint) {
  let room = width;
  let out = "";
  for (const [tone, given] of segments) {
    if (room <= 0) break;
    const text = oneLine(given);
    const shown = cut(text, room);
    out += paint(tone, shown);
    room = shown === text ? room - Bun.stringWidth(text) : 0;
  }
  return out;
}

const spinner = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
/** The widest the list gets, so times line up near the names on wide terminals. */
const maxWidth = 72;

/**
 * The bar: one equal part per step, filled for those done. The running step's part has no real percentage, so a short
 * light moves across it instead of filling it.
 */
function bar(launch: Launch, now: number, cells: number): Segment[] {
  const done = launch.steps.filter((step) => step.ended !== null).length;
  const running = launch.current ? 1 : 0;
  const total = Math.max(1, done + running + launch.waiting.length);
  const filled = Math.round((done / total) * cells);
  const active = running ? Math.max(3, Math.round(cells / total)) : 0;
  const segments: Segment[] = [["primary", "━".repeat(filled)]];
  if (active) {
    const light = Math.floor((now - launch.started) / 100) % (active + 2);
    for (let cell = 0; cell < Math.min(active, cells - filled); cell++) {
      segments.push(cell === light || cell === light - 1 ? ["primary", "━"] : ["dim", "━"]);
    }
  }
  segments.push(["faint", "─".repeat(Math.max(0, cells - filled - active))]);
  return segments;
}

/** The live view's lines at `now`. `final` drops the bar and the steps still to come, as after a failure. */
export function frame(launch: Launch, now: number, width: number, paint: Paint, final = false) {
  const inner = Math.min(width - 1, maxWidth);
  const timeWidth = 7;
  const nameWidth = Math.max(4, inner - 4 - timeWidth);
  const lines: string[] = [];
  const row = (mark: Segment, text: string, tone: Tone, time: string, timeTone: Tone) => {
    const name = [...text].length > nameWidth ? `${[...text].slice(0, nameWidth - 1).join("")}…` : time ? text.padEnd(nameWidth) : text;
    return line([["foreground", "  "], mark, ["foreground", " "], [tone, name], [timeTone, time && time.padStart(timeWidth)]], inner, paint);
  };
  for (const entry of launch.rows) {
    if ("notice" in entry) {
      lines.push(line([["warning", "  ! "], ["warning", entry.notice]], inner, paint));
      continue;
    }
    const step = entry.step;
    if (step.ended !== null) {
      const mark: Segment = step.failed ? ["destructive", "✕"] : ["success", "✓"];
      lines.push(row(mark, step.text, step.failed ? "destructive" : "muted", duration(step.ended - step.started), "faint"));
      continue;
    }
    const frameAt = Math.floor((now - launch.started) / 100) % spinner.length;
    lines.push(row(["primary", spinner.charAt(frameAt)], step.text, "foreground", duration(now - step.started), "foreground"));
    if (step.detail) lines.push(line([["faint", "    └ "], ["muted", step.detail]], inner, paint));
  }
  if (final) return lines;
  for (const text of launch.waiting) lines.push(row(["faint", "·"], text, "faint", "", "faint"));
  lines.push("");
  const total = duration(now - launch.started);
  lines.push(line([["foreground", "  "], ...bar(launch, now, Math.max(4, inner - 4 - total.length)), ["foreground", "  "], ["muted", total]], inner, paint));
  return lines;
}

/** What stays on screen once OpenCode is ready: a line on the result, then each step's time over as few lines as fit. */
export function summary(launch: Launch, ready: Ready, now: number, width: number, paint: Paint) {
  const inner = Math.min(width - 1, maxWidth);
  const where = `${ready.branch}${ready.base ? ` from ${ready.base}` : ""} on ${ready.vm}`;
  const times: string[] = [];
  for (const step of launch.steps) {
    const time = `${step.text} ${duration((step.ended ?? now) - step.started)}`;
    const joined = times.length ? `${times.at(-1)} · ${time}` : time;
    if (times.length && joined.length + 4 <= inner) times[times.length - 1] = joined;
    else times.push(time);
  }
  const notices = launch.rows.flatMap((row) => ("notice" in row ? [line([["warning", "  ! "], ["warning", row.notice]], inner, paint)] : []));
  return [
    line([["success", "  ✓ "], ["foreground", `Ready in ${duration(now - launch.started)}`], ["muted", `  ${where}`]], inner, paint),
    ...times.map((text) => line([["faint", `    ${text}`]], inner, paint)),
    ...notices,
  ];
}

/** Where the launch is shown. `process.stdout` in use; tests pass their own. */
export interface Output {
  isTTY?: boolean;
  columns?: number;
  rows?: number;
  write(text: string): unknown;
  getColorDepth?(): number;
}

/** Where the prompt is typed. `process.stdin` in use; tests pass their own. */
export type Input = Pick<NodeJS.ReadStream, "isTTY" | "setRawMode" | "resume" | "pause"> & {
  on(event: "data", listener: (bytes: Buffer) => void): unknown;
  off(event: "data", listener: (bytes: Buffer) => void): unknown;
};

export interface LaunchView {
  update(event: Update): void;
  /** The launch failed, or ended before the agent took the terminal. The caller prints why. Does nothing after `close`. */
  fail(): void;
  ready(ready: Ready): void;
  /** Resolves once the agent can open with what the user wrote: a draft it cannot take is finished here first. */
  written(): Promise<void>;
  /** Gives the terminal to the agent, and answers what the user wrote. */
  close(): Draft;
  /** Resolves when the user leaves with Ctrl+C after `ready`. Before that, it ends this process. */
  cancelled: Promise<void>;
}

/** Whether a prompt can be written while the agent gets ready: not at all, only a finished one, or a draft too. */
export type Prompt = "none" | "finished" | "draft";

/** A live view on a terminal, else plain lines as a log or CI keeps them. */
export function launchView(out: Output, waiting: string[], now = () => Date.now(), prompt: Prompt = "none", input: Input = process.stdin): LaunchView {
  return out.isTTY ? liveView(out, waiting, now, input.isTTY ? prompt : "none", input) : plainView(out, now);
}

const noDraft: Draft = { text: "", cursor: 0, send: false, rest: "" };

/** One line per step with whole seconds since the start, and no escape codes. Details are left out. */
function plainView(out: Output, now: () => number): LaunchView {
  const started = now();
  const at = () => `${Math.round((now() - started) / 1000)}s`.padStart(4);
  return {
    update(event) {
      if ("step" in event) out.write(`${at()}  ${oneLine(event.step)}\n`);
      else if ("notice" in event) out.write(`${at()}  Note: ${oneLine(event.notice)}\n`);
    },
    fail() {},
    ready({ branch, base, vm }) {
      out.write(`${at()}  Ready: ${oneLine(`${branch}${base ? ` from ${base}` : ""} on ${vm}`)}\n\n`);
    },
    written: () => Promise.resolve(),
    close: () => noDraft,
    cancelled: new Promise(() => {}),
  };
}

/** The prompt's lines under the launch: what was typed, between two rules, and what Enter does. */
export function promptFrame(composer: Composer, ready: boolean, width: number, paint: Paint) {
  const inner = width - 1;
  const { text, send } = composer.draft;
  const { lines, cursor } = composer.lines(inner - 4);
  const rule = paint("faint", "─".repeat(inner));
  const rows = lines.map((shown, y) => {
    const mark = y === 0 ? paint("primary", "❯ ") : "  ";
    if (y !== cursor.y) return mark + shown;
    if (!text) return `${mark}\x1b[7m \x1b[27m${paint("faint", "Write your prompt")}`;
    const chars = [...new Intl.Segmenter().segment(shown)].map(({ segment }) => segment);
    let x = 0;
    const at = chars.findIndex((char) => (x += Bun.stringWidth(char)) > cursor.x);
    const [before, on, after] = at < 0 ? [shown, " ", ""] : [chars.slice(0, at).join(""), chars[at], chars.slice(at + 1).join("")];
    return `${mark}${before}\x1b[7m${on}\x1b[27m${after}`;
  });
  const hint = send
    ? ready
      ? "Sending"
      : "Sends when ready. Type to change it."
    : !text
      ? ""
      : !composer.takesDrafts && text.startsWith("/")
        ? "Commands work once it opens. Ctrl+C clears this."
        : ready
          ? "Ready. Enter opens it and sends."
          : "Enter sends it when ready.";
  return ["", rule, ...rows, rule, line([[send ? "success" : "faint", `  ${hint}`]], inner, paint)];
}

const hideCursor = "\x1b[?25l";
const showCursor = "\x1b[?25h";
// Terminals that know it show a whole frame at once; others ignore it.
const syncStart = "\x1b[?2026h";
const syncEnd = "\x1b[?2026l";

/** A paste comes as one, with its lines, rather than as keys. */
const pasteOn = "\x1b[?2004h";
const pasteOff = "\x1b[?2004l";

/**
 * Redraws the launch in place ten times a second while a step runs, and at once when the user types. Each frame is
 * written at once, over the last, and no line is wider than the terminal, so a line never wraps and the count of lines
 * to go back up stays right. The cursor is hidden meanwhile and shown again however the launch ends, Ctrl+C included.
 */
function liveView(out: Output, waiting: string[], now: () => number, prompt: Prompt, input: Input): LaunchView {
  const launch = new Launch(now(), waiting);
  const paint = painter(out.getColorDepth?.() ?? 1);
  const width = () => out.columns || 80;
  let drawn = 0;
  /** What stays on screen, once the agent is ready. */
  let result: string[] | null = null;
  const written = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();

  const draw = (lines: string[]) => {
    const up = drawn ? `\x1b[${drawn}F` : "";
    out.write(`${syncStart}${up}${lines.map((text) => `\x1b[2K${text}\n`).join("")}\x1b[J${syncEnd}`);
    drawn = lines.length;
  };
  const tick = () => {
    draw([...(result ?? frame(launch, now(), width(), paint)), ...(composer ? promptFrame(composer, result !== null, width(), paint) : [])]);
    if (result && (!composer || composer.settled)) written.resolve();
  };
  const restore = () => out.write(composer ? pasteOff + showCursor : showCursor);
  const interrupt = () => {
    if (result) return cancelled.resolve();
    draw(frame(launch, now(), width(), paint, true));
    stop();
    process.exit(130);
  };
  const composer = prompt === "none" ? null : new Composer(prompt === "draft", { change: tick, cancel: interrupt });
  const read = (bytes: Buffer) => composer?.read(bytes);
  const timer = setInterval(tick, 100);
  let open = true;
  const stop = () => {
    if (!open) return;
    open = false;
    clearInterval(timer);
    if (composer) {
      input.off("data", read);
      input.setRawMode(false);
      input.pause();
    }
    restore();
    process.off("exit", restore);
    process.off("SIGINT", interrupt);
  };
  out.write(composer ? hideCursor + pasteOn : hideCursor);
  process.on("exit", restore);
  process.on("SIGINT", interrupt);
  if (composer) {
    input.setRawMode(true);
    input.on("data", read);
    input.resume();
  }
  tick();

  return {
    update(event) {
      launch.update(event, now());
      tick();
    },
    fail() {
      if (!open) return;
      launch.end(now(), true);
      const unsent = composer?.draft.text.trim();
      // Written for nothing, unless it can be copied from here.
      draw([...(result ?? frame(launch, now(), width(), paint, true)), ...(unsent ? ["", paint("muted", "  Your prompt was not sent:")] : [])]);
      if (unsent) out.write(`${unsent}\n\n`);
      stop();
    },
    ready(ready) {
      launch.end(now());
      // Clears the list so the agent's app starts on a clean screen, leaving only the summary.
      result = summary(launch, ready, now(), width(), paint);
      tick();
    },
    written: () => written.promise,
    close() {
      if (open) draw(result ?? []);
      stop();
      return composer?.draft ?? noDraft;
    },
    cancelled: cancelled.promise,
  };
}
