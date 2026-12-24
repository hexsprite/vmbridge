import { timingSafeEqual } from "node:crypto";
import { newToken } from "../auth/tokens.ts";
import { vmPorts, type Fleet } from "../fleet.ts";
import { htmlPage } from "../html-page.ts";
import type { Store } from "../store.ts";
import { previewTarget } from "../vm/backend.ts";
import { appCookies, fetchDevServer, portCookie } from "./dev-servers.ts";
import type { LocalServers } from "./local-servers.ts";
import { openCodeDomain, ownOrigin } from "./opencode-auth.ts";
import { previewRelay } from "./preview.ts";
import type { RelayUpgrade } from "./relay.ts";

// The dashboard's links to what listens on a VM, such as a dev server an agent started. What it serves comes from the
// VM, so like OpenCode's web app (see opencode-pages.ts) it never opens at the dashboard's address: each port of each VM
// has its own, where a browser keeps its cookies, storage and scripts apart from the dashboard's and every other VM's.

interface Target {
  vmId: string;
  port: number;
}

/** Where a link from the dashboard signs the browser in to a port, with a ticket good for one use. */
const openPath = "/.vmbridge/open";
const ticketMs = 60_000;
const sessionMs = 12 * 60 * 60_000;

/** The VM and port whose own address `url` is on. Everything asked there is the VM's to answer, never the dashboard's. */
export function portTarget(url: URL, domain?: string): Target | null {
  const [, port, vmId, parent] = /^port-([1-9]\d{0,4})-([a-f0-9]{12})\.(.+)$/.exec(url.hostname) ?? [];
  if (!port || !vmId || (parent !== "localhost" && parent !== openCodeDomain(domain))) return null;
  return { vmId, port: Number(port) };
}

/** Whether a page at another address asked for this. Following a link here is fine, as after signing in elsewhere. */
function foreign(request: Request, url: URL) {
  const origin = request.headers.get("origin");
  // Only the host: TLS can end at a proxy in front of VM Bridge.
  if (origin) return URL.parse(origin)?.host !== url.host;
  const link = request.headers.get("sec-fetch-mode") === "navigate" && request.headers.get("sec-fetch-dest") === "document";
  return !link && ["cross-site", "same-site"].includes(request.headers.get("sec-fetch-site") ?? "");
}

const fromDashboard = () => htmlPage(403, "Open this from the dashboard", "<p>Open the VM's details in the VM Bridge dashboard and pick the port there.</p>");

export class VmPorts {
  private readonly tickets = new Map<string, Target & { expires: number }>();
  /** Aborted to end what is open to each VM's ports. */
  private readonly ends = new Map<string, AbortController>();

  constructor(
    private readonly store: Pick<Store, "encryption" | "lastDistrusted">,
    private readonly fleet: Pick<Fleet, "portPreview" | "openSocket" | "touch" | "lease">,
    private readonly servers: Pick<LocalServers, "portsOf">,
    private readonly domain?: string,
  ) {}

  /** The ports a VM's servers listen on now, without VM Bridge's own. Empty while it is not awake. */
  async list(vmId: string): Promise<number[]> {
    return (await this.servers.portsOf(vmId)).filter((port) => !vmPorts.includes(port));
  }

  /** Whether a browser that has the dashboard open at `url` can open a port's own address. */
  openable(url: URL) {
    return ownOrigin("port", url, this.domain) !== null;
  }

  /** A link that opens a port in the browser that has the dashboard open at `url`. Null when it cannot, or nothing listens. */
  async link(vmId: string, port: number, url: URL): Promise<string | null> {
    const origin = ownOrigin(`port-${port}-${vmId}`, url, this.domain);
    if (!origin || !(await this.list(vmId)).includes(port)) return null;
    const now = Date.now();
    for (const [key, ticket] of this.tickets) if (ticket.expires <= now) this.tickets.delete(key);
    const ticket = newToken();
    this.tickets.set(ticket, { vmId, port, expires: now + ticketMs });
    return `${origin}${openPath}?ticket=${ticket}`;
  }

  /** Ends every page and socket open to a VM's ports, as once the user does not trust it. */
  end(vmId: string) {
    this.ends.get(vmId)?.abort();
    this.ends.delete(vmId);
  }

  private endSignal(vmId: string) {
    const end = this.ends.get(vmId) ?? new AbortController();
    this.ends.set(vmId, end);
    return end.signal;
  }

  private sign({ vmId, port }: Target, expires: number) {
    return this.store.encryption.fingerprint(`vm port:${vmId}:${port}:${expires}`);
  }

  private signedIn(request: Request, target: Target) {
    const value = request.headers.get("cookie")?.match(new RegExp(`(?:^|;\\s*)${portCookie}=(\\d+)\\.([a-f0-9]{64})(?:;|$)`));
    if (!value) return false;
    const expires = Number(value[1]);
    // One from before the VM was marked as not trusted stays ended, also when it is trusted again.
    return expires > Date.now() && expires - sessionMs > this.store.lastDistrusted(target.vmId) && timingSafeEqual(Buffer.from(value[2]!), Buffer.from(this.sign(target, expires)));
  }

  private signIn(url: URL, target: Target) {
    const key = url.searchParams.get("ticket") ?? "";
    const ticket = this.tickets.get(key);
    if (!ticket || ticket.expires <= Date.now() || ticket.expires - ticketMs <= this.store.lastDistrusted(target.vmId) || ticket.vmId !== target.vmId || ticket.port !== target.port) return fromDashboard();
    this.tickets.delete(key);
    const expires = Date.now() + sessionMs;
    // Its domain is always HTTPS, also when a proxy in front of VM Bridge ends the TLS.
    const secure = url.hostname.endsWith(".localhost") ? "" : "; Secure";
    const cookie = `${portCookie}=${expires}.${this.sign(target, expires)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${sessionMs / 1000}${secure}`;
    return new Response(null, { status: 302, headers: { location: "/", "set-cookie": cookie, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
  }

  /** Answers a request at a port's own address. It never wakes the VM, and using the page counts as activity on it. */
  async fetch(request: Request, target: Target, relay: RelayUpgrade): Promise<Response | undefined> {
    const url = new URL(request.url);
    const { vmId, port } = target;
    if (url.pathname === openPath) return this.signIn(url, target);
    if (vmPorts.includes(port) || foreign(request, url) || !this.signedIn(request, target)) return fromDashboard();
    const end = this.endSignal(vmId);
    const nothing = htmlPage(502, `Nothing answered on port ${port}`, "<p>The server may have stopped, or still be starting. Reload to try again.</p>");
    const preview = await this.fleet.portPreview(vmId, port).catch(() => undefined);
    if (end.aborted) return fromDashboard();
    if (preview === null) return htmlPage(503, "This VM is asleep", "<p>Wake it in the VM Bridge dashboard, then start the server again if it has stopped.</p>");
    if (!preview) return nothing;
    const path = url.pathname + url.search;
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const socket = previewTarget(preview, path);
      socket.protocol = socket.protocol === "https:" ? "wss:" : "ws:";
      const protocols = request.headers.get("sec-websocket-protocol")?.split(",").map((protocol) => protocol.trim());
      const headers = { ...preview.headers };
      const cookies = appCookies(request);
      if (cookies && !Object.keys(headers).some((name) => name.toLowerCase() === "cookie")) headers.cookie = cookies;
      const { viewer, end: close } = previewRelay(
        () => this.fleet.openSocket(socket, headers, 15_000, protocols),
        () => end.removeEventListener("abort", stop),
        () => this.fleet.touch(vmId),
      );
      const stop = () => close(1001, "The VM was cut off");
      end.addEventListener("abort", stop, { once: true });
      return relay(request, viewer) ?? undefined;
    }
    const local = `http://localhost:${port}`;
    const headers = new Headers(request.headers);
    // Dev servers compare the page's origin with the host they are asked at, which the VM's relay makes localhost.
    if (headers.has("origin")) headers.set("origin", local);
    if (headers.has("referer")) headers.set("referer", `${local}/`);
    this.fleet.touch(vmId);
    const release = this.fleet.lease(vmId, { touch: false });
    let response: Response;
    try {
      response = await fetchDevServer(new Request(request, { headers }), preview, path, AbortSignal.any([request.signal, end]));
    } catch {
      return end.aborted ? fromDashboard() : nothing;
    } finally {
      release();
    }
    const to = URL.parse(response.headers.get("location") ?? "");
    if (to && ["localhost", "127.0.0.1"].includes(to.hostname) && to.port === String(port)) response.headers.set("location", `${to.pathname}${to.search}${to.hash}`);
    // Without a domain, a cookie stays with this port. With one, the app could set it for every other address there.
    const cookies = response.headers.getSetCookie().filter((cookie) => !cookie.startsWith(`${portCookie}=`));
    response.headers.delete("set-cookie");
    for (const cookie of cookies) response.headers.append("set-cookie", cookie.replace(/;\s*domain=[^;]*/gi, ""));
    return response;
  }
}
