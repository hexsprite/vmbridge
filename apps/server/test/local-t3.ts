import { connect, type Socket } from "node:net";
import type { Server, ServerWebSocket } from "bun";

interface Tunnel {
  vm: string;
  /** This computer's end of a tunnel. */
  tcp: Socket;
}
export type LocalSocket = { vm: string } | Tunnel;

/**
 * What a VM's T3 does with the VM itself, for `localVms`: lists the servers on it and carries raw TCP to them. As every
 * VM here is this computer, `servers` says which port of this computer a VM's port is.
 */
export function localT3() {
  const servers = new Map<string, Map<number, number>>();
  const listed = (vm: string) => [...(servers.get(vm)?.keys() ?? [])].map((port) => ({ host: "localhost", port, url: `http://localhost:${port}`, terminal: null }));

  return {
    servers,

    /** A request only this answers. Null for any other. */
    async fetch(request: Request, server: Server<LocalSocket>, vm: string) {
      const url = new URL(request.url);
      if (url.pathname === "/api/auth/websocket-ticket/media") return Response.json({ ticket: "media" });
      if (url.pathname !== "/api/preview/tunnel") return null;
      const port = servers.get(vm)?.get(Number(url.searchParams.get("port")));
      const tcp = connect({ host: "127.0.0.1", port: port ?? 0, allowHalfOpen: true });
      tcp.pause();
      const opened = await new Promise<boolean>((resolve) => tcp.once("connect", () => resolve(true)).once("error", () => resolve(false)));
      if (!opened) return new Response(null, { status: 502, headers: { "x-t3-tunnel-port-refused": "1" } });
      return server.upgrade(request, { data: { vm, tcp } }) ? undefined : new Response(null, { status: 400 });
    },

    /** The first event of a stream only this answers. Null for any other request. */
    stream: (tag: string, vm: string) => (tag === "subscribeDiscoveredLocalServers" ? { servers: listed(vm), scannedAt: new Date().toISOString() } : null),

    opened(socket: ServerWebSocket<LocalSocket>) {
      if (!("tcp" in socket.data)) return;
      const { tcp } = socket.data;
      // T3 ends a tunnel when either side does.
      tcp.on("data", (bytes) => void socket.send(bytes)).on("end", () => socket.close(1000)).on("error", () => socket.close(1011));
      tcp.resume();
    },
    closed(socket: ServerWebSocket<LocalSocket>) {
      if ("tcp" in socket.data) socket.data.tcp.destroy();
    },
  };
}
