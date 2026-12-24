import type { Budget } from "./budget.ts";
import type { BoatSignIn } from "./providers/boat-sign-in.ts";
import { watchRunningMs, type Fleet } from "./fleet.ts";
import type { Hub } from "./gateway/hub.ts";
import type { LinkedTasks } from "./gateway/linked-tasks.ts";
import type { Traffic } from "./traffic.ts";
import { heartbeatMs, type Usage } from "./usage.ts";
import type { VmFacts } from "./vm/facts.ts";
import type { OpenCodeSessions } from "./vm/opencode-sessions.ts";
import type { Stats } from "./vm/stats.ts";

/** Work repeated on a schedule. Bun runs each on a timer (bun/jobs.ts); a Durable Object would run them from alarms. */
export interface Job {
  name: string;
  everyMs: number;
  run(): Promise<void>;
}

/** VM Bridge's periodic work. Each run handles its own failures. */
export function bridgeJobs(deps: { hub: Hub; linkedTasks: LinkedTasks; fleet: Fleet; boat: BoatSignIn; stats: Stats; openCodeSessions: OpenCodeSessions; usage: Usage; budget: Budget; facts: VmFacts; traffic: Traffic }): Job[] {
  const { hub, linkedTasks, fleet, boat, stats, openCodeSessions, usage, budget, facts, traffic } = deps;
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
    { name: "delete temporary VMs", everyMs: 15_000, run: async () => fleet.deleteExpired() },
    // Requests kept for a VM that failed to wake or could not take them yet.
    { name: "webhook requests", everyMs: 15_000, run: () => hub.webhooks.deliverWaiting() },
    { name: "linked tasks", everyMs: 15_000, run: () => linkedTasks.watch() },
    // Cheap unless a VM waits for a machine: each second, so the first tries come close to 5 seconds apart.
    { name: "retry waiting VMs", everyMs: 1_000, run: async () => fleet.retryWaiting() },
    // One small query once every saved thread is encrypted, which is after the first minutes on this version.
    { name: "encrypt saved threads", everyMs: 1_000, run: async () => hub.store.sealProjections() },
    // Finds machines started outside VM Bridge, and VMs waiting for one whose machine runs, within half a minute.
    {
      name: "watch machines",
      everyMs: 30_000,
      run: () =>
        fleet.watchMachines().catch((error) => {
          traffic.record({ kind: "system", operation: "watch machines", status: "error", reason: error instanceof Error ? error.message : String(error) });
        }),
    },
    { name: "watch running VMs", everyMs: watchRunningMs, run: () => fleet.watchRunning() },
    // Asks a provider only in the minutes after a create there failed.
    { name: "clear failed creates", everyMs: 60_000, run: () => fleet.clearFailedCreates() },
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
    { name: "leftover VMs", everyMs: 60 * 60_000, run: () => fleet.reconcileSleeping() },
    { name: "Codex sign-in refresh", everyMs: 60 * 60_000, run: () => fleet.syncCodexAuth().catch(() => {}) },
    // Tokens from a GitHub App last an hour and are replaced 20 minutes early. Each run asks GitHub only for those due.
    { name: "GitHub App tokens", everyMs: 60_000, run: () => fleet.renewGitHubTokens() },
    // A T3 release that turned 3 days old reaches the base snapshots within the hour, and each VM just before it next sleeps.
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
    {
      name: "VM stats",
      everyMs: 30_000,
      run: async () => {
        await stats.sampleAll().catch(() => {});
        hub.recordMemory();
      },
    },
    { name: "OpenCode sessions", everyMs: 15_000, run: () => openCodeSessions.refreshAll().catch(() => {}) },
    // A changed setting, and what is left of the budget, reach agents within a minute.
    { name: "VM facts", everyMs: 60_000, run: () => facts.refresh() },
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
  ];
}
