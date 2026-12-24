// Shows a program that runs in a terminal on a VM, an agent's own app, in this terminal as if it ran here.
//
// T3 on the VM hosts the terminal, and VM Bridge passes T3's terminal requests on. The program outlives the connection:
// after a drop, or the VM's sleep, this attaches again from the last output it got. What is special about each app is in
// `TerminalApp`.
import { isCtrl, notTyped, type AgentTerminal } from "@vmbridge/contracts";
import { claudeApp } from "./claude.ts";
import { copyFromSequence } from "./clipboard.ts";
import { keysOf, plain, released } from "./line-edit.ts";
import { Connection, type Wire } from "./rpc-connection.ts";
import type { TerminalApp } from "./terminal-app.ts";
import { TerminalModes } from "./terminal-modes.ts";
import { Typing } from "./typing.ts";

/** The longest text one `terminal.write` takes, in UTF-16 units. */
const writeLimit = 65_536;
/** T3 takes writes side by side, so those that get there in the same moment can reach the program in another order. */
const apartMs = 5;
/** How long to wait for the next piece of a paste. A terminal hands over a long one in pieces of a kilobyte. */
const pieceMs = 20;
/** How much of the past output to read when joining a running program, to learn what it switched on in its terminal. */
const historyBytes = 200_000;
/** The shell takes a moment to become the program, longer on a VM that just woke. */
const startLimitMs = 60_000;
/** The longest an Enter waits for an app to say that it takes one, as something else may be asking for it by then. */
const enterLimitMs = 2_000;
/** An app misses a size that changes back sooner than a few milliseconds. */
const redrawPauseMs = 50;
/** An app copies when told to, by a key or the mouse. This leaves time for a slow VM and a long text. */
const copyMs = 30_000;
/** How many times to try before the first connection counts as failed. Later ones are tried until the user leaves. */
const firstTries = 5;
/** How long to wait for what an app prints after it was told to quit, when nothing of it comes. */
const goodbyeMs = 2_000;
/** How long after a key that quits an app its last question is answered ahead. It takes no answer from before that question. */
const answerAheadMs = [20, 60, 150];
/** What leaves a screen of the app's own for the usual one, where it says goodbye. */
const leavesScreen = "\x1b[?1049l";

/**
 * Enter as the keyboard modes that name each key send it. After a plain one that arrives together with text, as when
 * the app is slow on a VM that just woke, the text stays in the input unsent.
 */
const namedEnter = "\x1b[13u";

/** What the terminal says about the mouse, about the user coming to its window or leaving it, and about keys let go. */
const reports = new RegExp(`\\x1b\\[(?:<\\d+;\\d+;\\d+[Mm]|[IO])|${released.source}`, "g");

/** Cuts text into writes that fit, never inside a character of two units. */
export function* writes(data: string) {
  for (let start = 0; start < data.length; ) {
    let end = Math.min(start + writeLimit, data.length);
    if (end < data.length && /[\ud800-\udbff]/.test(data[end - 1]!)) end--;
    yield data.slice(start, end);
    start = end;
  }
}

/** Where `phrase` starts in `text`, or may start when the end cut it off. The length of the text when it does not. */
function startOf(phrase: string, text: string) {
  const at = text.indexOf(phrase);
  if (at >= 0) return at;
  for (let left = Math.min(phrase.length, text.length); left > 0; left--) if (text.endsWith(phrase.slice(0, left))) return text.length - left;
  return text.length;
}

interface Key {
  order: number;
  data: string;
  /** Whether it ends inside a paste, where a line's end is text and not Enter. */
  pasting: boolean;
}

const withNamedEnter = (key: Key) => (key.pasting ? key : { ...key, data: key.data.replace(/\r$/, namedEnter) });

/** The key it ends with, as a terminal without modes for the keyboard sends it. Empty inside a paste. */
const lastKey = ({ data, pasting }: Key) => (pasting ? "" : plain(keysOf(data).at(-1) ?? ""));

interface Snapshot extends Wire {
  status: string;
  pid: number | null;
  history: string;
  exitCode: number | null;
  exitSignal: number | null;
  sequence?: number;
  sessionGeneration?: string;
  incremental?: boolean;
  rows?: number;
}

const exitCode = ({ exitCode, exitSignal }: { exitCode?: number | null; exitSignal?: number | null }) => exitCode ?? (exitSignal ? 128 + exitSignal : 1);

interface Options {
  /** VM Bridge's address for T3's requests, and its token. */
  url: URL;
  token: string;
  /** One opened there already, while the VM got ready. */
  connection?: Connection;
  terminal: AgentTerminal;
  /** The VM's name, for the window title while it cannot be reached. */
  vm: string;
  /** What the program is. Claude Code when not given. */
  app?: TerminalApp;
  /** Whoever has the keyboard until the program reads keys. They keep it, and what was typed, when this fails before. */
  ahead: {
    /** Gives it up, and answers what was typed until then. */
    take(): string[];
    /** Resolves when the user leaves before that. */
    cancelled: Promise<void>;
  };
}

/** Runs the program in this terminal until it ends or the user leaves. Answers its exit code. */
export async function showVmTerminal(options: Options) {
  const terminal = new VmTerminal(options);
  try {
    return await terminal.run();
  } finally {
    await terminal.restore();
  }
}

class VmTerminal {
  private readonly modes = new TerminalModes();
  private readonly typing: Typing;
  private readonly done = Promise.withResolvers<number>();
  private readonly id: Wire;
  private connection?: Connection;
  /** Connections tried since the last that worked. */
  private tries = 0;
  /** The process this terminal shows. The shell it starts from has the same one. */
  private pid: number | null;
  /** Output held back until the program reads keys. What comes before its marker is the shell's. Null after that. */
  private hidden: string | null = null;
  /** Where the output shown ends, for the next attach. Null until the first one. */
  private cursor: { sessionGeneration?: string; afterSequence?: number } | null = null;
  /** The size the VM's terminal was last told. */
  private size = this.localSize();
  /** The rows it has. Fewer than here while another terminal shows it too, as the smallest one counts. */
  private rows = this.size.rows;
  /** Whether keys can go to the program now. */
  private live = false;
  /** Whether the window's title says that the program cannot be reached. */
  private signed = false;
  /** Keys not sent yet, in the order they were typed. */
  private held: Key[] = [];
  /** Set while the next write waits, as the last one went only just now or more of a paste is to come. */
  private nextTimer?: Timer;
  /** What the program wrote since it reads keys. Null once it takes an Enter: until then one stays in `held`, with all typed after it. */
  private starting: string | null = null;
  /** Whether a paste has begun and not ended, with the end of what was typed last, as its marks can come in two pieces. */
  private paste = { open: false, tail: "" };
  /** Whether the user typed or clicked since the program could last be reached, which wakes its VM. */
  private wanted = false;
  private order = 0;
  /** When the program last got something the user did. */
  private usedAt = -Infinity;
  /** The last the terminal said about the user coming to its window or leaving it. */
  private focus?: string;
  private startTimer?: Timer;
  private enterTimer?: Timer;
  private retryTimer?: Timer;
  private suspended = false;
  /** Whether the program ended by itself. */
  private finished = false;
  /** Whether the last key sent was an Enter. */
  private entered = false;
  /** When Ctrl+C last reached the program's input. */
  private interruptedAt = -Infinity;
  /** What it wrote since it was told to quit, up to its goodbye. Null when it was not, and from the goodbye on. */
  private quitting: string | null = null;
  /** The end of its output, held back while it may be the start of its advice. */
  private advice = "";
  private goodbyeTimer?: Timer;
  private ended = false;
  private listening = false;
  /** Keys sent on this connection that have no answer yet. */
  private readonly unanswered = new Set<number>();
  private readonly decoder = new TextDecoder();
  private readonly app: TerminalApp;

  constructor(private readonly options: Options) {
    this.app = options.app ?? claudeApp;
    const { threadId, terminalId, pid } = options.terminal;
    this.id = { threadId, terminalId };
    this.pid = pid;
    const copy = (sequence: string) => {
      if (performance.now() - this.usedAt < copyMs) copyFromSequence(sequence, (text) => this.write(text));
    };
    this.typing = new Typing(this.size, (text) => this.write(text), copy, this.app);
  }

  run() {
    const { stdout } = process;
    void this.options.ahead.cancelled.then(() => this.done.resolve(130));
    stdout.on("resize", this.onResize);
    // The window is gone. The SIGHUP that comes with it ends this.
    stdout.on("error", () => {});
    process.on("SIGTERM", this.onTerminate);
    process.on("SIGHUP", this.onHangup);
    process.on("exit", this.switchBack);
    this.connect(this.options.connection);
    return this.done.promise;
  }

  /** Takes the keyboard from whoever had it while the VM got ready, with what was typed there. */
  private takeOver() {
    if (this.listening) return;
    this.listening = true;
    const typed = this.options.ahead.take();
    const { stdin } = process;
    stdin.setRawMode(true);
    stdin.on("data", this.onInput);
    stdin.resume();
    for (const data of typed) this.typed(data);
  }

  /** Gives the terminal back as it was found. */
  async restore() {
    this.ended = true;
    this.live = false;
    clearTimeout(this.startTimer);
    clearTimeout(this.enterTimer);
    clearTimeout(this.retryTimer);
    clearTimeout(this.goodbyeTimer);
    clearTimeout(this.nextTimer);
    this.connection?.close();
    await this.typing.stop();
    const { stdin, stdout } = process;
    this.switchBack();
    // Pointer moves and answers already on their way must not end up in the user's shell.
    await Bun.sleep(50);
    stdin.off("data", this.onInput);
    stdin.setRawMode(false);
    stdin.pause();
    stdout.off("resize", this.onResize);
    process.off("SIGTERM", this.onTerminate);
    process.off("SIGHUP", this.onHangup);
    process.off("exit", this.switchBack);
  }

  private readonly onInput = (bytes: Buffer) => {
    const data = this.decoder.decode(bytes, { stream: true });
    if (data && !this.ended) this.typed(data);
  };
  private readonly onResize = () => {
    void this.typing.resize(process.stdout.columns, process.stdout.rows);
    this.resize();
  };
  // The program goes on without this terminal.
  private readonly onTerminate = () => this.done.resolve(128 + 15);
  private readonly onHangup = () => this.done.resolve(128 + 1);
  private readonly switchBack = () => {
    process.stdout.write(this.leaving());
    this.modes.clear();
  };

  /** What gives the terminal back: all the program switched on is off, and the cursor below what it drew. Empty once it ended by itself. */
  private leaving() {
    const off = this.modes.off();
    return off && !this.modes.ownScreen ? off + this.typing.pastEnd() : off;
  }

  private localSize() {
    return { cols: process.stdout.columns, rows: process.stdout.rows };
  }

  private write(text: string) {
    this.modes.see(text);
    if (!this.suspended) process.stdout.write(text);
  }

  // The connection

  private connect(connection = new Connection(this.options.url, this.options.token)) {
    this.connection = connection;
    connection.use({
      open: () => this.attach(connection),
      lost: () => {
        if (this.ended) return;
        if (this.goodbyeTimer) return this.done.resolve(0);
        // Whether the VM took these is not known, so neither is what the input holds.
        if (this.unanswered.size) void this.typing.forget();
        this.unanswered.clear();
        this.pause();
        if (!this.cursor && this.tries >= firstTries) return this.done.reject(new Error("Could not open a connection to VM Bridge for the terminal."));
        this.retryTimer = setTimeout(() => this.connect(), Math.min(5_000, 250 * 2 ** this.tries++));
      },
    });
  }

  private attach(connection: Connection) {
    this.size = this.localSize();
    const { TERM_PROGRAM = "", TERM_PROGRAM_VERSION = "", COLORTERM = "" } = process.env;
    connection.request(
      "terminal.attach",
      {
        ...this.id,
        cwd: this.options.terminal.cwd,
        // The terminal it is shown in decides what it can draw, not T3's.
        env: { TERM_PROGRAM, TERM_PROGRAM_VERSION, COLORTERM },
        ...this.size,
        maxHistoryBytes: historyBytes,
        ...(this.cursor ? { ...this.cursor, resume: true } : { restartIfNotRunning: true }),
      },
      (frame) => {
        if (frame._tag === "Chunk") for (const event of frame.values as Wire[]) this.receive(event);
        // The program ended, and closing its terminal ends this too.
        else if (this.finished) return;
        // Once it was shown, the VM or its T3 may only be starting again.
        else if (connection.failure(frame) && this.cursor) connection.lose();
        else if (connection.failure(frame)) this.done.reject(new Error(connection.failure(frame)));
        else this.done.reject(new Error(`The terminal on ${this.options.vm} was closed.`));
      },
    );
    // VM Bridge stops waking a VM once whoever typed is gone, so it hears that they are back.
    if (this.wanted) this.wake();
  }

  /** Input for a sleeping VM wakes it, even input as empty as this. The keys follow once it is back. */
  private wake() {
    if (this.cursor && this.hidden === null) this.connection?.request("terminal.write", { ...this.id, data: "" });
  }

  private receive(event: Wire) {
    if (event.type === "snapshot" || event.type === "restarted") return this.joined(event.snapshot as Snapshot);
    if (typeof event.sequence === "number" && this.cursor) this.cursor.afterSequence = event.sequence;
    if (typeof event.rows === "number") this.rows = event.rows;
    if (event.type === "output") this.print(String(event.data));
    else if (event.type === "exited") this.finish(exitCode(event));
    else if (event.type === "error") this.done.reject(new Error(String(event.message)));
  }

  /** The VM's terminal answered an attach, at the start or after a drop. */
  private joined(snapshot: Snapshot) {
    const { pid, history, status, incremental, sessionGeneration, sequence, rows = this.size.rows } = snapshot;
    this.tries = 0;
    this.rows = rows;
    // A VM that lost its memory counts processes from the start again, so its new shell can have the program's ID.
    const last = this.cursor?.sessionGeneration;
    if (last && sessionGeneration && sessionGeneration !== last) this.pid = null;
    this.cursor = { sessionGeneration, afterSequence: sequence };
    if (pid !== null && pid !== this.pid) return this.start(pid);
    if (incremental || this.hidden !== null) this.print(history);
    else if (pid !== null) this.redraw(history);
    if (status === "exited" || status === "error") return this.finish(exitCode(snapshot));
    if (this.size.cols !== process.stdout.columns || this.size.rows !== process.stdout.rows) this.resize();
    if (this.hidden === null) this.resume();
  }

  /** Types the command that turns the VM's shell into the program, and shows nothing until it has. */
  private start(pid: number) {
    const { command } = this.options.terminal;
    this.pause();
    this.pid = pid;
    this.hidden = "";
    clearTimeout(this.startTimer);
    this.startTimer = setTimeout(() => this.done.reject(this.notStarted()), startLimitMs);
    this.connection?.request("terminal.write", { ...this.id, data: ` ${command}\r${this.app.asks?.answer ?? ""}`, expectedPid: pid }, (frame) => {
      // Not typed, so the next attach types it.
      if (this.connection?.failure(frame)) this.pid = null;
    });
  }

  private notStarted() {
    const shown = Bun.stripANSI(this.hidden ?? "").trim().slice(-300);
    return new Error(`${this.app.label} did not start on ${this.options.vm}.${shown ? ` The VM said: ${shown}` : ""}`);
  }

  private print(output: string) {
    if (this.hidden !== null) {
      const { marker } = this.options.terminal;
      this.hidden += output;
      const at = this.hidden.indexOf(marker);
      if (at < 0 || !this.hidden.includes(this.app.readsKeys, at)) return;
      clearTimeout(this.startTimer);
      output = this.hidden.slice(at + marker.length).replace(this.app.readsKeys, `$&${this.app.asks?.modes ?? ""}`);
      this.hidden = null;
      // What ran here before is gone, as after its VM lost its memory in its sleep. Its screen stayed until now, for
      // the user to go on typing in.
      void this.typing.output(this.leaving());
      void this.typing.started();
      this.takeOver();
      void this.typing.output(output);
      if (this.app.takesEnter) {
        this.starting = "";
        clearTimeout(this.enterTimer);
        this.enterTimer = setTimeout(() => this.takesEnter(), enterLimitMs);
      }
      this.resume();
      return this.started(output);
    }
    this.started(output);
    if (this.goodbyeTimer) {
      this.waitForGoodbye();
      const { asks } = this.app;
      // The terminal's own answer could come after it was given back, into the user's shell.
      if (asks && output.includes(asks.question)) {
        output = output.replace(asks.question, "");
        this.answer(asks.answer);
      }
    }
    if (this.quitting !== null) {
      // Its own screen is gone here already. What it says on the usual one comes after it left that.
      this.quitting += output;
      const at = this.quitting.indexOf(leavesScreen);
      if (at < 0) return;
      output = this.quitting.slice(at + leavesScreen.length);
      this.quitting = null;
    }
    this.show(output);
  }

  /** Looks for the word that the program takes an Enter. */
  private started(output: string) {
    if (this.starting === null) return;
    this.starting += output;
    if (this.starting.includes(this.app.takesEnter!)) this.takesEnter();
  }

  private takesEnter() {
    clearTimeout(this.enterTimer);
    this.starting = null;
    if (!this.nextTimer) this.next();
  }

  /** Shows output, but for the program's advice on how to come back. That is the last it says, so this ends with it. */
  private show(output: string) {
    const { advice } = this.app;
    if (!advice) return void this.typing.output(output);
    const text = this.advice + output;
    const at = startOf(advice, text);
    this.advice = text.slice(at);
    if (at) void this.typing.output(text.slice(0, at));
    const after = this.advice.slice(advice.length);
    // Elsewhere, as in a conversation, the words do not end their line like this.
    if (/^(?:\x1b\[[\d;]*m)*(?:\r*\n|(?:\r+|\x1b[[\d;]*)?$)/.test(after)) {
      if (after.includes("\n")) this.finish(0);
      return;
    }
    void this.typing.output(this.advice);
    this.advice = "";
  }

  /** Shows a program that drew its screen for another terminal, or while this one missed too much to catch up. */
  private redraw(history: string) {
    this.takeOver();
    const modes = new TerminalModes();
    modes.see(this.app.startModes(history) + history);
    void this.typing.output(this.modes.keyboardOff() + modes.on());
    this.nudge();
  }

  /** Makes the program draw everything again, as it does when its size changes. */
  private nudge() {
    const { cols, rows } = this.localSize();
    this.connection?.request("terminal.resize", { ...this.id, cols, rows: Math.max(1, Math.min(rows, this.rows) - 1) }, () => {
      setTimeout(() => this.resize(), redrawPauseMs);
    });
  }

  private resize() {
    const { connection } = this;
    const size = this.localSize();
    connection?.request("terminal.resize", { ...this.id, ...size }, (frame) => {
      if (!connection.failure(frame)) this.size = size;
    });
  }

  private finish(code: number) {
    if (this.hidden !== null) return this.done.reject(this.notStarted());
    this.finished = true;
    this.live = false;
    // The VM forgets the terminal, so opening this worktree again starts a new one. Not worth a wait.
    this.connection?.request("terminal.close", { ...this.id, deleteHistory: true });
    this.done.resolve(code);
  }

  /** The program was told to quit, and any more input would only hold it up. The user need not watch its screen until it says goodbye. */
  private quit() {
    this.live = false;
    this.waitForGoodbye();
    const { asks } = this.app;
    if (asks) for (const wait of answerAheadMs) setTimeout(() => this.answer(asks.answer), wait);
    // Without a screen of its own, the goodbye goes under what it wrote.
    if (!this.modes.has(leavesScreen)) return;
    this.quitting = "";
    void this.typing.forget();
    void this.typing.output(this.leaving());
  }

  /** Answers what the program asked its terminal. */
  private answer(data: string) {
    if (!this.finished && !this.ended) this.send([{ order: ++this.order, data, pasting: false }]);
  }

  private waitForGoodbye() {
    clearTimeout(this.goodbyeTimer);
    // It may have done something else with the key. Then it goes on without this terminal.
    this.goodbyeTimer = setTimeout(() => this.done.resolve(0), goodbyeMs);
  }

  // Keys

  private typed(data: string) {
    if (this.finished) return;
    // Letting go of them often comes in one piece with them.
    const pressed = data.replace(released, "");
    if (this.goodbyeTimer) return this.quitLetter(pressed) ? this.done.resolve(0) : undefined;
    if (isCtrl(pressed, "z")) return void this.suspend();
    // The program cannot take them, and there would be no other way out.
    if (!this.live && this.quitLetter(pressed)) return this.done.resolve(130);
    const focus = data.match(/\x1b\[[IO]/g)?.at(-1);
    if (focus) {
      this.focus = focus;
      void this.typing.focus(focus === "\x1b[I");
    }
    if (!this.live) {
      if (notTyped.test(data)) return;
      // A click wakes the VM, but the screen it was meant for is gone by then.
      data = data.replace(reports, "");
    }
    const leaves = this.live && this.starting === null && this.ends(pressed);
    for (const part of writes(data)) {
      const seen = this.paste.tail + part;
      const [begun, ended] = [seen.lastIndexOf("\x1b[200~"), seen.lastIndexOf("\x1b[201~")];
      this.paste = { open: begun === ended ? this.paste.open : begun > ended, tail: seen.slice(-5) };
      const key = { order: ++this.order, data: part, pasting: this.paste.open };
      // Before it is sent, so it shows first. A report that comes in one piece with letters is no key.
      const keys = part.replace(reports, "");
      if (keys && !notTyped.test(keys)) void this.typing.sent(key.order, keys);
      if (part.includes("\x1b[<")) void this.typing.pointed(part);
      // Pi waits for what the terminal says about its colors before it takes an Enter.
      if (this.starting !== null && notTyped.test(part)) this.send([key]);
      else this.held.push(key);
    }
    if (leaves) while (this.held.length) this.sendNext();
    else if (this.paste.open) this.nextTimer ??= setTimeout(this.next, pieceMs);
    else if (!this.nextTimer) this.next();
    if (leaves && this.app.advice) return this.quit();
    // The program takes a moment to end, which is not worth a wait. VM Bridge tidies up once it has.
    if (leaves) {
      this.finished = true;
      this.connection?.request("terminal.close", { ...this.id, deleteHistory: true });
      return this.done.resolve(0);
    }
    if (this.live) return;
    this.wanted = true;
    this.wake();
  }

  /** The letter of a key that can end the program. */
  private quitLetter(key: string) {
    return (this.app.quitLetters ?? ["c", "d"]).find((letter) => isCtrl(key, letter));
  }

  /** Whether this key ends the program. Asked before it is sent. */
  private ends(key: string) {
    const letter = this.quitLetter(key);
    if (!letter) return false;
    const input = this.typing.input();
    const now = performance.now();
    const ends = this.app.quits(letter, { shows: (text) => this.typing.shows(text), input, since: now - this.interruptedAt });
    if (letter === "c") this.interruptedAt = input === null ? -Infinity : now;
    return ends;
  }

  /** Sends what is held, in as few writes as it takes and those a little apart. */
  private readonly next = () => {
    clearTimeout(this.nextTimer);
    this.nextTimer = undefined;
    if (this.live && this.sendNext()) this.nextTimer = setTimeout(this.next, this.paste.open ? pieceMs : apartMs);
  };

  private sendNext() {
    const keys = this.held.splice(0, this.fitting());
    // An Enter in one piece with text could be taken for a part of it.
    if (keys.length > 1) keys.push(withNamedEnter(keys.pop()!));
    if (keys.length) this.send(keys);
    return keys.length > 0;
  }

  /**
   * How many of the held keys go in the next write. The apps read each key in it on its own, but not what comes right
   * behind an Enter, which is then a line's end to them, or behind an Esc, which is then Alt.
   */
  private fitting() {
    let length = 0;
    for (const [at, key] of this.held.entries()) {
      length += key.data.length;
      if (at && length > writeLimit) return at;
      const last = lastKey(key);
      if (last === "\r" && this.starting !== null) return at;
      if (last === "\r" || last === "\x1b") return at + 1;
    }
    return this.held.length;
  }

  /** Sends keys in one write, without waiting for the last one's answer. */
  private send(keys: Key[]) {
    const { connection } = this;
    if (!connection) return;
    const data = keys.map((key) => key.data).join("");
    for (const { order } of keys) this.unanswered.add(order);
    if (!notTyped.test(data)) this.usedAt = performance.now();
    const { afterEnter = "" } = this.app;
    // A long paste is cut into writes of the full length, which have no room for more.
    const input = this.entered && data.length + afterEnter.length <= writeLimit ? afterEnter + data : data;
    this.entered = lastKey(keys.at(-1)!) === "\r";
    // Only to this program: a new shell in its place must not get what was meant for it.
    connection.request("terminal.write", { ...this.id, data: input, expectedPid: this.pid }, (frame) => {
      for (const { order } of keys) this.unanswered.delete(order);
      const failure = connection.failure(frame);
      if (!failure) {
        for (const { order } of keys) void this.typing.taken(order);
        return;
      }
      // Only a key VM Bridge says it did not send is sent again. Any other may have arrived.
      if (!/nothing was sent/i.test(failure)) return void this.typing.forget();
      this.held.push(...this.kept(keys));
      this.pause();
    });
  }

  /** The keys that wait until the program is back, of those that were not sent. */
  private kept(keys: Key[]) {
    return keys.flatMap((key) => {
      const data = key.data.replace(reports, "");
      const quits = this.quitLetter(data);
      if (!notTyped.test(key.data) && !quits) this.wanted = true;
      // One that quits must not wait for the VM either: it would quit the program much later, or wake the VM for nobody.
      if (data && !notTyped.test(data) && !quits) return [{ ...key, data }];
      void this.typing.dropped(key.order);
      return [];
    });
  }

  private resume() {
    if (this.live) return;
    this.live = true;
    this.wanted = false;
    void this.typing.offline(null);
    if (this.signed && !this.suspended) process.stdout.write(this.modes.title());
    this.signed = false;
    this.held = this.held.sort((a, b) => a.order - b.order).map(withNamedEnter);
    // It may have changed while the program could not hear of it.
    if (this.focus) this.held.unshift({ order: ++this.order, data: this.focus, pasting: false });
    this.next();
  }

  /** The program cannot be reached for now. */
  private pause() {
    if (!this.live) return;
    this.live = false;
    this.held = this.kept(this.held);
    // What is typed meanwhile still shows, as it is sent once the program is back.
    void this.typing.offline(` sends once ${this.options.vm} is back`);
    // Only in the window's title: the screen is the program's. It is not noted as the title the program set.
    this.signed = true;
    if (!this.suspended) process.stdout.write(`\x1b]0;Reconnecting to ${this.options.vm}, Ctrl+C to leave\x07`);
  }

  /** Ctrl+Z stops this process, as it does the program on this machine, and `fg` shows it again. */
  private async suspend() {
    if (this.suspended) return;
    await this.typing.forget();
    const on = this.modes.on();
    process.stdout.write(this.leaving());
    this.suspended = true;
    process.stdin.setRawMode(false);
    process.kill(0, "SIGTSTP");
    // This runs once the process goes on. Where no shell can stop it, that is at once.
    await Bun.sleep(50);
    if (this.ended) return;
    process.stdin.setRawMode(true);
    this.suspended = false;
    process.stdout.write(on);
    this.nudge();
  }
}
