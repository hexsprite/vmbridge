// `vmbridge shell`: a shell on a VM, in this terminal. T3 on the VM runs it, and VM Bridge passes keys and output on.
import { shellThreadPrefix, type DeviceVm } from "@vmbridge/contracts";
import { signIn } from "./sign-in.ts";
import { wakeNamed } from "./vms.ts";

type Wire = Record<string, unknown>;

/** The longest text T3 takes at once, in UTF-16 units. */
const mostTyped = 65_536;
const pingMs = 10_000;
/** Pings without a sign of life after which the connection counts as lost. */
const mostUnheard = 3;

/** Switches off what a program cut short may have left on: mouse, focus and paste reports, key modes, colors, a hidden cursor. */
const usual = "\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1004l\x1b[?2004l\x1b[?1l\x1b>\x1b[<u\x1b[>4m\x1b[0m\x1b[?25h";

/** Why a request failed, or null when it did not. */
function failureOf(frame: Wire) {
  const exit = frame.exit as { _tag?: string; cause?: { defect?: unknown; error?: { message?: unknown } }[] } | undefined;
  if (exit?._tag !== "Failure") return null;
  const { defect, error } = exit.cause?.[0] ?? {};
  return String(defect ?? error?.message ?? "It gave no reason.");
}

const exitCode = ({ exitCode, exitSignal }: Wire) => (typeof exitSignal === "number" && exitSignal > 0 ? 128 + exitSignal : typeof exitCode === "number" ? exitCode : 1);

export async function openShell(names: string[]) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("vb shell needs a terminal for its keys and its screen. For a single command there is vb exec.");
  process.exitCode = await show(await wakeNamed("shell", names));
}

/** Shows a new shell on the VM until it ends, and answers its exit code. */
async function show(vm: DeviceVm): Promise<number> {
  const { stdin, stdout } = process;
  const { url, token } = await signIn();
  const address = new URL("/ws?orchestrationProtocol=2", url);
  address.protocol = address.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(address, { headers: { authorization: `Bearer ${token}` } });
  const done = Promise.withResolvers<number>();

  const answers = new Map<string, (frame: Wire) => void>();
  let requests = 0;
  const request = (tag: string, payload: Wire, answer: (frame: Wire) => void) => {
    const id = String(++requests);
    answers.set(id, answer);
    socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
  };

  const terminal = { threadId: `${shellThreadPrefix}${crypto.randomUUID()}`, terminalId: "shell" };
  const size = () => ({ cols: Math.min(stdout.columns || 80, 1000), rows: Math.min(stdout.rows || 24, 500) });
  /** The shell's process, once there is one. */
  let pid: number | null = null;
  /** Whether the VM takes keys now. */
  let connected = false;
  /** Keys not sent yet. They go one write at a time, so they stay in order and none is sent twice. */
  let typed = "";
  let sending = false;
  /** Whether a program has the terminal's other screen, and the end of the output, as a sequence can come in two pieces. */
  let otherScreen = false;
  let tail = "";

  const print = (text: string) => {
    const seen = tail + text;
    for (const [, end] of seen.matchAll(/\x1b\[\?1049([hl])/g)) otherScreen = end === "h";
    tail = seen.slice(-7);
    stdout.write(text);
  };
  const notice = (text: string) => stdout.write(`\r\n[${text.replace(/\p{Cc}/gu, "")}]\r\n`);

  const send = () => {
    if (sending || !connected || !typed) return;
    let end = Math.min(typed.length, mostTyped);
    // Never half a character.
    if (end < typed.length && /[\ud800-\udbff]/.test(typed[end - 1]!)) end--;
    sending = true;
    // Only to this shell. Another in its place, after the VM lost its memory, must not get what was meant for it.
    request("terminal.write", { ...terminal, data: typed.slice(0, end), ...(pid === null ? {} : { expectedPid: pid }) }, (frame) => {
      sending = false;
      const failure = failureOf(frame);
      if (failure === null) {
        typed = typed.slice(end);
        send();
      } else if (/nothing was sent/i.test(failure)) {
        // The keys woke it, and go out once its shell is back.
        connected = false;
        notice(`Waiting for ${vm.name} to wake. Ctrl+C leaves.`);
      } else done.reject(new Error(`The shell on ${vm.name} is gone: ${failure}`));
    });
  };
  const resize = () => connected && request("terminal.resize", { ...terminal, ...size() }, () => {});

  const receive = (event: Wire) => {
    if (event.type === "output") return print(String(event.data));
    if (event.type === "exited") return done.resolve(exitCode(event));
    if (event.type === "error") return done.reject(new Error(String(event.message)));
    if (event.type !== "snapshot" && event.type !== "restarted") return;
    // The shell is there: at the start, or back after the VM slept.
    const snapshot = event.snapshot as Wire;
    if (snapshot.status === "error") return done.reject(new Error(String(snapshot.error ?? `The shell did not start on ${vm.name}.`)));
    if (pid !== null && typeof snapshot.pid === "number" && snapshot.pid !== pid) {
      typed = "";
      notice(`${vm.name} did not keep its memory while it slept, so this is a new shell`);
    }
    if (typeof snapshot.pid === "number") pid = snapshot.pid;
    print(String(snapshot.history ?? ""));
    if (snapshot.status === "exited") return done.resolve(exitCode(snapshot));
    connected = true;
    resize();
    send();
  };

  let unheard = 0;
  const ping = setInterval(() => {
    if (++unheard > mostUnheard) return lost();
    if (socket.readyState === WebSocket.OPEN) socket.send('{"_tag":"Ping"}');
  }, pingMs);
  // VM Bridge closes a shell nobody shows any more.
  const lost = () => done.reject(new Error("Lost the connection to VM Bridge, so the shell was closed."));
  socket.onclose = socket.onerror = lost;
  socket.onmessage = ({ data }) => {
    unheard = 0;
    const frame = JSON.parse(String(data)) as Wire;
    const id = String(frame.requestId);
    const answer = answers.get(id);
    if (frame._tag === "Exit") answers.delete(id);
    answer?.(frame);
  };
  socket.onopen = () => {
    const { COLORTERM } = process.env;
    request("terminal.attach", { ...terminal, cwd: `/vms/${vm.id}/workspace`, ...size(), ...(COLORTERM ? { env: { COLORTERM } } : {}) }, (frame) => {
      if (frame._tag === "Chunk") return (frame.values as Wire[]).forEach(receive);
      done.reject(new Error(failureOf(frame) ?? `The shell on ${vm.name} was closed.`));
    });
  };

  const decoder = new TextDecoder();
  const type = (bytes: Buffer) => {
    const keys = decoder.decode(bytes, { stream: true });
    // Nothing on the VM can take it, and there is no other way out.
    if (!connected && keys.includes("\x03")) return done.resolve(130);
    typed += keys;
    send();
  };
  const signals = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;
  const ends = Object.entries(signals).map(([signal, code]) => [signal, () => done.resolve(code)] as const);
  const restore = () => {
    stdin.setRawMode(false);
    stdout.write((otherScreen ? "\x1b[?1049l" : "") + usual);
  };

  for (const [signal, end] of ends) process.on(signal, end);
  // However this process ends, a crash of its own too.
  process.on("exit", restore);
  stdout.on("resize", resize);
  stdin.setRawMode(true);
  // Raw mode still makes every new line start on the left. The VM's terminal did that where it was meant, and a program
  // that draws the screen moves straight down with it. Leaving raw mode puts this back too.
  Bun.spawnSync(["stty", "-opost"], { stdin: "inherit" });
  stdin.on("data", type);
  stdin.resume();
  try {
    return await done.promise;
  } finally {
    clearInterval(ping);
    socket.onclose = socket.onerror = socket.onmessage = null;
    socket.close();
    stdin.off("data", type);
    stdin.pause();
    stdout.off("resize", resize);
    process.off("exit", restore);
    for (const [signal, end] of ends) process.off(signal, end);
    restore();
  }
}
