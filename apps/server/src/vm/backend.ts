import type { Preview } from "@opencoredev/sandbox-sdk";
import { hashToken } from "../auth/tokens.ts";
import { sleep, type OpenSocket } from "../runtime.ts";
import { descriptorPath } from "./runtime.ts";

/** One Effect RPC frame. VM Bridge forwards T3's payloads without modelling them. */
export type Frame = { _tag: string; [key: string]: unknown };

export interface Exit extends Frame {
  _tag: "Exit";
  requestId: string;
  exit: { _tag: "Success"; value: unknown } | { _tag: "Failure"; cause: unknown };
}

const disconnected = (requestId: string): Exit => ({
  _tag: "Exit",
  requestId,
  exit: { _tag: "Failure", cause: [{ _tag: "Die", defect: "The VM disconnected. Retry once it is back." }] },
});

/** `path`, with any query, on a VM's preview. */
export function previewTarget(preview: Preview | URL, path: string) {
  const base = preview instanceof URL ? preview : new URL(preview.url);
  const url = new URL(path, base.origin);
  if (!base.search) return url;
  // Some providers carry preview credentials in the query string. They replace any the client sent under the same
  // name, which would otherwise reach the provider's proxy in place of the real ones.
  for (const key of new Set(base.searchParams.keys())) url.searchParams.delete(key);
  for (const [key, value] of base.searchParams) url.searchParams.append(key, value);
  return url;
}

/** How long one try to reach T3 may take. From Mumbai to a VM in Oregon, a first request took up to 2.6 seconds. */
const previewTryMs = 10_000;

/**
 * Waits until T3 answers through a VM's preview. Right after T3 starts, the VM's address may not work yet: a new route on
 * boxd takes up to about 20 seconds.
 */
export async function previewAnswers(preview: Preview, limitMs = 120_000) {
  const url = previewTarget(preview, descriptorPath);
  const deadline = Date.now() + limitMs;
  for (;;) {
    const response = await fetch(url, { headers: preview.headers, redirect: "error", signal: AbortSignal.timeout(previewTryMs) }).catch(() => null);
    await response?.body?.cancel();
    if (response?.ok) return;
    if (Date.now() >= deadline) throw new Error(`T3 runs on the VM, but the VM's address ${response ? `answers ${response.status}` : "does not answer"}.`);
    await sleep(250);
  }
}

/**
 * A connection to the T3 server on one VM: authenticated HTTP plus the RPC WebSocket.
 * The bearer token and preview headers never leave this class.
 */
export class Backend {
  private socket?: WebSocket;
  private serial = 0;
  private readonly handlers = new Map<string, (frame: Frame) => void>();
  private readonly viewers = new Set<Promise<Backend>>();
  /** Opened ahead by `prepareViewer`. */
  private spare?: Promise<Backend>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private closing = false;
  onClose?: () => void;

  constructor(
    readonly vmId: string,
    private readonly preview: Preview,
    private readonly token: string,
    private readonly openSocket: OpenSocket,
    private readonly environmentId?: string,
  ) {}

  get open() {
    return !this.closing && this.socket?.readyState === WebSocket.OPEN;
  }

  /** Provider routing only. MCP provider sessions supply their own bearer. */
  peerPreview() {
    return this.preview;
  }

  /** Only a private SSH forward needs no provider credentials. */
  peerLoopback() {
    const url = new URL(this.preview.url);
    if (url.protocol === "http:" && url.hostname === "127.0.0.1" && !url.search && !this.preview.headers) return url.origin;
  }

  private url(path: string) {
    return previewTarget(this.preview, path);
  }

  private headers(extra: RequestInit["headers"], session: boolean) {
    const headers = new Headers(extra);
    for (const [name, value] of Object.entries(this.preview.headers ?? {})) headers.set(name, value);
    if (!session) return headers;
    if (new Headers(this.preview.headers).has("authorization")) {
      // Remote web servers scope their session cookie to the environment and read it before
      // Authorization. Leave that header to the provider, even if its proxy passes it through.
      if (!this.environmentId) throw new Error("Missing T3 environment ID.");
      const cookie = `t3_session_${hashToken(this.environmentId).slice(0, 12)}=${this.token}`;
      headers.set("cookie", [headers.get("cookie"), cookie].filter(Boolean).join("; "));
    } else {
      headers.set("authorization", `Bearer ${this.token}`);
    }
    headers.set("x-t3-orchestration-protocol", "2");
    return headers;
  }

  /** Without `session`, the request carries no sign-in to T3, as for a public route that shows an agent its headers. */
  async http(path: string, init: RequestInit = {}, { session = true } = {}): Promise<Response> {
    try {
      return await fetch(this.url(path), {
        ...init,
        headers: this.headers(init.headers, session),
        // A redirect could carry the bearer token to another origin.
        redirect: "error",
        signal: init.signal ?? AbortSignal.timeout(30_000),
      });
    } catch {
      // Fetch errors can include the preview URL, which may hold credentials.
      throw new Error(`The T3 server on VM ${this.vmId} did not answer.`);
    }
  }

  async json<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await this.http(path, init);
    if (!response.ok) throw new Error(`The T3 server on VM ${this.vmId} answered ${response.status} for ${path}.`);
    return (await response.json()) as T;
  }

  /** Resolves once the RPC socket is open. Rejects with status 401 in the message when the token is refused. */
  async connect(timeoutMs = 15_000): Promise<void> {
    const ticket = await this.http("/api/auth/websocket-ticket/rpc", {
      method: "POST",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (ticket.status === 401) throw new TokenRejected(this.vmId);
    if (!ticket.ok) throw new Error(`The T3 server on VM ${this.vmId} refused a socket ticket (${ticket.status}).`);
    const url = this.url("/ws?orchestrationProtocol=2");
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("wsTicket", ((await ticket.json()) as { ticket: string }).ticket);

    let socket: WebSocket;
    try {
      socket = await this.openSocket(url, this.preview.headers ?? {}, timeoutMs);
    } catch (error) {
      throw new Error(`Cannot open the T3 socket on VM ${this.vmId}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (this.closing) {
      socket.close();
      throw new Error(`The T3 socket on VM ${this.vmId} closed while connecting.`);
    }
    this.socket = socket;
    // Listeners, not onmessage and onclose, which Workers' WebSocket lacks.
    socket.addEventListener("message", (event) => this.receive(String(event.data)));
    socket.addEventListener("close", () => {
      clearInterval(this.heartbeat);
      // First, so the streams this ends see the VM reconnecting rather than a dropped connection.
      if (!this.closing) {
        this.onClose?.();
        void this.closeViewers();
      }
      for (const [requestId, handler] of this.handlers) handler(disconnected(requestId));
      this.handlers.clear();
    });
    this.heartbeat = setInterval(() => this.open && this.socket?.send('{"_tag":"Ping"}'), 5_000);
  }

  /** Opens the socket the next viewer takes, which is several round trips, for a terminal about to be opened. */
  prepareViewer() {
    if (this.spare) return;
    this.spare = this.openViewer();
    this.spare.catch(() => {});
  }

  /** T3 identifies a terminal viewer by its RPC socket, so each gets one of its own. */
  async connectViewer() {
    const { spare } = this;
    this.spare = undefined;
    const viewer = await spare?.catch(() => undefined);
    return viewer?.open ? viewer : this.openViewer();
  }

  /** Close even a pending connection before the VM sleeps. */
  private async openViewer() {
    if (!this.open) throw new Error(`VM ${this.vmId} is disconnected.`);
    const viewer = new Backend(this.vmId, this.preview, this.token, this.openSocket, this.environmentId);
    const ready = viewer.connect().then(() => viewer);
    this.viewers.add(ready);
    try {
      await ready;
      viewer.socket!.addEventListener("close", () => this.viewers.delete(ready));
      return viewer;
    } catch (error) {
      this.viewers.delete(ready);
      throw error;
    }
  }

  private async closeViewers() {
    await Promise.allSettled(Array.from(this.viewers, (ready) => ready.then((viewer) => viewer.close())));
  }

  /**
   * Opens one of T3's media WebSockets, such as a preview tab's stream, at `path` with `query`, under a fresh media
   * ticket of VM Bridge's own session.
   */
  async media(path: string, query: URLSearchParams, timeoutMs = 15_000): Promise<WebSocket> {
    const ticket = await this.http("/api/auth/websocket-ticket/media", { method: "POST", signal: AbortSignal.timeout(timeoutMs) });
    if (!ticket.ok) throw new Error(`The T3 server on VM ${this.vmId} refused a media ticket (${ticket.status}).`);
    const url = this.url(path);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    for (const [key, value] of query) url.searchParams.set(key, value);
    url.searchParams.set("wsTicket", ((await ticket.json()) as { ticket: string }).ticket);
    try {
      // Not compressed, or a pause would not hold: Bun keeps what a compressed read still had, and hands all of it over
      // once it goes on, however often it is paused again. That can be over 100 MB (see `tunnelRelay`).
      return await this.openSocket(url, this.preview.headers ?? {}, timeoutMs, undefined, false);
    } catch (error) {
      throw new Error(`Cannot open ${path} on VM ${this.vmId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private receive(data: string) {
    let decoded: unknown;
    try {
      decoded = JSON.parse(data);
    } catch {
      this.socket?.close();
      return;
    }
    for (const frame of (Array.isArray(decoded) ? decoded : [decoded]) as Frame[]) {
      if (frame._tag === "Pong") continue;
      const requestId = String(frame.requestId);
      this.handlers.get(requestId)?.(frame);
      // T3 streams wait for an Ack before sending the next chunk.
      if (frame._tag === "Chunk") this.socket?.send(JSON.stringify({ _tag: "Ack", requestId }));
      if (frame._tag === "Exit") this.handlers.delete(requestId);
    }
  }

  /** Sends one RPC request. Returns a function that interrupts it. */
  request(tag: string, payload: unknown, handler: (frame: Frame) => void): () => void {
    if (!this.open) throw new Error(`VM ${this.vmId} is disconnected. Nothing was sent.`);
    const id = String(++this.serial);
    this.handlers.set(id, handler);
    this.socket!.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    return () => {
      if (!this.handlers.delete(id)) return;
      if (this.open) this.socket!.send(JSON.stringify({ _tag: "Interrupt", requestId: id }));
    };
  }

  /** A request with a single result. Rejects with `T3Rejected` only when T3 itself answered with a failure. */
  call<T>(tag: string, payload: unknown, timeoutMs = 60_000, signal?: AbortSignal): Promise<T> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      let cancel = () => {};
      const finish = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      };
      const abort = () => {
        finish();
        cancel();
        reject(signal?.reason ?? new Error(`T3 ${tag} timed out on VM ${this.vmId}.`));
      };
      const timer = setTimeout(abort, timeoutMs);
      signal?.addEventListener("abort", abort);
      try {
        cancel = this.request(tag, payload, (frame) => {
          if (frame._tag !== "Exit") return;
          finish();
          const { exit } = frame as Exit;
          if (exit._tag === "Success") resolve(exit.value as T);
          // A closed socket fails its open requests too; that is not T3's answer.
          else reject(this.open ? new T3Rejected(tag, this.vmId) : new Error(`VM ${this.vmId} disconnected during T3 ${tag}.`));
        });
      } catch (error) {
        finish();
        reject(error);
      }
    });
  }

  /**
   * Closes the socket and resolves once it has closed. Some providers (boxd) wake a paused VM on any
   * proxy traffic, so a close handshake still in flight would undo a sleep.
   */
  async close(): Promise<void> {
    this.closing = true;
    clearInterval(this.heartbeat);
    await Promise.all([this.closeSocket(), this.closeViewers()]);
  }

  private closeSocket(): Promise<void> {
    const socket = this.socket;
    if (!socket || socket.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, 2_000);
      socket.addEventListener("close", () => {
        clearTimeout(timer);
        resolve();
      });
      socket.close();
    });
  }
}

export class T3Rejected extends Error {
  constructor(tag: string, vmId: string) {
    super(`T3 ${tag} failed on VM ${vmId}.`);
  }
}

export class TokenRejected extends Error {
  constructor(vmId: string) {
    super(`The T3 server on VM ${vmId} rejected VM Bridge's session.`);
  }
}
