import type { Budget } from "./budget.ts";
import type { BoatSignIn } from "./providers/boat-sign-in.ts";
import type { Fleet } from "./fleet.ts";
import type { Hub } from "./gateway/hub.ts";
import type { LinkedTasks } from "./gateway/linked-tasks.ts";
import type { Traffic } from "./traffic.ts";
import { heartbeatMs, type Usage } from "./usage.ts";
import type { OpenCodeSessions } from "./vm/opencode-sessions.ts";
import type { Stats } from "./vm/stats.ts";
import type { Watch } from "./watch/watch.ts";

/** Work repeated on a schedule. Bun runs each on a timer (bun/jobs.ts); a Durable Object would run them from alarms. */
export interface Job {
  name: string;
  everyMs: number;
  run(): Promise<void>;
}

/** VM Bridge's periodic work. Each run handles its own failures. */
export function bridgeJobs(deps: { hub: Hub; linkedTasks: LinkedTasks; fleet: Fleet; boat: BoatSignIn; stats: Stats; openCodeSessions: OpenCodeSessions; usage: Usage; budget: Budget; traffic: Traffic; watch: Watch }): Job[] {
  const { hub, linkedTasks, fleet, boat, stats, openCodeSessions, usage, budget, traffic, watch } = deps;
  let budgetLevel = budget.status().level;
  return [
    {
      name: "idle sweep",
      everyMs: 15_000,
      run: () =>
        hub.sweep().catch((error) => {
          traffic.record({ kind: "system", operation: "idle sweep", status: "error", reason: error instanceof Error ? error.message : String(error) });
        }),
    },
    { name: "linked tasks", everyMs: 15_000, run: () => linkedTasks.watch() },
    // Cheap unless a VM waits for a machine: each second, so the first tries come close to 5 seconds apart.
    { name: "retry waiting VMs", everyMs: 1_000, run: async () => fleet.retryWaiting() },
    // Finds machines started outside VM Bridge, and VMs waiting for one whose machine runs, within half a minute.
    {
      name: "watch machines",
      everyMs: 30_000,
      run: () =>
        fleet.watchMachines().catch((error) => {
          traffic.record({ kind: "system", operation: "watch machines", status: "error", reason: error instanceof Error ? error.message : String(error) });
        }),
    },
    // AWS warns two minutes before it takes a spot instance back. Looking every 15 seconds leaves most of that to save in.
    {
      name: "watch reclaims",
      everyMs: 15_000,
      run: () =>
        fleet.watchReclaims().catch((error) => {
          traffic.record({ kind: "system", operation: "watch reclaims", status: "error", reason: error instanceof Error ? error.message : String(error) });
        }),
    },
    // Thread images kept for sleeping VMs that no device asked for in a day, and uploads past their day.
    {
      name: "clear kept files",
      everyMs: 60 * 60_000,
      run: async () => {
        hub.images.sweep();
        hub.attachments.sweep();
      },
    },
    { name: "Codex sign-in refresh", everyMs: 60 * 60_000, run: () => fleet.syncCodexAuth().catch(() => {}) },
    // A new T3 release reaches the base snapshots within the hour, and awake VMs once nothing runs on them.
    { name: "T3 update check", everyMs: 60 * 60_000, run: () => fleet.checkT3() },
    { name: "model list check", everyMs: 60 * 60_000, run: () => hub.checkModels() },
    // Hourly, so a restart never pushes it far past a day. It refreshes only a connection left unused for a day.
    {
      name: "Boat sign-in refresh",
      everyMs: 60 * 60_000,
      run: () =>
        boat.keepFresh().catch((error) => {
          traffic.record({ kind: "system", operation: "Boat sign-in refresh", status: "error", reason: error instanceof Error ? error.message : String(error) });
        }),
    },
    // Often enough for the dashboard's high memory warning; opening a VM's details reads it right away.
    { name: "VM stats", everyMs: 30_000, run: () => stats.sampleAll().catch(() => {}) },
    { name: "OpenCode sessions", everyMs: 15_000, run: () => openCodeSessions.refreshAll().catch(() => {}) },
    {
      name: "usage heartbeat",
      everyMs: heartbeatMs,
      run: async () => {
        usage.sync(Date.now(), true);
        // Spend grows while VMs are awake with nothing else changing, so the dashboard's budget banner needs a nudge.
        const level = budget.status().level;
        if (level === budgetLevel) return;
        budgetLevel = level;
        fleet.emit("changed");
      },
    },
    // Follows VM Bridge's address, such as a quick tunnel's new one, into the watch links VMs have.
    { name: "watch links", everyMs: 30_000, run: () => watch.refresh() },
  ];
}
