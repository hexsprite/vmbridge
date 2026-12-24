import type { ClientSocket, T3Gateway, Upgrade } from "../gateway/http.ts";
import type { OpenSocket } from "../runtime.ts";
import type { RelayUpgrade } from "../gateway/relay.ts";

/**
 * `OpenSocket` on Workers, whose `new WebSocket` cannot send headers: the upgrade is a `fetch` with them, over
 * http(s). Errors never include the URL, which can hold preview credentials.
 */
export const openSocket: OpenSocket = async (url, headers, timeoutMs, protocols) => {
  const target = new URL(url);
  target.protocol = target.protocol === "wss:" ? "https:" : "http:";
  const asked: Record<string, string> = protocols?.length ? { "sec-websocket-protocol": protocols.join(", ") } : {};
  // A timer, not an AbortSignal: workerd keeps a fetch's signal tied to the socket it upgrades to, so the signal's
  // timeout would close a working socket later.
  const opening = fetch(target, { headers: { ...headers, ...asked, upgrade: "websocket" } }) as Promise<Response & { webSocket: WorkersWebSocket | null }>;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), timeoutMs)));
  let response: Awaited<typeof opening> | null;
  try {
    response = await Promise.race([opening, late]);
  } catch {
    throw new Error("The socket could not open.");
  } finally {
    clearTimeout(timer);
  }
  if (!response) {
    // Closes the socket should it open after all.
    opening.then(
      (opened) => {
        if (!opened.webSocket) return opened.body?.cancel();
        opened.webSocket.accept();
        opened.webSocket.close();
      },
      () => {},
    );
    throw new Error("The socket could not open in time.");
  }
  const socket = response.webSocket;
  if (!socket) {
    await response.body?.cancel();
    throw new Error(`The socket could not open: the VM answered ${response.status}.`);
  }
  socket.accept();
  return socket;
};

/**
 * Accepts T3 clients' sockets in the Durable Object. Plain `accept()`, not the hibernation API: a client's live
 * subscriptions (shell, threads, config) are kept in memory, which hibernation would drop while the client stays
 * connected. Duration billing is no reason to hibernate either, since one object awake all day fits the free plan.
 */
export function upgrader(gateway: T3Gateway): Upgrade {
  return (request, data) => {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return null;
    const { 0: client, 1: server } = new WebSocketPair();
    server.accept();
    const socket: ClientSocket = {
      data,
      get readyState() {
        return server.readyState;
      },
      send: (message) => server.send(message),
      close: (code, reason) => server.close(code, reason),
    };
    let closed = false;
    // An error has no close frame: the connection dropped, which WebSocket calls 1006.
    const close = (code = 1006, reason = "") => {
      if (closed) return;
      closed = true;
      gateway.closed(socket, code, reason);
    };
    server.addEventListener("message", (event) => gateway.received(socket, typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data as ArrayBuffer)));
    server.addEventListener("close", (event) => close(event.code, event.reason));
    server.addEventListener("error", () => close());
    gateway.opened(socket);
    const init: WorkersResponseInit = { status: 101, webSocket: client };
    return new Response(null, init);
  };
}

/** Accepts relayed streams' sockets (preview tabs', dev servers') in the Durable Object, the same way as T3 clients'. */
export function relayUpgrader(): RelayUpgrade {
  return (request, viewer) => {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return null;
    const { 0: client, 1: server } = new WebSocketPair();
    server.accept();
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      viewer.closed();
    };
    server.addEventListener("message", (event) => viewer.received(event.data as string | ArrayBuffer));
    server.addEventListener("close", close);
    server.addEventListener("error", close);
    viewer.opened({
      send: (data) => server.send(data),
      close: (code, reason) => {
        // Closing a socket the client already closed throws.
        try {
          server.close(code, reason);
        } catch {}
      },
    });
    // A browser that asks for a subprotocol, such as Vite's, drops a socket that answers none. Bun answers the first too.
    const protocol = request.headers.get("sec-websocket-protocol")?.split(",")[0]?.trim();
    const init: WorkersResponseInit = { status: 101, webSocket: client, ...(protocol ? { headers: { "sec-websocket-protocol": protocol } } : {}) };
    return new Response(null, init);
  };
}
