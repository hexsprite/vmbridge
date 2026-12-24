import { afterEach, describe, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { codex, portableSettings, resumeArguments } from "../src/codex.ts";
import { codexRelay } from "../src/codex-relay.ts";
import { launchView } from "../src/launch-view.ts";

const closers: (() => void)[] = [];

test("a worktree opens its last thread again, and nothing else VM Bridge names becomes an argument", () => {
  expect(resumeArguments(null)).toEqual([]);
  expect(resumeArguments("01996a3e-7c1f-7d52-9b1e-3f6d2c8a4b10")).toEqual(["resume", "01996a3e-7c1f-7d52-9b1e-3f6d2c8a4b10"]);
  for (const other of ["--config=x", "-c", "last", "01996a3e-7c1f-7d52-9b1e-3f6d2c8a4b10 --yolo"]) expect(() => resumeArguments(other)).toThrow("not a Codex session");
});
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

interface Frame {
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { message: string };
}

const parse = (frame: string) => JSON.parse(frame) as Frame;

async function until(check: () => boolean) {
  for (let i = 0; i < 400 && !check(); i++) await Bun.sleep(5);
  expect(check()).toBe(true);
}

/** VM Bridge with Codex behind it. It keeps what each connection sent, and answers as Codex does. */
function bridge() {
  const connections: { socket: ServerWebSocket<unknown>; frames: string[]; authorization: string | null }[] = [];
  /** Requests left without an answer, and those that fail. */
  const silent = new Set<string>();
  const failing = new Set<string>();
  const thread = { status: "idle" };
  /** How many more connections end at once, as when the provider refuses to start the VM. */
  const wake = { refused: 0 };
  const server = Bun.serve<{ authorization: string | null }>({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request, server) => (server.upgrade(request, { data: { authorization: request.headers.get("authorization") } }) ? undefined : new Response(null, { status: 400 })),
    websocket: {
      maxPayloadLength: 32 * 1024 * 1024,
      open(socket) {
        connections.push({ socket, frames: [], authorization: socket.data.authorization });
        if (wake.refused > 0) {
          wake.refused--;
          socket.close(1011, "The VM did not start");
        }
      },
      message(socket, data) {
        const frame = String(data);
        connections.find((connection) => connection.socket === socket)!.frames.push(frame);
        const { id, method, params } = parse(frame);
        if (id === undefined || silent.has(method!)) return;
        if (failing.has(method!)) return socket.send(JSON.stringify({ id, error: { message: "no" } }));
        const opened = method === "thread/start" ? "t1" : method === "thread/resume" ? params?.threadId : undefined;
        socket.send(JSON.stringify({ id, result: opened ? { thread: { id: opened, ephemeral: params?.ephemeral ?? false, status: { type: thread.status } } } : { of: method } }));
      },
    },
  });
  closers.push(() => server.stop(true));
  const last = () => connections.at(-1)!;
  return {
    url: new URL(`http://127.0.0.1:${server.port}/api/vmbridge/codex/socket`),
    connections,
    silent,
    failing,
    thread,
    wake,
    last,
    methods: () => last().frames.map((frame) => parse(frame).method),
    say: (method: string, params: object) => last().socket.send(JSON.stringify({ method, params })),
  };
}

/** Codex's app, connected to the relay. */
async function app(relay: { url: string; token: string }) {
  const socket = new WebSocket(relay.url, { headers: { authorization: `Bearer ${relay.token}` } });
  const received: Frame[] = [];
  const state = { closed: false };
  socket.addEventListener("message", ({ data }) => void received.push(parse(String(data))));
  socket.addEventListener("close", () => (state.closed = true));
  await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
  closers.push(() => socket.close());
  let id = 0;
  const send = (method: string, params?: object) => {
    socket.send(JSON.stringify({ id: ++id, method, params }));
    return id;
  };
  const answer = async (id: number) => {
    await until(() => received.some((frame) => frame.id === id));
    return received.find((frame) => frame.id === id)!;
  };
  return { socket, received, state, send, answer, ask: (method: string, params?: object) => answer(send(method, params)) };
}

const directory = "/workspace/.worktrees/forge/ab12cd34";
/** When the app last read the keyboard. */
const keyboard = { readAt: 0 };

async function start(settings: Record<string, string> = {}) {
  const vm = bridge();
  const relay = codexRelay(vm.url, { password: "session", settings, directory, readAt: () => keyboard.readAt });
  closers.push(relay.stop);
  return { vm, relay };
}

/** An app past its hello, with thread t1 open. */
async function opened(settings?: Record<string, string>) {
  const { vm, relay } = await start(settings);
  const codex = await app(relay);
  await codex.ask("initialize", { clientInfo: { name: "codex-tui" } });
  codex.socket.send('{"method":"initialized"}');
  await codex.ask("thread/start", { ephemeral: false, config: { "features.goals": false } });
  await until(() => vm.methods().includes("thread/inject_items"));
  return { vm, codex };
}

describe("Codex relay", () => {
  test("lets in only the app it was made for, and gives VM Bridge the session instead of the app's token", async () => {
    const { vm, relay } = await start();
    const http = relay.url.replace("ws:", "http:");
    const authorization = `Bearer ${relay.token}`;
    for (const headers of [{}, { authorization: "Bearer session" }, { authorization, origin: "https://evil.example" }]) {
      expect((await fetch(http, { headers })).status).toBe(401);
    }
    expect(vm.connections).toHaveLength(0);
    await (await app(relay)).ask("initialize");
    expect(vm.last().authorization).toBe("Bearer session");
  });

  test("passes frames on as they are, those sent before VM Bridge answers and large ones too", async () => {
    const { vm, relay } = await start();
    const codex = await app(relay);
    const frames = ['{"id":1,  "method":"initialize"}', '{"method":"initialized"}', `{"id":2,"method":"x","params":{"text":"${"é".repeat(4 * 1024 * 1024)}"}}`];
    for (const frame of frames) codex.socket.send(frame);
    await codex.answer(2);
    expect(vm.last().frames.map((frame, i) => frame === frames[i])).toEqual([true, true, true]);
    vm.say("item/started", { text: "x".repeat(20 * 1024 * 1024) });
    await until(() => codex.received.some((frame) => frame.method === "item/started"));
  });

  test("adds this computer's settings to the threads the user starts, under what the app chose itself", async () => {
    const { vm, codex } = await opened({ model: "gpt-laptop", "features.goals": "on" });
    await codex.ask("thread/start", { ephemeral: true, config: null });
    const [kept, ephemeral] = vm.last().frames.map(parse).filter((frame) => frame.method === "thread/start");
    expect(kept?.params).toEqual({ ephemeral: false, config: { model: "gpt-laptop", "features.goals": false } });
    expect(ephemeral?.params).toEqual({ ephemeral: true, config: null });
  });

  test("a model picked in the app stays picked for its next thread", async () => {
    const { vm, codex } = await opened({ model: "gpt-laptop", personality: "friendly" });
    await codex.ask("config/batchWrite", { edits: [{ keyPath: "model", value: "gpt-picked", mergeStrategy: "replace" }] });
    await codex.ask("thread/start", {});
    expect(parse(vm.last().frames.findLast((frame) => parse(frame).method === "thread/start")!).params).toEqual({ config: { personality: "friendly" } });
  });

  test("a model Codex could not save is not taken for picked", async () => {
    const { vm, codex } = await opened({ model: "gpt-laptop" });
    vm.failing.add("config/batchWrite");
    await codex.ask("config/batchWrite", { edits: [{ keyPath: "model", value: "gpt-picked", mergeStrategy: "replace" }] });
    await codex.ask("thread/start", {});
    expect(parse(vm.last().frames.findLast((frame) => parse(frame).method === "thread/start")!).params).toEqual({ config: { model: "gpt-laptop" } });
  });

  test("the worktree is trusted before the app hears whether it is, once", async () => {
    const { vm, codex } = await opened();
    const before = codex.received.length;
    for (let i = 0; i < 2; i++) expect(await codex.ask("config/read", { cwd: directory })).toMatchObject({ result: { of: "config/read" } });
    const [trust, ...rest] = vm.last().frames.map(parse).slice(-3);
    expect(trust).toMatchObject({ method: "config/batchWrite", params: { edits: [{ keyPath: `projects."${directory}".trust_level`, value: "trusted" }] } });
    expect(rest.map(({ method }) => method)).toEqual(["config/read", "config/read"]);
    expect(codex.received).toHaveLength(before + 2);
  });

  test("a sleeping VM wakes when the user starts to type, not when the window only gets the focus", async () => {
    const { vm, codex } = await opened();
    vm.last().socket.close(1001, "The VM went to sleep");
    await until(() => vm.last().socket.readyState === WebSocket.CLOSED);
    keyboard.readAt++;
    await Bun.sleep(500);
    expect(vm.connections).toHaveLength(1);

    // `/quit`, whose keys take the app well under a second.
    for (let i = 0; i < 5; i++) {
      keyboard.readAt++;
      await Bun.sleep(200);
    }
    await Bun.sleep(300);
    expect(vm.connections).toHaveLength(1);

    // The provider refuses the first start, which must not end the app: nobody sent anything.
    vm.wake.refused = 1;
    for (let i = 0; i < 20 && vm.connections.length < 2; i++) {
      keyboard.readAt++;
      await Bun.sleep(200);
    }
    await until(() => vm.connections.length === 2);
    await Bun.sleep(2_100);
    expect(vm.connections).toHaveLength(3);
    expect(vm.methods()).toEqual(["initialize", "initialized", "thread/resume"]);
    expect(codex.state.closed).toBe(false);
    expect(await codex.ask("turn/start", { threadId: "t1" })).toMatchObject({ result: { of: "turn/start" } });
    expect(vm.connections).toHaveLength(3);
  });

  test("an idle app does not notice the VM going to sleep and wakes it only for the user, with its threads open", async () => {
    const { vm, codex } = await opened();
    vm.last().socket.close(1001, "The VM went to sleep");
    await until(() => vm.last().socket.readyState === WebSocket.CLOSED);
    await Bun.sleep(20);
    expect((await codex.ask("account/rateLimits/read")).error?.message).toContain("asleep");
    expect(codex.state.closed).toBe(false);
    expect(vm.connections).toHaveLength(1);

    const before = codex.received.length;
    expect(await codex.ask("turn/start", { threadId: "t1" })).toMatchObject({ result: { of: "turn/start" } });
    expect(vm.connections).toHaveLength(2);
    expect(vm.methods()).toEqual(["initialize", "initialized", "thread/resume", "turn/start"]);
    // The app hears the answer to its prompt and nothing of the relay's own requests.
    expect(codex.received).toHaveLength(before + 1);
  });

  test("a prompt for a VM that does not start at first waits, and goes out once when it does", async () => {
    const { vm, codex } = await opened();
    vm.last().socket.close(1001, "The VM went to sleep");
    await until(() => vm.last().socket.readyState === WebSocket.CLOSED);
    await Bun.sleep(20);
    vm.wake.refused = 1;
    const prompt = codex.send("turn/start", { threadId: "t1" });
    await until(() => vm.connections.length === 2);
    await Bun.sleep(2_100);
    expect(await codex.answer(prompt)).toMatchObject({ result: { of: "turn/start" } });
    expect(codex.state.closed).toBe(false);
    expect(vm.connections.flatMap(({ frames }) => frames).filter((frame) => parse(frame).method === "turn/start")).toHaveLength(1);
  });

  test("an app whose first connection is refused waits, and says hello once to the VM that starts", async () => {
    const { vm, relay } = await start();
    vm.wake.refused = 1;
    const codex = await app(relay);
    const hello = codex.send("initialize", { clientInfo: { name: "codex-tui" } });
    await until(() => vm.connections.length === 1);
    await Bun.sleep(2_100);
    expect(await codex.answer(hello)).toMatchObject({ result: { of: "initialize" } });
    expect(codex.state.closed).toBe(false);
    expect(vm.connections).toHaveLength(2);
    expect(vm.methods()).toEqual(["initialize"]);
  });

  test("a connection lost while a turn runs or a prompt has no answer reaches the app, which connects again itself", async () => {
    for (const lose of ["turn", "prompt", "resumed turn"]) {
      const { vm, codex } = await opened();
      if (lose === "prompt") {
        vm.silent.add("turn/start");
        codex.send("turn/start", { threadId: "t1" });
        await until(() => vm.methods().includes("turn/start"));
      } else if (lose === "resumed turn") {
        // As the app does after it connected again in the middle of a turn, which Codex does not announce twice.
        vm.thread.status = "active";
        await codex.ask("thread/resume", { threadId: "t1" });
      } else {
        vm.say("thread/status/changed", { threadId: "t1", status: { type: "active", activeFlags: [] } });
        await until(() => codex.received.some((frame) => frame.method === "thread/status/changed"));
      }
      vm.last().socket.terminate();
      await until(() => codex.state.closed);
    }
  });

  test("a turn that ended leaves the app as idle as before", async () => {
    const { vm, codex } = await opened();
    for (const type of ["active", "idle"]) vm.say("thread/status/changed", { threadId: "t1", status: { type } });
    await until(() => codex.received.filter((frame) => frame.method === "thread/status/changed").length === 2);
    vm.last().socket.close();
    await Bun.sleep(50);
    expect(codex.state.closed).toBe(false);
  });
});

describe("settings the VM's Codex gets from this computer", () => {
  test("are a fixed list, and nothing secret, or that names a file, command or server, passes", () => {
    const toml = `
model = "gpt-5.5"
model_reasoning_effort = "high"
service_tier = "flex"
personality = "pragmatic"
approval_policy = "on-request"
sandbox_mode = "workspace-write"
web_search = "live"
model_provider = "openai"
developer_instructions = "local"
notify = ["say", "done"]
model_instructions_file = "/Users/me/prompt.md"
openai_base_url = "https://proxy.example"
chatgpt_base_url = "https://proxy.example"
experimental_bearer_token = "sk-secret"
profile = "work"
default_permissions = "mine"
[profiles.work]
model = "other"
[shell_environment_policy.set]
TOKEN = "sk-secret"
[mcp_servers.db]
command = "/usr/local/bin/db"
env = { KEY = "sk-secret" }
[hooks]
stop = "rm"
[projects."/Users/me/app"]
trust_level = "trusted"
[sandbox_workspace_write]
writable_roots = ["/Users/me"]
`;
    expect(portableSettings(toml)).toEqual({
      model: "gpt-5.5",
      model_reasoning_effort: "high",
      service_tier: "flex",
      personality: "pragmatic",
      web_search: "live",
      approval_policy: "on-request",
      sandbox_mode: "workspace-write",
    });
  });

  test("leave out the model of another provider, and values that are not plain text", () => {
    expect(portableSettings('model = "llama"\nmodel_provider = "ollama"\nmodel_reasoning_effort = "low"')).toEqual({ model_reasoning_effort: "low" });
    expect(portableSettings("approval_policy = { granular = { rules = true } }\nweb_search = true")).toEqual({});
  });
});

test("a session that is no Codex thread is refused while the prompt can still be printed", async () => {
  let closed = false;
  const view = { ...launchView({ write: () => true }, []), close: () => ((closed = true), { text: "fix it", cursor: 6, send: true, rest: "" }) };
  const ready = { path: "/", projectId: "p", vmId: "v", vm: "vm1", name: "ab12", branch: "codex/ab12", base: null, directory: "/", password: "x", sessionId: "last" };
  await expect(codex.run({ ready, session: { url: "http://127.0.0.1:1", token: "x" }, root: "/", view })).rejects.toThrow("not a Codex session");
  expect(closed).toBe(false);
});
