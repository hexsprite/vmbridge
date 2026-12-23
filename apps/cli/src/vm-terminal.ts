// Shows a program that runs in a terminal on a VM, Claude Code, in this terminal as if it ran here.
//
// T3 on the VM hosts the terminal, and VM Bridge passes T3's terminal requests on. The program outlives the connection:
// after a drop, or the VM's sleep, this attaches again from the last output it got.
import type { AgentTerminal } from "@vmbridge/contracts";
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
/** How many times to try before the first connection counts as failed. Later ones are tried until the user leaves. */
const firstTries = 5;

/** What Claude Code switches on as it starts and does not again when asked to draw its screen: see `TerminalModes`. */
const startModes = "\x1b[?25l\x1b[?2004h\x1b[?2031h\x1b[?1004h\x1b[>5u";

/**
 * Claude Code switches this on as it starts to read keys. A prompt and its Enter that wait for it from before are taken
 * as one text, which fills the input but is not sent.
 */
const readsKeys = "\x1b[?2004h";

/** What a terminal sends by itself: pointer moves and focus changes. */
const report = /^(?:\x1b\[<(?:3[2-9]|[45]\d|6[0-3]);\d+;\d+[Mm]|\x1b\[[IO])+$/;
/** Reports, and answers to what a program asked the terminal. None of them changes what is typed. */
const notTyped = /^(?:\x1b\[<(?:3[2-9]|[45]\d|6[0-3]);\d+;\d+[Mm]|\x1b\[[IO]|\x1b\[\?[\d;]*\$?[a-z]|\x1b[\]P][^\x07\x1b]*(?:\x07|\x1b\\))+$/;

/** Whether `data` is Ctrl and this letter, sent plainly or in one of the keyboard modes Claude Code switches on. */
export function isCtrl(data: string, letter: string) {
  const code = letter.charCodeAt(0);
  if (data === String.fromCharCode(code & 31)) return true;
  const { key, modifiers } = (/^\x1b\[(?<key>\d+)(?::\d*)*;(?<modifiers>\d+)u$/.exec(data) ?? /^\x1b\[27;(?<modifiers>\d+);(?<key>\d+)~$/.exec(data))?.groups ?? {};
  // Past the first six bits are Caps Lock and Num Lock.
  return Number(key) === code && ((Number(modifiers) - 1) & 63) === 4;
}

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
  private order = 0;
  private startTimer?: Timer;
  private retryTimer?: Timer;
  private suspended = false;
  /** Whether the program ended by itself. */
  private finished = false;
  private ended = false;
  private readonly decoder = new TextDecoder();

  constructor(private readonly options: Options) {
    const { threadId, terminalId, pid } = options.terminal;
    this.id = { threadId, terminalId };
    this.pid = pid;
    this.typing = new Typing(this.size, (text) => this.write(text), copyFromSequence);
  }

  run() {
    const { stdin, stdout } = process;
    stdin.setRawMode(true);
    stdin.on("data", this.onInput);
    stdin.resume();
    stdout.on("resize", this.onResize);
    // The window is gone. The SIGHUP that comes with it ends this.
    stdout.on("error", () => {});
    process.on("SIGTERM", this.onTerminate);
    process.on("SIGHUP", this.onHangup);
    process.on("exit", this.switchBack);
    this.connect();
    return this.done.promise;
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
    let data = this.decoder.decode(bytes, { stream: true });
    // Typed before this took the terminal over, which makes a new line of Enter. Claude Code tells the two apart.
    if (!this.cursor) data = data.replaceAll("\n", "\r");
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
    // What ran here before is gone, as after its VM lost its memory in its sleep.
    void this.typing.output(this.leaving());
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
      this.resume();
    }
    void this.typing.output(output);
  }

  /** Shows a program that drew its screen for another terminal, or while this one missed too much to catch up. */
  private redraw(history: string) {
    const modes = new TerminalModes();
    modes.see(startModes + history);
    void this.typing.output(modes.on());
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
    if (this.live) {
      for (const part of writes(data)) this.send({ order: ++this.order, data: part });
      return;
    }
    // Claude Code cannot take it, and there would be no other way out.
    if (isCtrl(data, "c")) return this.done.resolve(130);
    if (report.test(data)) return;
    for (const part of writes(data)) this.held.push({ order: ++this.order, data: part });
    // Input for a sleeping VM wakes it, even input as empty as this. The keys follow once it is back.
    if (this.cursor && this.hidden === null) this.connection?.request("terminal.write", { ...this.id, data: "" });
  }

  /** Sends a key without waiting for the last one's answer. The connection keeps their order. */
  private send({ order, data }: Key) {
    const { connection } = this;
    if (!connection) return;
    if (!notTyped.test(data)) void this.typing.sent(order, data);
    if (data.includes("\x1b[<")) void this.typing.pointed(data);
    // Only to this program: a new shell in its place must not get what was meant for it.
    connection.request("terminal.write", { ...this.id, data, expectedPid: this.pid }, (frame) => {
      const failure = connection.failure(frame);
      if (!failure) return void this.typing.taken(order);
      // Only a key VM Bridge says it did not send is sent again. Any other may have arrived.
      if (!/nothing was sent/i.test(failure)) return;
      if (!report.test(data)) this.held.push({ order, data });
      this.pause();
    });
  }

  private resume() {
    if (this.live) return;
    this.live = true;
    if (this.signed && !this.suspended) process.stdout.write(this.modes.title());
    this.signed = false;
    const keys = this.held.sort((a, b) => a.order - b.order);
    this.held = [];
    for (const key of keys) this.send(key);
  }

  /** The program cannot be reached for now. */
  private pause() {
    if (!this.live) return;
    this.live = false;
    void this.typing.forget();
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
