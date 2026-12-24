import { hashToken } from "../auth/tokens.ts";
import { maxUploadBytes } from "../gateway/attachments.ts";
import type { Hub } from "../gateway/hub.ts";
import type { PeerRoutes } from "../gateway/peer-links.ts";
import { decode } from "../gateway/peer-mcp.ts";
import { isSettled, type LinkedTask, type Wire } from "../gateway/types.ts";
import { descriptor, isBundleUpload, peerRequestBytes, publicPosts, reads, posts, requestHeaders, responseHeaders, targetOrigin } from "../vm/peer-agent.ts";
import { peerChannel, type PeerFetch } from "./peer-channel.ts";

interface Route {
  source: string;
  target: string;
  environmentId: string;
  port: number;
  bearerHash?: string;
}

interface Running {
  ready: Promise<void>;
  source: AbortController;
  exchanges: Map<string, number>;
  target?: { lifetime: AbortController; fetch: Promise<PeerFetch> };
}

const direct = (origin: string): PeerFetch => (path, method, headers, body, signal) =>
  fetch(origin + path, { method, headers, body, redirect: "error", signal });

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
  private readonly running = new Map<number, Running>();
  private readonly timers = new Map<ReturnType<typeof setTimeout>, number>();
  private closed = false;
  private readonly inbound = new Map<string, {
    backend: import("../vm/backend.ts").Backend;
    environmentId: string;
    lifetime: AbortController;
    fetch: Promise<PeerFetch>;
  }>();
  private readonly tickets = new Map<string, { port: number; code: string; access: string }>();
  /**
   * The headers of T3's latest MCP call over each link to this computer, for `settled` to ask with while the VM is away.
   * They hold the link's credential, which belongs to the VM, so they are only kept in memory.
   */
  private readonly sessions = new Map<number, Headers>();

  constructor(private readonly hub: Hub, private readonly localPort: () => Promise<number | undefined>) {
    // A pending sign-in cannot resume without its in-memory grant.
    const saved = this.routes();
    if (saved.some((route) => !route.bearerHash)) hub.settings.set("peerRoutes", saved.filter((route) => route.bearerHash));
    // A provider may own Authorization. Peer tokens must reach T3 inside its private tunnel.
    hub.inboundChannel = async (backend, environmentId) => {
      const id = backend.vmId;
      if (this.closed || hub.fleet.backend(id) !== backend) throw new Error("Disconnected VM.");
      const current = this.inbound.get(id);
      if (current?.backend === backend && current.environmentId === environmentId) return current.fetch;
      current?.lifetime.abort();
      const box = hub.fleet.box(id);
      if (!box) throw new Error("Missing VM.");
      const lifetime = new AbortController();
      const fetch = peerChannel(box, backend, { environmentId }, lifetime);
      this.inbound.set(id, { backend, environmentId, lifetime, fetch });
      lifetime.signal.addEventListener("abort", () => this.inbound.delete(id), { once: true });
      fetch.catch(() => lifetime.abort());
      return fetch;
    };
    hub.once("close", () => this.close());
    hub.on("awake", this.awake);
    hub.on("offline", this.offline);
  }

  private readonly awake = (source: string) => {
    for (const route of this.routes()) if (route.source === source && route.bearerHash) void this.open(route).catch(() => {});
  };

  private readonly offline = (id: string) => {
    this.inbound.get(id)?.lifetime.abort();
    const vm = this.hub.store.vm(id);
    for (const route of this.routes()) {
      if (route.source !== id && route.target !== id) continue;
      this.clearGrants(route.port);
      if (!vm || vm.state === "gone" || vm.distrustedAt !== null || !route.bearerHash) this.remove(route.source, route.environmentId);
      else if (route.source === id) this.running.get(route.port)?.source.abort();
      else this.running.get(route.port)?.target?.lifetime.abort();
    }
  };

  close() {
    this.closed = true;
    for (const entry of this.inbound.values()) entry.lifetime.abort();
    this.hub.off("awake", this.awake);
    this.hub.off("offline", this.offline);
    for (const entry of this.running.values()) entry.source.abort();
    this.tickets.clear();
    this.sessions.clear();
    for (const timer of this.timers.keys()) clearTimeout(timer);
    this.timers.clear();
  }

  private later(port: number, delay: number, task: () => void) {
    if (this.closed) return;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      task();
    }, delay).unref();
    this.timers.set(timer, port);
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
    const vm = this.hub.store.vm(source);
    return !this.closed && Boolean(vm?.sandboxId && vm.state !== "gone" && vm.distrustedAt === null);
  }

  private linked(source: string, environmentId: string) {
    return this.routes().find((route) => route.source === source && route.environmentId === environmentId && route.bearerHash);
  }

  relays(source: string, environmentId: string) {
    return Boolean(this.linked(source, environmentId));
  }

  async settled(source: string, { environmentId, threadId, runId }: LinkedTask) {
    const route = this.linked(source, environmentId);
    if (!route) return false;
    if (route.target !== "local") {
      const thread = this.hub.vmThreads(route.target).find((row) => row.id === threadId);
      return !thread || isSettled(thread);
    }
    const peer = await this.local();
    if (peer?.environmentId !== environmentId) return false;
    const headers = this.sessions.get(route.port);
    // VM Bridge restarted since the VM last used the link. Awake, its T3 asks again itself.
    if (!headers) return true;
    // The same question T3 on the VM asks, answered at once.
    const params = { name: "t3_thread_wait", arguments: { threadId, runId, timeoutMs: 1, untilDelegatedWorkSettled: true } };
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params });
    try {
      const response = await direct(peer.url)("/mcp", "POST", headers, body, AbortSignal.timeout(5000));
      // T3 on the VM keeps trying through these too: linked environments turned off there, or T3 failing.
      if (response.status === 403 || response.status >= 500) return false;
      // The link or its session ended there. T3 on the VM opens a new session, or fails the task.
      if (!response.ok) return true;
      const { result } = await decode(response);
      const [content] = (result?.content ?? []) as { text?: string }[];
      // A refusal, such as for a deleted thread, ends the task as well.
      return result?.isError === true || (JSON.parse(content?.text ?? "{}") as Wire).timedOut === false;
    } catch {
      return false;
    }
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
    if (!this.supported(source) || source === target) throw new Error("The source VM is unavailable.");
    const routes = this.routes();
    let route = routes.find((row) => row.source === source && row.target === target && row.environmentId === environmentId);
    if (!route) {
      // Below 32768, where Linux starts giving ports to outgoing connections. The VM cannot listen on one of those while
      // a connection inside it uses the port, or for a minute after. The link keeps its port, so this holds at every wake.
      let port: number;
      do port = 22_000 + (crypto.getRandomValues(new Uint16Array(1))[0]! % 8_000);
      while (routes.some((entry) => entry.port === port));
      route = { source, target, environmentId, port };
      this.hub.settings.set("peerRoutes", [...routes, route]);
    }
    try {
      await this.open(route);
      // T3 allows only three seconds for a loopback probe. Set up the other end before
      // handing T3 the URL, while the VM the user selected is already awake.
      const entry = this.running.get(route.port);
      if (!entry) throw new Error("The source disconnected.");
      if (target !== "local" && this.hub.fleet.backend(target) && !this.transport(target)) {
        if (!await this.destination(route, entry.source.signal)) throw new Error("The selected VM changed.");
        entry.source.signal.throwIfAborted();
      }
    } catch {
      if (!this.closed && !route.bearerHash) this.remove(source, environmentId);
      throw new Error("Could not open the private peer port.");
    }
    const ticket = crypto.randomUUID();
    this.tickets.set(ticket, { port: route.port, code, access });
    const port = route.port;
    this.later(port, 60_000, () => {
      this.tickets.delete(ticket);
      // A refused card or failed sign-in leaves no permanent listener.
      const current = this.routes().find((entry) => entry.port === port);
      if (current && !current.bearerHash && ![...this.tickets.values()].some((entry) => entry.port === port)) this.remove(source, environmentId);
    });
    return { url: "http://127.0.0.1:" + route.port, ticket };
  }

  private clearGrants(port: number) {
    this.running.get(port)?.exchanges.clear();
    for (const [key, grant] of this.tickets) if (grant.port === port) this.tickets.delete(key);
  }

  remove(source: string, environmentId: string) {
    const keep = this.routes().filter((route) => {
      if (route.source !== source || route.environmentId !== environmentId) return true;
      this.clearGrants(route.port);
      this.sessions.delete(route.port);
      this.running.get(route.port)?.source.abort();
      for (const [timer, port] of this.timers) {
        if (port !== route.port) continue;
        clearTimeout(timer);
        this.timers.delete(timer);
      }
      return false;
    });
    this.hub.settings.set("peerRoutes", keep);
  }

  private async open(route: Route, retry = 0) {
    const current = this.running.get(route.port);
    if (current) return current.ready;
    const source = new AbortController();
    const ready = this.listen(route, source).then(() => {
      source.signal.throwIfAborted();
      retry = 0;
    }).catch((error: unknown) => {
      source.abort();
      throw error;
    });
    const entry: Running = { ready, source, exchanges: new Map() };
    this.running.set(route.port, entry);
    source.signal.addEventListener("abort", () => {
      this.clearGrants(route.port);
      this.running.delete(route.port);
      entry.target?.lifetime.abort();
      // A media socket can drop independently of the VM's RPC connection.
      if (this.closed || !this.hub.fleet.backend(route.source)) return;
      this.later(route.port, Math.min(5000 * 2 ** retry, 300_000), () => {
        if (!this.hub.fleet.backend(route.source) || this.running.has(route.port)) return;
        const saved = this.routes().find((row) => row.source === route.source && row.port === route.port);
        if (saved?.bearerHash) void this.open(saved, retry + 1).catch(() => {});
      });
    }, { once: true });
    return ready;
  }

  private async listen(route: Route, source: AbortController) {
    const receive = (request: Request) => this.relay(route, request, source.signal).catch(() => new Response(null, { status: 502 }));
    const ssh = this.transport(route.source);
    if (!ssh) {
      const box = this.hub.fleet.box(route.source);
      const backend = this.hub.fleet.backend(route.source);
      if (!box || !backend) throw new Error("The VM disconnected.");
      await peerChannel(box, backend, { port: route.port, receive }, source);
      return;
    }
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0, idleTimeout: 0, maxRequestBodySize: maxUploadBytes,
      fetch: receive,
    });
    source.signal.addEventListener("abort", () => void server.stop(true), { once: true });
    const stop = await ssh.reverse(ssh.id, route.port, server.port!);
    if (source.signal.aborted) stop();
    else source.signal.addEventListener("abort", stop, { once: true });
  }

  private async destination(route: Route, signal: AbortSignal) {
    if (route.target === "local") {
      const peer = await this.local();
      if (peer?.environmentId === route.environmentId) return { origin: peer.url, send: direct(peer.url) };
      return;
    }
    if (this.hub.nativeConfig(route.target)?.environment?.environmentId !== route.environmentId) return;
    const backend = await this.hub.fleet.ensure(route.target);
    const entry = this.running.get(route.port);
    if (signal.aborted || !entry || this.hub.nativeConfig(route.target)?.environment?.environmentId !== route.environmentId) return;
    const origin = backend.peerLoopback();
    if (origin) {
      const info = await fetch(origin + descriptor, { redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
      if (info.ok && (await info.json() as Wire).environmentId === route.environmentId) return { origin, send: direct(origin) };
      return;
    }
    if (!entry.target) {
      const box = this.hub.fleet.box(route.target);
      if (!box) return;
      const lifetime = new AbortController();
      const fetch = peerChannel(box, backend, { environmentId: route.environmentId }, lifetime);
      entry.target = { lifetime, fetch };
      lifetime.signal.addEventListener("abort", () => { entry.target = undefined; }, { once: true });
      fetch.catch(() => lifetime.abort());
    }
    return { origin: targetOrigin, send: await entry.target.fetch };
  }

  private async relay(route: Route, request: Request, lifetime: AbortSignal) {
    const signal = AbortSignal.any([request.signal, lifetime]);
    signal.throwIfAborted();
    const { pathname: path, search } = new URL(request.url);
    const denied = () => new Response(null, { status: 403 });
    if (request.headers.has("origin") || request.headers.get("host") !== "127.0.0.1:" + route.port) return denied();
    const entry = this.running.get(route.port);
    if (!entry) return denied();
    const bearer = request.headers.get("authorization");
    const savedRoute = this.routes().find((row) => row.port === route.port);
    if (!savedRoute) return denied();
    const pinned = savedRoute.bearerHash;
    const get = request.method === "GET";
    const post = request.method === "POST";
    const publicRoute = (get && path === descriptor) || (post && publicPosts.has(path));
    // T3 posts a signed Git bundle without a bearer after preparing the handoff over MCP.
    const upload = isBundleUpload(request.method, path + search, request.headers);
    if (upload && !pinned) return denied();
    const limit = upload ? maxUploadBytes : peerRequestBytes;
    if (Number(request.headers.get("content-length")) > limit) return new Response(null, { status: 413 });
    if (!publicRoute && !upload) {
      if (!bearer?.startsWith("Bearer ")) return denied();
      if (pinned ? hashToken(bearer) !== pinned : route.target !== "local") return denied();
      if (!(get && reads.has(path)) && !(post && posts.has(path))) return denied();
    }
    if (path === "/oauth/mcp/register" && ![...this.tickets.values()].some((ticket) => ticket.port === route.port)) return denied();
    // Finish validation before opening the one-use URL, including chunked requests.
    const bytes = post ? await request.arrayBuffer() : undefined;
    if (bytes && bytes.byteLength > limit) return new Response(null, { status: 413 });
    signal.throwIfAborted();
    // Listing links should not start the target VM.
    if (route.target !== "local" && !this.hub.fleet.backend(route.target)) {
      if (path === descriptor) {
        const saved = this.hub.nativeConfig(route.target)?.environment;
        return saved?.environmentId === route.environmentId ? Response.json(saved) : denied();
      }
      // A stray request must never start a machine. Only a previously issued link token can.
      if (publicRoute || upload || !pinned) return denied();
    }
    const destination = await this.destination(route, signal);
    if (!destination || signal.aborted) return denied();
    const headers = selected(request.headers, upload ? ["content-type"] : requestHeaders);
    if (route.target === "local" && path === "/mcp" && headers.has("mcp-session-id")) this.sessions.set(route.port, headers);
    let body: string | ArrayBuffer | undefined = bytes;
    if (path === "/oauth/mcp/decision") {
      const data = JSON.parse(new TextDecoder().decode(bytes)) as { authorization: Wire; decision: Wire };
      const ticket = String(data.decision.code);
      const grant = this.tickets.get(ticket);
      if (!grant || grant.port !== route.port || grant.access !== data.decision.access || data.decision._tag !== "pairing-code") return denied();
      this.tickets.delete(ticket);
      data.decision.code = grant.code;
      data.authorization.resource = destination.origin + "/mcp";
      body = JSON.stringify(data);
    } else if (path === "/oauth/mcp/token") {
      const form = new URLSearchParams(new TextDecoder().decode(bytes));
      const key = hashToken(form.get("code") ?? "");
      const expires = entry.exchanges.get(key);
      if (!expires || expires <= Date.now()) return denied();
      entry.exchanges.delete(key);
      form.set("resource", destination.origin + "/mcp");
      body = form.toString();
    } else if (path === "/oauth/mcp/revoke") {
      body = new TextDecoder().decode(bytes);
      if (hashToken("Bearer " + new URLSearchParams(body).get("token")) !== pinned) return denied();
    }
    const result = await destination.send(path + (reads.has(path) ? search : ""), request.method, headers, body, signal);
    // Only a code returned for this route's one-time grant can replace its pinned bearer.
    if (path === "/oauth/mcp/decision" && result.ok) {
      const redirect = (await result.clone().json() as Wire).redirectTo;
      const code = typeof redirect === "string" && new URL(redirect).searchParams.get("code");
      if (code && !signal.aborted) {
        const key = hashToken(code);
        entry.exchanges.set(key, Date.now() + 60_000);
        this.later(route.port, 60_000, () => entry.exchanges.delete(key));
      }
    }
    if (path === "/oauth/mcp/token" && result.ok) {
      const token = (await result.clone().json() as Wire).access_token;
      if (signal.aborted || typeof token !== "string" || !token) return denied();
      const routes = this.routes();
      const current = routes.find((entry) => entry.port === route.port);
      if (!current) return denied();
      current.bearerHash = hashToken("Bearer " + token);
      this.hub.settings.set("peerRoutes", routes);
    }
    return new Response(result.body, {
      status: result.status,
      headers: selected(result.headers, responseHeaders),
    });
  }
}
