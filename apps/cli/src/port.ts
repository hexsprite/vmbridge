// `vmbridge port`: a port on this computer that reaches a server on a VM. Every connection to it goes through a tunnel
// of its own, a WebSocket that VM Bridge passes on to the VM.
import { createServer, type Server, type Socket } from "node:net";
import type { VmPort } from "@vmbridge/contracts";
import { ask } from "./opencode.ts";

const usage = "Usage: vb port [<local port>:]<port> [<VM name or ID>]";
/** VM Bridge takes a tunnel ticket for 5 minutes. */
const ticketMs = 4 * 60_000;
/** How much may wait for one side before this stops reading the other. */
const mostWaiting = 1024 * 1024;
/**
 * How often this tells VM Bridge that it is there. VM Bridge ends a connection it heard nothing from for 2 minutes, and
 * gets no answer to its own question while the local side takes its time.
 */
const pingMs = 30_000;
/**
 * How long a tunnel may stay quiet once the local side has sent all it will. A WebSocket cannot say that only one side is
 * done, so the VM's server never learns it, and may keep a connection open that nobody uses.
 */
const quietMs = 10_000;

async function find(port: number, vm: string | undefined) {
  const { response } = await ask(`/api/vmbridge/ports/${port}${vm ? `?${new URLSearchParams({ vm })}` : ""}`, { method: "GET" });
  return (await response.json()) as VmPort;
}

/** The address of tunnels to a VM's port. Its ticket serves many connections, as a page opens. */
function address({ vmId, port }: VmPort) {
  let current: { url: Promise<URL>; until: number } | undefined;
  const make = async () => {
    const { session, response } = await ask("/api/auth/websocket-ticket/media", { method: "POST" });
    const { ticket } = (await response.json()) as { ticket: string };
    const url = new URL("/api/preview/tunnel", session.url);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.search = String(new URLSearchParams({ port: String(port), vm: vmId, wsTicket: ticket }));
    return url;
  };
  return {
    get: () => (current && Date.now() < current.until ? current : (current = { url: make(), until: Date.now() + ticketMs })).url,
    forget: () => (current = undefined),
  };
}

/**
 * Passes bytes between a local connection and a tunnel of its own until one side ends. Answers whether the tunnel opened.
 * `ended` gets VM Bridge's reason for the end, when it gave one.
 */
function join(local: Socket, url: URL, ended: (reason: string) => void) {
  return new Promise<boolean>((resolve) => {
    const tunnel = new WebSocket(url);
    tunnel.binaryType = "arraybuffer";
    let quiet: ReturnType<typeof setTimeout> | undefined;
    let ping: ReturnType<typeof setInterval> | undefined;
    const close = () => {
      // While it is paused, it would not see the other side close.
      tunnel.resume();
      tunnel.close();
    };
    tunnel.onmessage = ({ data }: MessageEvent<string | ArrayBuffer>) => {
      quiet?.refresh();
      local.write(typeof data === "string" ? data : new Uint8Array(data));
      if (local.writableLength > mostWaiting) tunnel.pause();
    };
    local.on("drain", () => tunnel.resume());
    tunnel.onclose = tunnel.onerror = () => resolve(false);
    tunnel.onopen = () => {
      resolve(true);
      tunnel.onerror = null;
      ping = setInterval(() => tunnel.ping(), pingMs);
      tunnel.onclose = ({ code, reason }) => {
        clearTimeout(quiet);
        clearInterval(ping);
        if (code === 1000) return local.end();
        // Cut off. Whoever connected must not take what came for all there is.
        local.resetAndDestroy();
        if (reason) ended(reason);
      };
      local.on("data", (bytes) => {
        tunnel.send(bytes);
        if (tunnel.bufferedAmount < mostWaiting) return;
        local.pause();
        const wait = setInterval(() => {
          if (tunnel.readyState === WebSocket.OPEN && tunnel.bufferedAmount >= mostWaiting) return;
          clearInterval(wait);
          local.resume();
        }, 10);
      });
      // Not while the local side still takes in what came.
      local.on("end", () => (quiet = setTimeout(() => (local.writableLength ? quiet!.refresh() : close()), quietMs)));
      local.on("close", close);
      if (local.destroyed) close();
      else local.resume();
    };
  });
}

/** Listens on this computer only, on IPv4 and, where there is one, IPv6: browsers try both for `localhost`. */
async function listen(port: number, vmPort: number, connected: (local: Socket) => void) {
  const servers: Server[] = [];
  for (const host of ["127.0.0.1", "::1"]) {
    const server = createServer({ allowHalfOpen: true, pauseOnConnect: true }, connected);
    const error = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
      server.once("error", resolve);
      server.listen({ port, host, ipv6Only: host === "::1" }, () => resolve(null));
    });
    if (!error) servers.push(server);
    else if (host === "127.0.0.1" || error.code === "EADDRINUSE") {
      for (const open of servers) open.close();
      if (error.code !== "EADDRINUSE") throw new Error(`Could not listen on port ${port}: ${error.message}`);
      throw new Error(`Port ${port} is taken on this computer. Put a free one in front, such as vb port ${port < 65_535 ? port + 1 : port - 1}:${vmPort}`);
    }
  }
}

export async function forwardPort([ports = "", vm, ...rest]: string[]) {
  const [, from, to] = /^(?:(\d+):)?(\d+)$/.exec(ports) ?? [];
  const port = Number(to);
  const localPort = Number(from ?? to);
  if (rest.length || ![port, localPort].every((number) => number > 0 && number < 65_536)) throw new Error(usage);
  const target = await find(port, vm);
  const tunnel = address(target);

  let last = "";
  /** Says why a connection failed, once for as long as it stays the same: a page opens many at a time. */
  const tell = (text: string) => {
    if (text !== last) console.error(text.replace(/\p{Cc}/gu, ""));
    last = text;
  };

  const connected = async (local: Socket) => {
    // Without a listener, a connection the browser gave up on would end this.
    local.on("error", () => {});
    try {
      let opened = await join(local, await tunnel.get(), tell);
      if (!opened) {
        // VM Bridge forgets its tickets when it restarts, so once more with a new one.
        tunnel.forget();
        opened = await join(local, await tunnel.get(), tell);
      }
      if (!opened) {
        await find(target.port, target.vmId);
        throw new Error(`${target.name} did not take the connection.`);
      }
      last = "";
    } catch (error) {
      tunnel.forget();
      local.destroy();
      tell(error instanceof Error ? error.message : String(error));
    }
  };
  await listen(localPort, target.port, (local) => void connected(local));
  console.log(`localhost:${localPort} is port ${target.port} on ${target.name.replace(/\p{Cc}/gu, "")}. Press Ctrl+C to stop.`);
}
