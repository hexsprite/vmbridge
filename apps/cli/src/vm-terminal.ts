// Shows a program that runs in a terminal on a VM, Claude Code, in this terminal as if it ran here.
//
// T3 on the VM hosts the terminal, and VM Bridge passes T3's terminal requests on. The program outlives the connection:
// after a drop, or the VM's sleep, this attaches again from the last output it got.
import { isCtrl, notTyped, type AgentTerminal } from "@vmbridge/contracts";
import { copyFromSequence } from "./clipboard.ts";
import { Connection, type Wire } from "./rpc-connection.ts";
import { TerminalModes } from "./terminal-modes.ts";
import { Typing } from "./typing.ts";

/** The longest text one `terminal.write` takes, in UTF-16 units. */
const writeLimit = 65_536;
/** How much of the past output to read when joining a running program, to learn what it switched on in its terminal. */
const historyBytes = 200_000;
/** The shell takes a moment to become the program, longer on a VM that just woke. */
const startLimitMs = 60_000;
/** Claude Code misses a size that changes back sooner than a few milliseconds. */
const redrawPauseMs = 50;
/** Claude Code copies when told to, by a key or the mouse. This leaves time for a slow VM and a long text. */
const copyMs = 30_000;
/** How many times to try before the first connection counts as failed. Later ones are tried until the user leaves. */
const firstTries = 5;

/** What Claude Code switches on as it starts and does not again when asked to draw its screen: see `TerminalModes`. */
const startModes = "\x1b[?25l\x1b[?2004h\x1b[?2031h\x1b[?1004h\x1b[>5u";

/**
 * Claude Code switches this on as it starts to read keys. A prompt and its Enter that wait for it from before are taken
 * as one text, which fills the input but is not sent.
 */
const readsKeys = "\x1b[?2004h";

/**
 * Enter as the keyboard modes that name each key send it. After a plain one that arrives together with text, as when
 * Claude Code is slow on a VM that just woke, the text stays in the input unsent.
 */
const namedEnter = "\x1b[13u";

/** Claude Code says this after a first Ctrl+C or Ctrl+D, and the same again ends it. */
const endsWith = { c: /ctrl.c again to exit/i, d: /ctrl.d again to exit/i };
/** What the terminal says about the mouse, and about the user coming to its window or leaving it. */
const reports = /\x1b\[(?:<\d+;\d+;\d+[Mm]|[IO])/g;
const quits = (data: string) => isCtrl(data, "c") || isCtrl(data, "d");

/** Cuts text into writes that fit, never inside a character of two units. */
export function* writes(data: string) {
  for (let start = 0; start < data.length; ) {
    let end = Math.min(start + writeLimit, data.length);
    if (end < data.length && /[\ud800-\udbff]/.test(data[end - 1]!)) end--;
    yield data.slice(start, end);
    start = end;
  }
}

interface Key {
  order: number;
  data: string;
  /** Whether it ends inside a paste, where a line's end is text and not Enter. */
  pasting: boolean;
}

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
  terminal: AgentTerminal;
  /** The VM's name, for the window title while it cannot be reached. */
  vm: string;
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
  /** Whether keys go to the program now. Otherwise they wait in `held`. */
  private live = false;
  /** Whether the window's title says that the program cannot be reached. */
  private signed = false;
  private held: Key[] = [];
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
  private retryTimer?: Timer;
  private suspended = false;
  /** Whether the program ended by itself. */
  private finished = false;
  private ended = false;
  private listening = false;
  /** Keys sent on this connection that have no answer yet. */
  private readonly unanswered = new Set<number>();
  private readonly decoder = new TextDecoder();

  constructor(private readonly options: Options) {
    const { threadId, terminalId, pid } = options.terminal;
    this.id = { threadId, terminalId };
    this.pid = pid;
    this.typing = new Typing(this.size, (text) => this.write(text), (sequence) => {
      if (performance.now() - this.usedAt < copyMs) copyFromSequence(sequence, (text) => this.write(text));
    });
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
    this.connect();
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
    clearTimeout(this.retryTimer);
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

  private connect() {
    const connection = new Connection(this.options.url, this.options.token, {
      open: () => this.attach(connection),
      lost: () => {
        if (this.ended) return;
        // Whether the VM took these is not known, so neither is what the input holds.
        if (this.unanswered.size) void this.typing.forget();
        this.unanswered.clear();
        this.pause();
        if (!this.cursor && this.tries >= firstTries) return this.done.reject(new Error("Could not open a connection to VM Bridge for the terminal."));
        this.retryTimer = setTimeout(() => this.connect(), Math.min(5_000, 250 * 2 ** this.tries++));
      },
    });
    this.connection = connection;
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
    this.connection?.request("terminal.write", { ...this.id, data: ` ${command}\r`, expectedPid: pid }, (frame) => {
      // Not typed, so the next attach types it.
      if (this.connection?.failure(frame)) this.pid = null;
    });
  }

  private notStarted() {
    const shown = Bun.stripANSI(this.hidden ?? "").trim().slice(-300);
    return new Error(`Claude Code did not start on ${this.options.vm}.${shown ? ` The VM said: ${shown}` : ""}`);
  }

  private print(output: string) {
    if (this.hidden !== null) {
      const { marker } = this.options.terminal;
      this.hidden += output;
      const at = this.hidden.indexOf(marker);
      if (at < 0 || !this.hidden.includes(readsKeys, at)) return;
      clearTimeout(this.startTimer);
      output = this.hidden.slice(at + marker.length);
      this.hidden = null;
      // What ran here before is gone, as after its VM lost its memory in its sleep. Its screen stayed until now, for
      // the user to go on typing in.
      void this.typing.output(this.leaving());
      void this.typing.started();
      this.takeOver();
      void this.typing.output(output);
      return this.resume();
    }
    void this.typing.output(output);
  }

  /** Shows a program that drew its screen for another terminal, or while this one missed too much to catch up. */
  private redraw(history: string) {
    this.takeOver();
    const modes = new TerminalModes();
    modes.see(startModes + history);
    void this.typing.output(this.modes.keyboardOff() + modes.on());
    this.nudge();
  }

  /** Makes Claude Code draw everything again, as it does when its size changes. */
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
    // The VM forgets the terminal, so opening this worktree again starts a new one. Not worth a long wait.
    const leave = () => this.done.resolve(code);
    setTimeout(leave, 2_000).unref();
    this.connection?.request("terminal.close", { ...this.id, deleteHistory: true }, leave);
  }

  // Keys

  private typed(data: string) {
    if (this.finished) return;
    if (isCtrl(data, "z")) return void this.suspend();
    // Claude Code cannot take them, and there would be no other way out.
    if (!this.live && quits(data)) return this.done.resolve(130);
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
    const leaves = this.live && (["c", "d"] as const).some((letter) => isCtrl(data, letter) && this.typing.shows(endsWith[letter]));
    for (const part of writes(data)) {
      const seen = this.paste.tail + part;
      const [begun, ended] = [seen.lastIndexOf("\x1b[200~"), seen.lastIndexOf("\x1b[201~")];
      this.paste = { open: begun === ended ? this.paste.open : begun > ended, tail: seen.slice(-5) };
      const key = { order: ++this.order, data: part, pasting: this.paste.open };
      // Before it is sent, so it shows first. A report that comes in one piece with letters is no key.
      const keys = part.replace(reports, "");
      if (keys && !notTyped.test(keys)) void this.typing.sent(key.order, keys);
      if (part.includes("\x1b[<")) void this.typing.pointed(part);
      if (this.live) this.send(key);
      else this.held.push(key);
    }
    // Claude Code takes a moment to end, which is not worth a wait. VM Bridge tidies up once it has.
    if (leaves) {
      this.finished = true;
      this.connection?.request("terminal.close", { ...this.id, deleteHistory: true });
      return this.done.resolve(0);
    }
    if (this.live) return;
    this.wanted = true;
    this.wake();
  }

  /** Sends a key without waiting for the last one's answer. The connection keeps their order. */
  private send({ order, data, pasting }: Key) {
    const { connection } = this;
    if (!connection) return;
    this.unanswered.add(order);
    if (!notTyped.test(data)) this.usedAt = performance.now();
    // Only to this program: a new shell in its place must not get what was meant for it.
    connection.request("terminal.write", { ...this.id, data, expectedPid: this.pid }, (frame) => {
      this.unanswered.delete(order);
      const failure = connection.failure(frame);
      if (!failure) return void this.typing.taken(order);
      // Only a key VM Bridge says it did not send is sent again. Any other may have arrived.
      if (!/nothing was sent/i.test(failure)) return void this.typing.forget();
      const typed = data.replace(reports, "");
      // One that quits must not wait for the VM either: it would quit Claude Code much later, or wake the VM for nobody.
      if (typed && !notTyped.test(typed) && !quits(typed)) this.held.push({ order, data: typed, pasting });
      else void this.typing.dropped(order);
      if (!notTyped.test(data) && !quits(data)) this.wanted = true;
      this.pause();
    });
  }

  private resume() {
    if (this.live) return;
    this.live = true;
    this.wanted = false;
    void this.typing.offline(null);
    if (this.signed && !this.suspended) process.stdout.write(this.modes.title());
    this.signed = false;
    // It may have changed while Claude Code could not hear of it.
    if (this.focus) this.send({ order: ++this.order, data: this.focus, pasting: false });
    const keys = this.held.sort((a, b) => a.order - b.order);
    this.held = [];
    for (const key of keys) this.send(key.pasting ? key : { ...key, data: key.data.replace(/\r$/, namedEnter) });
  }

  /** The program cannot be reached for now. */
  private pause() {
    if (!this.live) return;
    this.live = false;
    // What is typed meanwhile still shows, as it is sent once the program is back.
    void this.typing.offline(` sends once ${this.options.vm} is back`);
    // Only in the window's title: the screen is the program's. It is not noted as the title the program set.
    this.signed = true;
    if (!this.suspended) process.stdout.write(`\x1b]0;Reconnecting to ${this.options.vm}, Ctrl+C to leave\x07`);
  }

  /** Ctrl+Z stops this process, as it does Claude Code on this machine, and `fg` shows it again. */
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
