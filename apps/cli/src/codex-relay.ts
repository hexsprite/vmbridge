// The way from the Codex app in this terminal to Codex on a VM. The app connects only to a bare `ws://host:port`, so it
// gets one on this machine, and the relay adds VM Bridge's address and the session.
//
// Frames pass as they are, but for this computer's settings, which go in where the app starts a thread. The relay reads
// them only to know whether anything runs, which decides what a lost connection means. While something does, the app
// hears of it: it connects again by itself and catches up. While nothing does, as when the VM went to sleep or this
// computer did, the app is not told, as connecting again would wake the VM for nobody. The relay makes the connection
// again when the user next does something.
import type { ServerWebSocket } from "bun";

type Id = string | number;
interface Message {
  id?: Id;
  method?: string;
  params?: {
    threadId?: string;
    status?: { type: string };
    ephemeral?: boolean | null;
    config?: Record<string, unknown> | null;
    edits?: { keyPath: string }[];
  } | null;
  result?: { thread?: { id: string; ephemeral?: boolean; status?: { type: string } } } | null;
}

/** What only asks. The app does some of it by itself, such as reading usage limits every minute, so it wakes no VM. */
const reads = /\/(read|list)$/;
/** What opens a thread on a connection, which then hears of its turns. */
const opens = /^thread\/(start|resume|fork)$/;
/** A connection that says nothing for this long, not even to a ping, is gone. */
const silentMs = 25_000;
const pingMs = 10_000;
/** How long to go on trying to wake the VM for a prompt. A spot instance can be refused for a minute after it stopped. */
const wakeLimitMs = 3 * 60_000;
const wakeRetryMs = 2_000;
/** What Codex's server takes in one frame. */
const maxFrame = 16 * 1024 * 1024;

export interface RelayOptions {
  /** What VM Bridge asks for. */
  password: string;
  /** This computer's settings for the threads the app starts, by their names in config.toml, until the app saves its own. */
  settings: Record<string, string>;
}

const parse = (frame: string) => JSON.parse(frame) as Message;

class Connection {
  private vm?: WebSocket;
  private heardAt = 0;
  private readonly timer = setInterval(() => this.check(), pingMs);
  /** What the app sent before the VM's side took it. Null once it has, so frames go straight on. */
  private held: string[] | null = [];
  /** Since when the VM is being woken for what is held. */
  private wakingSince = 0;
  private retry?: Timer;
  /** The app's first frame, which starts any connection to Codex. */
  private hello?: string;
  /** Requests of the app that Codex has not answered, by what they ask. */
  private readonly asked = new Map<Id, string>();
  /** The threads a turn runs in. */
  private readonly active = new Set<string>();
  /** The threads the app opened, but for those Codex does not keep. */
  private readonly threads = new Set<string>();
  /** The relay's own requests. Their answers are not the app's. */
  private readonly own = new Map<Id, () => void>();

  constructor(
    private readonly app: ServerWebSocket<unknown>,
    private readonly target: URL,
    private readonly options: RelayOptions,
  ) {
    void this.connect();
  }

  /** From the app. */
  received(frame: string) {
    const message = parse(frame);
    const { id, method, params } = message;
    if (!this.vm) {
      if (method && reads.test(method)) return this.refuse(id);
      // While it waits to try again, what is held only grows.
      if (!this.held) {
        this.wakingSince = Date.now();
        void this.connect();
      }
    }
    this.hello ??= frame;
    if (method && id !== undefined) this.asked.set(id, method);
    // The app sends nothing of this computer's config to a server, so its own choices still win. The threads Codex does
    // not keep are the app's own, such as the one that names a thread, and bring what they need.
    if (method === "thread/start" && !params?.ephemeral) {
      frame = JSON.stringify({ ...message, params: { ...params, config: { ...this.options.settings, ...params?.config } } });
    }
    // A default picked in the app, such as with /model, holds for its next threads too, as it does without a VM.
    if (method === "config/batchWrite") for (const { keyPath } of params?.edits ?? []) delete this.options.settings[keyPath];
    if (this.held) this.held.push(frame);
    else this.vm?.send(frame);
  }

  end() {
    clearInterval(this.timer);
    clearTimeout(this.retry);
    const { vm } = this;
    this.vm = undefined;
    vm?.close();
  }

  /** Opens the VM's side. When the app already had one, says hello again and opens its threads before going on. */
  private async connect() {
    this.held ??= [];
    const { hello } = this;
    const vm = new WebSocket(this.target, { headers: { authorization: `Bearer ${this.options.password}` } });
    this.vm = vm;
    this.heardAt = Date.now();
    vm.addEventListener("message", ({ data }) => this.answered(String(data)));
    // Bun's own event, which its types leave out.
    vm.addEventListener("pong" as "message", () => (this.heardAt = Date.now()));
    vm.addEventListener("close", () => this.lost(vm));
    await new Promise((resolve) => vm.addEventListener("open", resolve));
    if (hello) {
      const { id, method, params } = parse(hello);
      await this.ask({ id, method, params });
      vm.send('{"method":"initialized"}');
      // Codex restores each with the model, approvals and sandbox it had.
      await Promise.all([...this.threads].map((threadId) => this.ask({ id: `vb:${threadId}`, method: "thread/resume", params: { threadId, excludeTurns: true } })));
    }
    if (this.vm !== vm) return;
    for (const frame of this.held ?? []) vm.send(frame);
    this.held = null;
  }

  private ask(message: { id?: Id; method?: string; params?: unknown }) {
    return new Promise<void>((resolve) => {
      if (message.id !== undefined) this.own.set(message.id, resolve);
      this.vm?.send(JSON.stringify(message));
    });
  }

  /** From the VM. */
  private answered(frame: string) {
    this.heardAt = Date.now();
    // Passed on before it is read here, as a frame can be megabytes.
    const passed = this.own.size === 0;
    if (passed) this.pass(frame);
    const { id, method, params, result } = parse(frame);
    const own = id !== undefined && !method && this.own.get(id);
    if (own) {
      this.own.delete(id);
      return own();
    }
    if (!passed) this.pass(frame);
    if (method === "thread/status/changed" && params?.threadId) this.note(params.threadId, params.status);
    if (id === undefined || method) return;
    const request = this.asked.get(id) ?? "";
    this.asked.delete(id);
    const thread = result?.thread;
    if (!opens.test(request) || !thread) return;
    // A thread opened again can be in the middle of a turn, which Codex does not announce a second time.
    this.note(thread.id, thread.status);
    if (thread.ephemeral) return;
    this.threads.add(thread.id);
    // Codex saves a thread at its first prompt and forgets one without any once its connection drops, which leaves the
    // app unable to go on. An item saves it now. Codex keeps one of this type to itself: the model never gets it.
    if (request === "thread/start") void this.ask({ id: `vb:${thread.id}`, method: "thread/inject_items", params: { threadId: thread.id, items: [{ type: "other" }] } });
  }

  private pass(frame: string) {
    // 0 is a frame Bun dropped because the app does not read. It starts over rather than miss one.
    if (this.app.send(frame) === 0) this.app.terminate();
  }

  private note(threadId: string, status?: { type: string }) {
    if (status?.type === "active") this.active.add(threadId);
    else this.active.delete(threadId);
  }

  private lost(vm: WebSocket) {
    if (this.vm !== vm) return;
    this.vm = undefined;
    this.own.clear();
    // Nothing held has left this machine, so it can wait for the next try. The app would not know that, and would leave
    // it to the user to send the prompt again.
    if (this.held && Date.now() - this.wakingSince < wakeLimitMs) {
      this.retry = setTimeout(() => void this.connect(), wakeRetryMs);
      return;
    }
    if (this.held || this.active.size > 0 || [...this.asked.values()].some((method) => !reads.test(method))) return this.app.terminate();
    for (const id of this.asked.keys()) this.refuse(id);
    this.asked.clear();
  }

  /** Answers a read the VM cannot, so the app does not wait for it. */
  private refuse(id?: Id) {
    this.app.send(JSON.stringify({ id, error: { code: -32000, message: "The VM is asleep. A prompt wakes it." } }));
  }

  /** A changed network or a computer that slept leaves a connection that never closes and carries nothing. */
  private check() {
    const { vm } = this;
    if (vm?.readyState !== WebSocket.OPEN) return;
    if (Date.now() - this.heardAt < silentMs) return vm.ping();
    vm.terminate();
    this.lost(vm);
  }
}

/** Relays the app to Codex at `target`. The app must send `token`, so nothing else on this machine gets in. */
export function codexRelay(target: URL, options: RelayOptions) {
  const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  const socketUrl = new URL(target);
  socketUrl.protocol = target.protocol === "https:" ? "wss:" : "ws:";
  const server = Bun.serve<{ connection?: Connection }>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      // A web page can reach this port too, but not without saying where it is from.
      if (request.headers.get("authorization") !== `Bearer ${token}` || request.headers.has("origin")) return new Response(null, { status: 401 });
      return server.upgrade(request, { data: {} }) ? undefined : new Response(null, { status: 400 });
    },
    websocket: {
      maxPayloadLength: maxFrame,
      // The app stays connected for as long as it runs, however long this computer sleeps.
      idleTimeout: 0,
      open: (app) => void (app.data.connection = new Connection(app, socketUrl, options)),
      message: (app, frame) => app.data.connection?.received(String(frame)),
      close: (app) => app.data.connection?.end(),
    },
  });
  return { url: `ws://127.0.0.1:${server.port}`, token, stop: () => server.stop(true) };
}
