import type { Sql } from "./sql.ts";
import type { ProviderId, TrafficEvent } from "@vmbridge/contracts";

type Listener = (event: TrafficEvent) => void;

/** How many provider and system failures stay on record across restarts. */
export const keptErrors = 200;
/** The operation under which `Hub.deleteFinished` records why it kept a VM. */
export const finishedCheck = "check whether a finished VM can go";
/** How long a failure nothing has put right flags its VM or provider in the dashboard. */
export const problemMs = 24 * 60 * 60_000;
/** How often requests without a device session show up in the log, as one entry per path and reason with their count. */
export const refusedWindowMs = 10_000;
/** Distinct paths and reasons per window. Anyone can send these, so the rest share one entry instead of flooding the log. */
export const refusedGroups = 20;
/** How often a session in use shows up in the log. Shorter than the dashboard's map shows a request for, so it stays lit. */
export const sessionEveryMs = 5_000;
/** Of RPC and of HTTP requests each. */
const keptRequests = 500;
const keptEvents = 300;
const operationLength = 200;

/** A failure's first line, short enough to show next to a VM or provider. What follows it can be a command's output. */
export const shortReason = (reason: string) => reason.trim().split("\n")[0]!.slice(0, 300);

interface ErrorRow {
  at: number;
  kind: "provider" | "system";
  operation: string;
  reason: string | null;
  vmId: string | null;
  vmName: string | null;
  provider: ProviderId | null;
}

/**
 * Request metadata for the dashboard. Never record payloads, tokens, URLs with
 * credentials, or agent output: only operation names, endpoints, and timings.
 *
 * Provider and system failures also go to the console and, with a database, to the `errors` table, so background
 * failures (a VM or snapshot that could not be deleted, a failed sleep) survive a restart and flag their VM or provider.
 *
 * RPC, HTTP, and provider and system events are each kept apart. A burst of requests cannot push startup, pairing or a
 * failure out of the log, nor can sessions in use push out the failed HTTP request a device's warning comes from.
 */
export class Traffic {
  private nextId = 1;
  private readonly listeners = new Set<Listener>();
  private readonly rpc: TrafficEvent[] = [];
  private readonly http: TrafficEvent[] = [];
  private readonly events: TrafficEvent[] = [];
  private readonly refusedBatch = new Map<string, { path: string; reason: string; clientId?: string; count: number }>();
  private refusedTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly db?: Sql) {
    if (!db) return;
    const rows = db.all<ErrorRow>("SELECT at, kind, operation, reason, vm_id AS vmId, vm_name AS vmName, provider FROM errors ORDER BY id");
    for (const row of rows) {
      this.events.push({
        id: this.nextId++,
        at: row.at,
        kind: row.kind,
        operation: row.operation,
        status: "error",
        ...(row.reason ? { reason: row.reason } : {}),
        ...(row.vmId ? { vmId: row.vmId } : {}),
        ...(row.vmName ? { vmName: row.vmName } : {}),
        ...(row.provider ? { provider: row.provider } : {}),
      });
    }
  }

  /** Oldest first. */
  get recent(): TrafficEvent[] {
    return [...this.events, ...this.rpc, ...this.http].sort((a, b) => a.id - b.id);
  }

  record(event: Omit<TrafficEvent, "id" | "at">): void {
    const entry: TrafficEvent = { ...event, id: this.nextId++, at: Date.now(), operation: event.operation.slice(0, operationLength) };
    if (entry.reason) entry.reason = shortReason(entry.reason);
    const request = entry.kind === "rpc" || entry.kind === "http";
    if (!request && entry.vmId) entry.vmName ??= this.db?.one<{ name: string }>("SELECT name FROM vms WHERE id = ?", entry.vmId)?.name;
    const list = entry.kind === "rpc" ? this.rpc : entry.kind === "http" ? this.http : this.events;
    list.push(entry);
    if (list.length > (list === this.events ? keptEvents : keptRequests)) list.shift();
    if (entry.kind === "provider" || entry.kind === "system") this.keep(entry);
    for (const listener of this.listeners) listener(entry);
  }

  /**
   * For a session that is one long stream rather than requests. Call what this returns for each piece that passes: it
   * records one entry at most each `sessionEveryMs`, so a busy session does not flood the log and an idle one is quiet.
   */
  session(event: Pick<TrafficEvent, "operation" | "clientId" | "vmId">): () => void {
    let recorded = 0;
    return () => {
      const now = Date.now();
      if (now - recorded < sessionEveryMs) return;
      recorded = now;
      this.record({ kind: "rpc", ...event, status: "ok" });
    };
  }

  /**
   * A request refused before it had a device session. Anyone who can reach VM Bridge can send these, so they are only
   * counted, and logged and pushed to the dashboard as one entry per path, reason and device each `refusedWindowMs`.
   * `path` must hold no credential, and `clientId` is the device the refused credential belongs to, when known.
   */
  refused(refusal: { path: string; reason: string; clientId?: string }): void {
    let key = `${refusal.clientId ?? ""} ${refusal.path} ${refusal.reason}`;
    let group = this.refusedBatch.get(key);
    if (!group && this.refusedBatch.size >= refusedGroups) {
      key = "";
      group = this.refusedBatch.get(key) ?? { path: "other paths", reason: "other reasons", count: 0 };
    }
    group ??= { ...refusal, count: 0 };
    group.count++;
    this.refusedBatch.set(key, group);
    if (this.refusedTimer) return;
    this.refusedTimer = setTimeout(() => {
      this.refusedTimer = undefined;
      const groups = [...this.refusedBatch.values()];
      this.refusedBatch.clear();
      for (const { path, reason, clientId, count } of groups) {
        this.record({
          kind: "http",
          operation: `Refused ${count} ${count === 1 ? "request" : "requests"} to ${path}`,
          reason,
          ...(clientId ? { clientId } : {}),
          status: "error",
        });
      }
    }, refusedWindowMs);
    this.refusedTimer.unref?.();
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * The latest failure of each VM and provider in the last `problemMs` that the same operation has not since worked
   * again for. Only provider calls flag anything: they are what can leave a machine running or a snapshot behind.
   * A VM kept although its thread is archived says why for as long as it is (see `Hub.deleteFinished`).
   * A failed snapshot build does not: Setup, or the repository's settings, shows it on its own, in plainer words, and a build VM left behind is
   * flagged by its own failed delete.
   */
  problems(now = Date.now()) {
    const vms = new Map<string, string>();
    const providers = new Map<ProviderId, string>();
    if (!this.db) return { vms, providers };
    const rows = this.db.all<Omit<ErrorRow, "vmName">>(
      "SELECT at, kind, operation, reason, vm_id AS vmId, provider FROM errors WHERE resolved = 0 AND kind = 'provider' AND (at >= ? OR operation = ?) ORDER BY id",
      now - problemMs, finishedCheck,
    );
    for (const row of rows) {
      if (/^build \w+ (?:base snapshot|snapshot for .+)$/.test(row.operation)) continue;
      const text = row.operation === finishedCheck ? `Not deleted: ${row.reason}` : `${row.operation[0]?.toUpperCase() ?? ""}${row.operation.slice(1)} failed${row.reason ? `: ${row.reason}` : ""}`;
      if (row.vmId) vms.set(row.vmId, text);
      else if (row.provider) providers.set(row.provider, text);
    }
    return { vms, providers };
  }

  private keep(entry: TrafficEvent) {
    if (entry.status === "error") {
      const subject = entry.vmId ? ` (VM ${entry.vmId})` : entry.provider ? ` (${entry.provider})` : "";
      console.error(`[error] ${entry.operation}${entry.reason ? `: ${entry.reason}` : ""}${subject}`);
      if (!this.db) return;
      this.db.run(
        "INSERT INTO errors (at, kind, operation, reason, vm_id, vm_name, provider) VALUES (?, ?, ?, ?, ?, ?, ?)",
        entry.at, entry.kind, entry.operation, entry.reason ?? null, entry.vmId ?? null, entry.vmName ?? null, entry.provider ?? null,
      );
      this.db.run("DELETE FROM errors WHERE id <= (SELECT MAX(id) FROM errors) - ?", keptErrors);
      return;
    }
    // The same operation working again for the same VM, or for the provider as a whole, puts its failures right.
    if (!this.db || entry.status !== "ok" || (!entry.vmId && !entry.provider)) return;
    this.db.run(
      "UPDATE errors SET resolved = 1 WHERE resolved = 0 AND operation = ?1 AND (vm_id = ?2 OR (?2 IS NULL AND provider = ?3))",
      entry.operation, entry.vmId ?? null, entry.provider ?? null,
    );
  }
}
