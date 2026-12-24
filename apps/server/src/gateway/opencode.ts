import { randomBytes } from "node:crypto";
import type { OpenCodeWorktreeStatus, PullRequestStatus } from "@vmbridge/contracts";
import { BudgetReached } from "../budget.ts";
import { message, NoProvider, type Fleet } from "../fleet.ts";
import { providers } from "../providers/index.ts";
import { primaryVm, type ProjectRow, type Store } from "../store.ts";
import type { Traffic } from "../traffic.ts";
import { previewTarget } from "../vm/backend.ts";
import { openCodeCliVersion } from "../vm/runtime.ts";
import { OpenCodeUnreachable, worktreeName, worktreePath, type OpenCodeServer } from "../vm/opencode.ts";
import type { WatchUpgrade } from "../watch/watch.ts";
import { previewRelay } from "./preview.ts";
import {
  allowedOrigin,
  authenticate,
  cookieName,
  dedicatedHost,
  issueSession,
  openCodeDomain,
  projectHost,
  projectLabel,
  projectOrigin,
  sessionCookie,
  sessionSeconds,
  type Worktree,
} from "./opencode-auth.ts";
import { EventFeed, splitFeed, type Subscriber } from "./opencode-events.ts";
import { isolated, ownAddressPage, sidebarHeader } from "./opencode-pages.ts";
import { githubName } from "./repos.ts";

/**
 * Each project's OpenCode address is VM Bridge's own with this and the project's ID after it. OpenCode's clients keep
 * the path of the address they are given, except `opencode api`, which asks from the root: those requests are known by
 * their password instead. `vmbridge opencode` adds `/w/<vmId>/<worktree>`, for a worktree on one of the project's VMs.
 */
export const openCodePrefix = "/opencode/";
const worktreeAddress = /^\/w\/([\w-]{1,64})\/([^/]+)(\/.*)?$/;
const locationKey = "location[directory]";

const retryAfterSeconds = 10;
/**
 * OpenCode's clients check a server with `GET /api/info` and give up after about 5 seconds, which a sleeping VM never
 * makes. Past this, VM Bridge answers for it while the VM wakes. The client's next requests wait for the VM, and it asks
 * again once the VM is up.
 */
const infoWaitMs = 3_000;
const wakingInfo = (address: string) =>
  Response.json(
    { version: openCodeCliVersion, pid: 0, hostname: "VM Bridge", urls: [address], paths: { tmp: "/tmp/opencode" } },
    { headers: { "cache-control": "no-store" } },
  );
/** HTTP requests and terminal input share one activity write per VM in this interval. */
const touchEveryMs = 10_000;
/** A prompt in an OpenCode session, which makes it the one `vmbridge opencode resume` opens in its worktree. */
const promptPath = /^\/api\/session\/([\w-]{1,128})\/(?:prompt|command|shell)$/;
const promptShown = 120;

/** The first text in a prompt's body, however OpenCode nests it, cut short. */
export function promptText(body: unknown): string | null {
  const queue: unknown[] = [body];
  while (queue.length > 0) {
    const value = queue.shift();
    if (Array.isArray(value)) queue.push(...value);
    else if (value && typeof value === "object") {
      for (const [key, inner] of Object.entries(value)) {
        if ((key === "text" || key === "command") && typeof inner === "string" && inner.trim()) {
          const text = inner.trim().replace(/\s+/g, " ");
          return text.length > promptShown ? `${text.slice(0, promptShown - 1)}…` : text;
        }
        queue.push(inner);
      }
    }
  }
  return null;
}

/** OpenCode's WebSockets that take a one-use ticket from an earlier request, as browsers cannot send a password. */
const ticketed = [
  /^\/api\/pty\/[\w-]+\/connect$/,
  /^\/api\/experimental\/persistent-pty\/[\w-]+\/connect$/,
  /^\/api\/experimental\/client-mcp$/,
];

/** As `opencode pair`'s codes: one use, for five minutes. */
const pairingMs = 5 * 60_000;
const browserTunnel = "/api/experimental/browser/tunnel";
const clientMcp = "/api/experimental/client-mcp";
const machineLink = "/api/experimental/machine/link";
const machineFile = "/api/experimental/machine/file/read";
const ticketRoute = (path: string) => ticketed.some((pattern) => pattern.test(path)) || path === machineFile;
const issuesTicket = /^\/api\/(?:pty\/[\w-]+\/connect-token|experimental\/(?:persistent-pty\/[\w-]+\/connect-token|client-mcp\/token|machine\/file\/ticket))$/;
type Destination = { projectId: string; worktree: Worktree | null };
type Identity = Destination & { expires: number };
type Ticket = Destination & {
  vmId: string;
  expires: number;
  sessionExpires: number;
  grant: symbol;
  mcp?: { name: string; folder: string; server: OpenCodeServer };
};

// A session can last longer than the largest delay supported by setTimeout.
function closeAtExpiry(expires: number, close: () => void) {
  if (!Number.isFinite(expires)) return;
  const delay = () => Math.min(Math.max(0, expires - Date.now()), 2_147_483_647);
  const check = () => {
    if (expires <= Date.now()) close();
    else timer = setTimeout(check, delay());
  };
  let timer = setTimeout(check, delay());
  return () => clearTimeout(timer);
}

/**
 * Where OpenCode's clients trade a pairing code for a password. VM Bridge answers it, at the root too: OpenCode's phone
 * app takes only an address without a path, and the code says which project it is for.
 */
const connectPath = /^\/auth\/connect\/([^/]+)$/;

/** Pairing on the VM would hand out a credential for its own server, which only VM Bridge holds. */
const blocked = (path: string) => /^\/(?:api\/pair(?:[;/]|$)|auth\/)/i.test(path) && path !== "/api/pair";

/** VM Bridge answers this itself, at a worktree's address, for `vmbridge opencode`'s sidebar. */
const statusPath = "/vmbridge/status";
/**
 * How long a status request that names the VM state the sidebar shows waits for it to change. Under the 100 seconds
 * an OpenCode request may take, and Cloudflare's tunnel allows.
 */
const statusHoldMs = 45_000;
/**
 * `vmbridge opencode`'s plugin posts here, at a worktree's address, as the user types a prompt. A sleeping VM starts
 * waking then, so it is up, or nearly, by the time the prompt is sent. On an awake VM, typing counts as activity.
 */
const wakePath = "/vmbridge/wake";
/**
 * A port on a worktree's VM, at the worktree's address, and the path to ask there. VM Bridge relays it through the
 * provider's preview of that port, holding the preview's credentials, so the sidebar can open a dev server here.
 */
const devPortPath = /^\/vmbridge\/port\/([1-9]\d{0,4})(?=\/|$)/;
/** The WebSocket subprotocols a relayed dev server's client asked for, such as Vite's `vite-hmr`, sent on to the VM. */
const protocolsHeader = "x-vmbridge-protocols";

/**
 * Not sent on to the VM: credentials are VM Bridge's to check and the VM's to get, hop-by-hop headers belong to this
 * connection, and the VM answers uncompressed so nothing here has to tell a decoded body from its encoding.
 */
const droppedRequestHeaders = [
  "authorization",
  "cookie",
  "host",
  "connection",
  "keep-alive",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "accept-encoding",
];
const readHeaders = new Set(["accept", "accept-language", "accept-encoding", "authorization", "connection", "host", "user-agent", "x-forwarded-proto"]);
/** A cookie from the VM's server would be its credential. The rest describe the VM's connection, not this one. */
const droppedResponseHeaders = ["set-cookie", "content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive"];

/** The password a stock OpenCode client sends: in Basic auth, or in `auth_token` (base64 of user:password) where it cannot set headers. */
export function givenPassword(request: Request, url: URL, scoped = false): string | null {
  const encoded = request.headers.get("authorization")?.match(/^Basic\s+(\S+)$/i)?.[1] ?? url.searchParams.get("auth_token");
  if (!encoded) return null;
  let decoded: string;
  try {
    decoded = atob(encoded);
  } catch {
    return null;
  }
  const colon = decoded.indexOf(":");
  // Only the shared root needs a username to distinguish OpenCode from other services.
  if (colon < 0 || (!scoped && decoded.slice(0, colon) !== "opencode")) return null;
  return decoded.slice(colon + 1);
}

const atRoot = (path: string) => path === "/openapi.json" || path.startsWith("/api/");

// The web app's page and files, which only a project's own address serves.
function webPath(path: string) {
  return path === "/" || /^\/(?:_assets|assets|icons|fonts|sounds|server)\//.test(path) || /^\/(?:favicon.ico|site.webmanifest|registerSW.js|manifest.webmanifest)$/.test(path);
}

interface Listener {
  requestIP(request: Request): { address: string; port: number } | null;
}

interface OpenCodeRequest {
  url: URL;
  explicit: string | null;
}

export function matchOpenCodeRequest(request: Request, domain?: string, url = new URL(request.url)): OpenCodeRequest | null {
  const path = url.pathname;
  const scoped = dedicatedHost(url, domain) || path.startsWith(openCodePrefix);
  if (scoped || connectPath.test(path)) return { url, explicit: givenPassword(request, url, scoped) };
  if (/^Bearer\s/i.test(request.headers.get("authorization") ?? "")) return null;
  if (atRoot(path)) {
    const explicit = givenPassword(request, url);
    if (explicit !== null || (ticketRoute(path) && url.searchParams.has("ticket"))) return { url, explicit };
    if (request.method === "OPTIONS" && request.headers.has("access-control-request-method")) {
      // A preflight has no Basic credential. Leave other browser origins to the T3 gateway.
      return allowedOrigin(request, url) ? { url, explicit } : null;
    }
  }
  return null;
}

const problem = (status: number, text: string, headers: Record<string, string> = {}) =>
  Response.json({ message: text }, { status, headers });
const notFound = () => problem(404, "Not found");
const tryAgain = (text: string) => problem(503, text, { "retry-after": String(retryAfterSeconds) });

/** As OpenCode's own server answers, so clients ask for the password the same way. */
function unauthorized(request: Request) {
  const headers = new Headers();
  const mode = request.headers.get("sec-fetch-mode");
  if (!mode || mode === "navigate") headers.set("www-authenticate", 'Basic realm="Secure Area"');
  return Response.json({ _tag: "UnauthorizedError", message: "Authentication required" }, { status: 401, headers });
}

/** Only called after validating the browser origin. */
function preflight(request: Request) {
  return new Response(null, {
    status: 204,
    headers: {
      "access-control-allow-origin": request.headers.get("origin") ?? "*",
      "access-control-allow-methods": request.headers.get("access-control-request-method") ?? "GET, POST, PUT, PATCH, DELETE",
      "access-control-allow-headers": request.headers.get("access-control-request-headers") ?? "authorization, content-type",
      "access-control-max-age": "600",
      vary: "Origin",
    },
  });
}

/**
 * OpenCode's clients want `server.connected` first, within 2 seconds, and reconnect after 45 seconds without a byte.
 * Reconnecting drops everything they loaded, and loading it again would wake a sleeping VM.
 */
const heartbeatMs = 15_000;
/** How long a request waits for the event streams held for its VM to reach OpenCode, so they miss none of its events. */
const attachWaitMs = 5_000;

const eventFrame = (event: object) => `data: ${JSON.stringify({ id: `evt_${randomBytes(12).toString("hex")}`, ...event })}\n\n`;

/**
 * OpenCode's terminal app shows a `tui.toast.show` event as a toast when it names the folder the app works in. One goes
 * into each event stream once it reaches OpenCode, so the app says which VM it runs on.
 */
const toastFrame = (directory: string, message: string) =>
  eventFrame({ created: Date.now(), type: "tui.toast.show", location: { directory }, data: { title: "VM Bridge", message, variant: "info", duration: 5_000 } });

/** An OpenCode event stream VM Bridge holds for a client, across its VM's sleeps. */
interface HeldStream {
  vmId: string;
  clientId?: string;
  upstreamId?: string;
  spaces: Set<string>;
  /** Resolves once the stream gets the VM's events, or has closed because it could not. */
  attach(server: OpenCodeServer): Promise<void>;
  isolate(server: OpenCodeServer, signal: AbortSignal): Promise<boolean>;
  close(): void;
}

/** Resolves to null when `promise` takes longer than `ms`. It keeps running, and a late failure is not unhandled. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  promise.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), ms)));
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** A path as the log shows it, with OpenCode's IDs, such as ses_..., folded. */
const logPath = (path: string) => path.replace(/\/[a-z]{2,4}_[\w-]+/g, "/:id");

type ProbeResult = (address: string) => Response;

interface Probe {
  key: string;
  readers?: PromiseWithResolvers<ProbeResult | undefined>;
}

/** Reuse the upstream GET template. A pooled socket alone does not identify a client. */
interface PreparedRead {
  project: ProjectRow;
  grant: symbol;
  expires: number;
  server: OpenCodeServer;
  pathname: string;
  worktree: Worktree | null;
  address: string;
  /** Asked at the project's own address, not the dashboard's. */
  dedicated: boolean;
  probeKey?: string;
  get: (signal: AbortSignal) => Promise<Response>;
}

/** OpenCode starts each MCP client by sending initialize. Limit that work per VM, never the live sockets. */
class McpStarts {
  private active = 0;
  private readonly waiting = new Set<() => void>();

  private advance() {
    const next = this.waiting.values().next().value;
    if (!next) this.active--;
    else {
      this.waiting.delete(next);
      next();
    }
  }

  schedule(open: () => Promise<WebSocket>) {
    // Release the opener after one call. It closes over the request and otherwise lives as long as the relay.
    let start: typeof open | undefined = open;
    let cancelled = false;
    let release: (() => void) | undefined;
    const connect = async () => {
      if (cancelled || !start) return null;
      const begin = start;
      start = undefined;
      if (this.active >= 40) {
        const slot = Promise.withResolvers<void>();
        this.waiting.add(slot.resolve);
        // A large backlog needs more parallel opens, but flooding OpenCode delays the first frames on existing clients.
        if (this.active < 256 && this.waiting.size >= 3 * this.active) {
          this.active++;
          this.advance();
        }
        release = () => {
          if (this.waiting.delete(slot.resolve)) slot.reject(new Error("MCP client disconnected"));
        };
        await slot.promise;
        if (cancelled) {
          this.advance();
          return null;
        }
      } else this.active++;
      // A stalled client must not consume a slot forever. The socket itself still has its normal lifetime.
      const timer = setTimeout(finish, 15_000);
      release = () => {
        clearTimeout(timer);
        this.advance();
      };
      const socket = await begin();
      socket.addEventListener("message", finish, { once: true });
      return socket;
    };
    const finish = () => {
      cancelled = true;
      release?.();
      release = undefined;
    };
    return { connect, finish };
  }
}

interface Relay {
  vmId: string;
  end(code: number, reason: string): void;
}

/** One password grant covers a project's requests, paired sessions and ticketed connections. */
interface Connections {
  end: AbortController;
  streams: Set<HeldStream>;
  feeds: Map<string, EventFeed>;
  relays: Set<Relay>;
  reads: Set<string>;
  peers: Set<string>;
}

interface Seen {
  path?: string;
  vmId?: string;
  refusal?: string;
  failure?: string;
  /** Answered by a dev server on the VM, for the sidebar. */
  devServer?: boolean;
}

/**
 * OpenCode's server on each project's VM, for stock OpenCode clients. VM Bridge checks the project's own password, wakes
 * the VM, starts OpenCode there, and signs in to it with the VM's password, which never leaves VM Bridge. HTTP, the
 * event stream and WebSockets pass through as OpenCode sends them.
 */
export class OpenCodeGateway {
  /** Aborted as a VM goes offline, ending every request and event stream open to its OpenCode. */
  private readonly ends = new Map<string, AbortController>();
  private readonly relays = new Set<Relay>();
  private readonly connections = new Map<string, Connections>();
  /** Only streams that must attach before the next prompt. Active subscribers cost nothing on a request. */
  private readonly waiting = new Map<string, Set<HeldStream>>();
  private readonly hosts = new WeakMap<readonly ProjectRow[], Map<string, string>>();
  private readonly touched = new Map<string, number>();
  /** When each worktree's use was last noted, by `<project>/<name>`. */
  private readonly worktreeUses = new Map<string, number>();
  private readonly pairings = new Map<string, Destination & { expires: number }>();
  // Browser sockets and media elements can drop the base path and send only the upstream ticket.
  private readonly tickets = new Map<string, Ticket>();
  private nextTicketExpiry = Infinity;
  // A peer is a lookup hint only. Source ports and even live tunnel connections can be reused.
  private readonly peers = new Map<string, { digest: string; scope: string | null; project: ProjectRow; grant: symbol; identity: Identity }>();
  private readonly credentials = new Map<string, { identity: Identity; grant: symbol }>();
  // These keys never leave this gateway. Keep only a keyed digest, even for a reused peer.
  private readonly readSecret = typeof Bun === "undefined" ? null : crypto.getRandomValues(new Uint8Array(32));
  private readonly reads = new Map<string, PreparedRead>();
  private readonly mcpStarts = new Map<string, McpStarts>();
  private readonly probes = new WeakMap<OpenCodeServer, Probe>();

  constructor(
    private readonly store: Store,
    private readonly fleet: Fleet,
    private readonly traffic: Traffic,
    /** The pull request from a branch of a GitHub repository (`owner/name`), as GitHub answers with VM Bridge's token. */
    private readonly pullRequest: (repository: string, branch: string) => Promise<PullRequestStatus | null>,
    readonly domain?: string,
    /**
     * How long a request waits for its VM to wake and OpenCode to start before it is told to try again. OpenCode's
     * clients wait as long as it takes, so this is just under the 100 seconds Cloudflare's tunnel waits for an answer.
     */
    private readonly wakeWaitMs = 90_000,
  ) {
    this.domain = openCodeDomain(domain);
    // Another client can wake T3 while subscribers are waiting. Reattach at readiness, without
    // making subscribers wait for the next heartbeat or waking any VM for a stream alone.
    fleet.on("prepared", (vmId) => {
      const streams = this.waiting.get(vmId);
      if (!streams) return;
      void fleet.opencode(vmId).then(
        (server) => {
          if (fleet.readyOpenCode(vmId) !== server) return;
          for (const stream of streams) void stream.attach(server);
        },
        () => {},
      );
    });
    fleet.on("offline", (vmId) => this.end(vmId, "The VM went to sleep"));
    store.on("openCodeRevoked", (projectId) => this.disconnect(projectId));
  }

  private connectionsFor(projectId: string) {
    let active = this.connections.get(projectId);
    if (!active) {
      active = { end: new AbortController(), streams: new Set(), feeds: new Map(), relays: new Set(), reads: new Set(), peers: new Set() };
      this.connections.set(projectId, active);
    }
    return active;
  }

  private dropRead(key: string) {
    const read = this.reads.get(key);
    if (read) this.connections.get(read.project.id)?.reads.delete(key);
    this.reads.delete(key);
  }

  private end(vmId: string, reason: string) {
    for (const [key, read] of this.reads) if (read.server.vmId === vmId) this.dropRead(key);
    this.ends.get(vmId)?.abort();
    this.ends.delete(vmId);
    this.mcpStarts.delete(vmId);
    for (const relay of this.relays) if (relay.vmId === vmId) relay.end(1001, reason);
  }

  private endSignal(vmId: string) {
    let controller = this.ends.get(vmId);
    if (!controller) {
      controller = new AbortController();
      this.ends.set(vmId, controller);
    }
    return controller.signal;
  }

  /** Ends a project's open OpenCode connections, as after its password changed. */
  disconnect(projectId: string) {
    const active = this.connections.get(projectId);
    if (active) {
      this.connections.delete(projectId);
      active.end.abort();
      for (const key of active.reads) this.reads.delete(key);
      for (const peer of active.peers) this.peers.delete(peer);
      for (const relay of active.relays) relay.end(1001, "Project access changed");
      for (const stream of active.streams) stream.close();
    }
    for (const [key, ticket] of this.tickets) if (ticket.projectId === projectId) this.tickets.delete(key);
    for (const [code, pairing] of this.pairings) if (pairing.projectId === projectId) this.pairings.delete(code);
  }

  pairingCode(projectId: string, worktree: Worktree | null = null) {
    const now = Date.now();
    for (const [code, pairing] of this.pairings) if (pairing.expires <= now) this.pairings.delete(code);
    const code = randomBytes(16).toString("base64url");
    this.pairings.set(code, { projectId, worktree, expires: now + pairingMs });
    return { code, expiresInSeconds: pairingMs / 1000 };
  }

  private browserSession(url: URL, token: string) {
    const secure = url.protocol === "https:" ? "; Secure" : "";
    return new Response(null, {
      status: 302,
      headers: {
        "set-cookie": `${cookieName(url)}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${sessionSeconds}${secure}`,
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        location: "/",
      },
    });
  }

  private redeem(request: Request, projectId: string | null, code: string, seen: Seen, url: URL) {
    const pairing = this.pairings.get(code);
    const valid = pairing && (projectId === null || pairing.projectId === projectId) && pairing.expires > Date.now();
    const password = valid ? this.store.openCodePassword(pairing.projectId) : null;
    const headers = { "access-control-allow-origin": request.headers.get("origin") ?? "*", "cache-control": "no-store", vary: "Origin" };
    if (!pairing || !password) {
      seen.refusal = "expired pairing code";
      return Response.json({ _tag: "UnauthorizedError", message: "Pairing link expired or already used" }, { status: 401, headers });
    }
    this.pairings.delete(code);
    const token = issueSession(password, pairing.projectId, pairing.worktree);
    if (request.headers.get("accept")?.includes("text/html")) return this.browserSession(url, token);
    return Response.json({ token }, { headers });
  }

  /** Exact repeat GETs already have a prepared route. For different paths on one Bun connection,
   * reuse the verified identity only while both the credential and requested project scope match. */
  private identifyPeer(request: Request, listener: Listener, scope: string | null, credential: string) {
    const remote = listener.requestIP(request);
    if (!remote) return this.identify(scope, credential);
    const peer = remote.address + ":" + remote.port;
    const digest = this.store.encryption.fingerprint(credential);
    const last = this.peers.get(peer);
    if (
      last &&
      last.scope === scope &&
      last.digest === digest &&
      last.identity.expires > Date.now() &&
      last.grant === this.store.openCodeGrant(last.project.id) &&
      this.store.project(last.project.id) === last.project
    ) {
      return last.identity;
    }
    const identity = this.identify(scope, credential, digest);
    if (!identity) return null;
    const project = this.store.project(identity.projectId);
    if (!project) return null;
    const drop = last ? peer : this.peers.size >= 1024 ? this.peers.keys().next().value : undefined;
    if (drop) {
      const previous = this.peers.get(drop);
      if (previous) this.connections.get(previous.project.id)?.peers.delete(drop);
      this.peers.delete(drop);
    }
    this.connectionsFor(project.id).peers.add(peer);
    this.peers.set(peer, { digest, scope, project, identity, grant: this.store.openCodeGrant(project.id) });
    return identity;
  }

  /** Cache only verified fingerprints. A connection can carry different credentials and projects. */
  private identify(projectId: string | null, credential: string, digest?: string) {
    // Root passwords already use Store's fingerprint index, including its ordering for duplicate passwords.
    const key = digest ?? this.store.encryption.fingerprint(credential);
    if (projectId === null && !credential.startsWith("vmb1.")) {
      const id = this.store.openCodeProjectByFingerprint(key);
      return id ? { projectId: id, worktree: null, expires: Infinity } : null;
    }
    const cached = this.credentials.get(key);
    if (cached && cached.grant === this.store.openCodeGrant(cached.identity.projectId) && cached.identity.expires > Date.now()) {
      if (projectId === null || projectId === cached.identity.projectId) return cached.identity;
    }
    const identity = authenticate(this.store, projectId, credential);
    if (identity) {
      if (this.credentials.size >= 1024) this.credentials.delete(this.credentials.keys().next().value!);
      this.credentials.set(key, { identity, grant: this.store.openCodeGrant(identity.projectId) });
    }
    return identity;
  }

  private touch(vmId: string) {
    const now = Date.now();
    if (now - (this.touched.get(vmId) ?? 0) < touchEveryMs) return;
    this.touched.set(vmId, now);
    this.fleet.touch(vmId, now);
  }

  // The same keep-alive connection can change projects, passwords and request headers between GETs.
  // Match the entire input. Browser origins, tickets and upgrades always go through their own checks.
  private readKey(request: Request) {
    if (request.method !== "GET" || !request.headers.has("authorization") || request.url.includes("?") || request.url.length > 2048) return;
    // Only retain headers needed by ordinary clients. Never cache cookies or extension headers.
    const fields = this.readSecret ? request.headers.toJSON() : Object.fromEntries(request.headers);
    if (!fields.authorization) return;
    let count = 0;
    for (const name in fields) {
      if (!readHeaders.has(name) || fields[name]!.length > 2048) return;
      count++;
    }
    if (this.readSecret && count !== request.headers.count) return;
    const input = request.url + "\n" + JSON.stringify(fields);
    return this.readSecret ? new Bun.CryptoHasher("sha256", this.readSecret).update(input).digest("hex") : this.store.encryption.fingerprint(input);
  }

  /** Before parsing a URL or decoding Basic auth, try an exact match against a previously authorized GET. */
  repeat(request: Request) {
    if (!this.reads.size) return;
    const key = this.readKey(request);
    const read = key && this.reads.get(key);
    if (!read || read.expires <= Date.now() || read.grant !== this.store.openCodeGrant(read.project.id) || this.store.project(read.project.id) !== read.project)
      return;
    const { vmId } = read.server;
    if (this.fleet.readyOpenCode(vmId) !== read.server) return;
    if (this.waiting.has(vmId)) return;
    return this.repeatRead(request, read);
  }

  private async repeatRead(request: Request, read: PreparedRead) {
    const started = performance.now();
    const seen: Seen = { path: read.pathname, vmId: read.server.vmId };
    let response: Response;
    try {
      if (read.worktree) this.noteUse(read.project.id, read.worktree.name, request, read.pathname);
      response = await this.prepared(request, read, seen);
    } catch (error) {
      response = this.failure(error, seen);
    }
    if (!response.ok) this.record(request, seen, started, response);
    return read.dedicated ? response : isolated(response);
  }

  /** `relay` accepts a WebSocket upgrade, such as a terminal's. */
  async fetch(request: Request, relay: WatchUpgrade, matched?: OpenCodeRequest, listener?: Listener): Promise<Response | undefined> {
    const started = performance.now();
    const seen: Seen = {};
    const response = await this.route(request, relay, seen, started, matched, listener).catch((error: unknown) => this.failure(error, seen));
    this.record(request, seen, started, response);
    if (!response || seen.devServer || dedicatedHost(matched?.url ?? new URL(request.url), this.domain)) return response;
    return isolated(response);
  }

  private failure(error: unknown, seen: Seen) {
    seen.failure = message(error);
    // Only bridge errors can be shown to the client. Provider errors may contain private preview addresses.
    if (error instanceof BudgetReached || error instanceof NoProvider) return problem(503, error.message);
    return problem(502, "VM Bridge could not reach OpenCode on this project's VM.");
  }

  private record(request: Request, seen: Seen, started: number, response?: Response) {
    const logged = seen.path ?? "/";
    const path = logged.startsWith("/auth/") ? "/auth/connect/:code" : logPath(logged);
    if (seen.refusal) this.traffic.refused({ path: `OpenCode ${path}`, reason: seen.refusal });
    else if (seen.vmId) {
      const status = response?.status;
      const ok = status === undefined || status < 400;
      this.traffic.record({
        kind: "http",
        operation: `OpenCode ${request.method} ${path}`,
        vmId: seen.vmId,
        status: ok ? "ok" : "error",
        ...(ok ? {} : { reason: seen.failure ?? `HTTP ${status}` }),
        durationMs: Math.round(performance.now() - started),
      });
    }
  }

  /**
   * The project a request names in its path, if any, the worktree on one of its VMs, and the path and query to ask the
   * VM, without the password.
   */
  private target(url: URL): { projectId: string | null; worktree: Worktree | null; path: string } | null {
    let projectId: string | null = null;
    let worktree = null;
    let path = url.pathname;
    if (path.startsWith(openCodePrefix)) {
      const rest = path.slice(openCodePrefix.length);
      const slash = rest.indexOf("/");
      projectId = slash < 0 ? rest : rest.slice(0, slash);
      path = slash < 0 ? "/" : rest.slice(slash);
      if (!projectId) return null;
      const named = worktreeAddress.exec(path);
      if (named) {
        if (!worktreeName.test(named[2]!)) return null;
        worktree = { vmId: named[1]!, name: named[2]! };
        path = named[3] ?? "/";
      }
    }
    if (dedicatedHost(url, this.domain)) {
      // Store replaces the projects array when membership changes.
      const projects = this.store.projects();
      let hosts = this.hosts.get(projects);
      if (!hosts) {
        hosts = new Map(projects.map(({ id }) => [projectLabel(id), id]));
        this.hosts.set(projects, hosts);
      }
      const owner = hosts.get(url.hostname.split(".")[0]!);
      if (!owner || (projectId && owner !== projectId)) return null;
      projectId = owner;
    }
    if (!url.search) return { projectId, worktree, path };
    const query = new URLSearchParams(url.search);
    query.delete("auth_token");
    const search = query.toString();
    return { projectId, worktree, path: search ? `${path}?${search}` : path };
  }

  // Only operations that accept a location use the checkout as their default. Session IDs and explicit
  // workspace references are already unambiguous and must keep their own locations.
  private atFolder(path: string, folder: string) {
    const [pathname, search] = path.split("?");
    const scoped =
      /^\/api\/(?:location$|agent|plugin|model|provider|integration|mcp|form|permission\/request|fs|command|skill|rpc|pty|shell|reference|vcs|debug\/location|websearch|config$|experimental\/(?:integration|mcp|client-mcp|fs|skill|artifacts|usage|flag|browser\/tunnel))(?:\/|$)/;
    if (!scoped.test(pathname!)) return path;
    const query = new URLSearchParams(search);
    if (query.has(locationKey) || query.has("location[workspace]")) return path;
    query.set(locationKey, folder);
    return `${pathname}?${query}`;
  }

  private async route(
    request: Request,
    relay: WatchUpgrade,
    seen: Seen,
    started: number,
    matched?: OpenCodeRequest,
    listener?: Listener,
  ): Promise<Response | undefined> {
    const url = matched?.url ?? new URL(request.url);
    if (request.headers.get("x-forwarded-proto") === "https") url.protocol = "https:";
    const target = this.target(url);
    if (!target) return notFound();
    const pathname = url.search ? target.path.split("?")[0]! : target.path;
    seen.path = pathname;
    // `..` in any spelling, `%2e%2e` too, or a second `//`, would leave the path VM Bridge checked.
    if (new URL(pathname, "http://vm").pathname !== pathname) return notFound();
    const code = request.method === "GET" ? connectPath.exec(pathname)?.[1] : undefined;
    const devPort = devPortPath.exec(target.path);
    const dedicated = dedicatedHost(url, this.domain);
    if (devPort && !dedicated && !request.headers.has(sidebarHeader)) {
      return problem(403, "Dev servers open from the sidebar in vb opencode. If you came from there, run vb update on this computer and start it again.");
    }
    const origin = request.headers.get("origin");
    const cookie = dedicated && request.headers.has("cookie") ? sessionCookie(request, url) : undefined;
    const explicit = matched ? matched.explicit : givenPassword(request, url, target.projectId !== null);
    const sameOrigin = (!origin || origin === url.origin) && !["cross-site", "same-site"].includes(request.headers.get("sec-fetch-site") ?? "");
    if (!devPort && !allowedOrigin(request, url) && !(origin === "null" && /^\/api\/experimental\/artifacts\/[^/]+\/view\//.test(pathname))) {
      return problem(403, "Origin not allowed");
    }
    if (request.method === "OPTIONS") return preflight(request);
    if (!dedicated && !atRoot(pathname) && !pathname.startsWith("/vmbridge/")) {
      // OpenCode's web app, or a pairing link opened in a browser. A code is left for the project's own address to use.
      const projectId = code ? this.pairings.get(code)?.projectId : target.projectId;
      const page = request.method === "GET" && request.headers.get("accept")?.includes("text/html");
      if (page && projectId) {
        const own = projectOrigin(projectId, url, this.domain);
        return ownAddressPage(own && own + url.pathname);
      }
      if (!code) return notFound();
    }
    if (code) return this.redeem(request, target.projectId, code, seen, url);
    if (blocked(pathname)) return notFound();

    const upgrade = request.headers.get("upgrade")?.toLowerCase() === "websocket";
    const navigation = request.method === "GET" && webPath(pathname) && request.headers.get("sec-fetch-mode") === "navigate";
    const password = explicit ?? ((sameOrigin || navigation) && !devPort ? cookie : undefined);
    const identity = !password
      ? null
      : listener && explicit && request.headers.has("authorization")
        ? this.identifyPeer(request, listener, target.projectId, password)
        : this.identify(target.projectId, password);
    const ticket = url.search ? url.searchParams.get("ticket") : null;
    const read = pathname === machineFile && (request.method === "GET" || request.method === "HEAD");
    const ticketedRequest = !!ticket && url.searchParams.getAll("ticket").length === 1 && ticketRoute(pathname) && (read || upgrade);
    const issued = ticketedRequest ? this.tickets.get(ticket) : undefined;
    if (ticketedRequest && (!issued || issued.expires <= Date.now() || (target.projectId && issued.projectId !== target.projectId)))
      return unauthorized(request);
    if (issued && identity && issued.projectId !== identity.projectId) return unauthorized(request);
    const mcp = issued?.mcp;
    if (mcp) {
      const query = url.searchParams;
      if (!upgrade || pathname !== clientMcp || target.worktree || query.get("name") !== mcp.name) return unauthorized(request);
      // Clients can echo the ticket's location. No extra keys or repeated values are allowed.
      const directory = query.get(locationKey);
      if (directory !== null && directory !== mcp.folder) return unauthorized(request);
      if (query.size !== (directory === null ? 2 : 3)) return unauthorized(request);
    }
    const owner = issued ?? identity;
    if (owner?.worktree) {
      if (target.worktree && (target.worktree.vmId !== owner.worktree.vmId || target.worktree.name !== owner.worktree.name)) return unauthorized(request);
      target.worktree = owner.worktree;
    }
    const projectId = target.projectId ?? owner?.projectId;
    const project = projectId ? this.store.project(projectId) : null;
    const handshake = upgrade && (pathname === machineLink || (pathname === browserTunnel && !!request.headers.get("x-opencode-browser-ticket")));
    const signedIn = !!identity;
    // The browser shell is public on a stock server. Serve it on a dedicated host without giving the
    // request a VM password or starting a VM for unauthenticated visitors.
    if (
      !signedIn &&
      project &&
      dedicated &&
      // The app opens only at the root. A project's path asks for the password, then goes there.
      !url.pathname.startsWith(openCodePrefix) &&
      (webPath(pathname) || pathname === "/sw.js") &&
      (request.method === "GET" || request.method === "HEAD")
    ) {
      const vmId = primaryVm(project)?.vmId;
      const running = vmId && (await this.fleet.runningOpenCode(vmId));
      if (vmId && running) return this.forward(request, project.id, running, target.path, seen, { authenticateVm: false, activity: false });
    }
    // Upstream tickets and handshakes are checked by OpenCode. Only local MCP tickets use a bridge-authenticated socket.
    if (!project || (!signedIn && !ticketedRequest && !handshake)) {
      seen.refusal = password ? "wrong password" : "no password";
      return unauthorized(request);
    }
    if (!signedIn && !issued && !this.store.openCodePassword(project.id)) return unauthorized(request);
    const grant = issued?.grant ?? this.store.openCodeGrant(project.id);
    // A ticket's short lifetime limits when the socket can open, not how long it can stay connected.
    const sessionExpires = Math.min(identity?.expires ?? Infinity, issued?.sessionExpires ?? Infinity);
    if (target.worktree && !project.vms.some((entry) => entry.vmId === target.worktree!.vmId)) return notFound();
    if (pathname === "/api/pair") {
      if (!signedIn || request.method !== "POST") return notFound();
      const pairing = this.pairingCode(project.id, target.worktree);
      return Response.json({ code: pairing.code, expires_in: pairing.expiresInSeconds }, { headers: { "cache-control": "no-store" } });
    }
    if (
      signedIn &&
      pathname === "/" &&
      request.method === "GET" &&
      request.headers.get("accept")?.includes("text/html") &&
      (url.pathname !== "/" || !cookie)
    ) {
      return this.browserSession(url, issueSession(this.store.openCodePassword(project.id)!, project.id, target.worktree));
    }
    if (signedIn && request.method === "GET" && pathname === statusPath) {
      if (!target.worktree) return notFound();
      const shown = url.searchParams.get("vm");
      if (shown !== null) await this.vmChange(target.worktree.vmId, shown, request.signal);
      return await this.worktreeStatus(project.id, project.url, target.worktree);
    }
    if (devPort && signedIn) {
      const port = Number(devPort[1]);
      const rest = target.path.slice(devPort[0].length);
      return target.worktree && port <= 65_535
        ? await this.devServer(request, relay, project.id, target.worktree.vmId, port, rest.startsWith("/") ? rest : `/${rest}`, sessionExpires, seen)
        : notFound();
    }

    // A worktree's VM, which must be one of the project's, holding its checkout.
    let folder: string | null = null;
    if (target.worktree) {
      const checkout = project.vms.find((entry) => entry.vmId === target.worktree!.vmId)?.checkoutPath;
      if (!checkout) return notFound();
      folder = worktreePath(checkout, target.worktree.name);
    }
    if (pathname === wakePath) {
      if (!target.worktree || !signedIn || request.method !== "POST") return notFound();
      const vmId = target.worktree.vmId;
      seen.vmId = vmId;
      // Not awaited: the prompt that follows waits for the wake, and reports it if it fails.
      if (this.fleet.machineReady(vmId)) this.touch(vmId);
      else void this.wakeVm(vmId).catch(() => {});
      return new Response(null, { status: 202, headers: { "cache-control": "no-store" } });
    }
    const primary = primaryVm(project);
    const known = target.worktree?.vmId ?? primary?.vmId;
    if (issued && known !== issued.vmId) return unauthorized(request);
    if (issued && ticket && upgrade) this.tickets.delete(ticket);
    const events = request.method === "GET" && pathname === "/api/event";
    if (events && known) {
      if (target.worktree) this.noteUse(project.id, target.worktree.name, request, pathname);
      const vm = this.store.vmLabel(known);
      const directory = folder ?? project.vms.find((entry) => entry.vmId === known)?.checkoutPath;
      const toast = vm && directory ? toastFrame(directory, `Running on ${vm.name} (${providers[vm.provider].label})`) : null;
      seen.vmId = known;
      return this.holdEvents(request, project.id, known, target.path, toast, sessionExpires);
    }
    // Neither wakes a sleeping VM: a ticket comes from a VM that was awake, and an event stream is held while it sleeps.
    const waking = signedIn && !events && !handshake && !ticketedRequest;
    const info = waking && request.method === "GET" && pathname === "/api/info";
    let address = "";
    if (info) {
      const suffix = target.worktree ? `/w/${target.worktree.vmId}/${target.worktree.name}` : "";
      address = url.origin + openCodePrefix + project.id + suffix;
      if (dedicated) address = url.origin;
      else if (this.domain) address = "https://" + projectHost(project.id, this.domain);
    }
    // Only a wake needs a timeout. A prepared checkout with a live preview can go straight to the VM.
    const placed = known && (target.worktree || primary?.checkoutPath) ? known : null;
    const existing = waking ? placed : known;
    let server = existing ? this.fleet.readyOpenCode(existing) : null;
    if (!server && waking) {
      const ready = placed ? this.wakeVm(placed) : this.wake(project.id);
      server = await within(ready, info ? Math.min(infoWaitMs, this.wakeWaitMs) : this.wakeWaitMs);
      if (!server) return info ? wakingInfo(address) : tryAgain("This project's VM is waking. Try again in a moment.");
    } else if (!server) {
      if (!known || !this.fleet.machineReady(known)) return tryAgain("This project's VM is asleep. Send a request to wake it.");
      server = await this.fleet.runningOpenCode(known);
      if (!server) return tryAgain("OpenCode is not running on this VM.");
    }
    const { vmId } = server;
    seen.vmId = vmId;
    if (target.worktree) this.noteUse(project.id, target.worktree.name, request, pathname);
    if (!info) folder ??= this.store.project(project.id)?.vms.find((entry) => entry.vmId === vmId)?.checkoutPath ?? null;
    if (mcp && (server !== mcp.server || folder !== mcp.folder)) return unauthorized(request);
    // A prompt that woke the VM makes events the clients' held streams must see, so they reach OpenCode first.
    const waiting = this.waiting.get(vmId);
    if (waiting) await within(Promise.all(Array.from(waiting, (stream) => stream.attach(server))), attachWaitMs);
    // Credentials can rotate during a long wake. Check again before opening either transport.
    if (grant !== this.store.openCodeGrant(project.id) || sessionExpires <= Date.now()) {
      seen.refusal = "wrong password";
      return unauthorized(request);
    }
    if (info && target.path === "/api/info" && !origin && !upgrade && !request.signal.aborted) {
      const data = server.takeWakeInfo(started);
      if (data) {
        this.touch(vmId);
        return Response.json({ ...data, urls: [address] }, { headers: { "cache-control": "no-store" } });
      }
    }
    // Stock MCP accepts Basic on the socket. For a ready project's default checkout, issue the one-use
    // browser credential here. OpenCode still handles explicit locations, other query shapes and browser origins.
    if (
      pathname === clientMcp + "/token" &&
      request.method === "POST" &&
      identity &&
      explicit &&
      !origin &&
      !target.worktree &&
      folder &&
      request.headers.has("authorization") &&
      request.headers.get("x-opencode-ticket") === "1" &&
      !request.body &&
      url.searchParams.size === 1
    ) {
      const name = url.searchParams.get("name");
      if (name && /^[a-zA-Z0-9_-]{1,128}$/.test(name) && this.fleet.readyOpenCode(vmId) === server) {
        this.touch(vmId);
        const key = randomBytes(32).toString("base64url");
        const now = Date.now();
        const expires = Math.min(sessionExpires, now + 60_000);
        this.saveTicket(key, { projectId: project.id, worktree: null, vmId, expires, sessionExpires, grant, mcp: { name, folder, server } });
        const data = { ticket: key, expires_in: Math.floor((expires - now) / 1000) };
        return Response.json({ location: { directory: folder }, data }, { headers: { "cache-control": "no-store" } });
      }
    }
    // Never forward a bridge ticket or use client-supplied fields to build its authenticated upstream URL.
    const endpoint = mcp ? clientMcp + "?name=" + mcp.name : target.path;
    const path = folder && !info ? this.atFolder(endpoint, folder) : endpoint;
    if (upgrade) {
      // The relay lives for the lifetime of the socket. Do not capture the HTTP upgrade request.
      const browser = pathname === browserTunnel ? request.headers : undefined;
      const authenticateVm = !!mcp || (!ticketedRequest && !handshake);
      const open = () =>
        server.socket(path, browser, authenticateVm).catch((error: unknown) => {
          if (error instanceof OpenCodeUnreachable && !handshake && !ticketedRequest) this.fleet.forgetOpenCode(vmId, server);
          throw error;
        });
      let starts: McpStarts | undefined;
      if (pathname === clientMcp) {
        starts = this.mcpStarts.get(vmId);
        if (!starts) {
          starts = new McpStarts();
          this.mcpStarts.set(vmId, starts);
        }
      }
      return this.socket(request, relay, project.id, vmId, open, seen, sessionExpires, starts);
    }
    if (folder && request.method === "POST" && (pathname === "/api/session" || pathname === "/api/experimental/session/import")) {
      const body = await request
        .clone()
        .json()
        .catch(() => null);
      if (grant !== this.store.openCodeGrant(project.id) || sessionExpires <= Date.now()) return unauthorized(request);
      if (body && typeof body === "object" && !Array.isArray(body) && !("parentID" in body && body.parentID) && !("location" in body && body.location)) {
        request = new Request(request, { body: JSON.stringify({ ...body, location: { directory: folder } }) });
      }
    }
    if (request.method === "POST" && (pathname === "/api/experimental/space/subscribe" || pathname === "/api/experimental/space/unsubscribe")) {
      return this.subscription(request, project.id, server, path, seen, pathname.endsWith("/subscribe"), sessionExpires);
    }
    const key = identity && waking && placed === vmId ? this.readKey(request) : undefined;
    if (key && identity) {
      const headers = this.forwardHeaders(request);
      // A location lookup is specific to the resolved checkout. Only identical, simultaneous reads can share it.
      const probeKey =
        address && path === "/api/info"
          ? JSON.stringify([path, ...headers])
          : pathname === "/api/location"
            ? JSON.stringify([project.id, path, ...headers])
            : undefined;
      const get = server.prepareRead(path, headers);
      // Bound retained request templates while allowing a busy gateway to keep one per active client.
      if (this.reads.has(key)) this.dropRead(key);
      else if (this.reads.size >= 1024) this.dropRead(this.reads.keys().next().value!);
      this.connectionsFor(project.id).reads.add(key);
      const read = { project, grant, server, pathname, address, dedicated, worktree: target.worktree, expires: identity.expires, get, probeKey };
      this.reads.set(key, read);
      return this.prepared(request, read, seen);
    }
    const response = await this.forward(request, project.id, server, path, seen, { authenticateVm: !ticketedRequest, address });
    if (identity && response.ok && request.method === "POST" && issuesTicket.test(pathname)) {
      return this.rememberTicket(request, response, project.id, target.worktree, vmId, grant, identity.expires);
    }
    return response;
  }

  private async rememberTicket(
    request: Request,
    response: Response,
    projectId: string,
    worktree: Worktree | null,
    vmId: string,
    grant: symbol,
    sessionExpires: number,
  ) {
    // Only the small ticket reply needs inspection. Read it once instead of teeing the response stream.
    if (!response.body) return response;
    const bytes = await response.arrayBuffer();
    const reply = new Response(bytes, response);
    let payload: { data?: { ticket?: string; expires_in?: number; url?: string; expires?: number } } | null;
    try {
      payload = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return reply;
    }
    const data = payload?.data;
    if (!data) return reply;
    const key = data.ticket ?? (data.url && URL.parse(data.url, "http://vm")?.searchParams.get("ticket"));
    const now = Date.now();
    const upstreamExpiry = data.expires ?? now + (data.expires_in ?? 0) * 1000;
    const expires = Math.min(sessionExpires, upstreamExpiry);
    if (!key || !(upstreamExpiry > now)) return reply;
    if (expires <= now || grant !== this.store.openCodeGrant(projectId)) return unauthorized(request);
    this.saveTicket(key, { projectId, worktree, vmId, expires, sessionExpires, grant });
    if (expires === upstreamExpiry) return reply;
    if (data.expires !== undefined) data.expires = expires;
    if (data.expires_in !== undefined) data.expires_in = Math.floor((expires - now) / 1000);
    return Response.json(payload, response);
  }

  private saveTicket(key: string, ticket: Ticket) {
    const now = Date.now();
    // Checking every outstanding ticket on every handshake makes a burst of upgrades quadratic.
    if (now >= this.nextTicketExpiry) {
      this.nextTicketExpiry = Infinity;
      for (const [id, entry] of this.tickets) {
        if (entry.expires <= now) this.tickets.delete(id);
        else this.nextTicketExpiry = Math.min(this.nextTicketExpiry, entry.expires);
      }
    }
    this.nextTicketExpiry = Math.min(this.nextTicketExpiry, ticket.expires);
    this.tickets.set(key, ticket);
  }

  // A held connection outlives the upstream subscription. Translate only the ID for this project and VM.
  private async subscription(request: Request, projectId: string, server: OpenCodeServer, path: string, seen: Seen, subscribe: boolean, expires: number) {
    const access = this.connectionsFor(projectId).end.signal;
    const body = (await request
      .clone()
      .json()
      .catch(() => null)) as { stream?: string; spaces?: unknown[] } | null;
    if (access.aborted || expires <= Date.now()) return unauthorized(request);
    const streams = this.connections.get(projectId)?.streams;
    const stream = body?.stream && streams && [...streams].find((item) => item.vmId === server.vmId && item.clientId === body.stream);
    if (!stream || !body || !Array.isArray(body.spaces)) return problem(400, "Unknown event stream");
    // The POST can have a shorter lifetime than the reader. Cancel only this caller's wait.
    const deadline = Number.isFinite(expires) ? new AbortController() : undefined;
    const signal = deadline ? AbortSignal.any([request.signal, deadline.signal]) : request.signal;
    const cancelExpiry = deadline && closeAtExpiry(expires, () => deadline.abort());
    const ready = await stream.isolate(server, signal).finally(cancelExpiry);
    if (access.aborted || expires <= Date.now()) return unauthorized(request);
    if (request.signal.aborted) return problem(499, "The client stopped waiting.");
    if (!ready || !stream.upstreamId) return tryAgain("The event stream is connecting.");
    const mapped = new Request(request, { body: JSON.stringify({ ...body, stream: stream.upstreamId }) });
    const response = await this.forward(mapped, projectId, server, path, seen);
    if (response.ok) {
      for (const entry of body.spaces) {
        if (subscribe && entry && typeof entry === "object" && "space" in entry && typeof entry.space === "string") stream.spaces.add(entry.space);
        else if (!subscribe && typeof entry === "string") stream.spaces.delete(entry);
      }
    }
    return response;
  }

  /**
   * OpenCode's event stream, which VM Bridge answers itself and holds while the VM sleeps, sending heartbeats as
   * OpenCode does. A dropped stream would show "Connection lost" and reload everything, which would wake the VM after
   * each sleep. The stream starts with VM Bridge's own `server.connected` and gets OpenCode's events whenever OpenCode
   * runs: at once on an awake VM, else once a request wakes it or the VM is awake at a heartbeat.
   */
  private holdEvents(request: Request, projectId: string, vmId: string, path: string, toast: string | null, expires: number): Response {
    const encoder = new TextEncoder();
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    let closed = false;
    let upstream: EventFeed | null = null;
    let separating: ReturnType<typeof splitFeed> | undefined;
    const streams = this.connectionsFor(projectId).streams;
    const wait = () => {
      let waiting = this.waiting.get(vmId);
      if (!waiting) {
        waiting = new Set();
        this.waiting.set(vmId, waiting);
      }
      waiting.add(stream);
    };
    const unqueue = () => {
      const waiting = this.waiting.get(vmId);
      if (waiting?.delete(stream) && !waiting.size) this.waiting.delete(vmId);
    };
    const send = (frame: string | Uint8Array) => {
      if (!closed) controller?.enqueue(typeof frame === "string" ? encoder.encode(frame) : frame);
    };
    // Allow an awake server to supply its own handshake. A slow wake still has to beat the client timeout.
    const announce = () => {
      if (closed || stream.clientId) return;
      stream.clientId = crypto.randomUUID();
      send(eventFrame({ type: "server.connected", data: { stream: stream.clientId } }));
    };
    const fallback = setTimeout(announce, 1_000);
    const close = () => {
      if (closed) return;
      clearTimeout(fallback);
      closed = true;
      cancelExpiry?.();
      clearInterval(heartbeat);
      separating?.cancel();
      upstream?.leave(reader);
      streams.delete(stream);
      unqueue();
      // Already closed when the client went away first.
      try {
        controller?.close();
      } catch {}
    };
    const key = path === "/api/event" ? this.readKey(request) : undefined;
    const reader: Subscriber = {
      send(bytes) {
        send(bytes);
        separating?.check();
      },
      connected(event) {
        stream.upstreamId = event.data?.stream;
        unqueue();
        clearTimeout(fallback);
        if (!stream.clientId) {
          stream.clientId = key ? crypto.randomUUID() : (stream.upstreamId ?? crypto.randomUUID());
          send(eventFrame({ ...event, data: { ...event.data, stream: stream.clientId } }));
        } else {
          for (const space of stream.spaces) send(eventFrame({ type: "experimental.space.resync", data: { space } }));
          stream.spaces.clear();
        }
        if (toast) send(toast);
        toast = null;
      },
      ended(asleep) {
        separating?.cancel();
        upstream = null;
        stream.upstreamId = undefined;
        if (!asleep) close();
        else if (!closed) wait();
      },
    };
    const connect = (server: OpenCodeServer, shared: boolean) => {
      const feeds = this.connectionsFor(projectId).feeds;
      const feedKey = shared && key ? vmId + ":" + key : undefined;
      const existing = feedKey && feeds.get(feedKey);
      if (existing && existing.server === server && existing.complete) return existing;
      const feed = new EventFeed(server, () => {
        if (feedKey && feeds.get(feedKey) === feed) feeds.delete(feedKey);
      });
      if (feedKey) feeds.set(feedKey, feed);
      void feed.run((signal) => this.forward(request, projectId, server, path, {}, { signal }), this.endSignal(vmId));
      return feed;
    };
    const attach = (server: OpenCodeServer) => {
      if (closed) return Promise.resolve();
      if (!upstream) upstream = connect(server, true);
      return upstream.join(reader);
    };
    // Do not forward a private subscription to a shared feed. Keep receiving live events until
    // the new handshake arrives, then switch at a frame boundary before sending the POST.
    const isolate = async (server: OpenCodeServer, signal: AbortSignal) => {
      if (closed || !upstream || !stream.upstreamId || signal.aborted) return false;
      if (!separating) {
        if (upstream.claim()) return true;
        separating = splitFeed(upstream, connect(server, false), reader, (feed) => {
          separating = undefined;
          if (feed) upstream = feed;
        });
      }
      return separating.wait(signal);
    };
    // Awake without a request from this client, as for T3, it gets OpenCode's events too. Never woken from here.
    const join = () => {
      if (closed || upstream || !this.fleet.machineReady(vmId)) return;
      const ready = this.fleet.readyOpenCode(vmId);
      if (ready) void attach(ready);
      else void this.fleet.opencode(vmId).then(attach, () => {});
    };
    const heartbeat = setInterval(() => {
      if (upstream) return;
      if (!this.store.vmLabel(vmId)) return close();
      send(": heartbeat\n\n");
      join();
    }, heartbeatMs);
    const cancelExpiry = closeAtExpiry(expires, close);
    const stream: HeldStream = { vmId, spaces: new Set(), attach, isolate, close };
    streams.add(stream);
    wait();
    request.signal.addEventListener("abort", close, { once: true });
    const body = new ReadableStream<Uint8Array>({
      start: (started) => {
        controller = started;
        if (!this.fleet.machineReady(vmId)) announce();
        join();
      },
      cancel: close,
    });
    const origin = request.headers.get("origin");
    return new Response(body, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
        "x-accel-buffering": "no",
        ...(origin ? { "access-control-allow-origin": origin, vary: "Origin" } : {}),
      },
    });
  }

  /** Resolves once the VM's state is no longer `shown`, after `statusHoldMs` or when the request ends. */
  private vmChange(vmId: string, shown: string, signal: AbortSignal) {
    const changed = () => (this.store.vm(vmId)?.state ?? "") !== shown;
    if (changed() || signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const check = () => {
        if (changed()) done();
      };
      const done = () => {
        clearTimeout(timer);
        this.fleet.off("changed", check);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, statusHoldMs);
      this.fleet.on("changed", check);
      signal.addEventListener("abort", done);
    });
  }

  /**
   * A worktree's branch, its pull request, its VM's state, how far it is from its base and the dev servers started in
   * it, waking no VM. The branch comes from git on the VM when it is awake: OpenCode's own branch info can miss an
   * agent's switch, as its watcher does not always see one on a Boat VM. Asleep, it is the branch VM Bridge last noted.
   * What git says is noted too, so `vmbridge opencode resume` lists it.
   */
  private async worktreeStatus(projectId: string, url: string, worktree: { vmId: string; name: string }) {
    const noted = this.store.openCodeWorktrees(projectId).find((row) => row.name === worktree.name);
    const state = await this.fleet.worktreeState(worktree.vmId, projectId, worktree.name, noted?.base ?? null).catch(() => null);
    if (state && noted && state.branch !== noted.branch) this.store.setOpenCodeWorktreeBranch(projectId, worktree.name, state.branch);
    const branch = state?.branch ?? noted?.branch ?? null;
    const github = githubName(url);
    const status: OpenCodeWorktreeStatus = {
      branch,
      pullRequest: github && branch && branch !== "HEAD" ? await this.pullRequest(github, branch) : null,
      vm: this.store.vm(worktree.vmId)?.state ?? null,
      sync: state?.sync ?? null,
      ports: state?.ports ?? [],
    };
    return Response.json(status, { headers: { "cache-control": "no-store" } });
  }

  /**
   * Relays a request, or a WebSocket, to `port` on an awake VM through the provider's preview of it. Unlike OpenCode's,
   * a dev server's cookies pass both ways, as its app may sign in with them, except the preview's own credentials.
   * It is not recorded as traffic: a dev server's page loads hundreds of files.
   */
  private async devServer(request: Request, relay: WatchUpgrade, projectId: string, vmId: string, port: number, path: string, expires: number, seen: Seen) {
    const access = this.connectionsFor(projectId).end.signal;
    const preview = await this.fleet.portPreview(vmId, port);
    if (access.aborted || expires <= Date.now()) return unauthorized(request);
    if (!preview) return tryAgain("This worktree's VM is asleep. A prompt in OpenCode wakes it.");
    const target = previewTarget(preview, path);
    const own = Object.entries(preview.headers ?? {});
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      target.protocol = target.protocol === "https:" ? "wss:" : "ws:";
      const protocols = request.headers
        .get(protocolsHeader)
        ?.split(",")
        .map((protocol) => protocol.trim())
        .filter(Boolean);
      return this.socket(request, relay, projectId, vmId, () => this.fleet.openSocket(target, Object.fromEntries(own), 15_000, protocols), {}, expires);
    }
    const headers = new Headers(request.headers);
    // The app's own credentials pass. Basic auth is VM Bridge's password, which the sidebar sends as `auth_token`
    // instead so an app's own `Authorization` reaches it.
    const ownAuthorization = headers.get("authorization");
    const cookies = headers
      .get("cookie")
      ?.split(";")
      .filter((item) => !/^(?:vmb_opencode(?:_\d+)?|(?:__Host-)?vmbridge_session)=/.test(item.trim()));
    if (cookies?.length) headers.set("cookie", cookies.join(";"));
    else headers.delete("cookie");
    for (const name of droppedRequestHeaders) if (name !== "cookie") headers.delete(name);
    if (ownAuthorization && !/^Basic\s/i.test(ownAuthorization)) headers.set("authorization", ownAuthorization);
    headers.delete(protocolsHeader);
    headers.delete(sidebarHeader);
    headers.set("accept-encoding", "identity");
    for (const [name, value] of own) {
      const theirs = name.toLowerCase() === "cookie" ? headers.get("cookie") : null;
      headers.set(name, theirs ? `${value}; ${theirs}` : value);
    }
    const hasBody = request.method !== "GET" && request.method !== "HEAD" && request.body !== null;
    this.touch(vmId);
    const release = this.fleet.lease(vmId, { touch: false });
    let upstream: Response;
    try {
      upstream = await fetch(target, {
        method: request.method,
        headers,
        ...(hasBody ? { body: request.body, duplex: "half" } : {}),
        redirect: "manual",
        signal: AbortSignal.any([request.signal, this.endSignal(vmId), access]),
      });
    } catch {
      // The error could name the preview's address.
      return problem(502, `Nothing answered on port ${port} of this worktree's VM.`);
    } finally {
      release();
    }
    const answer = new Headers(upstream.headers);
    for (const name of droppedResponseHeaders) answer.delete(name);
    const previewCookies = new Set(
      own.filter(([name]) => name.toLowerCase() === "cookie").flatMap(([, value]) => value.split(";").map((cookie) => cookie.split("=")[0]!.trim())),
    );
    for (const cookie of upstream.headers.getSetCookie()) if (!previewCookies.has(cookie.split("=")[0]!.trim())) answer.append("set-cookie", cookie);
    // A redirect to the preview's own address stays here, at the same path.
    const location = answer.get("location");
    const to = location ? URL.parse(location, target.href) : null;
    if (to?.origin === target.origin) answer.set("location", `${to.pathname}${to.search}${to.hash}`);
    seen.devServer = true;
    return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: answer });
  }

  /**
   * Notes a use of a `vmbridge opencode` worktree for `vmbridge opencode resume`: when, at most every few seconds, and
   * the session and text of each prompt.
   */
  private noteUse(projectId: string, name: string, request: Request, pathname: string) {
    const sessionId = request.method === "POST" ? promptPath.exec(pathname)?.[1] : undefined;
    if (sessionId) {
      void request
        .clone()
        .json()
        .catch(() => null)
        .then((body: unknown) => this.store.touchOpenCodeWorktree(projectId, name, { sessionId, text: promptText(body) }));
      return;
    }
    const key = `${projectId}/${name}`;
    const now = Date.now();
    if (now - (this.worktreeUses.get(key) ?? 0) < touchEveryMs) return;
    this.worktreeUses.set(key, now);
    this.store.touchOpenCodeWorktree(projectId, name);
  }

  /** Wakes the project's VM, making it one if it has none, and starts OpenCode there. */
  private async wake(projectId: string) {
    return this.wakeVm(await this.fleet.place(projectId, undefined, { forOpenCode: true }));
  }

  /** OpenCode needs the VM prepared, not T3, so this never waits for T3 to start. */
  private async wakeVm(vmId: string) {
    await this.fleet.machine(vmId);
    return this.fleet.opencode(vmId);
  }

  private forwardHeaders(request: Request) {
    const headers = new Headers(request.headers);
    for (const name of droppedRequestHeaders) headers.delete(name);
    headers.set("accept-encoding", "identity");
    const origin = headers.get("origin");
    if (origin && new URL(request.url).host === URL.parse(origin)?.host) headers.delete("origin");
    return headers;
  }

  /** Only share a matching in-flight probe after every caller has authenticated. */
  private prepared(request: Request, read: PreparedRead, seen: Seen) {
    if (read.probeKey) return this.probe(request, read, seen, read.probeKey);
    return this.forward(request, read.project.id, read.server, read.pathname, seen, read);
  }

  private async probe(request: Request, read: PreparedRead, seen: Seen, key: string) {
    const { server, project, pathname, address, get } = read;
    const pending = this.probes.get(server);
    if (!pending) {
      const probe: Probe = { key };
      this.probes.set(server, probe);
      try {
        return await this.forward(request, project.id, server, pathname, seen, { address, get, probe });
      } finally {
        this.probes.delete(server);
        probe.readers?.resolve(undefined);
      }
    }
    if (pending.key === key) {
      // A single reader can stream directly. Allocate a shared result only on overlap.
      const readers = (pending.readers ??= Promise.withResolvers<ProbeResult | undefined>());
      const signal = AbortSignal.any([request.signal, this.endSignal(server.vmId), this.connectionsFor(project.id).end.signal]);
      const stopped = Promise.withResolvers<void>();
      const stop = () => stopped.resolve();
      signal.addEventListener("abort", stop, { once: true });
      const shared = signal.aborted ? undefined : await Promise.race([readers.promise, stopped.promise]);
      signal.removeEventListener("abort", stop);
      if (signal.aborted || read.expires <= Date.now()) return unauthorized(request);
      if (shared) return shared(address);
    }
    // A cancelled probe or a non-success reply belongs only to the caller that made it.
    return this.forward(request, project.id, server, pathname, seen, read);
  }

  private async forward(
    request: Request,
    projectId: string,
    server: OpenCodeServer,
    path: string,
    seen: Seen,
    {
      authenticateVm = true,
      activity = true,
      address,
      get,
      probe,
      signal: client = request.signal,
    }: { authenticateVm?: boolean; activity?: boolean; address?: string; get?: PreparedRead["get"]; probe?: Probe; signal?: AbortSignal } = {},
  ) {
    const { vmId } = server;
    const projectEnd = this.connectionsFor(projectId).end;
    const signal = AbortSignal.any([client, this.endSignal(vmId), projectEnd.signal]);
    // OpenCode's terminal app gives up on an event stream that shows no event within 2 seconds, which starting OpenCode
    // after a wake takes longer than. Asking for it would only fail, so the VM is not asked.
    if (signal.aborted) {
      seen.failure = "The client stopped waiting";
      return problem(499, "The client stopped waiting.");
    }
    // Public shell requests hold a lease only until OpenCode answers.
    if (activity) this.touch(vmId);
    const release = this.fleet.lease(vmId, { touch: false });
    let upstream: Response;
    try {
      if (get) upstream = await get(signal);
      else {
        const headers = this.forwardHeaders(request);
        const hasBody = request.method !== "GET" && request.method !== "HEAD" && request.body !== null;
        upstream = await server.fetch(
          path,
          { method: request.method, headers, ...(hasBody ? { body: request.body, duplex: "half" } : {}), signal },
          authenticateVm,
        );
      }
    } catch (error) {
      // A request the client gave up on, or that the VM's sleep ended, says nothing of the server. Forgetting it would
      // start OpenCode again for the client's next try, which it gives up on too, so the app would never reconnect.
      if (error instanceof OpenCodeUnreachable && !signal.aborted) this.fleet.forgetOpenCode(vmId, server);
      throw error;
    } finally {
      release();
    }
    if (upstream.status === 401 && authenticateVm) {
      // The VM's server has another password than VM Bridge gave it. The next request starts it with VM Bridge's.
      this.fleet.forgetOpenCode(vmId, server);
      await upstream.body?.cancel();
      seen.failure = "OpenCode on the VM refused VM Bridge's password";
      return problem(502, "VM Bridge could not sign in to OpenCode on this project's VM. Try again.");
    }
    // Bun can send the fetch response directly. Workers give fetch responses immutable headers.
    const passthrough = typeof Bun !== "undefined";
    const answer = passthrough ? upstream.headers : new Headers(upstream.headers);
    for (const name of droppedResponseHeaders) answer.delete(name);
    if (!answer.has("cache-control")) answer.set("cache-control", "no-store");
    if (address && upstream.ok) {
      const data = (await upstream.json()) as Record<string, unknown>;
      if (signal.aborted) return unauthorized(request);
      const info = { ...data, urls: [address] };
      if (!probe?.readers) return Response.json(info, { headers: answer });
      // Encode once for a burst on one project. Another project on this VM must get its own public URL.
      const body = JSON.stringify(info);
      if (!answer.has("content-type")) answer.set("content-type", "application/json");
      probe.readers.resolve((url) => new Response(url === address ? body : JSON.stringify({ ...info, urls: [url] }), { headers: answer }));
      return new Response(body, { headers: answer });
    }
    // Location is a small JSON document. Keep its bytes intact, including any fields added by OpenCode.
    if (probe?.readers && upstream.status === 200 && answer.get("content-type")?.startsWith("application/json")) {
      const bytes = await upstream.arrayBuffer();
      if (signal.aborted) return unauthorized(request);
      const reply = () => new Response(bytes, { headers: answer });
      probe.readers.resolve(reply);
      return reply();
    }
    if (passthrough) return upstream;
    return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: answer });
  }

  private socket(
    request: Request,
    relay: WatchUpgrade,
    projectId: string,
    vmId: string,
    open: () => Promise<WebSocket>,
    seen: Seen,
    expires: number,
    starts?: McpStarts,
  ) {
    const mcp = starts?.schedule(open);
    const relays = this.connectionsFor(projectId).relays;
    const remove = () => {
      cancelExpiry?.();
      mcp?.finish();
      this.relays.delete(stream);
      relays.delete(stream);
    };
    const stream = { vmId, ...previewRelay(mcp?.connect ?? open, remove, () => this.touch(vmId)) };
    const cancelExpiry = closeAtExpiry(expires, () => stream.end(1001, "Session expired"));
    relays.add(stream);
    this.relays.add(stream);
    const upgraded = relay(request, stream.viewer);
    if (upgraded !== null) return upgraded;
    remove();
    seen.failure = "not a WebSocket upgrade";
    return problem(400, "Send a WebSocket upgrade.");
  }
}
