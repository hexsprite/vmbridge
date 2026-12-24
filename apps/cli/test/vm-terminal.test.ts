import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isCtrl, type AgentTerminal } from "@vmbridge/contracts";
import { claudeCode, draftKeys } from "../src/claude.ts";
import { writes } from "../src/vm-terminal.ts";
import { usual } from "./grok-screens.ts";
import { padded, plain, regular } from "./pi-screens.ts";

interface Request {
  id: string;
  tag: string;
  payload: Record<string, unknown>;
}

const marker = "\x1b]7717;test\x07";
const command = "exec bash '/root/start.sh'";
const running: AgentTerminal = { threadId: "claude-1", terminalId: "claude", cwd: "/vms/vm1/tree", command, marker, pid: null };
const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function until<T>(what: string, answer: () => T | undefined | false | null) {
  for (const end = Date.now() + 5_000; Date.now() < end; await Bun.sleep(5)) {
    const value = answer();
    if (value) return value;
  }
  throw new Error(`Waited too long for ${what}.`);
}

/** The size of the terminal for each app. Pi's and Grok's are those of their recorded screens. */
const sizes = { claude: { cols: 80, rows: 24 }, pi: { cols: 40, rows: 10 }, grok: { cols: 60, rows: 14 }, droid: { cols: 60, rows: 14 } };

/** Runs the terminal client in a pty, with this test in the place of VM Bridge and the VM's T3. */
function open(terminal: Partial<AgentTerminal> = {}, bin = "", env: Record<string, string> = {}, app: keyof typeof sizes = "claude", early = false) {
  const requests: Request[] = [];
  const attaches = () => requests.filter((request) => request.tag === "terminal.attach");
  let socket: Bun.ServerWebSocket<undefined> | null = null;
  /** Why a request fails. An empty text lets it through, and null leaves it without an answer. */
  const vm = { answer: (_request: Request): string | null => "", refuse: false, asked: 0 };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      vm.asked++;
      if (!vm.refuse && request.headers.get("authorization") === "Bearer secret" && server.upgrade(request)) return;
      return new Response(null, { status: 503 });
    },
    websocket: {
      open: (ws) => void (socket = ws),
      message(ws, message) {
        const frame = JSON.parse(String(message)) as Request & { _tag: string };
        if (frame._tag === "Ping") ws.send('{"_tag":"Pong"}');
        if (frame._tag !== "Request") return;
        requests.push(frame);
        if (frame.tag === "terminal.attach") return;
        const failure = vm.answer(frame);
        if (failure === null) return;
        // Closing a terminal ends what shows it, before the answer comes.
        if (frame.tag === "terminal.close") ws.send(JSON.stringify({ _tag: "Exit", requestId: attaches().at(-1)!.id, exit: { _tag: "Success", value: null } }));
        const exit = failure ? { _tag: "Failure", cause: [{ _tag: "Fail", error: { message: failure } }] } : { _tag: "Success", value: null };
        ws.send(JSON.stringify({ _tag: "Exit", requestId: frame.id, exit }));
      },
    },
  });

  const options = { token: "secret", vm: "vm1", terminal: { ...running, ...terminal } };
  const program = `import { showVmTerminal } from ${JSON.stringify(join(import.meta.dir, "../src/vm-terminal.ts"))};
import { Connection } from ${JSON.stringify(join(import.meta.dir, "../src/rpc-connection.ts"))};
import { ${app}App as app } from ${JSON.stringify(join(import.meta.dir, `../src/${app}.ts`))};
const typed = [];
const keep = (bytes) => typed.push(String(bytes));
process.stdin.setRawMode(true);
process.stdin.on("data", keep);
const ahead = { cancelled: new Promise(() => {}), take: () => (process.stdin.off("data", keep), typed) };
const url = new URL("http://127.0.0.1:${server.port}/ws");
const connection = ${early} ? new Connection(url, "secret") : undefined;
if (connection) await Bun.sleep(300);
try {
  process.exitCode = await showVmTerminal({ url, connection, app, ahead, ...${JSON.stringify(options)} });
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}`;
  let shown = "";
  const decoder = new TextDecoder();
  const child = Bun.spawn([process.execPath, "-e", program], {
    env: { PATH: `${bin}:${process.env.PATH}`, TERM: "xterm-256color", ...env },
    terminal: { ...sizes[app], data: (_, bytes) => void (shown += decoder.decode(bytes, { stream: true })) },
  });
  const pty = child.terminal!;
  const flags = pty.localFlags;
  cleanups.push(() => child.kill("SIGKILL"), () => server.stop(true));

  let attached = 0;
  return {
    vm,
    child,
    requests,
    // A pty adds its own return before a new line, or does not.
    shown: () => shown.replaceAll("\r\r\n", "\r\n"),
    type: (keys: string) => pty.write(keys),
    /** What was typed on the VM's terminal, in order. */
    typed: () => requests.filter(({ tag, payload }) => tag === "terminal.write" && payload.data).map(({ payload }) => payload.data),
    /** Waits for the next attach and answers it. */
    async attach(snapshot: Record<string, unknown>) {
      const request = await until("an attach", () => attaches()[attached]);
      attached++;
      const values = [{ type: "snapshot", snapshot: { status: "running", exitCode: null, exitSignal: null, sessionGeneration: "g1", rows: 24, ...snapshot } }];
      socket!.send(JSON.stringify({ _tag: "Chunk", requestId: request.id, values }));
      return request.payload;
    },
    event(event: Record<string, unknown>) {
      socket!.send(JSON.stringify({ _tag: "Chunk", requestId: attaches().at(-1)!.id, values: [event] }));
    },
    cut: () => socket!.terminate(),
    sees: (text: string) => until(`"${text}" on the screen`, () => shown.includes(text)),
    /** Whether keys come here one by one and unseen, as a program with a screen needs. */
    raw: () => pty.localFlags !== flags,
    /** The exit code, once the terminal is as it was before. */
    async exited() {
      const code = await child.exited;
      await Bun.sleep(20);
      expect(pty.localFlags).toBe(flags);
      return code;
    },
  };
}

/** A client that shows a program which just started. */
async function started(bin?: string, env?: Record<string, string>) {
  const client = open({}, bin, env);
  await client.attach({ pid: 7, history: "root@vm:~# ", sequence: 1 });
  await until("the command", () => client.typed().length === 1);
  client.event({ type: "output", data: `${marker}\x1b[?25l\x1b[?2004h\x1b[?1000hWelcome`, sequence: 2 });
  await client.sees("Welcome");
  expect(client.raw()).toBe(true);
  return client;
}

/** A client that shows Pi, which just started. */
async function startedPi(screen = plain.started) {
  const client = open({}, "", {}, "pi");
  await client.attach({ pid: 7, history: "root@vm:~# ", sequence: 1 });
  await until("the command", () => client.typed().length === 1);
  client.event({ type: "output", data: marker + screen, sequence: 2 });
  await client.sees("fake");
  return client;
}

/** A client that shows Grok, which just started. */
async function startedGrok() {
  const client = open({}, "", {}, "grok");
  await client.attach({ pid: 7, history: "root@vm:~# ", sequence: 1 });
  await until("the command", () => client.typed().length === 1);
  client.event({ type: "output", data: marker + usual.started, sequence: 2 });
  await client.sees("Resume session");
  return client;
}

/** What switches off all that the program in `started` switched on. */
const switchedOff = "\x1b[?1000l\x1b[?2004l\x1b[?25h\x1b[0m\x1b]0;\x07";

test("shows the program and nothing of the shell it starts from, and ends with its exit code", async () => {
  const client = open();
  await client.attach({ pid: 7, history: "root@vm:~# ", sequence: 1 });
  await until("the command", () => client.typed().length === 1);
  expect(client.requests.at(-1)!.payload).toMatchObject({ data: ` ${command}\r`, expectedPid: 7 });
  // Typed before the program can take it: it waits, as the shell must not get it.
  client.type("hi");
  client.event({ type: "output", data: ` ${command}\r\n${marker.slice(0, 4)}`, sequence: 2 });
  await Bun.sleep(50);
  expect(client.typed()).toHaveLength(1);
  // Nor may Claude Code before it reads keys: it would not send a prompt that waits for it together with its Enter.
  client.event({ type: "output", data: `${marker.slice(4)}\x1b[?25l\x1b[?20`, sequence: 3 });
  await Bun.sleep(50);
  expect(client.typed()).toHaveLength(1);
  client.event({ type: "output", data: "04h\x1b[?1000hWelcome", sequence: 4 });
  await client.sees("Welcome");
  await until("the keys", () => client.typed().length === 2);
  expect(client.typed()[1]).toBe("hi");
  expect(client.shown()).toBe("\x1b[?25l\x1b[?2004h\x1b[?1000hWelcome");

  // Ctrl+C and Esc are the program's.
  client.type("\x03");
  await until("Ctrl+C", () => client.typed().includes("\x03"));
  client.type("\x1b");
  await until("Esc", () => client.typed().includes("\x1b"));

  const ended = performance.now();
  client.event({ type: "exited", exitCode: 3, exitSignal: null, sequence: 4 });
  expect(await client.exited()).toBe(3);
  // As quickly as it does here, not after a time limit.
  expect(performance.now() - ended).toBeLessThan(1_500);
  expect(client.requests.at(-1)).toMatchObject({ tag: "terminal.close", payload: { deleteHistory: true } });
  expect(client.shown()).toEndWith(`Welcome${switchedOff}\r\n`);
});

test("uses the connection made while the VM got ready, or makes another when that one is lost by then", async () => {
  for (const refuse of [false, true]) {
    const client = open({}, "", {}, "claude", true);
    client.vm.refuse = refuse;
    await until("the early connection", () => client.vm.asked === 1);
    client.vm.refuse = false;
    await client.attach({ pid: 7, history: "root@vm:~# ", sequence: 1 });
    await until("the command", () => client.typed().length === 1);
    expect(client.vm.asked).toBe(refuse ? 2 : 1);
  }
});

test("a prompt written during the launch goes in as one text, then its Enter", () => {
  const keys = (text: string, cursor = text.length, send = false, rest = "") => draftKeys({ text, cursor, send, rest });
  expect(keys("")).toEqual([]);
  expect(keys("fix")).toEqual(["fix"]);
  expect(keys("fix\nit", 3, true)).toEqual(["\x1b[200~fix\nit\x1b[201~", "\r"]);
  // Not sent yet, the cursor stays where it was, and what was cut off goes on.
  const left = "\x1b[D";
  expect(keys("ab", 1)).toEqual(["b", left, "a"]);
  expect(keys("a👩‍👩‍👧\nb", 1)).toEqual(["\x1b[200~👩‍👩‍👧\nb\x1b[201~", left.repeat(3), "a"]);
  // First in the input, this would switch to shell mode.
  expect(keys("a!b", 1)).toEqual(["a!b", left.repeat(2)]);
  expect(keys("fix", 3, false, "\x1b[200~")).toEqual(["fix", "\x1b[200~"]);
});

test("an Enter that waited with other keys goes out as a key of its own, which Claude Code cannot take for part of the text", async () => {
  const client = open();
  await client.attach({ pid: 7, history: "root@vm:~# ", sequence: 1 });
  await until("the command", () => client.typed().length === 1);
  const type = async (...keys: string[]) => {
    for (const key of keys) {
      client.type(key);
      await Bun.sleep(30);
    }
  };
  await type("fix it", "\r");
  client.event({ type: "output", data: `${marker}\x1b[?2004hWelcome`, sequence: 2 });
  await until("the prompt", () => client.typed().length === 2);
  expect(client.typed()[1]).toBe("fix it\x1b[13u");

  client.cut();
  await client.sees("Reconnecting to vm1");
  await type("go on", "\r");
  await client.attach({ pid: 7, history: "", incremental: true, sequence: 2 });
  await until("the next prompt", () => client.typed().length === 3);
  expect(client.typed()[2]).toBe("go on\x1b[13u");

  client.cut();
  await until("a second drop", () => client.shown().split("Reconnecting to vm1").length === 3);
  await type("and on\r");
  await client.attach({ pid: 7, history: "", incremental: true, sequence: 2 });
  await until("the prompt that came with its Enter", () => client.typed().length === 4);
  expect(client.typed()[3]).toBe("and on\x1b[13u");
  // One typed while Claude Code can be reached stays as the terminal sent it.
  await type("\r");
  expect(client.typed().at(-1)).toBe("\r");
});

test("an Enter pressed while Pi is starting waits until Pi takes one, with what is typed after it", async () => {
  const at = plain.started.indexOf("\x1b]0;") + 2;
  const client = open({}, "", {}, "pi");
  await client.attach({ pid: 7, history: "root@vm:~# ", sequence: 1 });
  await until("the command", () => client.typed().length === 1);
  for (const key of ["fix it", "\r"]) {
    client.type(key);
    await Bun.sleep(30);
  }
  client.event({ type: "output", data: marker + plain.started.slice(0, at), sequence: 2 });
  await until("the text", () => client.typed().length === 2);
  // Pi waits for what the terminal says about its colors.
  const color = "\x1b]11;rgb:0000/0000/0000\x07";
  for (const key of ["and", color, "\r"]) {
    client.type(key);
    await Bun.sleep(30);
  }
  expect(client.typed().slice(1)).toEqual(["fix it", color]);
  client.event({ type: "output", data: plain.started.slice(at), sequence: 3 });
  await until("the rest", () => client.typed().length === 5);
  expect(client.typed().slice(3)).toEqual(["\x1b[13u", "and\x1b[13u"]);
  client.type("\r");
  await until("one pressed later", () => client.typed().length === 6);
});

test("an Enter does not wait for ever when Pi asks something as it starts", async () => {
  const client = open({}, "", {}, "pi");
  await client.attach({ pid: 7, history: "root@vm:~# ", sequence: 1 });
  await until("the command", () => client.typed().length === 1);
  client.event({ type: "output", data: `${marker}\x1b[?2004hTrust it?`, sequence: 2 });
  await client.sees("Trust it?");
  client.type("\r");
  await until("the Enter", () => client.typed().length === 2);
});

test("a line's end at the end of one piece of a paste stays as it is, also when the paste began before the drop", async () => {
  const client = await started();
  client.type("\x1b[200~one\r");
  await until("its start", () => client.typed().length === 2);
  client.cut();
  await client.sees("Reconnecting to vm1");
  for (const piece of ["two\r", "three\r\x1b[20", "1~\r"]) {
    client.type(piece);
    await Bun.sleep(30);
  }
  await client.attach({ pid: 7, history: "", incremental: true, sequence: 2 });
  await until("the rest", () => client.typed().length === 3);
  expect(client.typed().slice(1)).toEqual(["\x1b[200~one\r", "two\rthree\r\x1b[201~\x1b[13u"]);
});

test("the Ctrl+C that ends Claude Code ends this at once, without waiting for the VM", async () => {
  const client = await started();
  client.type("\x03");
  await until("Ctrl+C", () => client.typed().includes("\x03"));
  // Only the second one ends it, and Claude Code says so.
  client.event({ type: "output", data: "\x1b[2J\x1b[H❯\u00a0\r\n───\r\n  Press Ctrl-C again to exit\x1b[1;3H", sequence: 3 });
  await client.sees("again to exit");
  client.vm.answer = () => null;
  const pressed = performance.now();
  client.type("\x03");
  expect(await client.exited()).toBe(0);
  expect(performance.now() - pressed).toBeLessThan(400);
  expect(client.requests.slice(-2)).toMatchObject([
    { tag: "terminal.write", payload: { data: "\x03" } },
    { tag: "terminal.close", payload: { deleteHistory: true } },
  ]);
});

test("says what the VM's shell said when the program does not start", async () => {
  const client = open();
  await client.attach({ pid: 7, history: "root@vm:~# ", sequence: 1 });
  await until("the command", () => client.typed().length === 1);
  client.event({ type: "output", data: "bash: claude: command not found\r\n", sequence: 2 });
  client.event({ type: "exited", exitCode: 127, exitSignal: null, sequence: 3 });
  expect(await client.exited()).toBe(1);
  expect(client.shown()).toContain("Claude Code did not start on vm1. The VM said: bash: claude: command not found");
});

test("after a drop it goes on where the output ended, and sends no key twice", async () => {
  const client = await started();
  client.type("a");
  await until("a key", () => client.typed().length === 2);
  // This one reaches the VM, but the connection goes before the answer comes.
  client.vm.answer = () => null;
  client.type("b");
  await until("a key", () => client.typed().length === 3);
  client.cut();
  await client.sees("Reconnecting to vm1");
  client.type("c");
  await Bun.sleep(50);
  client.type("\x1b[<35;10;10M");
  await Bun.sleep(50);

  client.vm.answer = () => "";
  expect(await client.attach({ pid: 7, history: " back", incremental: true, sequence: 9 })).toMatchObject({ sessionGeneration: "g1", afterSequence: 2, resume: true });
  await client.sees(" back");
  await until("the key typed meanwhile", () => client.typed().includes("c"));
  client.type("d");
  await until("a key", () => client.typed().includes("d"));
  // The pointer's moves meanwhile are of no use any more.
  expect(client.typed().slice(1)).toEqual(["a", "b", "c", "d"]);
});

test("only a key VM Bridge says it did not send goes out again once the VM is back, before those typed after it", async () => {
  const client = await started();
  client.vm.answer = ({ payload }) => (payload.data === "a" ? "The VM is not reachable, so nothing was sent." : "The VM did not answer.");
  client.type("x");
  await until("a key", () => client.typed().includes("x"));
  client.type("a");
  await client.sees("Reconnecting to vm1");
  client.type("b");
  await Bun.sleep(50);
  client.vm.answer = () => "";
  client.cut();
  await client.attach({ pid: 7, history: "", incremental: true, sequence: 2 });
  await until("both keys", () => client.typed().length === 4);
  expect(client.typed().slice(1)).toEqual(["x", "a", "ab"]);
});

test("a long paste, which a terminal hands over in pieces, goes out in one write, as T3 can swap two that come together", async () => {
  const client = await started();
  const paste = `\x1b[200~${"some words\r".repeat(2_000)}\x1b[201~`;
  client.type(paste);
  await until("all of it", () => client.typed().slice(1).join("").length >= paste.length);
  expect(client.typed().slice(1)).toEqual([paste]);
  // Two that do not fit in one keep a distance.
  const at: number[] = [];
  client.vm.answer = () => (at.push(performance.now()), "");
  const longer = `\x1b[200~${"some words\r".repeat(8_000)}\x1b[201~`;
  client.type(longer);
  await until("all of the longer one", () => client.typed().slice(2).join("").length >= longer.length);
  expect(client.typed().slice(2).join("")).toBe(longer);
  expect(at.length).toBeLessThan(10);
  expect(Math.min(...at.slice(1).map((time, index) => time - at[index]!))).toBeGreaterThan(2);
});

test("keys that waited go out together, but nothing right behind an Enter or an Esc, whose meaning it would change", async () => {
  const client = await started();
  client.cut();
  await client.sees("Reconnecting to vm1");
  for (const key of ["f", "i", "x", "\r", "n", "o", "\x1b", "b", "y"]) {
    client.type(key);
    await Bun.sleep(30);
  }
  // Those still waiting for their turn when the VM goes again keep their place.
  client.vm.answer = ({ payload }) => (payload.data ? "The VM is not reachable, so nothing was sent." : "");
  await client.attach({ pid: 7, history: "", incremental: true, sequence: 2 });
  await until("the first of them", () => client.typed().length > 1);
  await Bun.sleep(50);
  client.vm.answer = () => "";
  client.cut();
  await client.attach({ pid: 7, history: "", incremental: true, sequence: 2 });
  await until("the last of them", () => client.typed().includes("by"));
  expect(client.typed().slice(-3)).toEqual(["fix\x1b[13u", "no\x1b", "by"]);
});

test("a new shell in the program's place starts it again and gets none of its keys", async () => {
  // A VM that lost its memory counts processes from the start again, so the new shell can have the old program's ID.
  for (const pid of [8, 7]) {
    const client = await started();
    client.cut();
    await client.sees("Reconnecting to vm1");
    client.type("rm -rf x\r");
    await Bun.sleep(50);
    await client.attach({ pid, history: "root@vm:~# ", sessionGeneration: "g2", sequence: 1 });
    await until("the command", () => client.typed().length === 2);
    await Bun.sleep(50);
    expect(client.typed()).toHaveLength(2);
    expect(client.requests.at(-1)!.payload).toMatchObject({ data: ` ${command}\r`, expectedPid: pid });
    client.event({ type: "output", data: `${marker}\x1b[?2004hAgain`, sequence: 2 });
    await until("the keys", () => client.typed().length === 3);
    expect(client.requests.at(-1)!.payload).toMatchObject({ data: "rm -rf x\x1b[13u", expectedPid: pid });

    // T3 can also put a new shell there while this is connected.
    client.event({ type: "restarted", snapshot: { status: "running", pid: 9, history: "root@vm:~# ", exitCode: null, exitSignal: null, sequence: 3 } });
    await until("the command", () => client.typed().length === 4);
    client.type("y");
    await Bun.sleep(50);
    expect(client.typed()).toHaveLength(4);
    expect(client.shown()).not.toContain("root@vm");
  }
});

test("typing goes on in the old screen until Claude Code has started again on a VM that lost its memory", async () => {
  const client = await started();
  const rule = "─".repeat(80);
  client.event({ type: "output", data: `\x1b[H\x1b[2J\r\n${rule}\r\n❯\u00a0\r\n${rule}\x1b[1A\x1b[3G`, sequence: 3 });
  await client.sees("❯");
  client.vm.answer = () => "This terminal's VM is not connected, so nothing was sent.";
  client.type("a");
  await client.sees("Reconnecting to vm1");
  await client.sees("\x1b[0ma");

  client.vm.answer = () => "";
  client.cut();
  await client.attach({ pid: 8, history: "root@vm:~# ", sessionGeneration: "g2", sequence: 1 });
  await until("the command", () => client.typed().length === 3);
  client.type("b");
  await client.sees("\x1b[0mb");
  expect(client.shown()).not.toContain(switchedOff);

  client.event({ type: "output", data: `${marker}\x1b[?2004hAgain`, sequence: 2 });
  await client.sees("Again");
  expect(client.shown()).toContain(switchedOff);
  await until("both keys", () => client.typed().length === 4);
  expect(client.typed()[3]).toBe("ab");
});

test.each(["\x1b[I", "\x1b[<0;10;10M\x1b[<0;10;10m"])("letters show when they come in one piece with word of the window or the mouse: %j", async (report) => {
  for (const answer of ["This terminal's VM is not connected, so nothing was sent.", null]) {
    const client = await started();
    const rule = "─".repeat(80);
    client.event({ type: "output", data: `\x1b[H\x1b[2J\r\n${rule}\r\n❯\u00a0\r\n${rule}\r\n  -- INSERT --\x1b[2A\x1b[3G`, sequence: 3 });
    await client.sees("-- INSERT --");
    client.vm.answer = () => answer;
    client.type(`${report}typed`);
    await until("the letters", () => Bun.stripANSI(client.shown()).includes("typed"));
  }
});

test("Claude Code hears whether the user is in the window once the VM is back, and nothing of their clicks meanwhile", async () => {
  const client = await started();
  client.type("\x1b[O");
  await until("word that the user left", () => client.typed().length === 2);
  client.vm.answer = () => "This terminal's VM is not connected, so nothing was sent.";
  client.type("\x1b[I\x1b[<0;10;10M");
  await client.sees("Reconnecting to vm1");
  client.type("\x1b[<0;10;10m");
  await Bun.sleep(50);
  client.type("a");
  await Bun.sleep(50);

  client.vm.answer = () => "";
  client.cut();
  await client.attach({ pid: 7, history: " back", incremental: true, sequence: 2 });
  await until("the key", () => client.typed().length === 4);
  expect(client.typed()[3]).toBe("\x1b[Ia");
});

test("a click wakes the VM though the connection is lost before it is heard, and coming to the window does not", async () => {
  for (const [does, wakes] of [["\x1b[<0;10;10M", true], ["\x1b[I", false]] as const) {
    for (const lost of ["before", "after"]) {
      const client = await started();
      const asked = () => client.requests.filter(({ tag, payload }) => tag === "terminal.write" && payload.data === "").length;
      client.vm.answer = () => "This terminal's VM is not connected, so nothing was sent.";
      if (lost === "before") {
        client.vm.refuse = true;
        client.cut();
        await client.sees("Reconnecting to vm1");
      }
      client.type(does);
      if (lost === "after") {
        await client.sees("Reconnecting to vm1");
        client.cut();
      } else await Bun.sleep(50);
      const before = asked();
      const attaches = () => client.requests.filter(({ tag }) => tag === "terminal.attach").length;
      const attached = attaches();
      client.vm.refuse = false;
      await until("the next attach", () => attaches() > attached);
      await Bun.sleep(50);
      expect([does, lost, asked() > before]).toEqual([does, lost, wakes]);
    }
  }
});

test("Ctrl+C leaves while the VM cannot be reached, and gives the terminal back", async () => {
  const client = await started();
  client.vm.refuse = true;
  client.cut();
  await client.sees("Reconnecting to vm1");
  client.type("\x03");
  expect(await client.exited()).toBe(130);
  expect(client.typed()).toHaveLength(1);
  expect(client.shown()).toEndWith(`${switchedOff}\r\n`);
});

test("a Ctrl+C a sleeping VM did not get never reaches Claude Code later, and the next one leaves", async () => {
  const client = await started();
  client.vm.answer = () => "This terminal's VM is not connected, so nothing was sent.";
  client.type("\x03");
  await client.sees("Reconnecting to vm1");
  client.vm.answer = () => "";
  client.cut();
  await client.attach({ pid: 7, history: " back", incremental: true, sequence: 2 });
  await client.sees(" back");
  client.type("a");
  await until("a key", () => client.typed().includes("a"));
  expect(client.typed().slice(1)).toEqual(["\x03", "a"]);

  client.vm.answer = () => "This terminal's VM is not connected, so nothing was sent.";
  client.type("\x03");
  await until("a second Ctrl+C", () => client.typed().length === 4);
  await Bun.sleep(50);
  client.type("\x03");
  expect(await client.exited()).toBe(130);
});

test("keys that wait for a VM say so again after a dropped connection, so it goes on waking", async () => {
  const client = await started();
  client.vm.answer = () => "This terminal's VM is not connected, so nothing was sent.";
  client.type("h");
  await client.sees("Reconnecting to vm1");
  const wakes = () => client.requests.filter(({ tag, payload }) => tag === "terminal.write" && payload.data === "").length;
  expect(wakes()).toBe(0);
  client.cut();
  await until("word that keys wait", () => wakes() === 1);
  client.type("\x04");
  expect(await client.exited()).toBe(130);
});

test("a signal gives the terminal back and leaves the program running", async () => {
  const client = await started();
  client.child.kill("SIGTERM");
  expect(await client.exited()).toBe(143);
  expect(client.typed()).toHaveLength(1);
  expect(client.requests.some((request) => request.tag === "terminal.close")).toBe(false);
  expect(client.shown()).toEndWith(`${switchedOff}\r\n`);
});

test("what Claude Code copies lands on this machine's clipboard, and the VM cannot read it", async () => {
  const bin = mkdtempSync(join(tmpdir(), "vmbridge-copy-"));
  cleanups.push(() => rmSync(bin, { recursive: true, force: true }));
  const clipboard = join(bin, "clipboard");
  writeFileSync(join(bin, "pbcopy"), `#!/bin/sh\ncat >> '${clipboard}'\n`, { mode: 0o755 });
  const client = await started(bin);
  // Nobody did anything here yet that Claude Code could copy for.
  client.event({ type: "output", data: `\x1b]52;c;${btoa("unasked")}\x07`, sequence: 3 });
  await Bun.sleep(100);
  expect(existsSync(clipboard)).toBe(false);
  // Letting go of the mouse button copies what it marked.
  client.type("\x1b[<0;10;5m");
  await until("the mouse", () => client.typed().length === 2);
  const text = `naïve “copy” 日本\n${"long ".repeat(400)}`;
  const sequence = `\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`;
  client.event({ type: "output", data: "\x1b]52;c;?\x07", sequence: 3 });
  // Long ones arrive in pieces.
  client.event({ type: "output", data: sequence.slice(0, 900), sequence: 4 });
  client.event({ type: "output", data: sequence.slice(900), sequence: 5 });
  await until("the copied text", () => existsSync(clipboard) && readFileSync(clipboard, "utf8") === text);
  expect(client.typed()).toHaveLength(2);
});

test("where no command can copy, the terminal is asked to, and only for something the user did", async () => {
  const client = await started("", { SSH_CONNECTION: "10.0.0.1 1 10.0.0.2 22" });
  const copy = (text: string) => `\x1b]52;c;${btoa(text)}\x07`;
  client.event({ type: "output", data: `${copy("unasked")}one`, sequence: 3 });
  await client.sees("one");
  client.type("\x1b[<0;10;5m");
  await until("the mouse", () => client.typed().length === 2);
  client.event({ type: "output", data: `${copy("asked")}\x1b]52;c;?\x07two`, sequence: 4 });
  await client.sees("two");
  expect(client.shown()).toContain(copy("asked"));
  expect(client.shown()).not.toContain(btoa("unasked"));
  expect(client.shown()).not.toContain("52;c;?");
});

test("joining a running program types nothing and has it draw its screen at this size", async () => {
  const client = open({ pid: 7 });
  // Another terminal of 20 rows shows it too, so it has the smaller size.
  await client.attach({ pid: 7, history: "\x1b[?1049h\x1b[?1000h", rows: 20, sequence: 5 });
  await until("two sizes", () => client.requests.filter((request) => request.tag === "terminal.resize").length === 2);
  // Told the same size, it would draw nothing.
  expect(client.requests.slice(1).map(({ payload }) => [payload.cols, payload.rows])).toEqual([[80, 19], [80, 24]]);
  expect(client.typed()).toEqual([]);
  await client.sees("\x1b[?1000h");
  client.child.kill("SIGTERM");
  expect(await client.exited()).toBe(143);
  expect(client.shown()).toContain("\x1b[?1000l");
  expect(client.shown()).toContain("\x1b[?1049l");
});

test("a program drawn again after a long drop leaves nothing of its keyboard modes behind", async () => {
  const client = await started();
  client.event({ type: "output", data: "\x1b[>5u", sequence: 3 });
  await client.sees("\x1b[>5u");
  client.cut();
  await client.sees("Reconnecting to vm1");
  await client.attach({ pid: 7, history: "", sequence: 90 });
  await until("two sizes", () => client.requests.filter((request) => request.tag === "terminal.resize").length === 2);
  client.child.kill("SIGTERM");
  expect(await client.exited()).toBe(143);
  // They are a stack in the terminal: each one put on it has to come off.
  expect(client.shown().match(/\x1b\[(?:>5|<)u/g)).toEqual(["\x1b[>5u", "\x1b[<u", "\x1b[>5u", "\x1b[<u"]);
});

test("knows Ctrl+C in every way a terminal sends it, and cuts a long paste between characters", () => {
  for (const data of ["\x03", "\x1b[99;5u", "\x1b[99:67;5u", "\x1b[27;5;99~", "\x1b[99;69u"]) expect(isCtrl(data, "c")).toBe(true);
  for (const data of ["c", "\x1b[99;6u", "\x1b[99;1u", "\x1b[122;5u", "\x03\x03"]) expect(isCtrl(data, "c")).toBe(false);

  const text = `${"a".repeat(65_535)}😀${"b".repeat(70_000)}`;
  const parts = [...writes(text)];
  expect(parts.join("")).toBe(text);
  expect(parts.map((part) => part.length)).toEqual([65_535, 65_536, 4_466]);
});

test("takes the user's portable settings along, except those the repository sets itself", () => {
  const dir = mkdtempSync(join(tmpdir(), "vmbridge-claude-"));
  const before = process.env.CLAUDE_CONFIG_DIR;
  cleanups.push(() => {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = before;
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.CLAUDE_CONFIG_DIR = join(dir, "config");
  // A machine without settings has nothing to take along.
  expect(claudeCode.settings!(dir)).toEqual({});

  mkdirSync(join(dir, "config"));
  mkdirSync(join(dir, ".claude"));
  const user = { model: "opus", theme: "dark", env: { ANTHROPIC_API_KEY: "x" }, apiKeyHelper: "/bin/key", permissions: { defaultMode: "plan", allow: ["Bash"] } };
  writeFileSync(join(dir, "config/settings.json"), JSON.stringify(user));
  writeFileSync(join(dir, ".claude/settings.json"), JSON.stringify({ model: "sonnet", hooks: {} }));
  expect(claudeCode.settings!(dir)).toEqual({ theme: "dark", permissions: { defaultMode: "plan" } });

  // Each setting of each model counts on its own.
  const models = (modelSettings: object) => JSON.stringify({ modelSettings });
  writeFileSync(join(dir, "config/settings.json"), models({ opus: { effortLevel: "high" }, sonnet: { effortLevel: "low", autoCompactWindow: "auto" }, haiku: { effortLevel: "low" } }));
  writeFileSync(join(dir, ".claude/settings.json"), models({ sonnet: { effortLevel: "high" }, haiku: { effortLevel: "medium" } }));
  expect(claudeCode.settings!(dir)).toEqual({ modelSettings: { opus: { effortLevel: "high" }, sonnet: { autoCompactWindow: "auto" } } });
});

test("Ctrl+D takes Pi's screen away at once, and what Pi leaves behind stays without its advice on how to come back", async () => {
  const client = await startedPi();
  client.type("\x1b[100;5u\x1b[100;5:3u");
  await client.sees("\x1b[?1049l");
  expect(client.typed()).toHaveLength(2);
  // Pi is gone for the user, so nothing more goes to it.
  client.type("x");
  // The advice can come in pieces.
  const cut = plain.quit.indexOf("To resume") + 6;
  client.event({ type: "output", data: plain.quit.slice(0, 300), sequence: 3 });
  client.event({ type: "output", data: plain.quit.slice(300, cut), sequence: 4 });
  await client.sees("stand-in model.");
  expect(client.child.exitCode).toBe(null);
  client.vm.answer = () => null;
  client.event({ type: "output", data: plain.quit.slice(cut), sequence: 5 });
  expect(await client.exited()).toBe(0);
  expect(client.typed()).toHaveLength(2);
  expect(client.requests.at(-1)).toMatchObject({ tag: "terminal.close", payload: { deleteHistory: true } });
  const left = client.shown().slice(client.shown().indexOf("\x1b[?1049l"));
  expect(left).toContain("Hello from the stand-in model.");
  expect(left).not.toMatch(/To res|agent-dir/);
  // Its screen is taken away once: again would put the cursor back to where it was before.
  expect(client.shown().split("\x1b[?1049l")).toHaveLength(2);
});

test("Pi ends with the second of two quick Ctrl+C, and neither the first nor one that empties the input takes its screen away", async () => {
  const client = await startedPi(padded.started);
  client.type("h");
  client.event({ type: "output", data: padded.h, sequence: 3 });
  await Bun.sleep(100);
  client.type("\x03");
  client.event({ type: "output", data: padded.cleared, sequence: 4 });
  await Bun.sleep(500);
  client.type("\x03");
  await Bun.sleep(50);
  expect(client.typed().slice(1)).toEqual(["h", "\x03", "\x03"]);
  expect(client.shown()).not.toContain("\x1b[?1049l");
  client.type("\x03");
  await client.sees("\x1b[?1049l");
  // Whoever has no time for the goodbye leaves with another.
  client.type("\x03");
  expect(await client.exited()).toBe(0);
});

test("leaves after a moment when Pi says no goodbye, and at once when the connection is lost", async () => {
  const [silent, lost] = await Promise.all([startedPi(), startedPi(regular.started)]);
  const pressed = performance.now();
  silent.type("\x04");
  lost.type("\x04");
  await until("Ctrl+D", () => lost.typed().length === 2);
  lost.cut();
  expect(await lost.exited()).toBe(0);
  expect(performance.now() - pressed).toBeLessThan(1_000);
  expect(await silent.exited()).toBe(0);
  expect(performance.now() - pressed).toBeLessThan(3_000);
});

test("Pi's advice ends this also when Pi quit by a command, but not the same words in a conversation", async () => {
  const client = await startedPi();
  client.event({ type: "output", data: "\x1b[2;1H To resume this session: open the list", sequence: 3 });
  await client.sees("To resume this session: open the list");
  client.event({ type: "output", data: "\x1b[3;1H To resume", sequence: 4 });
  client.event({ type: "output", data: " work", sequence: 5 });
  await client.sees("To resume work");
  expect(client.child.exitCode).toBe(null);
  client.event({ type: "output", data: plain.quit, sequence: 6 });
  expect(await client.exited()).toBe(0);
  expect(client.shown()).not.toContain("agent-dir");
});

test("a key let go does not wake the VM and is not sent once it is back", async () => {
  const client = await startedPi();
  client.vm.answer = () => "This terminal's VM is not connected, so nothing was sent.";
  client.type("\x1b[97;1:3u");
  await client.sees("Reconnecting to vm1");
  client.type("\x1b[98;1:3u");
  await Bun.sleep(50);
  client.vm.answer = () => "";
  client.cut();
  await client.attach({ pid: 7, history: "", incremental: true, sequence: 2 });
  client.event({ type: "output", data: "Back again", sequence: 3 });
  await client.sees("Back again");
  client.type("c\x1b[99;1:3u");
  await until("the next key", () => client.typed().length === 3);
  expect(client.typed().slice(1)).toEqual(["\x1b[97;1:3u", "c\x1b[99;1:3u"]);
  expect(client.requests.some(({ tag, payload }) => tag === "terminal.write" && payload.data === "")).toBe(false);
});

test("names Pi when it does not start", async () => {
  const client = open({}, "", {}, "pi");
  await client.attach({ pid: 7, history: "root@vm:~# ", sequence: 1 });
  await until("the command", () => client.typed().length === 1);
  client.event({ type: "output", data: "bash: pi: command not found\r\n", sequence: 2 });
  client.event({ type: "exited", exitCode: 127, exitSignal: null, sequence: 3 });
  expect(await client.exited()).toBe(1);
  expect(client.shown()).toContain("Pi did not start on vm1.");
});

test("Grok gets the answer it waits for with the command that starts it, and this terminal names its keys", async () => {
  const client = await startedGrok();
  expect(client.typed()).toEqual([` ${command}\r\x1b[?62c`]);
  expect(client.shown()).toContain("\x1b[?2004h\x1b[=1u");
});

test("the key after an Enter does not come right behind it, which Grok would take for a new line", async () => {
  const client = await startedGrok();
  for (const [at, key] of ["h", "\r", "i", "j"].entries()) {
    client.type(key);
    await until(`key ${at + 1}`, () => client.typed().length === at + 2);
  }
  expect(client.typed().slice(1)).toEqual(["h", "\r", "\x1b[Ii", "j"]);
});

test("the second Ctrl+Q takes Grok's screen away at once, and Grok need not wait for this terminal's answer as it ends", async () => {
  const client = await startedGrok();
  client.type("\x1b[113;5u");
  client.event({ type: "output", data: usual.answered + usual.asking, sequence: 3 });
  await client.sees("press again");
  await Bun.sleep(50);
  expect(client.shown()).not.toContain("\x1b[?1049l");
  client.type("\x1b[113;5u");
  await client.sees("\x1b[?1049l");
  // It takes no answer from before its question, so there are a few.
  await until("the answers", () => client.typed().filter((data) => data === "\x1b[?62c").length === 3);
  // The question can come apart from the end of its screen.
  const cut = usual.quit.indexOf("\x1b[c");
  client.event({ type: "output", data: usual.quit.slice(0, cut), sequence: 4 });
  client.event({ type: "output", data: usual.quit.slice(cut), sequence: 5 });
  expect(await client.exited()).toBe(0);
  const left = client.shown().slice(client.shown().indexOf("\x1b[?1049l"));
  expect(left).toContain("> hello");
  expect(left).not.toMatch(/Resume this|--resume|\x1b\[c/);
});

test("a Droid that already runs gets its keyboard mode back, which it sets only once", async () => {
  const client = open({ pid: 7 }, "", {}, "droid");
  await client.attach({ pid: 7, history: "the end of a long conversation", sequence: 1 });
  await client.sees("\x1b[>1u");
});

test("Droid gets an Enter once it is past its questions, and its advice on how to come back stays out", async () => {
  const client = open({}, "", {}, "droid");
  await client.attach({ pid: 7, history: "root@vm:~# ", sequence: 1 });
  await until("the command", () => client.typed().length === 1);
  client.event({ type: "output", data: `${marker}\x1b[?2004h\x1b]11;?\x07\x1b[?2004l`, sequence: 2 });
  await client.sees("\x1b]11;?");
  client.type("h");
  await until("the text", () => client.typed()[1] === "h");
  client.type("\r");
  await Bun.sleep(100);
  expect(client.typed()).toHaveLength(2);
  client.event({ type: "output", data: "\x1b[?1004h\x1b[?2004h\x1b[?2031hWelcome", sequence: 3 });
  await until("the Enter", () => client.typed()[2] === "\r");
  // Two of them end it, which only Droid knows.
  for (const count of [4, 5]) {
    client.type("\x03");
    await until("Ctrl+C", () => client.typed().length === count);
  }
  client.event({ type: "output", data: "\r\nPress Ctrl+C again to exit.\r\n\x1b[?2004l\r\nTo resume this session, run:\r\ndroid --resume 0a1b\r\n", sequence: 4 });
  expect(await client.exited()).toBe(0);
  expect(client.shown()).toContain("again to exit.");
  expect(client.shown()).not.toMatch(/To resume|--resume/);
});
