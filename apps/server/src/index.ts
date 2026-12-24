// VM Bridge on Bun: the server, timers and files on this machine. Bun-only pieces live here and in bun/, so the rest
// can run elsewhere too.
import { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ServerWebSocket, WebSocketHandler } from "bun";
import { version } from "../../../package.json" with { type: "json" };
import { Admin } from "./admin.ts";
import { recordAccess } from "./auth/access-log.ts";
import { Clients } from "./auth/clients.ts";
import { DashboardAuth } from "./auth/dashboard.ts";
import { importAuthFiles } from "./bun/auth-files.ts";
import { copyDatabase } from "./bun/backups.ts";
import { PrivatePeers } from "./bun/peer-routes.ts";
import { bunMachine } from "./bun/machine.ts";
import { openDashboard } from "./bun/dashboard.ts";
import { withSecurityHeaders } from "./security-headers.ts";
import { runJobs } from "./bun/jobs.ts";
import { bunPasswords } from "./bun/password.ts";
import { openSocket } from "./bun/socket.ts";
import { BunSql, compactDatabase, openDatabase } from "./bun/sqlite.ts";
import { migrations } from "./db.ts";
import { openEncryption } from "./encryption.ts";
import { openBridge } from "./bridge.ts";
import { notifyMac } from "./bun/notify.ts";
import { BunNetwork } from "./bun/bridge-network.ts";
import { localKey } from "./bun/key.ts";
import { bridgeJobs } from "./jobs.ts";
import { fetchGitHubAccount } from "./github.ts";
import { mcpUpPrefix } from "./gateway/mcp-upstream.ts";
import { previewUploadBytes, previewUploadPath } from "./gateway/preview.ts";
import { uploadPrefix } from "./gateway/attachments.ts";
import { isT3Path, type SocketData } from "./gateway/http.ts";
import { endServiceWorker, withoutOpenCodeFiles } from "./gateway/opencode-pages.ts";
import { matchOpenCodeRequest } from "./gateway/opencode.ts";
import { portTarget } from "./gateway/vm-ports.ts";
import { vmRoutes } from "./gateway/vms.ts";
import { hookPrefix } from "./gateway/webhooks.ts";
import { Listeners } from "./bun/listeners.ts";
import { publicOrigin, wantedHosts } from "./bun/network.ts";
import { Secrets, type Settings, type Plaintext } from "./settings.ts";
import type { Sql } from "./sql.ts";
import type { Store } from "./store.ts";
import { CloudflareTunnel, requestOrigin } from "./bun/tunnel.ts";
import { gzipJson } from "./bun/compress.ts";
import { releaseCheck } from "./release.ts";
import type { Viewer } from "./gateway/relay.ts";

/** A T3 client's RPC socket, or a relayed stream's: a preview tab's or a dev server's. */
type Socket = SocketData | { viewer: Viewer };

export { version };
export { childEnv } from "./bun/env.ts";
export const defaultPort = 3774;
export const dataDir = () => process.env.VMBRIDGE_HOME || join(homedir(), ".vmbridge");
export const databasePath = (dir = dataDir()) => join(dir, "main.db");
/** Running as the compiled release binary, not with Bun from source. Only the binary can update itself. */
export const compiled = Bun.main.startsWith("/$bunfs/") || Bun.main.startsWith("B:/~BUN/");
export { copyPath, noRoomForCopy, restoreCopy } from "./bun/backups.ts";
export { inspectDatabase, openDatabase } from "./bun/sqlite.ts";
export { EncryptionKeyError } from "./encryption.ts";
export { githubHeaders } from "./github.ts";
export { checksumFor, isNewer, latestVersion, releaseRepo } from "./release.ts";
export { tokenExchange } from "./gateway/http.ts";
export { Settings } from "./settings.ts";

/**
 * Data saved before encryption existed is sealed, until `openEncryption` says that ran. Each table moves in one
 * transaction, so a start cut short finishes the rest next time. After that VM Bridge never writes a value
 * unencrypted, so one found was put there by something else, and is removed.
 */
function plaintext(db: Sql, dir: string, migrated: boolean, tables: { plaintext(action: Plaintext): string[] }[]) {
  const changed = tables.flatMap((table) => table.plaintext(migrated ? "drop" : "seal"));
  if (migrated) {
    for (const what of changed) console.error(`Removed the ${what} from ${databasePath(dir)}: it was not encrypted, so VM Bridge did not save it.`);
  } else if (changed.length > 0) {
    // Rewrites the database so the replaced plain text is not left behind in free pages or the write-ahead log.
    db.exec("VACUUM");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }
}

/** How the record of sign-ins and changes names the machine VM Bridge runs on, whose terminal needs no password. */
const terminal = { device: "Terminal on this machine" };

/**
 * Signs this machine's `vmbridge` CLI in as a paired device, without the dashboard: whoever can read the data folder
 * can run VM Bridge itself. It shows in the dashboard's devices, where it can be removed. Returns its bearer token.
 */
export function pairThisMachine(name: string, dir = dataDir()) {
  const db = openDatabase(databasePath(dir));
  try {
    const clients = new Clients(db);
    const token = clients.exchange(clients.createLink(name).token);
    if (!token) throw new Error("VM Bridge could not pair this machine.");
    recordAccess(db, "device-paired", terminal, name);
    return token;
  } finally {
    db.close();
  }
}

/** The local CLI and dashboard change the same per-pairing permission. */
export function linkManager(action?: string, name?: string) {
  const db = openDatabase(databasePath());
  try {
    const paired = new Clients(db);
    const devices = paired.list(new Set());
    if (action) {
      const matches = devices.filter((client) => client.name === name || client.id === name);
      if (!["allow", "remove"].includes(action) || matches.length !== 1) throw new Error("Use vmbridge links allow/remove with one paired device name or ID.");
      const device = matches[0]!;
      device.manageLinks = action === "allow";
      if (!paired.setManageLinks(device.id, device.manageLinks)) throw new Error("This device is no longer paired.");
      recordAccess(db, "device-changed", terminal, device.name);
    }
    const clients = devices.map(({ id, name, manageLinks }) => [name, id, manageLinks ? "can manage links" : "read only"].join("\t"));
    const machines = db.all<{ name: string; id: string }>("SELECT name, id FROM vms WHERE state != 'gone'");
    return [...clients, ...machines.map(({ name, id }) => name + "\thttps://" + id + ".vmbridge.invalid")].join("\n");
  } finally {
    db.close();
  }
}

/**
 * Copies the database into `folder` for a backup, safe while VM Bridge runs, and returns the key that opens it as text
 * for an `encryption.key` file. Throws when the key at hand is not the database's, since such a backup would be useless.
 */
export function backupInto(folder: string, dir = dataDir()) {
  const copy = databasePath(folder);
  const live = new Database(databasePath(dir), { readonly: true });
  try {
    copyDatabase(live, copy);
  } finally {
    live.close();
  }
  const database = new Database(copy, { strict: true });
  try {
    const { key } = openEncryption(new BunSql(database), (create) => {
      if (create) throw new Error("VM Bridge has not started with this data yet, so there is nothing to back up.");
      return localKey(dir, false);
    });
    return `${Buffer.from(key.key).toString("base64")}\n`;
  } finally {
    database.close();
  }
}

/** Dashboard password setup, for the CLI to run before the server starts. */
export function dashboardKey(dir = dataDir()) {
  const db = openDatabase(databasePath(dir));
  const { encryption, key, migrated } = openEncryption(db, (create) => localKey(dir, create));
  const secrets = new Secrets(db, encryption);
  // An older version's unencrypted password hash moves first, so it still counts as set. Starting records that
  // sealing ran, once the other tables are done too.
  plaintext(db, dir, migrated, [secrets]);
  const auth = new DashboardAuth(db, secrets, bunPasswords);
  // Read from its row: `Settings` writes defaults, which is the server's to do.
  const tunnel = db.one<{ enabled: number | null }>("SELECT json_extract(value, '$.enabled') AS enabled FROM settings WHERE key = 'cloudflareTunnel'");
  auth.isPublic = () => tunnel?.enabled === 1 || publicOrigin(process.env.VMBRIDGE_PUBLIC_URL) !== null;
  return {
    minLength: auth.minLength,
    encryptionKey: { location: key.location, created: key.created },
    isSet: () => auth.hasKey(),
    async set(key: string) {
      const change = auth.hasKey();
      await auth.setKey(key);
      if (change) recordAccess(db, "password-changed", terminal);
    },
    close: () => db.close(),
  };
}

export interface StartOptions {
  dir?: string;
  /** Listen on this one address instead of loopback, Tailscale and the local network switch. 0.0.0.0 is every network. */
  host?: string;
  port?: number;
  /**
   * The address a proxy in front of VM Bridge serves it on, such as Railway's domain for the service. Default:
   * `VMBRIDGE_PUBLIC_URL`.
   */
  publicUrl?: string;
  /**
   * Installs the latest release and restarts VM Bridge on it, for the dashboard's Update button. It rejects when the
   * install fails; when it works, this process is stopped before it settles. Without it the dashboard shows the command.
   */
  installUpdate?: () => Promise<void>;
  /** Fail when VM Bridge does not listen this long after its database is ready. Without it a start may take any time. */
  startWithinMs?: number;
}

export async function start(options: StartOptions = {}) {
  // Read first, so a wrong value stops the start before anything is opened.
  const publicUrl = publicOrigin(options.publicUrl ?? process.env.VMBRIDGE_PUBLIC_URL);
  const dir = options.dir ?? dataDir();
  const db = openDatabase(databasePath(dir));
  const { startWithinMs } = options;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooLong = new Promise<never>((_, reject) => {
    if (startWithinMs) timer = setTimeout(() => reject(new Error(`It did not start within ${startWithinMs / 1000} seconds.`)), startWithinMs);
  });
  try {
    return await Promise.race([serveBridge(options, publicUrl, dir, db), tooLong]);
  } catch (error) {
    // Nothing else closes it, and an update that is undone replaces the file.
    db.close();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Threads encrypted while VM Bridge runs (see `Store.sealProjections`) leave their old text in the file's free space.
 * Rewriting the file clears it but blocks for seconds on a large one, so the next start does it, with no one connected.
 */
function clearOldThreads(db: Sql, settings: Settings, store: Store) {
  if (store.hasUnsealedProjections()) return settings.set("rewriteDue", true);
  if (!settings.get("rewriteDue")) return;
  try {
    db.exec("VACUUM");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    settings.set("rewriteDue", false);
  } catch (error) {
    // Such as a full disk. The next start tries again.
    console.error(`[database] could not clear the text of threads from before they were encrypted: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function serveBridge(options: StartOptions, publicUrl: string | null, dir: string, db: BunSql) {
  const host = options.host;
  const development = process.env.VMBRIDGE_DEV === "1";
  const dashboard = await openDashboard(development);
  // Set before the bridge calls it, once listening.
  let network: BunNetwork;
  let peers: PrivatePeers | undefined;
  const bridge = openBridge({
    db,
    key: (create) => localKey(dir, create),
    passwords: bunPasswords,
    openCodeDomain: process.env.VMBRIDGE_OPENCODE_DOMAIN,
    openSocket,
    resolve: async (hostname) => (await Bun.dns.lookup(hostname)).map((entry) => entry.address),
    machine: bunMachine(dir),
    peers(hub) {
      peers = new PrivatePeers(hub, async () => {
        const file = Bun.file(join(homedir(), ".t3", "userdata", "server-runtime.json"));
        return ((await file.json()) as { port: number }).port;
      });
      return peers;
    },
    prepare: ({ encryption, migrated, markMigrated, secrets, store, skills }) => {
      importAuthFiles(join(dir, "auths"), db, encryption);
      plaintext(db, dir, migrated, [secrets, store, skills]);
      if (!migrated) markMigrated();
    },
  });
  const { settings, key: encryptionKey, secrets, traffic, skills, fleet, boat, stats, openCodeSessions, usage, budget, facts, hub, moves, gateway, commands, opencode, ports, auth } = bridge;
  auth.isPublic = () => publicUrl !== null || settings.get("cloudflareTunnel").enabled;
  if (process.platform === "darwin") fleet.on("notice", notifyMac);
  clearOldThreads(db, settings, bridge.store);
  // Defined before the server starts listening; its listener only opens once the tunnel is on.
  let tunnel: CloudflareTunnel;
  let listeners: Listeners<Socket>;
  const served = () => ({ hosts: listeners.hosts(), port: listeners.port, fixed: host !== undefined, localNetwork: settings.get("localNetwork"), publicUrl });
  network = new BunNetwork({ served, applyAddresses: () => listeners.apply(), settings, secrets, tunnel: () => tunnel });
  // Only the release binary checks (below): from source, `git pull` updates.
  const release = releaseCheck(settings, version);
  const update = {
    available: release.available,
    how: options.installUpdate ? ("dashboard" as const) : ("command" as const),
    install: options.installUpdate ?? null,
  };
  const admin = new Admin({ ...bridge, version, startedAt: Date.now(), network, passwordSource: null, update });
  gateway.vms = vmRoutes({ ...bridge, overview: () => admin.overview() });
  // A relayed stream's socket carries its viewer; any other is a T3 client's RPC socket, so the casts only drop the viewer case.
  const websocket: WebSocketHandler<Socket> = {
    maxPayloadLength: 16 * 1024 * 1024,
    // What may wait for a slow device before Bun drops messages.
    backpressureLimit: 64 * 1024 * 1024,
    // Threads are JSON, which compresses to a fraction: devices reach VM Bridge over the internet or Tailscale.
    perMessageDeflate: true,
    open(socket) {
      if ("viewer" in socket.data) socket.data.viewer.opened(socket);
      else gateway.opened(socket as ServerWebSocket<SocketData>);
    },
    message(socket, raw) {
      if ("viewer" in socket.data) socket.data.viewer.received(raw);
      else gateway.received(socket as ServerWebSocket<SocketData>, String(raw));
    },
    drain(socket) {
      if ("viewer" in socket.data) socket.data.viewer.drained();
    },
    close(socket, code, reason) {
      if ("viewer" in socket.data) socket.data.viewer.closed();
      else gateway.closed(socket as ServerWebSocket<SocketData>, code, reason);
    },
  };

  /** Set once stopping starts. Requests then get a 503, so a client reconnecting at once does not land on this process. */
  let stopping = false;
  /** `viaTunnel` marks the loopback listener only cloudflared forwards to, whose proxy headers can be trusted. */
  const serve = (hostname: string, port: number, viaTunnel: boolean) =>
    Bun.serve<Socket>({
      hostname,
      port,
      // T3 accepts up to 100 MiB for a preview picker. Attachments enforce their own smaller limit.
      maxRequestBodySize: previewUploadBytes,
      // Long enough for the dashboard's event stream between heartbeats.
      idleTimeout: 60,
      development,
      routes: {
        ...dashboard.routes,
      },
      fetch(request, server) {
        if (stopping) return new Response("VM Bridge is stopping", { status: 503, headers: { "retry-after": "1" } });
        const relay = (upgrade: Request, viewer: Viewer) => (server.upgrade(upgrade, { data: { viewer } }) ? undefined : null);
        // First, as nothing at a VM port's own address is the dashboard's to answer. The text check spares other requests
        // the parsing, which `repeat` below does without.
        const vmPort = /^https?:\/\/port-/i.test(request.url) ? portTarget(new URL(request.url), opencode.domain) : null;
        if (vmPort) {
          // The first request can wait for the provider to open the port.
          server.timeout(request, 100);
          return ports.fetch(request, vmPort, relay);
        }
        const ended = endServiceWorker(request, opencode.domain);
        if (ended) return ended;
        const repeated = opencode.repeat(request);
        if (repeated) {
          server.timeout(request, 100);
          return repeated;
        }
        const url = new URL(request.url);
        const { pathname: path, search } = url;
        // A body without a length (chunked) could otherwise grow to the upload limit. OpenCode's go to the VM as they
        // arrive, and its prompts can carry files. Webhooks count what they read.
        const length = request.headers.get("content-length");
        const opencodeRequest = matchOpenCodeRequest(request, opencode.domain, url);
        if (path.startsWith(mcpUpPrefix)) {
          // MCP limits its own requests and can answer with a long-lived event stream.
          return gateway.fetch(request, () => null, () => null).then((response) => {
            if (response?.headers.get("content-type")?.startsWith("text/event-stream")) server.timeout(request, 0);
            return response;
          });
        }
        const picker = path === previewUploadPath && request.method === "POST";
        if (request.body && !picker && !path.startsWith(uploadPrefix) && !path.startsWith(hookPrefix) && !opencodeRequest && (length === null || !(Number(length) <= 2 * 1024 * 1024))) {
          return new Response("Request body too large", { status: 413 });
        }
        // Before T3's paths: `opencode api` asks for /api/ paths at the root.
        if (opencodeRequest) {
          // A request can wait for its VM to wake for longer than the 60 seconds above (see OpenCodeGateway).
          server.timeout(request, 100);
          return opencode.fetch(request, relay, opencodeRequest, server);
        }
        if (path === "/") return new Response(null, { status: 302, headers: { location: "/dashboard" } });
        // Routes match exactly, so /dashboard/ would miss. The browser keeps the fragment (onboarding's #code=) across the redirect.
        if (path.startsWith("/dashboard/") && path.endsWith("/")) {
          return new Response(null, { status: 302, headers: { location: `${path.replace(/\/+$/, "")}${search}` } });
        }
        if (path.startsWith("/admin/api/")) {
          return admin.fetch(request, requestOrigin(request, server.requestIP(request)?.address, viaTunnel, publicUrl)).then(withSecurityHeaders);
        }
        if (isT3Path(path)) {
          const { address, secure } = requestOrigin(request, server.requestIP(request)?.address, viaTunnel, publicUrl);
          const origin = { address, secure: path.startsWith("/oauth/mcp/") && secure };
          return gateway.fetch(request, (upgrade, data) => (server.upgrade(upgrade, { data }) ? undefined : null), relay, origin).then((response) => gzipJson(request, response));
        }
        // The dashboard lives under /dashboard, a path T3 clients never request, and its files at the root.
        if (dashboard.fetch && (request.method === "GET" || request.method === "HEAD")) {
          const response = dashboard.fetch(request);
          return path.startsWith("/dashboard") ? response.then((page) => withoutOpenCodeFiles(request, page)) : response;
        }
        return new Response("Not found", { status: 404 });
      },
      websocket,
    });
  /**
   * In development each listener serves the dashboard itself, and Bun adds its bundled files (script, styles, icons) to
   * a server's routes only once that server has served the page. Until then they answer 404 to a browser that already
   * has the page, such as one left open across a restart or on a new tunnel listener. Requesting the page once here
   * adds them up front.
   */
  const listen = async (hostname: string, port: number, viaTunnel: boolean) => {
    const listener = serve(hostname, port, viaTunnel);
    // Before the first request can arrive: from then on this version may have made VMs only this database knows.
    settings.set("served", { version, schema: migrations.length, until: null });
    if (development) await fetch(new URL("/dashboard", listener.url)).then((response) => response.arrayBuffer(), () => {});
    return listener;
  };
  listeners = new Listeners(
    (hostname, port) => listen(hostname, port, false),
    async () => (host ? [host] : wantedHosts(settings.get("localNetwork"))),
    options.port ?? defaultPort,
  );
  await listeners.start();
  tunnel = new CloudflareTunnel({ settings, secrets, traffic, dir, listen: (tunnelPort) => listen("127.0.0.1", tunnelPort, true) });
  void tunnel.apply();

  // Installed local skills and instructions files follow edits on this machine. Reading a few small files is cheaper than watching them reliably.
  skills.instructions.refresh();
  const localSkills = {
    name: "local skills",
    everyMs: 5_000,
    run: async () => {
      try {
        skills.refreshLocal();
        skills.instructions.refresh();
      } catch {}
    },
  };
  // Follows Tailscale coming up or changing address, and the local network appearing or changing.
  const addresses = { name: "addresses", everyMs: 5_000, run: () => listeners.apply() };
  // Checked hourly and on start, so a server restarted more often than every 3 days still compacts.
  const compact = {
    name: "compact database",
    everyMs: 60 * 60_000,
    run: async () => {
      const started = performance.now();
      const sizes = compactDatabase(db, settings);
      if (!sizes) return;
      const mb = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`;
      console.log(`[database] compacted from ${mb(sizes.before)} to ${mb(sizes.after)} in ${Math.round(performance.now() - started)} ms`);
    },
  };
  void compact.run();
  if (compiled) void release.job.run();
  const stopJobs = runJobs([
    ...bridgeJobs({ hub, fleet, boat, stats, openCodeSessions, usage, budget, facts, traffic }),
    localSkills,
    compact,
    ...(host ? [] : [addresses]),
    ...(compiled ? [release.job] : []),
  ]);
  // Timers first run an hour from now, and a server restarted more often than that would never refresh an idle Boat
  // connection. Workers' first alarm already runs every job.
  void boat.keepFresh().catch(() => {});
  void fleet.resume();
  void moves.resume();
  // Accounts saved by older versions lack the details the dashboard shows.
  const githubToken = secrets.get("github.token");
  if (githubToken && !settings.get("github")?.checkedAt) {
    void fetchGitHubAccount(githubToken).then((account) => settings.set("github", account), () => {});
  }
  traffic.record({ kind: "system", operation: "VM Bridge started" });

  return {
    port: listeners.port,
    /** Opens first password setup in the dashboard. Null when a password exists. Show it only to whoever started VM Bridge. */
    setupCode: auth.createSetupCode(),
    /** Where this install's encryption key lives, and whether this start made it. */
    encryptionKey: { location: encryptionKey.location, created: encryptionKey.created },
    network: () => network.info(),
    /** The internet can reach the dashboard, and its password is known to be a short one. */
    shortPassword: auth.isPublic() && auth.short,
    /** Waits a little for the Cloudflare Tunnel's address, so it can be printed with the others. */
    tunnelReady: () => tunnel.ready(20_000),
    /**
     * `restarting` means another VM Bridge starts as soon as this one exits (an update, or a new start taking over), so
     * stopping is kept short: clients reconnect on their own within a second or two of that one listening.
     */
    async stop({ restarting = false } = {}) {
      stopping = true;
      stopJobs();
      gateway.close(restarting);
      peers?.close();
      await commands.ended();
      await Promise.all([tunnel.stop(), listeners.stop(), dashboard.stop()]);
      // Some providers have no idle timeout of their own: a VM left awake here would run until VM Bridge starts again.
      // On a restart that is moments away, and the next one's idle sweep puts them to sleep as usual.
      if (!restarting) await Promise.all([hub.sleepIdle(15_000), moves.stop(15_000)]);
      hub.close();
      fleet.close();
      usage.close();
      settings.set("served", { version, schema: migrations.length, until: Date.now() });
      db.close();
    },
  };
}
