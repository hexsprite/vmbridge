import type { Preview } from "@opencoredev/sandbox-sdk";
import { hashToken } from "../auth/tokens.ts";
import type { Hub } from "../gateway/hub.ts";
import type { PeerRoutes } from "../gateway/peer-links.ts";
import type { Wire } from "../gateway/types.ts";
import { previewTarget } from "../vm/backend.ts";

interface Route {
  source: string;
  target: string;
  environmentId: string;
  port: number;
  bearerHash?: string;
}

// T3 signs the exact upload and verifies ownership during import. It posts the
// bundle without a bearer, after preparing the upload over authenticated MCP.
const bundleUpload = /^\/api\/attachments\/upload\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/;
const descriptor = "/.well-known/t3/environment";
const publicPosts = new Set(["/oauth/mcp/register", "/oauth/mcp/decision", "/oauth/mcp/token", "/oauth/mcp/revoke"]);
const reads = new Set(["/api/links/thread/stream", "/api/links/thread/item", "/api/links/thread/history"]);
const requestHeaders = ["accept", "content-type", "authorization", "mcp-session-id", "mcp-protocol-version", "t3-mode-limit", "t3-link-label", "t3-sender-thread"];

function selected(headers: Headers, names: string[]) {
  const out = new Headers();
  for (const name of names) {
    const value = headers.get(name);
    if (value !== null) out.set(name, value);
  }
  return out;
}

/** One loopback listener per directional link. The VM never gets a provider header, the
 * bridge's administrator token or access to the rest of the local T3 HTTP server. */
export class PrivatePeers implements PeerRoutes {
  private readonly running = new Map<number, { ready: Promise<void>; close(): void }>();
  private readonly expiries = new Map<ReturnType<typeof setTimeout>, number>();
  private readonly tickets = new Map<string, { port: number; code: string; access: string }>();

  constructor(private readonly hub: Hub, private readonly localPort: () => Promise<number | undefined>) {
    hub.once("close", () => {
      for (const timer of this.expiries.keys()) clearTimeout(timer);
      this.expiries.clear();
      this.tickets.clear();
      for (const route of this.running.values()) route.close();
    });
    hub.on("awake", (source) => {
      for (const route of this.routes()) if (route.source === source) void this.open(route).catch(() => {});
    });
    hub.on("offline", (source) => {
      for (const route of this.routes()) if (route.source === source) this.running.get(route.port)?.close();
    });
  }

  private routes() {
    return this.hub.settings.get("peerRoutes");
  }

  private transport(source: string) {
    const vm = this.hub.store.vm(source);
    if (vm?.sandboxId) {
      const reverse = this.hub.fleet.driver(vm.provider).reverse;
      if (reverse) return { id: vm.sandboxId, reverse };
    }
  }

  supported(source: string) {
    return Boolean(this.transport(source));
  }

  async local() {
    try {
      const port = await this.localPort();
      if (!port || !Number.isInteger(port)) return;
      const url = "http://127.0.0.1:" + port;
      const response = await fetch(url + descriptor, { redirect: "error", signal: AbortSignal.timeout(1500) });
      if (!response.ok) return;
      const peer = await response.json() as { environmentId: string; label: string };
      if (typeof peer.environmentId === "string") return { ...peer, url };
    } catch {
      // The local T3 desktop may not be running.
    }
  }

  async prepare(source: string, target: string, environmentId: string, code: string, access: string) {
    const routes = this.routes();
    let route = routes.find((row) => row.source === source && row.target === target && row.environmentId === environmentId);
    if (!route) {
      let port: number;
      do port = 40000 + (crypto.getRandomValues(new Uint16Array(1))[0]! % 20000);
      while (routes.some((entry) => entry.port === port));
      route = { source, target, environmentId, port };
      this.hub.settings.set("peerRoutes", [...routes, route]);
    }
    try {
      await this.open(route);
    } catch (error) {
      if (!route.bearerHash) this.remove(source, environmentId);
      throw error;
    }
    const ticket = crypto.randomUUID();
    this.tickets.set(ticket, { port: route.port, code, access });
    const port = route.port;
    const expiry = setTimeout(() => {
      this.expiries.delete(expiry);
      this.tickets.delete(ticket);
      // A refused card or failed sign-in leaves no permanent listener.
      const current = this.routes().find((entry) => entry.port === port);
      if (current && !current.bearerHash && ![...this.tickets.values()].some((entry) => entry.port === port)) this.remove(source, environmentId);
    }, 60_000).unref();
    this.expiries.set(expiry, port);
    return { url: "http://127.0.0.1:" + route.port, ticket };
  }

  remove(source: string, environmentId: string) {
    const keep = this.routes().filter((route) => {
      if (route.source !== source || route.environmentId !== environmentId) return true;
      this.running.get(route.port)?.close();
      for (const [timer, port] of this.expiries) {
        if (port !== route.port) continue;
        clearTimeout(timer);
        this.expiries.delete(timer);
      }
      for (const [key, grant] of this.tickets) if (grant.port === route.port) this.tickets.delete(key);
      return false;
    });
    this.hub.settings.set("peerRoutes", keep);
  }

  private async open(route: Route) {
    const current = this.running.get(route.port);
    if (current) return current.ready;
    const ssh = this.transport(route.source);
    if (!ssh) throw new Error("This VM does not support reverse tunnels.");
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0, idleTimeout: 0, maxRequestBodySize: 50 * 1024 * 1024,
      fetch: (request) => this.relay(route, request).catch(() => new Response(null, { status: 502 })),
    });
    let closed = false;
    let end: (() => void) | undefined;
    const close = () => {
      if (closed) return;
      closed = true;
      this.running.delete(route.port);
      end?.();
      void server.stop(true);
    };
    const ready = ssh.reverse(ssh.id, route.port, server.port!).then((stop) => {
      if (closed) {
        stop();
        throw new Error("The VM disconnected.");
      }
      end = stop;
    }).catch((error: unknown) => {
      close();
      throw error;
    });
    this.running.set(route.port, { ready, close });
    return ready;
  }

  private async destination(route: Route): Promise<Preview | undefined> {
    if (route.target === "local") {
      const peer = await this.local();
      return peer?.environmentId === route.environmentId ? { url: peer.url } : undefined;
    }
    const backend = await this.hub.fleet.ensure(route.target);
    if (this.hub.nativeConfig(route.target)?.environment?.environmentId !== route.environmentId) return;
    return backend.peerPreview();
  }

  private async relay(route: Route, request: Request) {
    const { pathname: path, search } = new URL(request.url);
    const denied = () => new Response(null, { status: 403 });
    if (request.headers.has("origin") || request.headers.get("host") !== "127.0.0.1:" + route.port) return denied();
    const get = request.method === "GET";
    const post = request.method === "POST";
    const publicRoute = (get && path === descriptor) || (post && publicPosts.has(path));
    const upload = post && bundleUpload.test(path) && !search && request.headers.get("content-type") === "application/x-git-bundle";
    if (upload && !this.routes().some((entry) => entry.port === route.port && entry.bearerHash)) return denied();
    if (!publicRoute && !upload) {
      if (!request.headers.get("authorization")?.startsWith("Bearer ")) return denied();
      if (!(get && reads.has(path)) && !(post && (path === "/mcp" || path === "/api/peer-link/client-pairing"))) return denied();
    }
    // Listing links should not start the target VM.
    if (route.target !== "local" && !this.hub.fleet.backend(route.target)) {
      if (path === descriptor) {
        const saved = this.hub.nativeConfig(route.target)?.environment;
        return saved?.environmentId === route.environmentId ? Response.json(saved) : denied();
      }
      // A stray request must never start a machine. Only a previously issued link token can.
      const bearer = request.headers.get("authorization");
      const pinned = this.routes().find((entry) => entry.port === route.port)?.bearerHash;
      if (publicRoute || !bearer || hashToken(bearer) !== pinned) return denied();
    }
    const preview = await this.destination(route);
    if (!preview) return denied();
    const url = previewTarget(preview, path + (reads.has(path) ? search : ""));
    const headers = selected(request.headers, upload ? ["content-type"] : requestHeaders);
    for (const [key, value] of Object.entries(preview.headers ?? {})) {
      if (key.toLowerCase() === "authorization") return denied();
      headers.set(key, value);
    }
    let body: RequestInit["body"];
    if (!upload && Number(request.headers.get("content-length")) > 16 * 1024 * 1024) return new Response(null, { status: 413 });
    if (path === "/oauth/mcp/decision") {
      const data = await request.json() as { authorization: Wire; decision: Wire };
      const ticket = String(data.decision.code);
      const grant = this.tickets.get(ticket);
      if (!grant || grant.port !== route.port || grant.access !== data.decision.access || data.decision._tag !== "pairing-code") return denied();
      this.tickets.delete(ticket);
      data.decision.code = grant.code;
      data.authorization.resource = url.origin + "/mcp";
      body = JSON.stringify(data);
    } else if (path === "/oauth/mcp/token") {
      const form = new URLSearchParams(await request.text());
      form.set("resource", url.origin + "/mcp");
      body = form.toString();
    } else if (post) body = upload ? request.body ?? undefined : await request.arrayBuffer();
    const result = await fetch(url, { method: request.method, headers, body, redirect: "error", signal: request.signal });
    if (path === "/oauth/mcp/token" && result.ok) {
      const token = (await result.clone().json() as Wire).access_token;
      if (typeof token !== "string" || !token) return denied();
      const routes = this.routes();
      const current = routes.find((entry) => entry.port === route.port);
      if (!current) return denied();
      current.bearerHash = hashToken("Bearer " + token);
      this.hub.settings.set("peerRoutes", routes);
    }
    return new Response(result.body, {
      status: result.status,
      headers: selected(result.headers, ["content-type", "mcp-session-id", "mcp-protocol-version", "t3-link-expires-at"]),
    });
  }
}
