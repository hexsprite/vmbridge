import type { DeviceAccess } from "@vmbridge/contracts";
import type { Clients, Refusal } from "../auth/clients.ts";
import { browserName, recordAccess } from "../auth/access-log.ts";
import { clientSessionMs } from "../auth/clients.ts";
import { message } from "../fleet.ts";
import type { Frame } from "../vm/backend.ts";
import type { RelayUpgrade } from "./relay.ts";
import { assetPrefix, bridgeAssetUrl, heldOwner, relayedAsset, uploadPrefix } from "./attachments.ts";
import type { Commands } from "./exec.ts";
import { codexSocketPath, type CodexGateway } from "./codex.ts";
import { copiesPath, copyRequest, isCopyPart } from "./copies.ts";
import { allowsRoute, deviceScopes, isLimited, NotAllowed } from "./device-access.ts";
import { bridgeAuth, type Hub } from "./hub.ts";
import { mcpUpPrefix, mcpUpstream } from "./mcp-upstream.ts";
import { InboundPeers, managerPath, peerPath } from "./inbound-peers.ts";
import { iconOwner, keptIconHeaders } from "./icons.ts";
import { keptOwner } from "./kept-images.ts";
import { launchedAgent, worktreesPath } from "./opencode-launch.ts";
import { prepareRunRequest } from "./peer-runs.ts";
import { portRequest } from "./ports.ts";
import {
  downloadPreview,
  pickerGone,
  previewDownloadPath,
  previewInput,
  previewOutput,
  previewQuery,
  previewRelay,
  previewStreamPath,
  previewTunnelPath,
  previewUploadPath,
  tunnelRelay,
  tunnelScope,
  uploadPreview,
} from "./preview.ts";
import type { Rpc, RpcClient } from "./rpc.ts";
import { frameText } from "./rpc.ts";
import { historyPage, latestOrdinal } from "./saved.ts";
import type { Projection, Wire } from "./types.ts";
import { hookPrefix } from "./webhooks.ts";

export interface SocketData {
  clientId: string;
  cancels: Map<string, () => void>;
  /** The address the socket came from (see `requestOrigin`), when known. */
  address?: string;
}

/** Who sent a request: `secure` when it arrived over HTTPS, and the address it came from, when known. */
export interface RequestOrigin {
  secure?: boolean;
  address?: string;
}

/** A connected T3 client: Bun's ServerWebSocket, or a Worker's WebSocket with its data beside it. */
export interface ClientSocket {
  readonly data: SocketData;
  readonly readyState: number;
  send(message: string, compress?: boolean): unknown;
  close(code?: number, reason?: string): void;
}

/** Frames from this size are compressed for clients that accept it. Compressing makes short ones larger. */
const compressFrom = 1024;

/**
 * Accepts a `/ws` upgrade with `data` for the new socket, which then reports to `opened`, `received` and `closed`.
 * Returns the response to send, undefined when the runtime answers the upgrade itself (Bun), or null when the request
 * is not a WebSocket upgrade.
 */
export type Upgrade = (request: Request, data: SocketData) => Response | undefined | null;

const open = 1;

const json = (value: unknown, status = 200) => Response.json(value, { status });
const notFound = () => new Response("Not Found", { status: 404 });
const insufficient = (scope: string) => json({ code: "insufficient_scope", requiredScope: scope, requiredPermission: scope, traceId: crypto.randomUUID() }, 403);
const refusedDevice = (seen: Seen, clientId: string, text = "This device was not paired for this.") => {
  seen.refusal = { reason: text, clientId };
  return json({ error: "device_not_allowed", message: text }, 403);
};
const unauthenticated = () => json({ code: "auth_invalid", reason: "invalid_credential", traceId: crypto.randomUUID() }, 401);

/** The RFC 8693 exchange that trades a pairing link's token for a bearer token. */
export const tokenExchange = {
  grant: "urn:ietf:params:oauth:grant-type:token-exchange",
  subject: "urn:t3:params:oauth:token-type:environment-bootstrap",
  requested: "urn:ietf:params:oauth:token-type:access_token",
};

/** What a request turned out to be, for the log: the device it came from, or why it was refused or failed. */
interface Seen {
  clientId?: string;
  refusal?: Refusal;
  failure?: string;
}

const pullRequestDiffPath = "/api/pull-requests/diff";
const knownPaths = new Set([
  "/ws",
  "/oauth/token",
  "/.well-known/t3/environment",
  "/api/auth/session",
  "/api/orchestration/shell",
  "/api/projects",
  "/api/projects/mutate",
  pullRequestDiffPath,
  previewStreamPath,
  previewUploadPath,
  previewDownloadPath,
  codexSocketPath,
]);

/**
 * A path as the log shows it. Ids are folded, and an upload, asset or webhook URL's token, which is what lets anyone
 * use it, never shows. With `known`, a path VM Bridge does not serve is not shown at all: anyone can send one.
 */
export function logPath(path: string, known = false) {
  if (path.startsWith(uploadPrefix)) return `${uploadPrefix}:token`;
  if (bridgeAssetUrl.test(path)) return `${assetPrefix}:file`;
  if (path.startsWith(hookPrefix)) return `${hookPrefix}:hook`;
  const shown = path.replace(/\/threads\/[^/]+/, "/threads/:id");
  if (!known) return shown;
  if (shown === previewTunnelPath || knownPaths.has(shown) || /^\/api\/auth\/websocket-ticket(?:\/(rpc|media))?$/.test(shown)) return shown;
  return /^\/api\/orchestration\/threads\/:id(?:\/(bounded|history|transcript))?$/.test(shown) ? shown : "an unknown path";
}

/** A WebSocket close code in plain words, with the reason the closing side gave. */
export function closeText(code: number, reason: string) {
  const words: Record<number, string> = { 1000: "closed normally", 1001: "going away", 1005: "no reason given", 1006: "connection lost", 1011: "server error" };
  return [`code ${code}`, reason || words[code]].filter(Boolean).join(", ");
}

/** A header the dashboard's connection test sends, so its reads do not count as T3 clients trying to connect. */
export const connectionTestHeader = "x-vmbridge-connection-test";
/** How long after reading the environment a T3 client that can connect has opened its WebSocket. */
const connectFollowMs = 30_000;
/** Reads with no WebSocket after them, within `connectTroubleWindowMs`, that mean clients reach VM Bridge but cannot connect. */
const connectTroubleReads = 5;
const connectTroubleWindowMs = 10 * 60_000;

/** Paths a T3 client uses. Everything else belongs to the dashboard. */
export const isT3Path = (path: string) => peerPath(path) || path.startsWith(mcpUpPrefix) || path === "/ws" || path === "/oauth/token" || path.startsWith("/api/") || path.startsWith("/.well-known/t3/");

/**
 * The T3 server surface VM Bridge exposes: pairing, bearer sessions, the RPC WebSocket, and the
 * few HTTP reads T3 makes outside RPC. T3 routes use bearer tokens only, never cookies, so any
 * origin may call them; the hosted and desktop T3 apps come from origins VM Bridge cannot list.
 */
export class T3Gateway {
  /** T3 reads its permissions when a transport connects. Keep the grant it opened with. */
  private readonly sockets = new Map<ClientSocket, boolean>();
  /** Open preview streams and loopback tunnels, which end with their device's access like its RPC sockets. */
  private readonly streams = new Set<{ clientId: string; end: (code: number, reason: string) => void }>();
  private readonly peers: InboundPeers;
  private readonly expiry: ReturnType<typeof setInterval>;
  /**
   * When T3 clients read the environment since a WebSocket last opened. A client reads it before every connect, so
   * reads that no WebSocket follows are clients that reach VM Bridge but fail to connect, as when a browser refuses
   * the answers. Such a client sends no credential before failing, so this cannot say which device it is.
   * Connected clients also read it to check the host still answers, so reads from an address with an open socket
   * do not count. A failing device behind the same address as a connected one goes unnoticed.
   */
  private unfollowedReads: number[] = [];
  private troubleCheck?: ReturnType<typeof setTimeout>;
  /** `vb ls` and the other commands on VMs (see vms.ts). Set once the dashboard's side, which lists the VMs, is there. */
  vms?: (request: Request) => Promise<Response>;
  /** `vb exec`. */
  commands?: Commands;

  constructor(
    private readonly hub: Hub,
    private readonly rpc: Rpc,
    private readonly clients: Clients,
    /** `vmbridge opencode`, which opens OpenCode in a new worktree and removes it after (see opencode-launch.ts). */
    private readonly openCodeWorktrees?: (request: Request, clientId: string) => Promise<Response>,
    private readonly codex?: CodexGateway,
  ) {
    this.peers = new InboundPeers(hub);
    this.expiry = setInterval(() => {
      this.peers.expire();
      for (const [socket, managedLinks] of this.sockets) {
        const { clientId } = socket.data;
        if (!clients.valid(clientId)) socket.close(1008, "Session expired");
        // The CLI writes grants in a separate process. Reconnect only the affected device so
        // its permission checks refresh even if it keeps the same thread open indefinitely.
        else if (managedLinks !== hub.managesLinks(clientId)) socket.close(1012, "Link permissions changed");
      }
      for (const stream of this.streams) if (!clients.valid(stream.clientId)) stream.end(1008, "Session expired");
      this.codex?.checkDevices();
    }, 30_000);
  }

  /** T3 clients that keep reaching VM Bridge without connecting: how many tries, since when. Null when none. */
  connectTrouble(now = Date.now()): { since: number; reads: number } | null {
    const failed = this.unfollowedReads.filter((at) => now - at >= connectFollowMs && now - at <= connectTroubleWindowMs);
    return failed.length >= connectTroubleReads ? { since: failed[0]!, reads: failed.length } : null;
  }

  private noteEnvironmentRead(address: string | undefined) {
    if (address && [...this.sockets.keys()].some((socket) => socket.data.address === address)) return;
    const now = Date.now();
    this.unfollowedReads = [...this.unfollowedReads.filter((at) => now - at <= connectTroubleWindowMs), now];
    // The dashboard follows fleet changes; it hears once the read has had its time to be followed.
    if (this.troubleCheck) return;
    this.troubleCheck = setTimeout(() => {
      this.troubleCheck = undefined;
      this.hub.fleet.emit("changed");
    }, connectFollowMs + 1_000);
    this.troubleCheck.unref?.();
  }

  connected(): Set<string> {
    return new Set([...this.sockets.keys()].map((socket) => socket.data.clientId));
  }

  /** Ends a revoked device's open connections. */
  disconnect(clientId: string) {
    for (const socket of this.sockets.keys()) if (socket.data.clientId === clientId) socket.close(1008, "Device removed");
    for (const stream of this.streams) if (stream.clientId === clientId) stream.end(1008, "Device removed");
    this.codex?.checkDevices();
  }

  /** `upgrade` accepts the RPC WebSocket, and `relay` a preview tab's stream. */
  async fetch(request: Request, upgrade: Upgrade, relay: RelayUpgrade, from: RequestOrigin = {}): Promise<Response | undefined> {
    const origin = request.headers.get("origin");
    const started = performance.now();
    const path = new URL(request.url).pathname;
    if (path.startsWith(mcpUpPrefix)) return mcpUpstream(this.hub, request, path.slice(mcpUpPrefix.length));
    const seen: Seen = {};
    const response = await this.route(request, upgrade, relay, seen, from).catch((error) => {
      seen.failure = message(error);
      return json({ error: "bridge_unavailable", message: seen.failure }, 503);
    });
    if (!response) return undefined;
    // T3's desktop app strips `Origin` from its requests but its renderer still checks the answer, so a request with no
    // `Origin` gets the wildcard, as T3's own server sends. Nothing here is sent with cookies, so `*` is enough.
    response.headers.set("access-control-allow-origin", origin ?? "*");
    response.headers.set("vary", "Origin");
    // Assets keep the caching T3 gives them: their URLs are signed anew for each new copy.
    if (!response.headers.has("cache-control")) response.headers.set("cache-control", "no-store");
    // T3 desktop probes a random loopback port. A negative answer is expected on a remote
    // machine and must not flag the authenticated device as failing on the dashboard.
    if (path === previewTunnelPath && response.headers.has("x-t3-tunnel-port-refused")) return response;
    if (response.ok && isCopyPart(path)) return response;
    if (!seen.clientId) {
      // Anyone can send these, so failures are only counted, by path and reason. Pairing logs itself; discovery and
      // preflights are not worth a line. A session check with a bad token answers 200 but is still a refusal.
      if (seen.refusal || !response.ok) {
        const reason = seen.refusal?.reason ?? seen.failure ?? `HTTP ${response.status}`;
        this.hub.traffic.refused({ path: logPath(path, true), reason, ...(seen.refusal?.clientId ? { clientId: seen.refusal.clientId } : {}) });
      }
    } else if (path !== "/api/auth/session") {
      this.hub.traffic.record({
        kind: "http",
        operation: `${request.method} ${logPath(path)}`,
        clientId: seen.clientId,
        status: response.ok ? "ok" : "error",
        ...(response.ok ? {} : { reason: seen.failure ?? `HTTP ${response.status}` }),
        durationMs: Math.round(performance.now() - started),
      });
    }
    return response;
  }

  private async route(request: Request, upgrade: Upgrade, relay: RelayUpgrade, seen: Seen, from: RequestOrigin): Promise<Response | undefined> {
    const url = new URL(request.url);
    if (from.secure) url.protocol = "https:";
    const path = url.pathname;
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers": "authorization, content-type, x-t3-orchestration-protocol, b3, traceparent, dpop",
        },
      });
    }
    if (path === "/.well-known/t3/environment" && request.method === "GET") {
      if (!request.headers.has(connectionTestHeader)) this.noteEnvironmentRead(from.address);
      return json(this.hub.descriptor());
    }
    if (peerPath(path)) return this.peers.handle(request, url).catch(() => json({ error: "peer_unavailable" }, 502));
    // Before anything reads a sign-in: a webhook's sender can use the Authorization header for its own.
    if (path.startsWith(hookPrefix)) return this.hub.webhooks.receive(request, path, seen);
    if (path === "/oauth/token" && request.method === "POST") return this.exchange(request, seen, from.address);
    if (path === "/ws") {
      if (url.searchParams.get("orchestrationProtocol") !== "2") {
        seen.refusal = { reason: `T3 protocol ${url.searchParams.get("orchestrationProtocol") ?? "missing"}, not 2` };
        return json({ code: "orchestration_protocol_incompatible", orchestrationProtocolVersion: 2 }, 426);
      }
      // T3's Android app sends its access token as a header instead of a ticket; T3's server takes either.
      const ticket = url.searchParams.get("wsTicket");
      const bearer = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
      const client = !ticket && bearer ? this.clients.authenticate(bearer) : null;
      const redeemed = ticket || !bearer
        ? this.clients.redeemTicket(ticket ?? "")
        : client ? { clientId: client.id } : { refused: this.clients.refusal(bearer) };
      if ("refused" in redeemed) {
        seen.refusal = redeemed.refused;
        return unauthenticated();
      }
      if (this.access(redeemed.clientId).level === "vms") return refusedDevice(seen, redeemed.clientId);
      const upgraded = upgrade(request, { clientId: redeemed.clientId, cancels: new Map(), ...(from.address ? { address: from.address } : {}) });
      if (upgraded !== null) return upgraded;
      seen.refusal = { reason: "not a WebSocket upgrade", clientId: redeemed.clientId };
      return json({ error: "websocket_required" }, 400);
    }
    if (path === previewUploadPath || path === previewDownloadPath) {
      if (request.method !== (path === previewUploadPath ? "POST" : "GET")) return new Response("Method Not Allowed", { status: 405 });
      if (url.searchParams.has("wsTicket")) {
        const redeemed = this.clients.redeemTicket(url.searchParams.get("wsTicket")!, "media", true);
        if ("refused" in redeemed) {
          seen.refusal = redeemed.refused;
          return unauthenticated();
        }
        seen.clientId = redeemed.clientId;
        return this.previewFile(request, url, redeemed.clientId);
      }
    }
    if (path === previewStreamPath) return this.previewStream(request, url, relay, seen);
    if (path === previewTunnelPath) return this.previewTunnel(request, url, relay, seen);
    // `vb codex` sends the session its launch gave it, not the device's token.
    if (path === codexSocketPath && this.codex) {
      const response = this.codex.fetch(request, relay);
      if (response?.status === 401) seen.refusal = { reason: "no worktree of `vb codex` for this session, or its device was removed" };
      return response;
    }
    // Signed URLs, as on T3: the token in the path is the credential, and clients send no bearer with them.
    if (path.startsWith(uploadPrefix) && request.method === "POST") return this.upload(request, path.slice(uploadPrefix.length), seen);
    const asset = bridgeAssetUrl.exec(path);
    if (asset && (request.method === "GET" || request.method === "HEAD")) {
      const response = await this.asset(request, asset[1]!, asset[2]!, asset[3]!);
      if (response.status === 404) seen.refusal = { reason: "unknown or expired file link" };
      return response;
    }

    const bearer = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
    const client = bearer ? this.clients.authenticate(bearer) : null;
    if (bearer && !client) seen.refusal = this.clients.refusal(bearer);
    if (path === "/api/auth/session") {
      const scopes = client ? deviceScopes(client.access, this.hub.managesLinks(client.id)) : [];
      return json({
        authenticated: Boolean(client),
        auth: bridgeAuth,
        ...(client
          ? {
              scopes,
              permissions: scopes,
              sessionMethod: "bearer-access-token",
              expiresAt: new Date(client.expiresAt).toISOString(),
            }
          : {}),
      });
    }
    if (!client) {
      seen.refusal ??= { reason: "no token" };
      return unauthenticated();
    }
    seen.clientId = client.id;
    const { access } = client;
    if (!allowsRoute(access, request.method, path)) return refusedDevice(seen, client.id);

    if (path === previewUploadPath || path === previewDownloadPath) return this.previewFile(request, url, client.id);
    if (managerPath(path)) return this.peers.manage(request, path, client.id).catch(() => json({ error: "pairing_failed" }, 400));
    const ticketFor = /^\/api\/auth\/websocket-ticket(?:\/(rpc|media))?$/.exec(path);
    if (ticketFor && request.method === "POST") {
      const { ticket, expiresAt } = this.clients.ticket(client.id, ticketFor[1] === "media" ? "media" : "rpc");
      return json({ ticket, expiresAt: new Date(expiresAt).toISOString() });
    }
    if (path === "/api/vmbridge/links/prepare" && (request.method === "POST" || request.method === "GET")) return prepareRunRequest(this.hub, client.id, request);
    if ((launchedAgent(path) || path === worktreesPath) && this.openCodeWorktrees) return this.openCodeWorktrees(request, client.id);
    if (/^\/api\/vmbridge\/vms(\/|$)/.test(path) && this.vms) return this.vms(request);
    if (path === "/api/vmbridge/tokens" && request.method === "POST") return this.createToken(request, client.name, from.address);
    if (path === "/api/vmbridge/exec" && request.method === "POST" && this.commands) return this.command(this.commands, request, client.id);
    if (path.startsWith(copiesPath)) return copyRequest(this.hub, request, url);
    if (/^\/api\/vmbridge\/ports\/\d+$/.test(path) && request.method === "GET") return portRequest(this.hub, this.rpc.localServers, url);
    const view = this.rpc.fence.view(access);
    if (path === "/api/orchestration/shell" && request.method === "GET") return json(view.shell(this.hub.shell()));
    if (path === "/api/projects" && request.method === "GET") {
      const projects = (view.shell(this.hub.shell()).projects ?? []).map((project) => ({ ...project, deletedAt: null }));
      return json({ projects, updatedAt: new Date().toISOString() });
    }
    if (path === "/api/projects/mutate" && request.method === "POST") return this.mutateProject(request, client.id, access);
    const thread = /^\/api\/orchestration\/threads\/([^/]+)(?:\/(bounded|history|transcript))?$/.exec(path);
    if (thread && request.method === "GET") {
      const threadId = decodeURIComponent(thread[1]!);
      if (isLimited(access)) {
        const refused = await this.fenced(seen, client.id, () => this.rpc.fence.admitThread({ clientId: client.id, access }, threadId, request.signal));
        if (refused) return refused;
      }
      return this.thread(client.id, threadId, thread[2], url);
    }
    if (path === pullRequestDiffPath && request.method === "POST") {
      const input = (await request.json()) as Wire;
      if (isLimited(access)) {
        const device = { clientId: client.id, access };
        // T3 has no method for a diff. It names what the page's other reads do.
        const refused = await this.fenced(seen, client.id, () => this.rpc.fence.admit(device, "pullRequests.detail", input, request.signal));
        if (refused) return refused;
      }
      return this.pullRequestDiff(input, access.level !== "view");
    }
    seen.failure = "not a route VM Bridge serves";
    return json({ error: "unsupported_bridge_route" }, 404);
  }

  /** `vb token`. Only a device with full access gets here, so a token never makes another. */
  private async createToken(request: Request, device: string, address?: string) {
    const { name } = ((await request.json().catch(() => null)) ?? {}) as Wire;
    if (typeof name !== "string" || !name.trim() || name.trim().length > 60) return json({ error: "Name the token in 1 to 60 characters." }, 400);
    const token = this.clients.createToken(name);
    recordAccess(this.hub.store.db, "token-created", { device, address }, name.trim());
    this.hub.fleet.emit("changed");
    return json({ token });
  }

  /** A command ends with its device's access, as the device's streams do. */
  private command(commands: Commands, request: Request, clientId: string) {
    const ended = new AbortController();
    const stream = { clientId, end: (_code: number, reason: string) => ended.abort(new Error(`${reason}, so the command was stopped.`)) };
    this.streams.add(stream);
    return commands.fetch(request, ended.signal, () => this.streams.delete(stream));
  }

  /** The refusal for what a limited device may not see, or undefined. */
  private async fenced(seen: Seen, clientId: string, check: () => Promise<unknown>) {
    try {
      await check();
    } catch (error) {
      if (error instanceof NotAllowed) return refusedDevice(seen, clientId, error.message);
      throw error;
    }
  }

  /** What a device may do, or nothing at all once it was removed. */
  private access(clientId: string): DeviceAccess {
    return this.clients.access(clientId) ?? { level: "vms", projects: [] };
  }

  private async previewFile(request: Request, url: URL, clientId: string) {
    const download = url.pathname === previewDownloadPath;
    const scope = download ? "orchestration:read" : "preview:operate";
    const access = this.access(clientId);
    if (!deviceScopes(access, false).includes(scope) || !this.rpc.fence.view(access).thread(url.searchParams.get("threadId"))) return insufficient(scope);
    const target = this.rpc.previews.resolve(url.searchParams.get("threadId"), url.searchParams.get("tabId"));
    if (!target?.tabId) return download ? new Response(null, { status: 404 }) : pickerGone();
    const { backend, vmId, threadId, tabId } = target;
    const query = new URLSearchParams({ threadId, tabId });
    const release = this.hub.fleet.lease(vmId);
    const controller = new AbortController();
    const transfer = { clientId, end: () => controller.abort() };
    const offline = (id: string) => {
      if (id === vmId) transfer.end();
    };
    const moved = () => {
      if (!this.rpc.previews.active(target)) transfer.end();
    };
    this.streams.add(transfer);
    this.hub.on("offline", offline);
    this.hub.on("shell", moved);
    const finish = () => {
      release();
      this.streams.delete(transfer);
      this.hub.off("offline", offline);
      this.hub.off("shell", moved);
    };
    const signal = AbortSignal.any([request.signal, controller.signal, AbortSignal.timeout(5 * 60_000)]);
    if (download) {
      query.set("id", url.searchParams.get("id") ?? "");
      return downloadPreview(backend, query, signal, finish);
    }
    query.set("chooser", url.searchParams.get("chooser") ?? "");
    return uploadPreview(backend, request, query, signal).finally(finish);
  }

  private previewStream(request: Request, url: URL, relay: RelayUpgrade, seen: Seen) {
    const redeemed = this.clients.redeemTicket(url.searchParams.get("wsTicket") ?? "", "media", true);
    if ("refused" in redeemed) {
      seen.refusal = redeemed.refused;
      return unauthenticated();
    }
    const { clientId } = redeemed;
    const query = previewQuery(url);
    const access = this.access(clientId);
    const scopes = deviceScopes(access, false);
    const threadId = query.get("threadId");
    if (!scopes.includes("orchestration:read") || !this.rpc.fence.view(access).thread(threadId)) {
      seen.refusal = { reason: "preview not allowed for this device", clientId };
      return insufficient("orchestration:read");
    }
    const tabId = query.get("tabId");
    const target = this.rpc.previews.resolve(threadId, tabId);
    const reconnecting = () => this.rpc.previews.reconnecting(threadId, tabId);
    if (target?.tabId) {
      query.set("threadId", target.threadId);
      query.set("tabId", target.tabId);
    }
    const interactive = scopes.includes("preview:operate");
    if (!interactive) query.set("interactive", "false");
    const offline = (id: string) => {
      if (id !== target?.vmId) return;
      if (reconnecting()) stream.end(1011, "reconnect");
      else stream.end(4404, "tab closed");
    };
    const moved = () => {
      if (target && !this.rpc.previews.active(target)) offline(target.vmId);
    };
    const cleanup = () => {
      this.hub.off("shell", moved);
      this.streams.delete(stream);
      this.hub.off("offline", offline);
    };
    const stream = {
      clientId,
      ...previewRelay(async () => {
        if (!target?.tabId || !this.rpc.previews.active(target)) {
          if (reconnecting()) throw new Error("Reconnecting");
          return null;
        }
        return target.backend.media(previewStreamPath, query);
      }, cleanup),
    };
    this.streams.add(stream);
    this.hub.on("shell", moved);
    this.hub.on("offline", offline);
    const upgraded = relay(request, {
      ...stream.viewer,
      opened: (socket) => {
        const visit = target?.visit;
        stream.viewer.opened(visit ? {
          send: (data) => socket.send(previewOutput(data, (id) => this.rpc.previews.popup(visit, id))),
          close: (code, reason) => socket.close(code, reason),
        } : socket);
      },
      received: (data) => {
        if (!target || !interactive) return;
        const input = previewInput(data, (url) => this.rpc.localServers.navigate(target.vmId, url));
        if (input !== undefined) stream.viewer.received(input);
      },
    });
    if (upgraded !== null) return upgraded;
    cleanup();
    seen.refusal = { reason: "not a WebSocket upgrade", clientId };
    return json({ error: "websocket_required" }, 400);
  }

  /**
   * One TCP connection from T3's desktop app to a server on a VM, named by the port clients see it on (see
   * `LocalServers`), through that VM's own tunnel and no other. Refused as T3 refuses: 400 without an upgrade or a
   * port, 403 without the scope, and 404 marked as a refused port for any port no awake VM lists now, which is also
   * how the desktop app learns VM Bridge is not on its own machine. The VM's side opens before the upgrade, so a
   * server that is gone fails the handshake rather than an open socket. `vb port` adds `vm`, and then the port is that
   * VM's own.
   */
  private async previewTunnel(request: Request, url: URL, relay: RelayUpgrade, seen: Seen) {
    const port = Number(url.searchParams.get("port") ?? Number.NaN);
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket" || !Number.isInteger(port) || port < 1 || port > 65_535) {
      seen.refusal = { reason: "not a tunnel request" };
      return new Response("Bad Request", { status: 400 });
    }
    // Reusable until it expires: the desktop app opens a page's connections with one ticket.
    const redeemed = this.clients.redeemTicket(url.searchParams.get("wsTicket") ?? "", "media", true);
    if ("refused" in redeemed) {
      seen.refusal = redeemed.refused;
      return unauthenticated();
    }
    const { clientId } = redeemed;
    if (!this.hub.canOperateLocalServers() || !deviceScopes(this.access(clientId), false).includes(tunnelScope)) {
      seen.refusal = { reason: `no ${tunnelScope} scope`, clientId };
      return insufficient(tunnelScope);
    }
    const vmId = url.searchParams.get("vm");
    const target = vmId ? (await this.rpc.localServers.listening(port, [vmId]))[0] : await this.rpc.localServers.target(port);
    if (!target) {
      return new Response(`Nothing accepted a connection on loopback port ${port}.`, { status: 404, headers: { "x-t3-tunnel-port-refused": "1" } });
    }
    const vm = await target.backend.media(previewTunnelPath, new URLSearchParams({ port: String(target.vmPort) }));
    // The device may have been removed while the VM's side opened.
    if (!this.clients.valid(clientId)) {
      vm.close();
      seen.refusal = { reason: "device removed or its session expired", clientId };
      return unauthenticated();
    }
    // A VM that is no longer awake lists no servers, so its tunnels end with it.
    const offline = (vmId: string) => {
      if (vmId === target.vmId) tunnel.end(1001, "The VM went to sleep");
    };
    const tunnel = {
      clientId,
      ...tunnelRelay(vm, () => {
        this.streams.delete(tunnel);
        this.hub.off("offline", offline);
      }),
    };
    this.streams.add(tunnel);
    this.hub.on("offline", offline);
    const upgraded = relay(request, tunnel.viewer);
    if (upgraded !== null) return upgraded;
    tunnel.end(1011, "");
    seen.refusal = { reason: "not a WebSocket upgrade", clientId };
    return json({ error: "websocket_required" }, 400);
  }

  private async upload(request: Request, token: string, seen: Seen) {
    const { status, clientId } = await this.hub.attachments.receive(token, request);
    if (clientId) seen.clientId = clientId;
    if (status === 204) return new Response(null, { status });
    if (status === 400) {
      seen.failure = "upload not the size announced";
      return new Response("The upload is not the size it was announced as.", { status });
    }
    seen.refusal = { reason: "unknown or expired upload link" };
    return notFound();
  }

  /**
   * An asset, from the VM that signed its URL. A VM that is not awake is not woken for it, and the client shows the
   * asset as missing. An upload VM Bridge still holds is served from here, as a download unless it is an image, and
   * so are a project logo and a thread image it kept.
   */
  private async asset(request: Request, owner: string, token: string, name: string) {
    if (owner === iconOwner) {
      const file = this.hub.icons.file(token);
      if (!file) return notFound();
      return new Response(request.method === "HEAD" ? null : file, { headers: keptIconHeaders(file.type) });
    }
    if (owner === keptOwner) return this.hub.images.response(token, request.method === "HEAD") ?? notFound();
    if (owner === heldOwner) {
      const file = this.hub.attachments.file(token);
      if (!file) return notFound();
      const image = /^image\/(?:png|jpeg|gif|webp)$/i.test(file.upload.mimeType);
      return new Response(request.method === "HEAD" ? null : file.body, {
        headers: {
          "content-type": image ? file.upload.mimeType : "application/octet-stream",
          ...(image ? {} : { "content-disposition": "attachment" }),
          "content-security-policy": "default-src 'none'; sandbox",
          "x-content-type-options": "nosniff",
        },
      });
    }
    // The link is unauthenticated and the VM is asked with VM Bridge's own token, so it must name a file under
    // /api/assets/ and nothing else: a token or name of `..` (or `%2e%2e`) would otherwise reach any T3 route.
    const upstreamPath = `${assetPrefix}${token}/${name}`;
    if (new URL(upstreamPath, "http://vm").pathname !== upstreamPath) return notFound();
    const backend = this.hub.store.vm(owner) ? this.hub.fleet.backend(owner) : undefined;
    if (!backend) return notFound();
    const headers = new Headers();
    for (const header of ["range", "if-range"]) {
      const value = request.headers.get(header);
      if (value !== null) headers.set(header, value);
    }
    const upstream = await backend.http(upstreamPath, { method: request.method, headers, signal: AbortSignal.timeout(10 * 60_000) });
    return relayedAsset(upstream);
  }

  /**
   * A pull request's diff, from the VM that has its project. It is read with the rest of the pull request's page, so it
   * wakes that VM as they do, unless `wakes` is false. The answer holds the repository's own relative paths, so it is
   * relayed unchanged.
   */
  private async pullRequestDiff(input: Wire, wakes: boolean) {
    const vmId = this.hub.route(input);
    const backend = wakes ? await this.hub.fleet.ensure(vmId) : this.hub.fleet.backend(vmId);
    if (!backend) throw new Error("This VM is asleep. Sending a message wakes it.");
    const upstream = await backend.http(pullRequestDiffPath, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(this.hub.into(input, vmId)),
      // GitHub pages a large change slowly.
      signal: AbortSignal.timeout(2 * 60_000),
    });
    return new Response(upstream.body, { status: upstream.status, headers: { "content-type": upstream.headers.get("content-type") ?? "application/json" } });
  }

  private async exchange(request: Request, seen: Seen, address?: string) {
    const body = new URLSearchParams(await request.text());
    if (
      body.get("grant_type") !== tokenExchange.grant ||
      body.get("subject_token_type") !== tokenExchange.subject ||
      body.get("requested_token_type") !== tokenExchange.requested
    ) {
      seen.refusal = { reason: "unsupported pairing request" };
      return json({ error: "unsupported_grant_type" }, 400);
    }
    const access = this.clients.exchange(body.get("subject_token") ?? "");
    const client = access && this.clients.authenticate(access);
    if (!client) {
      seen.refusal = { reason: "unknown, used or expired pairing link" };
      return json({ error: "invalid_grant" }, 400);
    }
    this.hub.traffic.record({ kind: "system", operation: "Device paired" });
    recordAccess(this.hub.store.db, "device-paired", { device: browserName(request), address }, client.name);
    // The dashboard's device list follows fleet changes.
    this.hub.fleet.emit("changed");
    return json({
      access_token: access,
      issued_token_type: tokenExchange.requested,
      token_type: "Bearer",
      expires_in: clientSessionMs / 1000,
      scope: deviceScopes(client.access, this.hub.managesLinks(client.id)).join(" "),
    });
  }

  /**
   * T3's `POST /api/projects/mutate`, which the T3 CLI's `project` commands use: answered as the socket's
   * `projects.mutate` is, with T3's HTTP errors.
   */
  private async mutateProject(request: Request, clientId: string, access: DeviceAccess) {
    const traceId = crypto.randomUUID();
    const invalid = (reason: string) => json({ _tag: "EnvironmentRequestInvalidError", code: "invalid_request", reason, traceId }, 400);
    const mutation = (await request.json().catch(() => null)) as Wire | null;
    if (!mutation || typeof mutation.type !== "string") return invalid("invalid_command");
    const exit = await new Promise<Wire>((resolve) => {
      const client: RpcClient = {
        clientId,
        access,
        cancels: new Map(),
        open: () => true,
        send: (frame) => frame._tag === "Exit" && resolve(frame.exit as Wire),
      };
      void this.rpc.handle(client, { _tag: "Request", id: traceId, tag: "projects.mutate", payload: mutation });
    });
    if (exit._tag === "Success") return json(exit.value);
    const cause = (Array.isArray(exit.cause) ? exit.cause[0] : undefined) as Wire | undefined;
    const error = cause?.error as Wire | undefined;
    const detail = String(error?.message ?? cause?.defect ?? "");
    if (/ is not empty\b/.test(detail)) return invalid("project_not_empty");
    // T3 names what was wrong with the command, as VM Bridge does when it refuses one. Anything else failed.
    if (error?._tag === "ProjectMutationError" && detail !== "Failed to mutate project.") return invalid("invalid_command");
    return json({ _tag: "EnvironmentInternalError", code: "internal_error", reason: "project_mutation_failed", detail, traceId }, 500);
  }

  /**
   * Thread reads: from the VM when it is awake, from the saved copy of the thread while it sleeps. The copy is the
   * whole history, so the bounded snapshot is all of it, and a history page is for a cursor the VM gave while awake.
   */
  private async thread(clientId: string, threadId: string, view: string | undefined, url: URL) {
    const vmId = await this.hub.routeSoon({ threadId });
    const backend = this.hub.fleet.backend(vmId);
    if (!backend) {
      if (view !== "transcript") this.hub.sawSaved(clientId, threadId);
      // The copied transcript leaves out the waking notice, which is not part of the thread.
      const cached = view === "transcript" ? this.hub.store.projection<Projection>(threadId, vmId) : this.hub.sleepingProjection(threadId, vmId);
      if (!cached) return json({ error: "vm_sleeping_no_snapshot" }, 503);
      const projection = this.hub.out(cached, vmId) as Projection;
      const snapshotSequence = this.hub.shellSequence(vmId);
      if (view === "transcript") {
        return json({ threadId, title: projection.thread?.title, updatedAt: projection.updatedAt, items: projection.visibleTurnItems ?? [] });
      }
      if (view === "history") {
        const page = historyPage(projection, url.searchParams, snapshotSequence);
        return page ? json(page) : json({ error: "invalid_history_cursor" }, 400);
      }
      return json({ projection, snapshotSequence, historyCursor: null, hasMoreHistory: false, latestLocalTurnOrdinal: latestOrdinal(projection) });
    }
    // VM Bridge caches plain projections, so ask the VM for the uncompacted form.
    const query = new URLSearchParams(url.search);
    for (const key of ["compactIds", "compactTurnItems", "dedupeBodies"]) query.delete(key);
    const upstream = await backend.http(`${url.pathname}?${query}`);
    const value = (await upstream.json()) as Wire;
    if (upstream.ok && !view && !value.hasMoreHistory && value.projection) this.hub.cacheProjection(threadId, vmId, value.projection);
    // A snapshot the client loads, then resumes its stream from (see `Hub.sawLive`).
    if (upstream.ok && (!view || view === "bounded")) this.hub.sawLive(clientId, vmId, threadId, value.snapshotSequence);
    return json(this.hub.out(value, vmId), upstream.status);
  }

  opened(socket: ClientSocket) {
    this.sockets.set(socket, this.hub.managesLinks(socket.data.clientId));
    this.unfollowedReads = [];
    this.clients.markConnected(socket.data.clientId, true);
    this.hub.traffic.record({ kind: "system", operation: "Device connected", clientId: socket.data.clientId });
    this.hub.fleet.emit("changed");
  }

  received(socket: ClientSocket, raw: string) {
    const access = this.clients.access(socket.data.clientId);
    if (!access) return socket.close(1008, "Session expired");
    this.clients.markConnected(socket.data.clientId);
    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch {
      return socket.close(1008, "Invalid JSON");
    }
    const client: RpcClient = {
      clientId: socket.data.clientId,
      access,
      cancels: socket.data.cancels,
      send: (frame) => {
        if (socket.readyState !== open) return;
        const text = frameText(frame);
        socket.send(text, text.length >= compressFrom);
      },
      open: () => socket.readyState === open && this.clients.valid(socket.data.clientId),
    };
    for (const frame of Array.isArray(decoded) ? decoded : [decoded]) {
      this.rpc.handle(client, frame as Frame).catch(() => socket.close(1008, "Invalid RPC message"));
    }
  }

  /** `code` and `reason` are the WebSocket close frame's, or 1006 and nothing when the connection just dropped. */
  closed(socket: ClientSocket, code: number, reason: string) {
    this.sockets.delete(socket);
    this.hub.previewProfiles.disconnect(socket.data.cancels);
    this.clients.markConnected(socket.data.clientId, true);
    this.hub.traffic.record({ kind: "system", operation: "Device disconnected", clientId: socket.data.clientId, reason: closeText(code, reason) });
    for (const cancel of socket.data.cancels.values()) cancel();
    socket.data.cancels.clear();
    this.hub.fleet.emit("changed");
  }

  /** Ends every connection as VM Bridge stops: 1012 (service restart) when another VM Bridge starts right after, 1001 (going away) otherwise. */
  close(restarting = false) {
    this.peers.close();
    clearInterval(this.expiry);
    clearTimeout(this.troubleCheck);
    const [code, reason] = restarting ? [1012, "VM Bridge is restarting"] : [1001, "VM Bridge stopped"];
    // Written now: the sockets' close events may not run before the process ends.
    for (const socket of this.sockets.keys()) {
      this.clients.markConnected(socket.data.clientId, true);
      socket.close(code, reason);
    }
    for (const stream of this.streams) stream.end(code, reason);
  }
}
