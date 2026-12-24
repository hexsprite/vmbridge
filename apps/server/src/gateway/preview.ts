import type { Backend } from "../vm/backend.ts";
import type { Viewer, ViewerSocket } from "./relay.ts";

/** T3's file picker accepts up to 100 MiB of multipart data, including boundaries. */
export const previewUploadPath = "/api/preview-stream/upload";
export const previewUploadBytes = 100 * 1024 * 1024;
export const previewDownloadPath = "/api/preview-stream/download";
export const previewStreamPath = "/api/preview-stream/ws";
/** Where T3's desktop app opens one TCP connection to a loopback port, as raw bytes, on VM Bridge and on each VM alike. */
export const previewTunnelPath = "/api/preview/tunnel";
/** What T3 asks of a session to tunnel to, or stop, a server on its machine. */
export const tunnelScope = "terminal:operate";

/** The query parameters T3 clients send for a preview stream, and the only ones passed on to the VM. */
const passed = ["threadId", "tabId", "maxWidth", "maxHeight", "quality", "interactive", "paused"];

/** T3's close code for a tab that is gone, on which clients stop instead of reconnecting. */
const goneCode = 4404;
/** A client sends a few small inputs before its VM's stream opens; more than this is not a viewer. */
const earlyLimit = 64 * 1024;

export function previewQuery(url: URL) {
  const query = new URLSearchParams();
  for (const key of passed) {
    const value = url.searchParams.get(key);
    if (value !== null) query.set(key, value);
  }
  return query;
}

/** Only the tab's T3 server can resolve a download ID. Never forward provider headers. */
export async function downloadPreview(backend: Backend, query: URLSearchParams, signal: AbortSignal, finish: () => void) {
  let streaming = false;
  try {
    if (!query.get("id")) return new Response(null, { status: 404 });
    const response = await backend.http(`${previewDownloadPath}?${query}`, { signal });
    if (response.status !== 200 || !response.body || signal.aborted) {
      await response.body?.cancel();
      return new Response(null, { status: 404 });
    }
    const disposition = response.headers.get("content-disposition");
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    void response.body.pipeTo(writable, { signal }).then(finish, finish);
    streaming = true;
    return new Response(readable, {
      headers: {
        "content-type": "application/octet-stream",
        "content-disposition": disposition?.startsWith("attachment;") ? disposition : "attachment",
        "cache-control": "no-store",
      },
    });
  } finally {
    if (!streaming) finish();
  }
}

/** T3 accepts its own bearer for media HTTP requests. Keep the multipart boundary and bytes, including an empty
 * form cancelling the picker. Only T3 knows whether the picker is still open and who controls it. */
export async function uploadPreview(backend: Backend, request: Request, params: URLSearchParams, signal: AbortSignal) {
  const type = request.headers.get("content-type");
  if (!type || !/^multipart\/form-data\s*;/i.test(type) || !request.body) return new Response("Expected multipart form data.", { status: 400 });
  if (Number(request.headers.get("content-length")) > previewUploadBytes) return new Response("Upload too large.", { status: 413 });
  const query = new URLSearchParams();
  for (const name of ["threadId", "tabId", "chooser"]) {
    const value = params.get(name);
    if (!value) return new Response("Missing file picker.", { status: 400 });
    query.set(name, value);
  }
  const response = await backend.http(`${previewUploadPath}?${query}`, {
    method: "POST",
    headers: { "content-type": type },
    body: request.body,
    signal,
  });
  // A provider's error page or headers can contain preview credentials.
  await response.body?.cancel();
  if (response.status === 204) return new Response(null, { status: 204 });
  if (response.status === 409) return pickerGone();
  return new Response("The upload was refused.", { status: response.status >= 400 ? response.status : 502 });
}

export const pickerGone = () => new Response("The page's file picker is no longer open.", { status: 409 });

/** Only navigate inputs name a URL. Leave other inputs (including pasted text) and binary frames alone. */
export function previewInput(data: Parameters<Viewer["received"]>[0], into: (url: string) => string | undefined) {
  const text = typeof data === "string" ? data : new TextDecoder().decode(data);
  if (!text.includes("navigate") && !text.includes("\\")) return data;
  try {
    const input = JSON.parse(text) as { type?: unknown; url?: unknown };
    if (input?.type === "navigate" && typeof input.url === "string") {
      const url = into(input.url);
      if (!url) return;
      if (url !== input.url) return JSON.stringify({ ...input, url });
    }
  } catch {
    // T3 ignores unrecognized input.
  }
  return data;
}

export function previewOutput(data: string | Uint8Array, popup: (id: string) => string) {
  if (typeof data !== "string" || !data.includes("popup")) return data;
  try {
    const message = JSON.parse(data) as { type?: unknown; tabId?: unknown };
    if (message?.type === "popup" && typeof message.tabId === "string" && message.tabId.length <= 128) {
      return JSON.stringify({ ...message, tabId: popup(message.tabId) });
    }
  } catch {
    // Leave other messages alone.
  }
  return data;
}

const payload = (data: unknown) =>
  typeof data === "string" || data instanceof Uint8Array ? data : data instanceof ArrayBuffer ? new Uint8Array(data) : null;

/** How much of a tunnel's data may wait for the client before no more is read from the VM, as T3 has it. */
const mostWaiting = 1024 * 1024;
/**
 * How often VM Bridge says that it is there while it reads nothing from the VM. It cannot answer the other side's own
 * question then, and whatever is in between, such as a provider's proxy, would take the connection for a dead one.
 */
const pausedPingMs = 30_000;

/** A server may close with 1000 or a code from the application range. Others, such as 1006, end as 1011, which T3 clients retry. */
const sendable = (code: number) => code === 1000 || (code >= 3000 && code <= 4999);

/**
 * Relays one T3 client's socket to a T3 server's on a VM, both ways and as it was sent, with the VM's close codes kept
 * so the client still tells a closed tab from a dropped link. What the client sends before `attach` gives the VM's side
 * is held. Nothing the VM sends can come before the client's socket opens: Bun and Workers open it during the upgrade.
 * A client too slow for what the VM sends misses some of it, which is fine for frames. With `whole`, the VM waits for it.
 */
function relay(ended: () => void, open?: () => Promise<WebSocket | null>, input?: () => void, whole = false) {
  let client: ViewerSocket | undefined;
  let vm: WebSocket | undefined;
  /** What the client sent before the VM's side was attached. */
  const early: (string | Uint8Array)[] = [];
  let earlyBytes = 0;
  let done = false;
  let ping: ReturnType<typeof setInterval> | undefined;
  const end = (code: number, reason: string) => {
    if (done) return;
    done = true;
    clearInterval(ping);
    viewer.received = () => {};
    ended();
    // While it is paused, it would not see the VM's side close.
    vm?.resume?.();
    vm?.close();
    client?.close(code, reason);
    client = undefined;
  };

  const waiting = () => client?.getBufferedAmount?.() ?? 0;

  const attach = (socket: WebSocket) => {
    if (done) return socket.close();
    vm = socket;
    if (whole) ping = setInterval(() => socket.isPaused && socket.ping(), pausedPingMs);
    const receive = (event: MessageEvent<unknown>) => {
      if (typeof event.data === "string" && client?.sendText) {
        client.sendText(event.data);
        return;
      }
      const data = payload(event.data);
      if (data === null || !client) return;
      const sent = client.send(data);
      if (!whole) return;
      // Bun answers 0 for a message it dropped, as the client has `backpressureLimit` still to receive.
      if (sent === 0) end(1011, "Too much waits for this connection");
      else if (waiting() > mostWaiting) socket.pause?.();
    };
    // Bun delivers messages directly to the handler. Worker sockets expose only event listeners.
    if (typeof Bun !== "undefined" && socket instanceof WebSocket) socket.onmessage = receive;
    else socket.addEventListener("message", receive);
    socket.addEventListener("close", (event: CloseEvent) => end(sendable(event.code) ? event.code : 1011, event.reason));
    socket.addEventListener("error", () => end(1011, "Ended"));
    viewer.received = (data) => {
      socket.send(data);
      input?.();
    };
    for (const data of early) socket.send(data);
    early.length = 0;
  };

  const viewer: Viewer = {
    opened: (socket) => {
      if (done) return socket.close(1001, "Ended");
      client = socket;
      open?.().then(
        (vm) => (vm ? attach(vm) : end(goneCode, "tab closed")),
        // The reason could name the VM's address.
        () => end(1011, "Unavailable"),
      );
    },
    received: (data) => {
      input?.();
      const chunk = payload(data);
      if (chunk === null) return;
      earlyBytes += typeof chunk === "string" ? chunk.length : chunk.byteLength;
      if (earlyBytes > earlyLimit) return end(1008, "Too much before the stream opened");
      early.push(chunk);
    },
    drained: () => {
      if (vm?.isPaused && waiting() <= mostWaiting) vm.resume();
    },
    closed: () => {
      client = undefined;
      end(1000, "");
    },
  };
  return { viewer, end, attach };
}

/**
 * A preview tab's stream: JPEG frames and JSON messages from the T3 server on the tab's VM. `open` opens the VM's
 * side once the client's is open, or gives null when the VM is not awake, which means its tabs are gone.
 */
export function previewRelay(open: () => Promise<WebSocket | null>, ended: () => void, input?: () => void) {
  const { viewer, end } = relay(ended, open, input);
  return { viewer, end };
}

/**
 * One loopback tunnel connection: raw TCP bytes to and from a server on a VM, through that VM's own tunnel, which is
 * already open so a port nothing listens on fails the client's handshake instead of an open socket.
 */
export function tunnelRelay(vm: WebSocket, ended: () => void) {
  const { viewer, end, attach } = relay(ended, undefined, undefined, true);
  attach(vm);
  return { viewer, end };
}
