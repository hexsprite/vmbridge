import type { Sql } from "./sql.ts";
import { providerIds, type Estimate, type HoursElsewhere, type PastProviderId, type ProviderId, type SnapshotUsage, type ThreadUsage, type UsageReport, type VmCost, type VmSize, type VmUsage } from "@vmbridge/contracts";
import { githubName } from "./gateway/repos.ts";
import { mayBeAwake } from "./fleet.ts";
import { asleepDiskOnly, comparable, cost, estimate, pricing } from "./pricing.ts";
import { hasSize, machineLabel } from "./providers/index.ts";
import type { Store, VmRow } from "./store.ts";

/**
 * Awake: VM Bridge is connected to its T3 server, or the VM may still run at its provider, such as while VM Bridge
 * reconnects a dropped connection or after a failed sleep. Asleep: VM Bridge put it to sleep. A VM waking from sleep
 * counts as neither until it connects.
 */
export type VmUsageState = "awake" | "asleep";

/** One stretch of a VM awake or asleep. */
export interface VmInterval {
  vmId: string;
  name: string;
  provider: PastProviderId;
  size: VmSize;
  state: VmUsageState;
  /** URLs of the projects the VM held during it. */
  repos: string[];
  /** The machine's own price per hour in this state, from providers that price each VM (AWS, Vast.ai). Null: published prices. */
  hourly: number | null;
  machine: string | null;
  startedAt: number;
  endedAt: number;
}

/** The cost of part of an interval: at the VM's own price when it has one, else at the provider's published prices. */
export function intervalCost(interval: Pick<VmInterval, "provider" | "size" | "hourly">, awakeMs: number, asleepMs: number) {
  if (interval.hourly !== null) return cost(awakeMs, interval.hourly, asleepMs, interval.hourly);
  // microsandbox bills awake time by each VM's compute tier (Shared vs Performance), recorded via Driver.machine.
  // When the tier is unknown, keep asleep disk pricing exact and mark awake time partial rather than assuming Shared.
  if (interval.provider === "microsandbox" && awakeMs > 0) {
    const asleep = estimate(interval.provider, interval.size, 0, asleepMs);
    return { amount: asleep.amount, partial: true };
  }
  const published = estimate(interval.provider, interval.size, awakeMs, asleepMs);
  // Vast.ai's published prices are its cheapest offers. A machine whose own price was not read costs at least that.
  return interval.provider === "vast" && awakeMs > 0 ? { ...published, partial: true } : published;
}

/** How long a base snapshot or sleep checkpoint was kept at its provider. */
export interface SnapshotSpan {
  provider: PastProviderId;
  kind: "base" | "checkpoint";
  snapshot: string;
  size: VmSize | null;
  vmId: string | null;
  startedAt: number;
  endedAt: number;
}

const hourMs = 3_600_000;

/** How often open intervals are saved, which bounds what a crash loses. */
export const heartbeatMs = 60_000;

interface OpenInterval {
  id: number;
  vmId: string;
  name: string;
  state: VmUsageState;
  repos: string;
  hourly: number | null;
}

interface OpenSpan {
  id: number;
  provider: ProviderId;
  snapshot: string;
}

const spanKey = (provider: string, snapshot: string) => `${provider}\n${snapshot}`;

/**
 * Records when each VM is awake or asleep and how long snapshots are kept, by comparing the fleet with what is on
 * record. `sync` is idempotent: call it whenever the fleet may have changed. Intervals still open carry the time of the
 * last heartbeat, so after a crash an awake interval ends at the last moment VM Bridge saw it awake. Asleep intervals and
 * snapshots stay open across restarts: the provider keeps them, and bills them, while VM Bridge is down.
 */
export class Usage {
  constructor(
    private readonly store: Store,
    /** IDs of the VMs connected now. */
    private readonly awake: () => Iterable<string>,
    /** Whether a VM's machine stopped and waits for its provider to have room for it (see `Fleet.waitingForMachine`). */
    private readonly waiting: (vmId: string) => boolean = () => false,
  ) {
    this.endAwake();
  }

  private get db(): Sql {
    return this.store.db;
  }

  /** For VM Bridge stopping: awake intervals end now, since VM Bridge no longer knows. */
  close(now = Date.now()) {
    this.sync(now, true);
    this.endAwake(now);
  }

  private endAwake(now?: number) {
    if (now === undefined) this.db.run("UPDATE vm_usage SET open = 0 WHERE open = 1 AND state = 'awake'");
    else this.db.run("UPDATE vm_usage SET open = 0, ended_at = ? WHERE open = 1 AND state = 'awake'", now);
  }

  /** Null: neither, as while it wakes from sleep. */
  private stateOf(vm: VmRow, awake: Set<string>): VmUsageState | null {
    if (vm.state === "sleeping") return "asleep";
    if (awake.has(vm.id)) return "awake";
    // Stopped, such as a spot instance AWS took back, so only its disk is billed, however long it waits.
    if (this.waiting(vm.id)) return "asleep";
    return vm.state !== "gone" && mayBeAwake(vm) ? "awake" : null;
  }

  /** What each VM costs per hour now. */
  hourly(): Map<string, Pick<VmCost, "hourly" | "diskOnly">> {
    const awake = new Set(this.awake());
    return new Map(
      this.store.vms().map((vm) => {
        // Its machine starts, and bills, before VM Bridge connects.
        const starting = vm.state === "provisioning" || vm.state === "starting";
        const state = this.stateOf(vm, awake) ?? (starting ? "awake" : "asleep");
        // Never created, so there is nothing to bill.
        if (!vm.sandboxId && !starting) return [vm.id, { hourly: 0, diskOnly: false }];
        const own = state === "awake" ? vm.runningHourly : vm.asleepHourly;
        const { amount, partial } = intervalCost({ provider: vm.provider, size: vm.size, hourly: own }, state === "awake" ? hourMs : 0, state === "asleep" ? hourMs : 0);
        return [vm.id, { hourly: partial ? null : amount, diskOnly: state === "asleep" && (own !== null || asleepDiskOnly(vm.provider)) }];
      }),
    );
  }

  /** Opens and closes intervals to match the fleet now. `heartbeat` also saves `now` on the ones still open. */
  sync(now = Date.now(), heartbeat = false) {
    const awake = new Set(this.awake());
    const projects = this.store.projects();
    const wanted = new Map<string, { name: string; provider: ProviderId; size: VmSize; state: VmUsageState; repos: string[]; hourly: number | null; machine: string | null }>();
    for (const vm of this.store.vms()) {
      const state = this.stateOf(vm, awake);
      if (!state) continue;
      const repos = projects.filter((project) => project.vms.some((entry) => entry.vmId === vm.id)).map((project) => project.url);
      const hourly = state === "awake" ? vm.runningHourly : vm.asleepHourly;
      wanted.set(vm.id, { name: vm.name, provider: vm.provider, size: vm.size, state, repos, hourly, machine: vm.machine });
    }

    this.db.transaction(() => {
      const open = this.db.all<OpenInterval>("SELECT id, vm_id AS vmId, name, state, repos, hourly FROM vm_usage WHERE open = 1");
      for (const row of open) {
        const next = wanted.get(row.vmId);
        // A project added during the interval counts for all of it.
        const known: string[] = JSON.parse(row.repos);
        const repos = [...new Set([...known, ...(next?.repos ?? [])])];
        if (repos.length !== known.length) this.db.run("UPDATE vm_usage SET repos = ? WHERE id = ?", JSON.stringify(repos), row.id);
        if (next?.state !== row.state) {
          this.db.run("UPDATE vm_usage SET ended_at = ?, open = 0 WHERE id = ?", now, row.id);
          continue;
        }
        wanted.delete(row.vmId);
        if (next.name !== row.name) this.db.run("UPDATE vm_usage SET name = ? WHERE id = ?", next.name, row.id);
        // The VM's own price arrives a moment after it wakes (see Fleet.saveRates), and then counts for the whole interval.
        if (row.hourly === null && next.hourly !== null) this.db.run("UPDATE vm_usage SET hourly = ?, machine = ? WHERE id = ?", next.hourly, next.machine, row.id);
        if (heartbeat) this.db.run("UPDATE vm_usage SET ended_at = ? WHERE id = ?", now, row.id);
      }
      for (const [vmId, next] of wanted) {
        this.db.run(
          "INSERT INTO vm_usage (vm_id, name, provider, size, state, repos, hourly, machine, started_at, ended_at, open) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)",
          vmId, next.name, next.provider, next.size, next.state, JSON.stringify(next.repos), next.hourly, next.machine, now, now,
        );
      }
      this.syncSnapshots(now, heartbeat);
    });
  }

  /** Snapshots on record now: base snapshots, replaced ones not deleted yet, and checkpoints of sleeping VMs. */
  private syncSnapshots(now: number, heartbeat: boolean) {
    const live = new Map<string, Omit<SnapshotSpan, "endedAt">>();
    const bases = this.db.all<{ provider: ProviderId; size: VmSize; snapshot: string; createdAt: number | null }>(
      "SELECT provider, size, snapshot, created_at AS createdAt FROM base_snapshots WHERE snapshot IS NOT NULL",
    );
    for (const base of bases) {
      live.set(spanKey(base.provider, base.snapshot), { provider: base.provider, kind: "base", snapshot: base.snapshot, size: base.size, vmId: null, startedAt: Math.min(base.createdAt ?? now, now) });
    }
    const retired = this.db.all<{ provider: ProviderId; snapshot: string }>("SELECT provider, snapshot FROM retired_snapshots");
    for (const { provider, snapshot } of retired) {
      const key = spanKey(provider, snapshot);
      if (!live.has(key)) live.set(key, { provider, kind: "base", snapshot, size: null, vmId: null, startedAt: now });
    }
    for (const vm of this.store.vms()) {
      if (vm.checkpoint) live.set(spanKey(vm.provider, vm.checkpoint), { provider: vm.provider, kind: "checkpoint", snapshot: vm.checkpoint, size: vm.size, vmId: vm.id, startedAt: now });
    }

    const open = this.db.all<OpenSpan>("SELECT id, provider, snapshot FROM snapshot_usage WHERE open = 1");
    for (const row of open) {
      const key = spanKey(row.provider, row.snapshot);
      if (live.delete(key)) {
        if (heartbeat) this.db.run("UPDATE snapshot_usage SET ended_at = ? WHERE id = ?", now, row.id);
      } else this.db.run("UPDATE snapshot_usage SET ended_at = ?, open = 0 WHERE id = ?", now, row.id);
    }
    for (const span of live.values()) {
      this.db.run(
        "INSERT INTO snapshot_usage (provider, kind, snapshot, size, vm_id, started_at, ended_at, open) VALUES (?, ?, ?, ?, ?, ?, ?, 1)",
        span.provider, span.kind, span.snapshot, span.size, span.vmId, span.startedAt, now,
      );
    }
  }

  /** VM intervals overlapping `from` to `to`, clipped to it. Open ones run to `now`. */
  intervals(from: number, to: number, now = Date.now()): VmInterval[] {
    const rows = this.db.all<Omit<VmInterval, "repos"> & { repos: string; open: number }>(
      `SELECT vm_id AS vmId, name, provider, size, state, repos, hourly, machine, started_at AS startedAt, ended_at AS endedAt, open
         FROM vm_usage WHERE started_at < ?2 AND (open = 1 OR ended_at > ?1) ORDER BY started_at, id`,
      from, to,
    );
    return rows.flatMap(({ open, repos, ...row }) => {
      const span = clip(row.startedAt, open ? now : row.endedAt, from, to);
      return span ? [{ ...row, ...span, repos: JSON.parse(repos) as string[] }] : [];
    });
  }

  /** Snapshot spans overlapping `from` to `to`, clipped to it. Open ones run to `now`. */
  snapshotSpans(from: number, to: number, now = Date.now()): SnapshotSpan[] {
    const rows = this.db.all<SnapshotSpan & { open: number }>(
      `SELECT provider, kind, snapshot, size, vm_id AS vmId, started_at AS startedAt, ended_at AS endedAt, open
         FROM snapshot_usage WHERE started_at < ?2 AND (open = 1 OR ended_at > ?1) ORDER BY started_at, id`,
      from, to,
    );
    return rows.flatMap(({ open, ...row }) => {
      const span = clip(row.startedAt, open ? now : row.endedAt, from, to);
      return span ? [{ ...row, ...span }] : [];
    });
  }

  /** Usage and estimated costs from `from` to `to`, which ends at `now` at the latest. Only the hub knows thread titles. */
  report(from: number, until: number, now = Date.now()): Omit<UsageReport, "threads" | "elsewhere"> & { threads: Omit<ThreadUsage, "title">[] } {
    const to = Math.min(until, now);
    const intervals = this.intervals(from, to, now);

    const vms = new Map<string, { name: string; provider: PastProviderId; size: VmSize; machine: string | null; awakeMs: number; asleepMs: number; repos: Set<string>; estimates: Estimate[] }>();
    for (const interval of intervals) {
      const length = interval.endedAt - interval.startedAt;
      const vm = vms.get(interval.vmId) ?? { name: interval.name, provider: interval.provider, size: interval.size, machine: null, awakeMs: 0, asleepMs: 0, repos: new Set(), estimates: [] };
      vms.set(interval.vmId, vm);
      vm.name = interval.name;
      // The latest machine, as an AWS VM can claim another instance after its first is released.
      vm.machine = interval.machine ?? vm.machine;
      // And the latest size, as a VM can wake with more memory (see Fleet.wakeSize).
      vm.size = interval.size;
      const asleep = interval.state === "asleep";
      vm.estimates.push(intervalCost(interval, asleep ? 0 : length, asleep ? length : 0));
      if (asleep) vm.asleepMs += length;
      else vm.awakeMs += length;
      for (const url of interval.repos) vm.repos.add(githubName(url) ?? url);
    }

    const vmUsage = [...vms].map(([vmId, { estimates, repos: _, ...vm }]) => ({
      vmId,
      ...vm,
      sizeLabel: machineLabel(vm),
      deleted: !this.store.vm(vmId),
      estimate: combine(estimates),
    }));

    // Each VM's cost in equal parts, one per turn, or one per repository it held when it ran none.
    const turns = Map.groupBy(this.store.turns(from, to), (turn) => turn.vmId);
    const repos = new Map<string | null, { awakeMs: number; vms: Set<string>; estimates: Estimate[] }>();
    const threads = new Map<string, { repo: string | null; turns: number; estimates: Estimate[] }>();
    for (const { vmId, awakeMs, estimate } of vmUsage) {
      const ran = (turns.get(vmId) ?? []).map(({ threadId, repo }) => ({ threadId, repo: repo && (githubName(repo) ?? repo) }));
      const held = [...vms.get(vmId)!.repos];
      const parts = ran.length ? ran.map((turn) => turn.repo) : held.length ? held : [null];
      const part = { amount: estimate.amount / parts.length, partial: estimate.partial };
      for (const repo of parts) {
        const entry = repos.get(repo) ?? { awakeMs: 0, vms: new Set(), estimates: [] };
        entry.awakeMs += awakeMs / parts.length;
        entry.vms.add(vmId);
        entry.estimates.push(part);
        repos.set(repo, entry);
      }
      for (const { threadId, repo } of ran) {
        const entry = threads.get(threadId) ?? { repo, turns: 0, estimates: [] };
        entry.turns++;
        entry.estimates.push(part);
        threads.set(threadId, entry);
      }
    }

    const providers = [...new Set<PastProviderId>([...providerIds, ...vmUsage.map((vm) => vm.provider)])].flatMap((provider) => {
      const own = vmUsage.filter((vm) => vm.provider === provider);
      if (!own.length) return [];
      return [{
        provider,
        awakeMs: sum(own.map((vm) => vm.awakeMs)),
        asleepMs: sum(own.map((vm) => vm.asleepMs)),
        estimate: combine(own.map((vm) => vm.estimate)),
      }];
    });

    const snapshots = new Map<string, SnapshotUsage & { names: Set<string> }>();
    for (const span of this.snapshotSpans(from, to, now)) {
      const key = `${span.provider}:${span.kind}`;
      const entry = snapshots.get(key) ?? { provider: span.provider, kind: span.kind, count: 0, heldMs: 0, names: new Set() };
      entry.names.add(span.snapshot);
      entry.count = entry.names.size;
      entry.heldMs += span.endedAt - span.startedAt;
      snapshots.set(key, entry);
    }

    return {
      from,
      to,
      prices: providerIds.map(pricing),
      providers,
      vms: vmUsage.sort((a, b) => b.awakeMs - a.awakeMs),
      repos: [...repos]
        .map(([repo, entry]) => ({ repo, awakeMs: entry.awakeMs, vms: entry.vms.size, estimate: combine(entry.estimates) }))
        .sort((a, b) => b.estimate.amount - a.estimate.amount || b.awakeMs - a.awakeMs),
      threads: [...threads]
        .map(([threadId, { estimates, ...entry }]) => ({ threadId, ...entry, estimate: combine(estimates) }))
        .sort((a, b) => b.estimate.amount - a.estimate.amount || b.turns - a.turns)
        .slice(0, 10),
      snapshots: [...snapshots.values()].map(({ names, ...entry }) => entry),
      total: combine(providers.map((provider) => provider.estimate)),
    };
  }
}

/**
 * What the VMs' hours would cost on whichever of `added` saves the most. A VM whose own cost is only partly known
 * counts at the part that is, so the saving is never overstated.
 */
export function hoursElsewhere(vms: VmUsage[], added: ProviderId[]): HoursElsewhere | null {
  const options = added.filter(comparable).map((provider): HoursElsewhere => {
    const moved = vms.flatMap((vm) => {
      if (vm.provider === provider || !comparable(vm.provider) || !hasSize(provider, vm.size)) return [];
      const there = estimate(provider, vm.size, vm.awakeMs, vm.asleepMs);
      return there.partial ? [] : [{ vm, there: there.amount }];
    });
    return { provider, vms: moved.length, current: combine(moved.map(({ vm }) => vm.estimate)), there: sum(moved.map((entry) => entry.there)) };
  });
  const saving = (option: HoursElsewhere) => option.current.amount - option.there;
  const best = options.sort((a, b) => saving(b) - saving(a))[0];
  return best && saving(best) >= 0.01 ? best : null;
}

function clip(startedAt: number, endedAt: number, from: number, to: number) {
  const start = Math.max(startedAt, from);
  const end = Math.min(endedAt, to);
  return end > start ? { startedAt: start, endedAt: end } : null;
}

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

const combine = (estimates: Estimate[]): Estimate => ({
  amount: sum(estimates.map((entry) => entry.amount)),
  partial: estimates.some((entry) => entry.partial),
});
