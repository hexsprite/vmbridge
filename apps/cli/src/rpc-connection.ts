// One connection to VM Bridge for T3's requests, as T3's own apps make.

export type Wire = Record<string, unknown>;

interface Request {
  answer?: (frame: Wire) => void;
  /** When it was sent, until its first answer. */
  waitingSince?: number;
}

interface Listener {
  open(): void;
  lost(): void;
}

/** How long nothing may come before this asks for a sign of life, then before the connection counts as lost. */
const quiet = { ask: 10_000, lost: 25_000 };
/** The same while a request waits for its answer, as when the user types. */
const waiting = { ask: 1_000, lost: 5_000 };
const connectLimitMs = 10_000;

export class Connection {
  private readonly socket: WebSocket;
  private readonly requests = new Map<string, Request>();
  private serial = 0;
  private closed = false;
  private on?: Listener;
  // The clock, not `performance.now()`, which stands still while a laptop sleeps.
  private heardAt = Date.now();
  private readonly timer = setInterval(() => this.check(), 1_000);

  constructor(url: URL, token: string) {
    const address = new URL(url);
    address.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    address.searchParams.set("orchestrationProtocol", "2");
    this.socket = new WebSocket(address, { headers: { authorization: `Bearer ${token}` } });
    this.socket.addEventListener("open", () => {
      this.heardAt = Date.now();
      if (!this.closed) this.on?.open();
    });
    this.socket.addEventListener("message", (event) => this.receive(JSON.parse(String(event.data)) as Wire));
    // Before it is open, both come.
    this.socket.addEventListener("error", () => this.lose());
    this.socket.addEventListener("close", () => this.lose());
  }

  /** Tells `on` from now on, and at once what it missed: a connection can be opened before anyone needs it. */
  use(on: Listener) {
    this.on = on;
    if (this.closed) on.lost();
    else if (this.socket.readyState === WebSocket.OPEN) on.open();
  }

  /** Sends a request unless the connection is gone. `answer` gets every frame of the answer. */
  request(tag: string, payload: Wire, answer?: (frame: Wire) => void) {
    if (this.closed || this.socket.readyState !== WebSocket.OPEN) return;
    const id = String(++this.serial);
    this.requests.set(id, { answer, waitingSince: Date.now() });
    this.socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
  }

  /** Why a request failed, from the last frame of its answer, or an empty text when it did not. */
  failure(frame: Wire) {
    const exit = frame.exit as { _tag?: string; cause?: { defect?: unknown; error?: { message?: unknown } }[] } | undefined;
    if (exit?._tag !== "Failure") return "";
    const { defect, error } = exit.cause?.[0] ?? {};
    return String(defect ?? error?.message ?? "The VM refused it.");
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    this.requests.clear();
    this.socket.close();
  }

  /** Gives this connection up. `lost` makes the next one. */
  lose() {
    if (this.closed) return;
    this.close();
    this.on?.lost();
  }

  private receive(frame: Wire) {
    if (this.closed) return;
    this.heardAt = Date.now();
    const id = String(frame.requestId);
    const request = this.requests.get(id);
    if (!request) return;
    request.waitingSince = undefined;
    if (frame._tag === "Exit") this.requests.delete(id);
    // A stream waits for this before it sends more.
    else if (frame._tag === "Chunk") this.socket.send(JSON.stringify({ _tag: "Ack", requestId: id }));
    request.answer?.(frame);
  }

  /** A network that went away does not say so: only the missing answers do. */
  private check() {
    const now = Date.now();
    if (this.socket.readyState !== WebSocket.OPEN) {
      if (now - this.heardAt > connectLimitMs) this.lose();
      return;
    }
    const oldest = [...this.requests.values()].find((request) => request.waitingSince !== undefined)?.waitingSince;
    const limits = oldest === undefined ? quiet : waiting;
    const silence = now - Math.max(this.heardAt, oldest ?? 0);
    if (silence > limits.lost) this.lose();
    else if (silence > limits.ask) this.socket.send('{"_tag":"Ping"}');
  }
}
