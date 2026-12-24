import type { Backend, Frame } from "../vm/backend.ts";
import type { Hub } from "./hub.ts";
import { str, type Wire } from "./types.ts";

/**
 * The port T3 clients use for one server on one VM. Saved, so an open tab, a desktop port forward or a bookmark keeps
 * reaching the same server across restarts.
 */
export interface PortBinding {
  port: number;
  vmId: string;
  vmPort: number;
  /** When a VM last listed the server, refreshed at most daily. A binding unseen for `keepMs` is dropped. */
  seenAt: number;
}

/** A server a VM's T3 found listening, as `subscribeDiscoveredLocalServers` lists it. */
type LocalServer = Wire & { port: number; url: string };

/** What T3 streams for `subscribeDiscoveredLocalServers`. */
interface ServerList {
  servers: Wire[];
  scannedAt: string;
  configuredUrlProbing?: true;
}

const discovery = "subscribeDiscoveredLocalServers";
/** Where a server gets its port when another VM's server already has the one it listens on. */
const virtualFrom = 20_000;
const virtualCount = 10_000;
const dayMs = 24 * 60 * 60_000;
const keepMs = 30 * dayMs;
/**
 * How long a VM's answer to a one-off check counts. A list a client's stream keeps receiving counts for as long as
 * that stream runs: T3 rescans every few seconds and sends a new list whenever it changes.
 */
const checkedFreshMs = 3_000;
const checkTimeoutMs = 10_000;

const isPort = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value > 0 && value < 65_536;

/** Loopback names as T3's desktop app tunnels them: localhost and its subdomains, 127.0.0.0/8 and ::1. */
function loopback(hostname: string) {
  const name = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return name === "0.0.0.0" || name === "localhost" || name.endsWith(".localhost") || name === "::1" || /^127(?:\.\d{1,3}){3}$/.test(name);
}

/** The port a loopback http(s) URL names, with or without a scheme as T3 takes them. Null for any other URL. */
export function loopbackPort(url: string): number | null {
  url = url.trim();
  const schemeless = !/^[a-z][a-z0-9+.-]*:\/\//i.test(url);
  let parsed: URL;
  try {
    parsed = new URL(schemeless ? `http://${url}` : url);
  } catch {
    return null;
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !loopback(parsed.hostname)) return null;
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
  return isPort(port) ? port : null;
}

/** A URL `loopbackPort` read, on another port. Replaced in place, so the rest of it stays as it came. */
export const withPort = (url: string, port: number) => url.replace(/^((?:https?:\/\/)?(?:[^/?#]*@)?(?:\[[^\]]+\]|[^:/?#]+))(?::\d*)?(?=[/?#]|$)/i, `$1:${port}`);

const emptyList = (): ServerList => ({ servers: [], scannedAt: new Date().toISOString() });

/**
 * The servers T3 finds listening on awake VMs, as one list on ports T3 clients can tell apart, and the only way from
 * such a port back to a VM. A server keeps its own port while no other VM's server has it. One whose port another
 * VM's server took first gets a port from 20000 up instead, and keeps it (see `PortBinding`). Only a server its VM
 * lists now can be reached: any other port, and every port of a VM that is not awake, is refused.
 */
export class LocalServers {
  /** The latest list each VM gave while awake, for `target`. */
  private readonly listed = new Map<string, { servers: LocalServer[]; at: number; backend: Backend }>();
  /** How many clients' streams each VM is sending lists to, which keep its entry in `listed` current. */
  private readonly followed = new Map<string, number>();
  private readonly checks = new Map<string, Promise<void>>();
  /** Read from the settings on first use (see `ports`). */
  private bindings: PortBinding[] | undefined;
  private changed = false;

  constructor(private readonly hub: Hub) {}

  /**
   * One client's stream: the servers on every awake VM, and on each VM that wakes later, as one list that `send` gets
   * whenever a VM's changes. A client with no awake VM hears an empty list at once. Returns what ends the stream.
   */
  follow(configuredUrls: unknown, send: (list: ServerList) => void): () => void {
    if (configuredUrls !== undefined && (!Array.isArray(configuredUrls) || configuredUrls.length > 32 ||
      configuredUrls.some((url) => typeof url !== "string" || !url.trim() || url.trim().length > 2048))) {
      throw new Error("Invalid configured preview URLs.");
    }
    const lists = new Map<string, ServerList>();
    const streams = new Map<string, () => void>();
    /** VMs whose stream has sent a list, which `followed` counts. */
    const counted = new Set<string>();
    const emit = () => send(this.merge(lists));
    /** `ended` when the VM ended the stream itself, which then needs no interrupt. */
    const stopStream = (vmId: string, ended = false) => {
      const stop = streams.get(vmId);
      streams.delete(vmId);
      if (!ended) stop?.();
      if (counted.delete(vmId)) this.unfollow(vmId);
    };
    const detach = (vmId: string) => {
      stopStream(vmId);
      if (lists.delete(vmId)) emit();
    };
    const attach = (vmId: string) => {
      stopStream(vmId);
      const backend = this.hub.fleet.backend(vmId);
      if (!backend) return;
      const payload = Array.isArray(configuredUrls) ? { configuredUrls: this.configured(vmId, configuredUrls) } : {};
      const receive = (frame: Frame) => {
        if (frame._tag === "Chunk") {
          if (!counted.has(vmId)) {
            counted.add(vmId);
            this.followed.set(vmId, (this.followed.get(vmId) ?? 0) + 1);
          }
          lists.set(vmId, this.record(vmId, backend, (frame.values as unknown[] | undefined)?.at(-1)));
          return emit();
        }
        // The VM disconnecting, which `offline` follows, or a T3 without discovery: no servers to show either way.
        if (frame._tag === "Exit") {
          stopStream(vmId, true);
          lists.set(vmId, emptyList());
          emit();
        }
      };
      try {
        streams.set(vmId, backend.request(discovery, payload, receive));
      } catch {
        // It disconnected meanwhile.
      }
    };
    this.hub.on("awake", attach);
    this.hub.on("offline", detach);
    const awake = this.hub.fleet.connected();
    for (const vmId of awake) attach(vmId);
    if (awake.length === 0) emit();
    return () => {
      this.hub.off("awake", attach);
      this.hub.off("offline", detach);
      for (const vmId of [...streams.keys()]) stopStream(vmId);
    };
  }

  /** Only the owner should probe a mapped URL. Unassigned ports still need discovery on every VM. */
  private configured(vmId: string, urls: unknown[]) {
    const reserved = this.hub.settings.get("peerRoutes").filter((route) => route.source === vmId);
    return urls.flatMap((input) => {
      if (typeof input !== "string") return [];
      const url = input.trim();
      const port = loopbackPort(url);
      if (port === null) return [];
      const bound = this.binding(port);
      if (bound && bound.vmId !== vmId) return [];
      const vmPort = bound?.vmPort ?? port;
      if (reserved.some((route) => route.port === vmPort)) return [];
      const mapped = port === vmPort ? url : withPort(url, vmPort);
      return mapped.length <= 2048 ? [mapped] : [];
    });
  }

  /** A live Chromium tab cannot move to another machine. Never let its address bar
   * fall through to a different service on the same numbered port. */
  navigate(vmId: string, input: string) {
    const url = input.trim();
    if (url.length > 2048) return;
    const port = loopbackPort(url);
    if (port === null) return input;
    const binding = this.binding(port);
    if (binding && binding.vmId !== vmId) return;
    if (this.hub.settings.get("peerRoutes").some((route) => route.source === vmId && route.port === (binding?.vmPort ?? port))) return;
    const mapped = binding && binding.vmPort !== port ? withPort(url, binding.vmPort) : url;
    if (mapped.length <= 2048 && loopbackPort(mapped) === (binding?.vmPort ?? port)) return mapped;
  }

  /** A tab can arrive before discovery. Reserving its public port never grants tunnel access (see target). */
  private publicUrl(vmId: string, url: string) {
    const port = loopbackPort(url);
    if (port === null) return url;
    const shown = this.bind(vmId, port);
    this.save();
    const mapped = shown !== null && shown !== port ? withPort(url, shown) : url;
    return mapped.length <= 2048 ? mapped : mapped.slice(0, 2048).replace(/[\uD800-\uDBFF]$/, "");
  }

  /** Only preview URL fields are translated. Titles, error text and download names are opaque. */
  preview(vmId: string, value: Wire): Wire {
    if (value.type === "failed" && typeof value.url === "string") return { ...value, url: this.publicUrl(vmId, value.url) };
    // Desktop surfaces load the public URL through the client's tunnel.
    if (value.runtime !== "server") return value;
    const nav = value.navStatus as Wire | undefined;
    if (typeof nav?.url !== "string") return value;
    return { ...value, navStatus: { ...nav, url: this.publicUrl(vmId, nav.url) } };
  }

  /** The VM server a port clients use was given to, whether or not it runs now. */
  binding(port: number): { vmId: string; vmPort: number } | undefined {
    return this.ports().find((binding) => binding.port === port);
  }

  /**
   * The VM server behind a port clients use, when its VM is awake and lists it now. With `pid`, only while that
   * process runs it. Null for any other port, so nothing reaches a port no VM listed, nor a VM it was not listed on.
   */
  async target(port: number, pid?: number): Promise<{ vmId: string; vmPort: number; backend: Backend } | null> {
    const bound = this.binding(port);
    // A port not given out yet may be a server no client has listed: ask every awake VM, as a listing would.
    const asked = bound ? [bound.vmId] : this.hub.fleet.connected();
    await Promise.all(asked.filter((vmId) => !this.fresh(vmId)).map((vmId) => this.check(vmId)));
    if (!bound) {
      for (const vmId of asked.toSorted()) for (const server of this.fresh(vmId) ?? []) this.bind(vmId, server.port);
      this.save();
    }
    const binding = this.binding(port);
    if (!binding || this.hub.settings.get("peerRoutes").some((route) => route.source === binding.vmId && route.port === binding.vmPort)) return null;
    const backend = this.hub.fleet.backend(binding.vmId);
    const running = this.fresh(binding.vmId)?.some((server) => server.port === binding.vmPort && (pid === undefined || server.pid === pid));
    return backend && running ? { vmId: binding.vmId, vmPort: binding.vmPort, backend } : null;
  }

  /** The servers awake VMs list now on their own port `vmPort`, on all of them or those named. */
  async listening(vmPort: number, vmIds = this.hub.fleet.connected()): Promise<{ vmId: string; vmPort: number; backend: Backend }[]> {
    await Promise.all(vmIds.filter((vmId) => !this.fresh(vmId)).map((vmId) => this.check(vmId)));
    return vmIds.flatMap((vmId) => {
      const backend = this.hub.fleet.backend(vmId);
      const reserved = this.hub.settings.get("peerRoutes").some((route) => route.source === vmId && route.port === vmPort);
      return backend && !reserved && this.fresh(vmId)?.some((server) => server.port === vmPort) ? [{ vmId, vmPort, backend }] : [];
    });
  }

  /** The ports a VM's servers listen on now, as it numbers them. None while it is not awake. */
  async portsOf(vmId: string): Promise<number[]> {
    if (!this.fresh(vmId)) await this.check(vmId);
    return [...new Set((this.fresh(vmId) ?? []).map((server) => server.port))].sort((a, b) => a - b);
  }

  /** The saved bindings, without those `prune` drops. */
  private ports(): PortBinding[] {
    if (this.bindings) return this.bindings;
    this.bindings = this.hub.settings.get("previewPorts");
    this.prune(Date.now());
    return this.bindings;
  }

  /** A VM's servers, when what it last said still counts. */
  private fresh(vmId: string): LocalServer[] | undefined {
    const entry = this.listed.get(vmId);
    if (!entry || entry.backend !== this.hub.fleet.backend(vmId)) return undefined;
    return this.followed.has(vmId) || Date.now() - entry.at < checkedFreshMs ? entry.servers : undefined;
  }

  private unfollow(vmId: string) {
    const left = (this.followed.get(vmId) ?? 1) - 1;
    if (left > 0) this.followed.set(vmId, left);
    else this.followed.delete(vmId);
  }

  /** Asks a VM for its servers once, one ask at a time per VM. A VM that does not answer in time lists none. */
  private check(vmId: string): Promise<void> {
    const running = this.checks.get(vmId);
    if (running) return running;
    const backend = this.hub.fleet.backend(vmId);
    if (!backend) return Promise.resolve();
    const checked = new Promise<void>((resolve) => {
      let stop: (() => void) | undefined;
      let done = false;
      const finish = (interrupt: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (interrupt) stop?.();
        resolve();
      };
      const timer = setTimeout(() => finish(true), checkTimeoutMs);
      try {
        stop = backend.request(discovery, {}, (frame) => {
          if (frame._tag === "Chunk") {
            this.record(vmId, backend, (frame.values as unknown[] | undefined)?.at(-1));
            finish(true);
          } else if (frame._tag === "Exit") {
            this.record(vmId, backend, null);
            finish(false);
          }
        });
        if (done) stop();
      } catch {
        finish(false);
      }
    }).finally(() => this.checks.delete(vmId));
    this.checks.set(vmId, checked);
    return checked;
  }

  /** Keeps what an awake VM listed, leaving out servers with no valid port or URL. */
  private record(vmId: string, backend: Backend, value: unknown): ServerList {
    const list = (value && typeof value === "object" ? value : {}) as Wire;
    const reserved = new Set(this.hub.settings.get("peerRoutes").filter((route) => route.source === vmId).map((route) => route.port));
    const servers = (Array.isArray(list.servers) ? (list.servers as unknown[]) : []).filter((item): item is LocalServer => {
      const server = item as Wire | null;
      return isPort(server?.port) && !reserved.has(server.port) && typeof server.url === "string" &&
        server.url.length <= 2048 && loopbackPort(server.url) === server.port;
    });
    if (this.hub.fleet.backend(vmId) === backend) this.listed.set(vmId, { servers, at: Date.now(), backend });
    return { servers, scannedAt: str(list.scannedAt) ?? new Date().toISOString(), ...(list.configuredUrlProbing === true ? { configuredUrlProbing: true } : {}) };
  }

  /** VMs' lists as one, on the ports clients use. VMs are bound in ID order, so two that collide at once always settle alike. */
  private merge(lists: Map<string, ServerList>): ServerList {
    const entries = [...lists].toSorted(([a], [b]) => a.localeCompare(b));
    const servers: Wire[] = [];
    for (const [vmId, list] of entries) {
      for (const server of list.servers as LocalServer[]) {
        const port = this.bind(vmId, server.port);
        if (port !== null) servers.push(this.shown(server, vmId, port));
      }
    }
    this.save();
    const scanned = entries.map(([, list]) => list.scannedAt).toSorted();
    const probing = entries.length > 0 && entries.every(([, list]) => list.configuredUrlProbing === true);
    return {
      servers: servers.toSorted((a, b) => (a.port as number) - (b.port as number)),
      scannedAt: scanned.at(-1) ?? new Date().toISOString(),
      ...(probing ? { configuredUrlProbing: true } : {}),
    };
  }

  /**
   * A VM's server as clients see it: on the port it was given, and tied to a thread or terminal only when that thread
   * is on the same VM, so no VM can show its server as another VM's.
   */
  private shown(server: LocalServer, vmId: string, port: number): Wire {
    const own = (link: unknown) => {
      const threadId = (link as Wire | null | undefined)?.threadId;
      return typeof threadId === "string" && this.hub.store.threadVm(threadId) === vmId ? link : null;
    };
    const links = { terminal: own(server.terminal), ...("agent" in server ? { agent: own(server.agent) } : {}) };
    const shown = this.hub.out({ ...server, ...links }, vmId) as Wire;
    return { ...shown, port, url: port !== server.port && loopbackPort(server.url) === server.port ? withPort(server.url, port) : server.url };
  }

  /** The port clients use for `vmPort` on `vmId`, given now when it has none. Null when every port to give is taken. */
  private bind(vmId: string, vmPort: number): number | null {
    const now = Date.now();
    const bound = this.ports().find((binding) => binding.vmId === vmId && binding.vmPort === vmPort);
    if (bound) {
      if (now - bound.seenAt > dayMs) {
        bound.seenAt = now;
        this.changed = true;
      }
      return bound.port;
    }
    this.prune(now);
    const taken = new Set(this.ports().map((binding) => binding.port));
    let port: number | undefined = vmPort;
    if (taken.has(port)) {
      // Not a port a VM's server listens on either, which would read as that server.
      const real = new Set([...this.listed.values()].flatMap((entry) => entry.servers.map((server) => server.port)));
      port = Array.from({ length: virtualCount }, (_, index) => virtualFrom + index).find((free) => !taken.has(free) && !real.has(free));
      if (port === undefined) return null;
    }
    this.ports().push({ port, vmId, vmPort, seenAt: now });
    this.changed = true;
    return port;
  }

  /** Frees the ports of VMs that are gone and of servers no VM listed for `keepMs`. */
  private prune(now: number) {
    const all = this.ports();
    const kept = all.filter((binding) => {
      const state = this.hub.store.vm(binding.vmId)?.state;
      return now - binding.seenAt < keepMs && state !== undefined && state !== "gone";
    });
    if (kept.length === all.length) return;
    this.bindings = kept;
    this.changed = true;
  }

  private save() {
    if (!this.changed) return;
    this.changed = false;
    this.hub.settings.set("previewPorts", this.ports());
  }
}
