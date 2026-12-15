import type { Viewer, ViewerSocket } from "../watch/watch.ts";

/** Where T3 clients open a preview tab's stream, on VM Bridge and on each VM's T3 server alike. */
export const previewStreamPath = "/api/preview-stream/ws";
/** Where T3's desktop app opens one TCP connection to a loopback port, as raw bytes, on VM Bridge and on each VM alike. */
export const previewTunnelPath = "/api/preview/tunnel";
/** What T3 asks of a session to tunnel to, or stop, a server on its machine. */
export const tunnelScope = "terminal:operate";

/** The query parameters T3 clients send for a preview stream, and the only ones passed on to the VM. */
const passed = ["threadId", "tabId", "maxWidth", "maxHeight", "quality", "interactive"];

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

const payload = (data: unknown) =>
  typeof data === "string" || data instanceof Uint8Array ? data : data instanceof ArrayBuffer ? new Uint8Array(data) : null;

/** A server may close with 1000 or a code from the application range. Others, such as 1006, end as 1011, which T3 clients retry. */
const sendable = (code: number) => code === 1000 || (code >= 3000 && code <= 4999);

/**
 * Relays one T3 client's socket to a T3 server's on a VM, both ways and as it was sent, with the VM's close codes kept
 * so the client still tells a closed tab from a dropped link. What the client sends before `attach` gives the VM's side
 * is held. Nothing the VM sends can come before the client's socket opens: Bun and Workers open it during the upgrade.
 */
function relay(ended: () => void) {
  let client: ViewerSocket | undefined;
  let vm: WebSocket | undefined;
  /** What the client sent before the VM's side was attached. */
  const early: (string | Uint8Array)[] = [];
  let earlyBytes = 0;
  let done = false;
  const end = (code: number, reason: string) => {
    if (done) return;
    done = true;
    ended();
    vm?.close();
    client?.close(code, reason);
  };

  const attach = (socket: WebSocket) => {
    if (done) return socket.close();
    vm = socket;
    // Listeners, not onmessage and onclose, which Workers' WebSocket lacks.
    socket.addEventListener("message", (event: MessageEvent<unknown>) => {
      const data = payload(event.data);
      if (data !== null) client?.send(data);
    });
    socket.addEventListener("close", (event: CloseEvent) => end(sendable(event.code) ? event.code : 1011, event.reason));
    socket.addEventListener("error", () => end(1011, "Ended"));
    for (const data of early.splice(0)) socket.send(data);
  };

  const viewer: Viewer = {
    opened: (socket) => {
      client = socket;
    },
    received: (data) => {
      const chunk = payload(data);
      if (chunk === null) return;
      if (vm) return vm.send(chunk);
      earlyBytes += typeof chunk === "string" ? chunk.length : chunk.byteLength;
      if (earlyBytes > earlyLimit) return end(1008, "Too much before the stream opened");
      early.push(chunk);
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
export function previewRelay(open: () => Promise<WebSocket | null>, ended: () => void) {
  const { viewer, end, attach } = relay(ended);
  const opened: Viewer["opened"] = (socket) => {
    viewer.opened(socket);
    open().then(
      (vm) => (vm ? attach(vm) : end(goneCode, "tab closed")),
      // The reason could name the VM's address.
      () => end(1011, "Unavailable"),
    );
  };
  return { viewer: { ...viewer, opened }, end };
}

/**
 * One loopback tunnel connection: raw TCP bytes to and from a server on a VM, through that VM's own tunnel, which is
 * already open so a port nothing listens on fails the client's handshake instead of an open socket.
 */
export function tunnelRelay(vm: WebSocket, ended: () => void) {
  const { viewer, end, attach } = relay(ended);
  attach(vm);
  return { viewer, end };
}
