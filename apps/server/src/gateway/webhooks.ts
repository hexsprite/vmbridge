import { createHash, timingSafeEqual } from "node:crypto";
import type { Refusal } from "../auth/clients.ts";
import type { Hub } from "./hub.ts";
import type { ScheduledTasks, Wire } from "./types.ts";

/** T3's own route for webhook automations, so the address T3 clients show works on VM Bridge. */
export const hookPrefix = "/api/hooks/";

// T3's limits for this route and for its relay, which also keeps requests for a machine that is away.
const maxBodyBytes = 1024 * 1024;
const requestsPerMinute = 60;
const maxWaitingPerHook = 100;
const maxWaitingBytes = 50 * 1024 * 1024;
const keepMs = 24 * 60 * 60_000;

/** The wait after T3 said it cannot take a request now, such as for too many runs. */
const busyMs = 30_000;
/** The most minutes between tries to wake a VM that fails to. */
const maxWakePauseMinutes = 30;

const methods = new Set(["GET", "POST", "PUT", "PATCH"]);

/**
 * Not passed on, as T3's relay leaves them out: they describe the connection to VM Bridge, or T3 trusts them only from
 * its relay. The rest go as they came, since an automation can name any header for its signature, filters or prompt.
 */
const droppedHeaders = new Set([
  "host", "connection", "keep-alive", "te", "trailer", "transfer-encoding", "upgrade", "expect", "content-length",
  "cookie", "x-real-ip", "cdn-loop", "traceparent", "tracestate", "b3",
]);
const droppedPrefixes = ["proxy-", "cf-", "x-forwarded-", "x-b3-", "x-t3-relay-"];

interface Hook {
  vmId: string;
  task: ScheduledTasks["tasks"][number];
  token: string;
}

interface Waiting {
  seq: number;
  taskId: string;
  receivedAt: number;
}

const digest = (hookId: string, token: string) => createHash("sha256").update(JSON.stringify([hookId, token])).digest();

function forwardedHeaders(headers: Headers) {
  const named = new Set((headers.get("connection") ?? "").split(",").map((name) => name.trim().toLowerCase()));
  return [...headers].filter(([name]) => !droppedHeaders.has(name) && !named.has(name) && !droppedPrefixes.some((prefix) => name.startsWith(prefix)));
}

/** A request's exact bytes, which its signature covers. Null once there are too many. */
async function readBody(request: Request) {
  if (Number(request.headers.get("content-length")) > maxBodyBytes) return null;
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  if (request.body) {
    for await (const chunk of request.body) {
      size += chunk.byteLength;
      if (size > maxBodyBytes) return null;
      chunks.push(chunk);
    }
  }
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

/**
 * Requests to T3's webhook automations. A VM has no address of its own that stays the same or answers while it sleeps,
 * so VM Bridge takes the request, keeps it, answers, and passes it to the automation's VM once that is awake.
 *
 * T3 takes each request as a new one, even one sent again, and each can start an agent. So a request is marked as sent
 * before it goes out, and one whose answer never came is not sent again.
 */
export class Webhooks {
  private readonly accepted = new Map<string, number[]>();
  private readonly delivering = new Map<string, Promise<void>>();
  /** Until when an automation's requests wait, after T3 could not take one. */
  private readonly busyUntil = new Map<string, number>();
  private readonly failedWakes = new Map<string, { count: number; retryAt: number }>();

  constructor(private readonly hub: Hub) {
    const unanswered = this.db.run("DELETE FROM webhook_requests WHERE sent_at IS NOT NULL");
    if (unanswered) this.lost(`VM Bridge stopped while sending ${unanswered === 1 ? "it" : `${unanswered} of them`}, so T3 may already have it`);
    hub.on("awake", (vmId) => {
      this.failedWakes.delete(vmId);
      void this.deliver(vmId);
    });
  }

  private get db() {
    return this.hub.store.db;
  }

  /** Answers a request to `path`. Nothing is read, kept or woken before its token is checked. */
  async receive(request: Request, path: string, seen: { refusal?: Refusal }): Promise<Response> {
    const refuse = (status: number, error: string, reason: string, headers: Record<string, string> = {}) => {
      seen.refusal = { reason };
      return Response.json({ error }, { status, headers });
    };
    if (!methods.has(request.method)) return refuse(405, "method_not_allowed", "not a webhook method", { allow: [...methods].join(", ") });
    const hook = this.find(path);
    if (!hook) return refuse(404, "hook_not_found", "unknown webhook address");
    const { vmId, task } = hook;
    if (!this.takeSlot(hook)) return refuse(429, "rate_limited", `more than ${requestsPerMinute} requests a minute`, { "retry-after": "60" });
    if (task.blockedByPolicy) return refuse(403, "blocked_by_policy", "webhooks are blocked by policy");
    if (!task.enabled) return refuse(409, "hook_disabled", "the automation is off");
    if (this.distrusted(vmId)) return refuse(409, "hook_disabled", "its VM is marked as not trusted");

    const body = await readBody(request);
    if (!body) return refuse(413, "body_too_large", "larger than 1 MB");
    const { fleet, store } = this.hub;
    const vm = store.vm(vmId);
    const refusal = !vm || fleet.backend(vmId) ? null : fleet.refusal(vm.provider);
    if (refusal) return refuse(503, "unavailable", refusal, { "retry-after": "3600" });
    const waiting = this.db.one<{ hook: number; bytes: number }>(
      "SELECT COUNT(*) FILTER (WHERE vm_id = ? AND task_id = ?) AS hook, COALESCE(SUM(LENGTH(body)), 0) AS bytes FROM webhook_requests",
      vmId, task.id,
    )!;
    if (waiting.hook >= maxWaitingPerHook || waiting.bytes + body.byteLength > maxWaitingBytes) {
      return refuse(503, "inbox_full", "too many requests wait for their VM", { "retry-after": "60" });
    }
    // Sealed, as headers and the query can hold the sender's credentials.
    const details = JSON.stringify({ method: request.method, query: new URL(request.url).search, headers: forwardedHeaders(request.headers) });
    this.db.run(
      "INSERT INTO webhook_requests (vm_id, task_id, request, body, received_at) VALUES (?, ?, ?, ?, ?)",
      vmId, task.id, store.encryption.seal(details, `webhook:${vmId}:${task.id}`), body, Date.now(),
    );
    void this.deliver(vmId);
    return Response.json({ queued: true }, { status: 202 });
  }

  /** Compares every webhook's address in full, so neither the answer nor its timing tells a wrong hook from a wrong token. */
  private find(path: string): Hook | undefined {
    const [hookId, token, ...rest] = path.slice(hookPrefix.length).split("/");
    let given: Buffer;
    try {
      given = digest(decodeURIComponent(hookId ?? ""), decodeURIComponent(token ?? ""));
    } catch {
      return undefined;
    }
    let found: Hook | undefined;
    for (const hook of this.hub.webhooksOnVms()) if (timingSafeEqual(given, digest(hook.task.id, hook.token))) found = hook;
    return rest.length ? undefined : found;
  }

  private takeSlot({ vmId, task }: Hook, now = Date.now()) {
    const key = `${vmId} ${task.id}`;
    const recent = (this.accepted.get(key) ?? []).filter((at) => now - at < 60_000);
    const free = recent.length < requestsPerMinute;
    this.accepted.set(key, free ? [...recent, now] : recent);
    return free;
  }

  /** Tries again for every VM with requests waiting, such as after a restart or a failed wake. */
  async deliverWaiting() {
    const vms = this.db.all<{ vmId: string }>("SELECT DISTINCT vm_id AS vmId FROM webhook_requests WHERE sent_at IS NULL");
    await Promise.all(vms.map(({ vmId }) => this.deliver(vmId)));
  }

  /** Sends a VM its requests, one at a time and in the order they came, waking it for them. Never throws. */
  private deliver(vmId: string) {
    const running = this.delivering.get(vmId);
    if (running) return running;
    // Started after it is on record, so the wake it causes joins it.
    const delivery = Promise.resolve()
      .then(() => this.send(vmId))
      // VM Bridge stopped meanwhile. What was not sent yet goes out after the next start.
      .catch(() => {})
      .finally(() => this.delivering.delete(vmId));
    this.delivering.set(vmId, delivery);
    return delivery;
  }

  private distrusted(vmId: string) {
    return this.hub.store.vm(vmId)?.distrustedAt != null;
  }

  private async send(vmId: string) {
    const { fleet, store, traffic } = this.hub;
    const provider = store.vm(vmId)?.provider;
    // Those that wait stay, and go out if the user trusts the VM again in time.
    if (this.distrusted(vmId)) return;
    for (let row = this.next(vmId); row; row = this.next(vmId)) {
      if (!this.current(vmId, row)) continue;
      const awake = Boolean(fleet.backend(vmId));
      // A VM whose machine is away, or that is moving, comes back by itself, and a spent budget keeps the rest asleep.
      if (!awake && (fleet.machineAway(vmId) || fleet.reserved(vmId) || (provider && fleet.refusal(provider)) || (this.failedWakes.get(vmId)?.retryAt ?? 0) > Date.now())) return;
      if (!awake) traffic.record({ kind: "system", operation: "Waking VM for a webhook", vmId });
      const release = fleet.lease(vmId);
      let holdMs = 0;
      try {
        const backend = await fleet.ensure(vmId).catch(() => null);
        if (!backend) {
          const count = (this.failedWakes.get(vmId)?.count ?? 0) + 1;
          this.failedWakes.set(vmId, { count, retryAt: Date.now() + Math.min(2 ** count, maxWakePauseMinutes) * 60_000 });
          return;
        }
        // Read again: the automation can have changed while the VM woke.
        const hook = this.current(vmId, row);
        const stored = this.db.one<{ request: string; body: Uint8Array<ArrayBuffer> | ArrayBuffer }>("SELECT request, body FROM webhook_requests WHERE seq = ?", row.seq);
        if (!hook || !stored) continue;
        const { method, query, headers } = JSON.parse(this.hub.store.encryption.open(stored.request, `webhook:${vmId}:${row.taskId}`)) as {
          method: string;
          query: string;
          headers: [string, string][];
        };
        if (this.db.run("UPDATE webhook_requests SET sent_at = ? WHERE seq = ? AND sent_at IS NULL", Date.now(), row.seq) !== 1) continue;
        const started = performance.now();
        const response = await backend
          .http(`${hookPrefix}${encodeURIComponent(row.taskId)}/${hook.token}${query}`, { method, headers, body: method === "GET" ? undefined : stored.body }, { session: false })
          .catch(() => null);
        void response?.body?.cancel().catch(() => {});
        // T3 did not take it, so sending it again cannot run it twice.
        const busy = response?.status === 429 || response?.status === 503;
        if (busy) {
          this.db.run("UPDATE webhook_requests SET sent_at = NULL WHERE seq = ?", row.seq);
          this.busyUntil.set(`${vmId} ${row.taskId}`, Date.now() + busyMs);
        } else this.db.run("DELETE FROM webhook_requests WHERE seq = ?", row.seq);
        if (!response) {
          this.lost("the VM did not answer, so T3 may already have it", vmId);
          continue;
        }
        traffic.record({
          kind: "http",
          operation: `${method} ${hookPrefix}:hook`,
          vmId,
          status: response.ok ? "ok" : "error",
          ...(response.ok ? {} : { reason: `T3 answered ${response.status}${busy ? ", tried again later" : ""}` }),
          durationMs: Math.round(performance.now() - started),
        });
        if (response.ok) holdMs = coalesceMs(hook);
      } finally {
        // T3 starts the run only when the automation's window for joining requests closes, so the VM stays awake until then.
        if (holdMs) setTimeout(release, holdMs).unref?.();
        else release();
      }
    }
  }

  /** The oldest request a VM can be sent now. */
  private next(vmId: string) {
    const now = Date.now();
    return this.db
      .all<Waiting>("SELECT seq, task_id AS taskId, received_at AS receivedAt FROM webhook_requests WHERE vm_id = ? AND sent_at IS NULL ORDER BY seq", vmId)
      .find((row) => (this.busyUntil.get(`${vmId} ${row.taskId}`) ?? 0) <= now);
  }

  /** The automation a request is for. When that is gone, or the request waited longer than it allows, drops all such. */
  private current(vmId: string, row: Waiting) {
    const hook = this.hub.webhooksOnVms().find((entry) => entry.vmId === vmId && entry.task.id === row.taskId);
    // T3 counts this age from when its relay got a request, which VM Bridge cannot tell it.
    const minutes = (hook?.task.schedule as Wire | undefined)?.maxDeliveryAgeMinutes;
    const maxAge = typeof minutes === "number" ? minutes * 60_000 : keepMs;
    if (hook && Date.now() - row.receivedAt <= maxAge) return hook;
    const dropped = this.db.run(
      "DELETE FROM webhook_requests WHERE vm_id = ? AND task_id = ? AND sent_at IS NULL AND received_at <= ?",
      vmId, row.taskId, hook ? Date.now() - maxAge : Date.now(),
    );
    this.lost(`${dropped === 1 ? "it" : `${dropped} of them`} waited ${hook ? "too long for the VM" : "for an automation that is gone"}`, vmId);
    return undefined;
  }

  private lost(reason: string, vmId?: string) {
    this.hub.traffic.record({ kind: "system", operation: "Webhook request dropped", status: "error", reason, ...(vmId ? { vmId } : {}) });
  }
}

/** How long T3 waits for more requests to join one before it starts the run, with a margin. 0 when it starts at once. */
function coalesceMs({ task }: Hook) {
  const dedupe = (task.schedule as Wire | undefined)?.dedupe as Wire | undefined;
  if (!dedupe?.coalesceKey) return 0;
  return (typeof dedupe.coalesceWindowSeconds === "number" ? dedupe.coalesceWindowSeconds : 120) * 1000 + 15_000;
}
