import { AgentClient, WebSocketTransport, typedMessage, type AgentStream, type ByteTransport, type WebSocketLike } from "@microsandbox/agent-client";
import { SandboxError, connectSandbox, createSandbox, type ErrorCode } from "@opencoredev/sandbox-sdk";
import {
  createHttpClient,
  type ExecInput,
  type ExecResult,
  type FailedRequest,
  type Fetch,
  type FileInfo,
  type HttpClient,
  type HttpFailure,
  type Provider,
  type SandboxInfo,
} from "@opencoredev/sandbox-sdk/provider";
import { sleep } from "../runtime.ts";
import { notFound, sdkDriver } from "./sdk.ts";
import { required, shape, type Box, type MachineInfo, type ProviderDefinition } from "./types.ts";

/**
 * microsandbox Cloud (microsandbox.dev) over its REST control plane (`https://api.microsandbox.dev/v1`) and
 * transparent guest-agent WebSocket relay (`WS /v1/sandboxes/{id}/agent`), using the pure-JS
 * `@microsandbox/agent-client` instead of the native addon so the same driver runs on Bun, compiled binaries and
 * Cloudflare Workers.
 *
 * Sandboxes keep the `@opencoredev/sandbox-sdk/microsandbox` conventions: `sbx-<uuid>` names, `sandbox-sdk-key`
 * labels, `/workspace` on the root disk, and `sbx-<16hex>-p<port>` Services for public previews. microsandbox Cloud
 * has no memory pause: sleep stops the VM (keeping its root disk) and wake starts it again, so T3 cold-starts on wake.
 */

export type MicrosandboxComputeType = "shared" | "performance";

/** microsandbox Cloud hourly rates by compute tier (https://microsandbox.dev/pricing, 2026-12-17). */
export const microsandboxRates = {
  shared: { vcpuHour: 0.007, gibHour: 0.000375, diskGibHour: 0.0000625 },
  performance: { vcpuHour: 0.048, gibHour: 0.003, diskGibHour: 0.0000625 },
} as const;

function microsandboxHourly(
  tier: MicrosandboxComputeType | null,
  resources: { vcpus: number | null; memoryGb: number | null; diskGb: number | null },
): { runningHourly: number | null; asleepHourly: number | null } {
  const diskHourly = resources.diskGb === null ? null : resources.diskGb * microsandboxRates.shared.diskGibHour;
  if (tier === null || resources.vcpus === null || resources.memoryGb === null || diskHourly === null) {
    return { runningHourly: null, asleepHourly: diskHourly };
  }
  const rate = microsandboxRates[tier];
  return {
    runningHourly: resources.vcpus * rate.vcpuHour + resources.memoryGb * rate.gibHour + diskHourly,
    asleepHourly: diskHourly,
  };
}

interface CloudSandbox {
  id: string;
  name: string;
  status: string;
  compute?: { type?: string } | null;
  spec?: {
    labels?: Record<string, string>;
    resources?: { vcpus?: number | null; memory_mib?: number | null; disk_size_mib?: number | null } | null;
  } | null;
  created_at?: string;
}

interface CloudService {
  slug: string;
  url: string;
  status: string;
  target: { sandbox: string; port: number } | null;
}

interface CloudSnapshot {
  name: string;
  location: { type: string; id?: string };
}

interface CloudSnapshotOperation {
  id: string;
  status: string;
  result?: CloudSnapshot | null;
}

interface CloudPage<T> {
  data: T[];
  has_more?: boolean;
  next_cursor?: string | null;
}

interface FsEntryInfo {
  path: string;
  kind: string;
  size: number;
  mode: number;
  modified?: number | null;
  mtime?: number | null;
}

interface FsResponse {
  ok: boolean;
  error?: string | null;
  data?: { Stat?: FsEntryInfo; List?: FsEntryInfo[]; Handle?: number; Path?: string } | null;
}

export interface MicrosandboxOptions {
  /** Returns the current API key on each request, so a key saved while VMs are awake takes effect at once. */
  apiKey: string | (() => string);
  /** Compute tier for new sandboxes and restores. Default: `"shared"`. */
  computeType?: MicrosandboxComputeType;
  /** API host. Default: `https://api.microsandbox.dev`. */
  baseUrl?: string;
  /** OCI image for fresh sandboxes. Default: `ghcr.io/superradcompany/debian:12`. */
  image?: string;
  /** Per-request control-plane deadline. Default: 60 s. */
  requestTimeoutMs?: number;
  /** How long destroy polls for the sandbox to disappear. Default: 60 s. */
  destroyTimeoutMs?: number;
  /** For tests. */
  fetch?: Fetch;
  /** For tests: opens the byte transport for `/v1/sandboxes/{id}/agent` instead of dialing a real WebSocket. */
  connectTransport?: (sandboxId: string, apiKey: string) => Promise<ByteTransport>;
}

const defaultBaseUrl = "https://api.microsandbox.dev";
const defaultImage = "ghcr.io/superradcompany/debian:12";
const keyLabel = "sandbox-sdk-key";
const sourceLabel = "sandbox-sdk-source";
const computeTierLabel = "vmbridge-compute-tier";
/** microsandbox stops an idle sandbox after this long if VM Bridge is down. */
const idleTimeoutSecs = 60 * 60;
const serverWaitSecs = 60;
const readyMs = 180_000;
const captureMs = 600_000;
/** Maximum file-transfer chunk size (3 MiB), safely under agentd's 4 MiB frame limit. */
const fsChunkSize = 3 * 1024 * 1024;
/** Chunk size for exec stdin frames. */
const stdinChunkSize = 64 * 1024;

const tokenPattern = /msb_(?:pat_)?[A-Za-z0-9_-]+/g;
const missingFile = /no such file|not found|enoent|does not exist/i;
const runningStatuses = new Set(["starting", "running", "temporarily_unavailable"]);
const settlingStatuses = new Set(["stopping", "saving_state"]);
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isWorkers = () => globalThis.navigator?.userAgent === "Cloudflare-Workers";
const fail = (message: string, code: ErrorCode = "provider", sandboxId?: string) =>
  new SandboxError(`microsandbox: ${message}`, { code, provider: "microsandbox", sandboxId });
const serviceSlug = (sandboxId: string, port: number) => `sbx-${sandboxId.replaceAll("-", "").slice(0, 16).toLowerCase()}-p${port}`;
const parentDir = (path: string) => {
  const trimmed = path.replace(/\/+$/, "");
  const slash = trimmed.lastIndexOf("/");
  return slash <= 0 ? "" : trimmed.slice(0, slash);
};

/**
 * microsandbox answers 403/429 `quota_exceeded` when the plan cannot fit the requested VM (size or concurrency limit).
 * Reword it clearly while preserving the `quota` code that `fleet.ts` relies on.
 */
function microsandboxQuotaError(error: unknown) {
  const isQuotaExceeded =
    error instanceof SandboxError &&
    error.code === "quota" &&
    (/\bquota_exceeded\b/.test(error.message) || /\bquota_exceeded\b/.test(String(error.cause)));
  if (!isQuotaExceeded) return error;
  return new SandboxError(
    "Your microsandbox plan does not allow this VM. Pick a smaller size, delete a VM or upgrade the plan. Builder goes up to 16 vCPU, 16 GB.",
    { code: "quota", provider: "microsandbox", cause: error },
  );
}

function mapHttpError(failure: HttpFailure, request: FailedRequest): ErrorCode | undefined {
  if (failure.kind !== "status") return undefined;
  const code = failure.body.code;
  if ((request.method === "POST" || request.method === "PATCH") && failure.status >= 500) return "outcome_unknown";
  if (failure.status === 409) return "invalid_argument";
  if (code === "sandbox_not_running") return "unavailable";
  if (code === "quota_exceeded" || code === "service_quota_exceeded" || code === "sandbox_service_limit_exceeded") return "quota";
  return undefined;
}

function toSandboxInfo(sandbox: CloudSandbox): SandboxInfo {
  const { [keyLabel]: key, ...labels } = sandbox.spec?.labels ?? {};
  const state: SandboxInfo["state"] = runningStatuses.has(sandbox.status) ? "running" : "stopped";
  const parsed = sandbox.created_at ? Date.parse(sandbox.created_at) : Number.NaN;
  const createdAt = Number.isFinite(parsed) ? parsed : 0;
  return key === undefined ? { id: sandbox.id, labels, state, createdAt } : { id: sandbox.id, key, labels, state, createdAt };
}

function toFileInfo(entry: FsEntryInfo): FileInfo {
  return {
    path: entry.path,
    type: entry.kind === "dir" ? "directory" : entry.kind === "symlink" ? "symlink" : "file",
    size: entry.size,
    modifiedAt: (entry.modified ?? entry.mtime ?? 0) * 1000,
    mode: entry.mode & 0o7777,
  };
}

/** Wraps a Cloudflare Workers upgraded WebSocket so `WebSocketTransport` never touches unsupported setters. */
function wrapWorkersSocket(socket: WorkersWebSocket): WebSocketLike {
  let closed = false;
  socket.addEventListener("close", () => {
    closed = true;
  });
  return {
    get binaryType(): WebSocketLike["binaryType"] {
      return "arraybuffer";
    },
    set binaryType(_value: WebSocketLike["binaryType"]) {},
    get readyState() {
      return closed ? 3 : 1;
    },
    get bufferedAmount() {
      return 0;
    },
    send: (data) => socket.send(data as Parameters<WorkersWebSocket["send"]>[0]),
    close: (code, reason) => {
      closed = true;
      socket.close(code, reason);
    },
    addEventListener: socket.addEventListener.bind(socket) as WebSocketLike["addEventListener"],
    removeEventListener: socket.removeEventListener.bind(socket) as WebSocketLike["removeEventListener"],
  };
}

/** Opens an authenticated binary WebSocket transport to `WS /v1/sandboxes/{id}/agent` on Workers or Bun. */
async function dialAgentTransport(baseUrl: string, sandboxId: string, apiKey: string, timeoutMs: number): Promise<ByteTransport> {
  const headers = { Authorization: `Bearer ${apiKey}` };
  if (isWorkers()) {
    const target = new URL(`/v1/sandboxes/${encodeURIComponent(sandboxId)}/agent`, baseUrl);
    target.protocol = target.protocol === "wss:" ? "https:" : target.protocol === "ws:" ? "http:" : target.protocol;
    const opening = fetch(target, { headers: { ...headers, upgrade: "websocket" } }) as Promise<Response & { webSocket: WorkersWebSocket | null }>;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    });
    let response: Awaited<typeof opening> | null;
    try {
      response = await Promise.race([opening, late]);
    } catch {
      throw fail("the guest agent socket could not open", "unavailable", sandboxId);
    } finally {
      clearTimeout(timer);
    }
    if (!response) {
      opening.then(
        (opened) => {
          if (!opened.webSocket) return opened.body?.cancel();
          opened.webSocket.accept();
          opened.webSocket.close();
        },
        () => {},
      );
      throw fail("the guest agent socket timed out", "timeout", sandboxId);
    }
    const socket = response.webSocket;
    if (!socket) {
      await response.body?.cancel();
      throw fail(`the guest agent rejected the connection (${response.status})`, response.status === 404 ? "not_found" : "unavailable", sandboxId);
    }
    socket.accept();
    return new WebSocketTransport(wrapWorkersSocket(socket));
  }

  const target = new URL(`/v1/sandboxes/${encodeURIComponent(sandboxId)}/agent`, baseUrl);
  target.protocol = target.protocol === "https:" ? "wss:" : target.protocol === "http:" ? "ws:" : target.protocol;
  const socket = await new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(target.toString(), { headers } as never);
    ws.binaryType = "arraybuffer";
    const settle = (error?: Error) => {
      clearTimeout(timer);
      ws.onopen = ws.onerror = ws.onclose = null;
      if (!error) return resolve(ws);
      ws.close();
      reject(error);
    };
    const timer = setTimeout(() => settle(fail("the guest agent socket timed out", "timeout", sandboxId)), timeoutMs);
    ws.onopen = () => settle();
    ws.onerror = () => settle(fail("the guest agent socket could not open", "unavailable", sandboxId));
    ws.onclose = () => settle(fail("the guest agent socket closed while opening", "unavailable", sandboxId));
  });
  return new WebSocketTransport(socket);
}

/** microsandbox Cloud as a sandbox-sdk Provider, using REST for lifecycle and `@microsandbox/agent-client` for guest exec/fs. */
export function microsandbox(options: MicrosandboxOptions): Provider<{ client: HttpClient<"control"> }, "size" | "snapshot" | "snapshot-delete"> & {
  readonly api: HttpClient<"control">;
  stopSandbox(id: string): Promise<void>;
  startSandbox(id: string): Promise<void>;
  machine(id: string): Promise<MachineInfo>;
} {
  const root = (options.baseUrl ?? defaultBaseUrl).trim().replace(/\/+$/, "");
  const requestTimeoutMs = options.requestTimeoutMs ?? 60_000;
  const destroyTimeoutMs = options.destroyTimeoutMs ?? 60_000;
  const image = options.image ?? defaultImage;
  const computeType = options.computeType;
  const seenKeys = new Set<string>();
  const readKeyRaw = () => {
    const value = (typeof options.apiKey === "function" ? options.apiKey() : options.apiKey).trim();
    if (value) seenKeys.add(value);
    return value;
  };
  // Capture the key the driver opened with so errors can still redact it after removal or rotation.
  readKeyRaw();
  const requireKey = (sandboxId?: string) => {
    const key = readKeyRaw();
    if (!key) throw fail("Add a microsandbox API key in Accounts.", "auth", sandboxId);
    return key;
  };
  const secrets = () => {
    readKeyRaw();
    return [...seenKeys];
  };
  const redact = (text: string) => {
    let out = text;
    for (const key of secrets()) out = out.replaceAll(key, "[REDACTED]");
    return out.replace(tokenPattern, "[REDACTED]");
  };

  const http = createHttpClient<"control">({
    provider: "microsandbox",
    label: "microsandbox",
    planes: {
      control: {
        baseUrl: `${root}/v1`,
        auth: () => ({ Authorization: `Bearer ${requireKey()}` }),
        redirectWrites: false,
      },
    },
    defaultPlane: "control",
    fetch: options.fetch,
    timeoutMs: requestTimeoutMs,
    secrets,
    credentialPatterns: [tokenPattern],
    authHint: "Set an active microsandbox organization API key (msb_...).",
    mapError: mapHttpError,
  });

  const names = new Map<string, string>();
  const clients = new Map<string, { promise: Promise<AgentClient>; key: string }>();
  const invalidated = new WeakSet<Promise<AgentClient>>();
  const previews = new Map<string, string>();
  const orphanedSnapshots = new Set<string>();
  const json = async <T>(request: Parameters<typeof http.json>[0]): Promise<T> => (await http.json(request)) as unknown as T;

  const sandboxPath = (id: string, suffix = "") => ({ path: `/sandboxes/{id}${suffix}`, params: { id }, sandboxId: id });

  async function readSandbox(id: string): Promise<CloudSandbox> {
    const sandbox = await json<CloudSandbox>({ method: "GET", ...sandboxPath(id) });
    names.set(sandbox.id, sandbox.name);
    return sandbox;
  }

  async function nameOf(id: string) {
    return names.get(id) ?? (await readSandbox(id)).name;
  }

  async function dropAgent(id: string) {
    const existing = clients.get(id);
    clients.delete(id);
    if (!existing) return;
    invalidated.add(existing.promise);
    const client = await existing.promise.catch(() => undefined);
    await client?.close().catch(() => {});
  }

  function clearPreviews(id: string) {
    for (const key of previews.keys()) if (key.startsWith(`${id}:`)) previews.delete(key);
  }

  function forget(id: string) {
    names.delete(id);
    void dropAgent(id);
    clearPreviews(id);
  }

  async function agentFor(id: string): Promise<AgentClient> {
    const key = readKeyRaw();
    if (!key) {
      await dropAgent(id);
      throw fail("Add a microsandbox API key in Accounts.", "auth", id);
    }
    const existing = clients.get(id);
    if (existing) {
      if (existing.key !== key) {
        await dropAgent(id);
      } else {
        const resolved = await existing.promise.catch(() => undefined);
        if (invalidated.has(existing.promise)) {
          requireKey(id);
          throw fail("the guest agent connection was closed while opening", "unavailable", id);
        }
        if (resolved && !resolved.isClosed()) {
          const latestKey = readKeyRaw();
          if (!latestKey) {
            await dropAgent(id);
            throw fail("Add a microsandbox API key in Accounts.", "auth", id);
          }
          if (latestKey === existing.key) return resolved;
          await dropAgent(id);
        } else {
          // Re-check after awaiting: if a concurrent caller already opened a replacement, share it.
          const current = clients.get(id);
          if (current && current.promise !== existing.promise && current.key === key) return current.promise;
          if (current?.promise === existing.promise) clients.delete(id);
        }
      }
    }
    const activeKey = requireKey(id);
    const replacement = clients.get(id);
    if (replacement && replacement.key === activeKey) return replacement.promise;
    let connecting: Promise<AgentClient> | undefined;
    const pending = (async () => {
      const transport = options.connectTransport
        ? await options.connectTransport(id, activeKey)
        : await dialAgentTransport(root, id, activeKey, requestTimeoutMs);
      if (clients.get(id)?.promise !== connecting) {
        await transport.close().catch(() => {});
        throw fail("the guest agent connection was closed while opening", "unavailable", id);
      }
      try {
        const client = await AgentClient.connectTransport(transport, { setupTimeoutMs: requestTimeoutMs });
        if (clients.get(id)?.promise !== connecting) {
          await client.close().catch(() => {});
          throw fail("the guest agent connection was closed while opening", "unavailable", id);
        }
        return client;
      } catch (error) {
        await transport.close().catch(() => {});
        if (error instanceof SandboxError) throw error;
        throw fail(`guest agent handshake failed: ${redact(error instanceof Error ? error.message : String(error))}`, "unavailable", id);
      }
    })();
    connecting = pending;
    clients.set(id, { promise: pending, key: activeKey });
    pending.catch(() => {
      if (clients.get(id)?.promise === pending) clients.delete(id);
    });
    return pending;
  }

  async function fsRequest(id: string, op: Record<string, unknown>): Promise<FsResponse> {
    const client = await agentFor(id);
    const frame = await client.request(typedMessage("core.fs.request", { op }), { requestTimeoutMs });
    if (frame.type === "core.error") {
      const err = frame.decodePayload<{ message?: string }>();
      throw fail(redact(err.message ?? "guest filesystem error"), "provider", id);
    }
    const resp = frame.decodePayload<FsResponse>();
    if (!resp.ok) {
      const message = redact(resp.error ?? "filesystem operation failed");
      throw fail(message, missingFile.test(message) ? "file_not_found" : "provider", id);
    }
    return resp;
  }

  async function openFileHandle(id: string, path: string, openOptions: Record<string, unknown>): Promise<number> {
    const resp = await fsRequest(id, { OpenFile: { path, options: openOptions } });
    const handle = resp.data?.Handle;
    if (typeof handle !== "number") throw fail("guest agent returned no file handle", "provider", id);
    return handle;
  }

  async function closeFileHandle(id: string, handle: number) {
    await fsRequest(id, { CloseHandle: { handle } }).catch(() => {});
  }

  async function waitForStatus(id: string, done: (status: string) => boolean, timeoutMs: number, signal?: AbortSignal) {
    const deadline = Date.now() + timeoutMs;
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      const sandbox = await readSandbox(id);
      if (done(sandbox.status)) return sandbox;
      if (sandbox.status === "failed") throw fail("the sandbox failed", "provider", id);
      if (Date.now() >= deadline) throw fail(`the sandbox did not settle (still ${sandbox.status})`, "timeout", id);
      await sleep(Math.min(2000, 250 * 2 ** attempt));
    }
  }

  async function stopSandbox(id: string) {
    clearPreviews(id);
    await dropAgent(id);
    try {
      await http.request({ method: "POST", ...sandboxPath(id, "/stop") });
    } catch (error) {
      // Stopping an already stopped or stopping sandbox is a no-op.
      if (!(error instanceof SandboxError && (error.code === "invalid_argument" || error.code === "unavailable"))) throw error;
    }
  }

  async function startSandbox(id: string) {
    clearPreviews(id);
    await dropAgent(id);
    let current = await readSandbox(id);
    if (settlingStatuses.has(current.status)) {
      current = await waitForStatus(id, (status) => !settlingStatuses.has(status), readyMs);
    }
    if (current.status !== "running") {
      try {
        await http.request({
          method: "POST",
          ...sandboxPath(id, "/start"),
          query: { wait_for: "running", wait_timeout: String(serverWaitSecs) },
          timeoutMs: requestTimeoutMs + serverWaitSecs * 1000,
        });
      } catch (error) {
        if (!(error instanceof SandboxError && error.code === "invalid_argument")) throw error;
      }
      current = await waitForStatus(id, (status) => status === "running", readyMs);
    }
    // microsandbox disables attached Services when a sandbox stops; re-enable them after boot so preview URLs work immediately.
    await enableServicesFor(current.name);
  }

  async function listSandboxes(labels: Record<string, string>) {
    const result: CloudSandbox[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 100; page++) {
      const response = await json<CloudPage<CloudSandbox>>({
        method: "GET",
        path: "/sandboxes",
        query: {
          limit: 100,
          labels: Object.keys(labels).length > 0 ? JSON.stringify(labels) : undefined,
          cursor,
        },
      });
      for (const entry of response.data) {
        names.set(entry.id, entry.name);
        result.push(entry);
      }
      cursor = response.has_more && response.next_cursor ? response.next_cursor : undefined;
      if (!cursor) break;
    }
    return result.filter((sandbox) => {
      const sandboxLabels = sandbox.spec?.labels ?? {};
      return Object.entries(labels).every(([key, value]) => sandboxLabels[key] === value);
    });
  }

  async function listServicesFor(sandboxName: string): Promise<CloudService[]> {
    let cursor: string | undefined;
    const services: CloudService[] = [];
    for (let page = 0; page < 50; page++) {
      const response: CloudPage<CloudService> = await json<CloudPage<CloudService>>({
        method: "GET",
        path: "/services",
        query: { sandbox: sandboxName, limit: 100, cursor },
      });
      for (const svc of response.data) {
        if (svc.target?.sandbox === sandboxName) services.push(svc);
      }
      cursor = response.has_more && response.next_cursor ? response.next_cursor : undefined;
      if (!cursor) break;
    }
    return services;
  }

  async function enableService(slug: string) {
    try {
      await http.request({ method: "POST", path: "/services/{slug}/enable", params: { slug } });
    } catch (error) {
      if (!(error instanceof SandboxError && (error.code === "invalid_argument" || error.code === "not_found"))) throw error;
    }
  }

  async function enableServicesFor(sandboxName: string | undefined) {
    if (!sandboxName) return;
    const services = await listServicesFor(sandboxName);
    for (const svc of services) {
      if (svc.status === "disabled") await enableService(svc.slug);
    }
  }

  async function deleteServicesFor(_id: string, sandboxName: string | undefined) {
    if (!sandboxName) return;
    const services = await listServicesFor(sandboxName);
    let firstError: unknown;
    for (const svc of services) {
      try {
        await http.request({ method: "DELETE", path: "/services/{slug}", params: { slug: svc.slug } });
      } catch (error) {
        if (!notFound(error) && firstError === undefined) firstError = error;
      }
    }
    if (firstError !== undefined) throw firstError;
  }

  async function deleteSnapshot(snapshotId: string): Promise<boolean> {
    const path = uuidPattern.test(snapshotId) ? "/snapshots/{id}" : "/snapshots/by-name/{name}";
    const params: Record<string, string> = uuidPattern.test(snapshotId) ? { id: snapshotId } : { name: snapshotId };
    try {
      await http.request({ method: "DELETE", path, params });
      orphanedSnapshots.delete(snapshotId);
      return true;
    } catch (error) {
      if (notFound(error)) {
        orphanedSnapshots.delete(snapshotId);
        return false;
      }
      throw error;
    }
  }

  async function cleanupSnapshot(snapshotId: string) {
    try {
      await deleteSnapshot(snapshotId);
    } catch {
      orphanedSnapshots.add(snapshotId);
    }
  }

  async function sweepOrphanedSnapshots() {
    for (const snapshotId of [...orphanedSnapshots]) {
      await deleteSnapshot(snapshotId).catch(() => {});
    }
  }

  async function machine(id: string): Promise<MachineInfo> {
    const sandbox = await readSandbox(id);
    const rawTier = sandbox.compute?.type ?? sandbox.spec?.labels?.[computeTierLabel];
    const tier: MicrosandboxComputeType | null = rawTier === "performance" || rawTier === "shared" ? rawTier : null;
    const resources = sandbox.spec?.resources;
    const vcpus = typeof resources?.vcpus === "number" ? resources.vcpus : null;
    const memoryGb = typeof resources?.memory_mib === "number" ? resources.memory_mib / 1024 : null;
    const knownShape =
      vcpus !== null && memoryGb !== null
        ? microsandboxProvider.sizes.find((s) => s.vcpus === vcpus && s.memoryGb === memoryGb)
        : undefined;
    const diskGb =
      typeof resources?.disk_size_mib === "number"
        ? resources.disk_size_mib / 1024
        : resources?.disk_size_mib === undefined
          ? (knownShape?.diskGb ?? null)
          : null;
    const rates = microsandboxHourly(tier, { vcpus, memoryGb, diskGb });
    const sizeText = vcpus !== null && memoryGb !== null ? `${vcpus} vCPU, ${memoryGb} GB` : null;
    const tierText = tier === "performance" ? "Performance" : tier === "shared" ? "Shared" : null;
    const label = sizeText && tierText ? `${sizeText}, ${tierText}` : (tierText ?? sizeText ?? "microsandbox");
    return {
      name: null,
      machine: label,
      runningHourly: rates.runningHourly,
      asleepHourly: rates.asleepHourly,
      spotCapacity: null,
    };
  }

  async function exec(id: string, input: ExecInput): Promise<ExecResult> {
    if (input.signal?.aborted) return { exitCode: null, timedOut: true };
    const timeoutMs = Math.min(input.timeoutMs, 2 ** 31 - 1);
    const deadline = Date.now() + timeoutMs;
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), timeoutMs);
    const onAbort = () => stop.abort();
    input.signal?.addEventListener("abort", onAbort, { once: true });

    const raceStop = <T>(promise: Promise<T>): Promise<T | "stop"> => {
      if (stop.signal.aborted) {
        promise.catch(() => {});
        return Promise.resolve("stop");
      }
      return new Promise<T | "stop">((resolve, reject) => {
        const onStop = () => {
          promise.catch(() => {});
          resolve("stop");
        };
        stop.signal.addEventListener("abort", onStop, { once: true });
        promise.then(resolve, reject).finally(() => stop.signal.removeEventListener("abort", onStop));
      });
    };

    const remainingTimeoutMs = () => Math.max(1, Math.min(requestTimeoutMs, deadline - Date.now()));

    let stream: AgentStream | undefined;
    try {
      const acquired = await raceStop(agentFor(id));
      if (acquired === "stop" || stop.signal.aborted) return { exitCode: null, timedOut: true };
      const client = acquired;

      const env = Object.entries(input.env).map(([k, v]) => `${k}=${v}`);
      // Do not pass stop.signal to openStream: once protocol-client admits a packet to its writer queue,
      // aborting openStream would reject without returning the stream handle while still delivering the packet.
      // Racing without signal keeps the stream handle alive so we can send SIGKILL if the write finishes later.
      const opening = client.openStream(
        typedMessage("core.exec.request", {
          cmd: "sh",
          args: ["-c", input.command],
          cwd: input.cwd,
          env,
          tty: false,
        }),
        { requestTimeoutMs: remainingTimeoutMs() },
      );
      const opened = await raceStop(opening);
      if (opened === "stop") {
        void opening.then(
          async (late) => {
            await Promise.race([
              late.send(typedMessage("core.exec.signal", { signal: 9 }), { requestTimeoutMs: 1_000 }).catch(() => {}),
              sleep(1_000),
            ]);
            late.close();
          },
          () => {},
        );
        throw fail("command was cancelled after its request was queued; delivery is unknown", "outcome_unknown", id);
      }
      stream = opened;

      const decoders = {
        stdout: new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }),
        stderr: new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }),
      };
      const flush = () => {
        for (const kind of ["stdout", "stderr"] as const) {
          const text = decoders[kind].decode();
          if (text) input.onChunk({ stream: kind, text });
        }
      };

      const cancel = async (): Promise<ExecResult> => {
        flush();
        await Promise.race([
          stream!.send(typedMessage("core.exec.signal", { signal: 9 }), { requestTimeoutMs: 1_000 }).catch(() => {}),
          sleep(1_000),
        ]);
        stream!.close();
        return { exitCode: null, timedOut: true };
      };

      if (stop.signal.aborted) return await cancel();

      const sendStdin = async (data: Uint8Array): Promise<boolean> => {
        try {
          const sent = await raceStop(
            stream!.send(typedMessage("core.exec.stdin", { data }), { requestTimeoutMs: remainingTimeoutMs(), signal: stop.signal }),
          );
          return sent !== "stop";
        } catch (error) {
          if (stop.signal.aborted) return false;
          throw error;
        }
      };

      if (input.stdin !== undefined && input.stdin.length > 0) {
        const bytes = new TextEncoder().encode(input.stdin);
        for (let offset = 0; offset < bytes.byteLength; offset += stdinChunkSize) {
          if (!(await sendStdin(bytes.subarray(offset, offset + stdinChunkSize)))) return await cancel();
        }
      }
      // Empty stdin chunk signals EOF so commands reading stdin never hang.
      if (!(await sendStdin(new Uint8Array(0)))) return await cancel();

      for (;;) {
        if (stop.signal.aborted) return await cancel();
        const frame = await raceStop(stream.next());
        if (frame === "stop") return await cancel();
        if (frame === null) {
          flush();
          throw fail("command stream ended without an exit code", "outcome_unknown", id);
        }
        if (frame.type === "core.exec.stdout" || frame.type === "core.exec.stderr") {
          const kind = frame.type === "core.exec.stdout" ? "stdout" : "stderr";
          const payload = frame.decodePayload<{ data?: Uint8Array }>();
          if (payload.data && payload.data.byteLength > 0) {
            const text = decoders[kind].decode(payload.data, { stream: true });
            if (text) input.onChunk({ stream: kind, text });
          }
          continue;
        }
        if (frame.type === "core.exec.exited") {
          flush();
          const { code } = frame.decodePayload<{ code: number }>();
          return { exitCode: code, timedOut: false };
        }
        if (frame.type === "core.exec.failed") {
          flush();
          const payload = frame.decodePayload<{ message?: string }>();
          throw fail(redact(payload.message ?? "command failed to start"), "provider", id);
        }
        if (frame.type === "core.error") {
          flush();
          const payload = frame.decodePayload<{ message?: string }>();
          throw fail(redact(payload.message ?? "guest protocol error"), "provider", id);
        }
      }
    } finally {
      stream?.close();
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
    }
  }

  async function nextFsFrame(stream: AgentStream, id: string, what: string) {
    try {
      return await stream.next(requestTimeoutMs);
    } catch (error) {
      if (error instanceof SandboxError) throw error;
      const delivery = typeof error === "object" && error !== null && "delivery" in error ? (error as { delivery?: unknown }).delivery : undefined;
      const message = redact(error instanceof Error ? error.message : String(error));
      throw fail(`${what}: ${message}`, delivery === "unknown" ? "outcome_unknown" : "unavailable", id);
    }
  }

  async function readFile(id: string, path: string): Promise<Uint8Array> {
    const client = await agentFor(id);
    const handle = await openFileHandle(id, path, { read: true, write: false, append: false, create: false, truncate: false, create_new: false, mode: null });
    let stream: AgentStream | undefined;
    try {
      stream = await client.openStream(typedMessage("core.fs.request", { op: { Read: { handle, offset: 0, len: null } } }), {
        requestTimeoutMs,
      });
      const chunks: Uint8Array[] = [];
      let total = 0;
      let responded = false;
      for (;;) {
        const frame = await nextFsFrame(stream, id, "file read failed");
        if (frame === null) break;
        if (frame.type === "core.fs.data") {
          const { data } = frame.decodePayload<{ data?: Uint8Array }>();
          if (data && data.byteLength > 0) {
            chunks.push(data);
            total += data.byteLength;
          }
        } else if (frame.type === "core.fs.response") {
          const resp = frame.decodePayload<FsResponse>();
          if (!resp.ok) {
            const message = redact(resp.error ?? "file read failed");
            throw fail(message, missingFile.test(message) ? "file_not_found" : "provider", id);
          }
          responded = true;
          break;
        } else if (frame.type === "core.error") {
          const err = frame.decodePayload<{ message?: string }>();
          throw fail(redact(err.message ?? "file read error"), "provider", id);
        }
      }
      if (!responded) throw fail("file read ended before the guest agent responded", "outcome_unknown", id);
      const out = new Uint8Array(total);
      let pos = 0;
      for (const chunk of chunks) {
        out.set(chunk, pos);
        pos += chunk.byteLength;
      }
      return out;
    } finally {
      stream?.close();
      await closeFileHandle(id, handle);
    }
  }

  async function writeFile(id: string, path: string, data: Uint8Array, mode?: number): Promise<void> {
    const parent = parentDir(path);
    if (parent) await fsRequest(id, { Mkdir: { path: parent, mode: null } });
    const client = await agentFor(id);
    const handle = await openFileHandle(id, path, {
      read: false,
      write: true,
      append: false,
      create: true,
      truncate: true,
      create_new: false,
      mode: mode ?? null,
    });
    let stream: AgentStream | undefined;
    try {
      stream = await client.openStream(typedMessage("core.fs.request", { op: { Write: { handle, offset: 0, len: data.byteLength } } }), {
        requestTimeoutMs,
      });
      for (let offset = 0; offset < data.byteLength; offset += fsChunkSize) {
        await stream.send(typedMessage("core.fs.data", { data: data.subarray(offset, offset + fsChunkSize) }));
      }
      await stream.send(typedMessage("core.fs.data", { data: new Uint8Array(0) }));
      const frame = await nextFsFrame(stream, id, "file write failed");
      if (frame?.type === "core.fs.response") {
        const resp = frame.decodePayload<FsResponse>();
        if (!resp.ok) throw fail(redact(resp.error ?? "file write failed"), "provider", id);
      } else if (frame?.type === "core.error") {
        const err = frame.decodePayload<{ message?: string }>();
        throw fail(redact(err.message ?? "file write error"), "provider", id);
      } else {
        throw fail("file write ended before the guest agent acknowledged it", "outcome_unknown", id);
      }
      if (mode !== undefined) {
        await fsRequest(id, { SetStat: { path, follow_symlink: true, attrs: { mode, uid: null, gid: null, size: null, atime: null, mtime: null } } });
      }
    } finally {
      stream?.close();
      await closeFileHandle(id, handle);
    }
  }

  return {
    name: "microsandbox",
    keyMode: "best-effort",
    capabilities: new Set(["size", "snapshot", "snapshot-delete"] as const),
    api: http,
    stopSandbox,
    startSandbox,
    machine,

    async create(input) {
      input.signal?.throwIfAborted();
      const labels: Record<string, string> = { ...input.labels };
      if (input.key !== undefined) labels[keyLabel] = input.key;
      if (computeType !== undefined) labels[computeTierLabel] = computeType;
      const lifecycle: Record<string, unknown> = { ephemeral: false };
      if (input.timeoutMs !== undefined) lifecycle.max_duration_secs = Math.ceil(input.timeoutMs / 1000);
      if (input.idleTimeoutMs !== undefined) lifecycle.idle_timeout_secs = Math.ceil(input.idleTimeoutMs / 1000);

      const spec: Record<string, unknown> = {
        name: `sbx-${crypto.randomUUID()}`,
        labels,
        lifecycle,
        network: { enabled: true },
        env: Object.entries(input.env ?? {}).map(([key, value]) => ({ key, value })),
      };
      if (input.from === undefined) {
        spec.source = "oci";
        spec.reference = image;
      } else {
        spec.source = "disk_snapshot";
        spec.disk_snapshot_ref = { type: "managed", id: input.from };
      }
      if (input.size !== undefined && typeof input.size !== "string") {
        const resources: Record<string, number> = { vcpus: input.size.cpu, memory_mib: input.size.memoryMb };
        if (input.size.diskGb !== undefined && input.from === undefined) {
          resources.disk_size_mib = Math.round(input.size.diskGb * 1024);
        }
        spec.resources = resources;
      }

      const body: Record<string, unknown> = { spec };
      if (computeType !== undefined) body.compute = { type: computeType };

      let created: CloudSandbox;
      try {
        created = await json<CloudSandbox>({
          method: "POST",
          path: "/sandboxes",
          query: { start: "true", wait_for: "running", wait_timeout: String(serverWaitSecs) },
          body,
          signal: input.signal,
          timeoutMs: requestTimeoutMs + serverWaitSecs * 1000,
        });
      } catch (error) {
        throw microsandboxQuotaError(error);
      }
      names.set(created.id, created.name);

      try {
        if (created.status !== "running") await waitForStatus(created.id, (status) => status === "running", readyMs, input.signal);
        await fsRequest(created.id, { Mkdir: { path: "/workspace", mode: null } });
        return toSandboxInfo(await readSandbox(created.id));
      } catch (error) {
        await http.request({ method: "DELETE", ...sandboxPath(created.id) }).catch(() => {});
        forget(created.id);
        throw error;
      }
    },

    async find(key) {
      const matches = (await listSandboxes({ [keyLabel]: key })).filter((sandbox) => sandbox.status !== "failed");
      const found = matches.find((sandbox) => sandbox.status === "running") ?? matches[0];
      return found ? toSandboxInfo(found) : undefined;
    },

    async connect(id) {
      try {
        return toSandboxInfo(await readSandbox(id));
      } catch (error) {
        if (notFound(error)) {
          forget(id);
          throw fail("the sandbox does not exist", "not_found", id);
        }
        throw error;
      }
    },

    async list(labels) {
      return (await listSandboxes(labels)).map(toSandboxInfo);
    },

    async destroy(id) {
      await sweepOrphanedSnapshots();
      let sandboxName = names.get(id);
      if (!sandboxName) {
        try {
          sandboxName = (await readSandbox(id)).name;
        } catch (error) {
          if (notFound(error)) {
            forget(id);
            return;
          }
          throw error;
        }
      }
      await deleteServicesFor(id, sandboxName);
      await dropAgent(id);
      try {
        await http.request({ method: "DELETE", ...sandboxPath(id) });
      } catch (error) {
        if (!notFound(error)) throw error;
      } finally {
        forget(id);
      }
      // Wait briefly for the sandbox to disappear so callers can reuse limits cleanly.
      const deadline = Date.now() + destroyTimeoutMs;
      for (let attempt = 0; Date.now() < deadline; attempt++) {
        try {
          await http.json({ method: "GET", ...sandboxPath(id) });
        } catch (error) {
          if (notFound(error)) return;
          throw error;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await sleep(Math.min(2000, 250 * 2 ** attempt, remaining));
      }
      throw fail("the sandbox did not finish deleting in time", "timeout", id);
    },

    async close(id) {
      await dropAgent(id);
    },

    exec,

    files: {
      writeCreatesParents: true,
      writeSupportsMode: true,
      read: (id, path) => readFile(id, path),
      write: (id, path, data, writeOptions) => writeFile(id, path, data, writeOptions?.mode),
      stat: async (id, path) => {
        const resp = await fsRequest(id, { Stat: { path, follow_symlink: false } });
        if (!resp.data?.Stat) throw fail("unexpected stat response", "provider", id);
        return toFileInfo(resp.data.Stat);
      },
      list: async (id, path) => {
        const resp = await fsRequest(id, { List: { path } });
        return (resp.data?.List ?? []).map(toFileInfo);
      },
      mkdir: async (id, path) => {
        await fsRequest(id, { Mkdir: { path, mode: null } });
      },
      remove: async (id, path, { recursive }) => {
        const stat = await fsRequest(id, { Stat: { path, follow_symlink: false } });
        if (stat.data?.Stat?.kind === "dir") {
          await fsRequest(id, { RemoveDir: { path, recursive } });
        } else {
          await fsRequest(id, { Remove: { path } });
        }
      },
      chmod: async (id, path, mode) => {
        await fsRequest(id, { SetStat: { path, follow_symlink: true, attrs: { mode, uid: null, gid: null, size: null, atime: null, mtime: null } } });
      },
    },

    async previewUrl(id, port) {
      const cacheKey = `${id}:${port}`;
      const cached = previews.get(cacheKey);
      if (cached) return { url: cached };

      const sandboxName = await nameOf(id);
      const slug = serviceSlug(id, port);
      let service: CloudService | undefined;
      try {
        const existing = await json<CloudService>({ method: "GET", path: "/services/{slug}", params: { slug } });
        if (existing.target?.sandbox === sandboxName && existing.target.port === port) {
          if (existing.status === "disabled") await enableService(existing.slug);
          if (existing.status === "enabled" || existing.status === "disabled") service = existing;
        }
      } catch (error) {
        if (!notFound(error)) throw error;
      }

      if (!service) {
        const createService = async (candidate: string) =>
          json<CloudService>({ method: "POST", path: "/services", body: { slug: candidate, target: { sandbox: sandboxName, port } } });
        try {
          service = await createService(slug);
        } catch (error) {
          if (error instanceof SandboxError && error.code === "invalid_argument") {
            service = await createService(`${slug}-${crypto.randomUUID().replaceAll("-", "").slice(0, 4)}`);
          } else {
            throw error;
          }
        }
      }

      previews.set(cacheKey, service.url);
      return { url: service.url };
    },

    async snapshot(id) {
      await sweepOrphanedSnapshots();
      const current = await readSandbox(id);
      const wasRunning = current.status === "running" || current.status === "starting";
      if (wasRunning) {
        await stopSandbox(id);
        await waitForStatus(id, (status) => status === "stopped", readyMs);
      }

      const snapshotName = `vmbridge-base-${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
      let captured = false;
      let snapshotId: string;
      try {
        let op = await json<CloudSnapshotOperation>({
          method: "POST",
          path: "/snapshots",
          body: { kind: "disk", sandbox_id: id, name: snapshotName, labels: { [sourceLabel]: id } },
        });

        const deadline = Date.now() + captureMs;
        while (op.status !== "succeeded" && op.status !== "failed") {
          if (Date.now() >= deadline) throw fail("the snapshot capture did not finish in time", "timeout", id);
          await sleep(1_000);
          op = await json<CloudSnapshotOperation>({ method: "GET", path: "/snapshot-operations/{op}", params: { op: op.id } });
        }
        if (op.status === "failed") throw fail("the snapshot capture failed", "provider", id);
        captured = true;

        let snap = op.result ?? undefined;
        if (!snap) {
          snap = await json<CloudSnapshot>({ method: "GET", path: "/snapshots/by-name/{name}", params: { name: snapshotName } });
        }
        snapshotId = snap.location.type === "managed" && snap.location.id ? snap.location.id : snapshotName;
      } catch (error) {
        if (captured) await cleanupSnapshot(snapshotName);
        if (wasRunning) await startSandbox(id).catch(() => {});
        throw error;
      }

      if (wasRunning) {
        try {
          await startSandbox(id);
        } catch {
          try {
            await startSandbox(id);
          } catch (restartError) {
            await cleanupSnapshot(snapshotId);
            throw restartError;
          }
        }
      }
      return { id: snapshotId };
    },

    deleteSnapshot,

    native: () => ({ client: http }),
  };
}

export const microsandboxProvider: ProviderDefinition = {
  id: "microsandbox",
  label: "microsandbox",
  website: "https://microsandbox.dev",
  fields: [
    {
      key: "apiKey",
      label: "API key",
      kind: "secret",
      required: true,
      placeholder: "msb_...",
      help: "Create an organization API key in the microsandbox Cloud dashboard.",
    },
    {
      key: "computeType",
      label: "Compute tier",
      kind: "select",
      required: false,
      options: [
        { value: "shared", label: "Shared (shared CPU, lower cost)" },
        { value: "performance", label: "Performance (dedicated CPU)" },
      ],
      help: "Shared uses shared CPUs with dedicated memory and disk ($0.007/vCPU-hr). Performance uses dedicated CPUs ($0.048/vCPU-hr).",
    },
  ],
  features: {
    // microsandbox Cloud cannot pause memory. Stop keeps the root disk; memory and processes go, and T3 starts again on wake.
    sleep: "stop",
    keepsDisk: true,
    keepsMemory: false,
  },
  // microsandbox Cloud takes any whole vCPUs, memory and root disk (up to 16 vCPU / 16 GiB RAM on Builder and 32 vCPU / 32 GiB RAM on Teams, up to 64 GiB disk).
  sizes: [
    shape(2, 4, { diskGb: 20 }),
    shape(4, 8, { diskGb: 40 }),
    shape(8, 16, { diskGb: 64 }),
    shape(16, 16, { diskGb: 64 }),
    shape(32, 32, { diskGb: 64 }),
  ],
  defaultSize: "4x8",
  idleMinutes: 30,

  open(config) {
    required(config, "apiKey", "microsandbox API key");
    const apiKey = () => ((config.latest?.() ?? config.values).apiKey ?? "").trim();
    const computeType: MicrosandboxComputeType = config.values.computeType === "performance" ? "performance" : "shared";
    const provider = microsandbox({ apiKey, computeType });
    const base = sdkDriver({ id: "microsandbox", provider, sleep: "pause" });
    const connect = (sandboxId: string): Promise<Box> => connectSandbox(provider, sandboxId, { recoverSecrets: false });

    return {
      ...base,

      // Fresh creates request CPU, memory and root disk. Snapshot restores keep the snapshot's disk, so diskGb is omitted while keeping CPU and memory.
      create(input, from) {
        input.signal?.throwIfAborted();
        // Check cancellation up to the final moment before submitting POST /sandboxes, but never abort
        // the submitted POST or readiness polling so Fleet still receives the handle for late-result cleanup.
        const guarded = input.signal
          ? {
              ...provider,
              create(createInput: Parameters<typeof provider.create>[0]) {
                input.signal?.throwIfAborted();
                return provider.create(createInput);
              },
            }
          : provider;
        return createSandbox(guarded, {
          key: from ? `${input.key}-${Date.now().toString(36)}` : input.key,
          size: {
            cpu: input.size.vcpus,
            memoryMb: input.size.memoryGb * 1024,
            ...(from ? {} : { diskGb: input.size.diskGb }),
          },
          labels: input.labels,
          ports: input.ports,
          from,
          idleTimeoutMs: idleTimeoutSecs * 1000,
        });
      },

      machine: provider.machine,

      async sleep(box) {
        await provider.stopSandbox(box.id);
        return {};
      },

      async wake(vm) {
        await provider.startSandbox(vm.sandboxId);
        return connect(vm.sandboxId);
      },

      // VM Bridge's idle sweep reads T3 through the preview URL, keeping microsandbox's idle timer active.
      async keepAlive() {},
    };
  },
};
