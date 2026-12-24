import type { Hub } from "./hub.ts";
import type { PeerRoutes } from "./peer-links.ts";
import { pendingTasks, type LinkedTask, type Projection, type Row } from "./types.ts";

/** Wakes per task. More than one, as a wake can fail. Bounded, as T3 on the VM may be unable to settle the task. */
const maxWakes = 3;

/**
 * Tasks a VM's agents gave to agents on linked machines. T3 on the VM asks the other machine for the result, so nothing
 * tells a VM that is away that its task ended. VM Bridge asks in its place, over the links it relays, and wakes the VM:
 * T3 there then takes the result and goes on with the thread. It cannot ask over a link the VM opened directly, so those
 * keep the VM awake until the task ends.
 */
export class LinkedTasks {
  /** The open tasks of each VM that is away, read once from its saved threads. */
  private readonly away = new Map<string, LinkedTask[]>();
  private readonly wakes = new Map<string, number>();

  constructor(
    private readonly hub: Hub,
    private readonly routes?: PeerRoutes,
  ) {
    hub.on("awake", (vmId) => this.away.delete(vmId));
    hub.on("offline", (vmId) => this.away.delete(vmId));
  }

  private open(vmId: string, threads: Row[]): LinkedTask[] {
    return threads.flatMap((thread) => {
      // A task on this VM names its thread. The row does not say which machine runs one without, so its saved copy does.
      if (!pendingTasks(thread).some((task) => task.kind === "subagent" && !task.childThreadId)) return [];
      const subagents = this.hub.store.projection<Projection>(thread.id, vmId)?.subagents ?? [];
      return subagents.flatMap(({ remoteChild, completedAt }) => (remoteChild && !completedAt ? [remoteChild] : []));
    });
  }

  /** Whether an awake VM waits for a task only it can follow. */
  holds(vmId: string, threads: Row[]) {
    return this.open(vmId, threads).some((task) => !this.routes?.relays(vmId, task.environmentId));
  }

  /** Wakes each VM that is away and has a task that ended on a linked machine. */
  async watch() {
    const { store, fleet, traffic } = this.hub;
    for (const { id, state, provider, distrustedAt } of store.vms()) {
      if (distrustedAt !== null || fleet.reserved(id)) continue;
      // The fleet already brings back a VM that waits for its provider to have a machine for it.
      if (state !== "sleeping" && (state !== "error" || fleet.waitingForMachine(id))) continue;
      if (fleet.refusal(provider)) continue;
      const tasks = this.away.get(id) ?? this.open(id, this.hub.vmThreads(id));
      this.away.set(id, tasks);
      for (const task of tasks) {
        const key = JSON.stringify([id, task.threadId, task.runId]);
        const wakes = this.wakes.get(key) ?? 0;
        if (wakes >= maxWakes || !(await this.routes?.settled(id, task))) continue;
        this.wakes.set(key, wakes + 1);
        traffic.record({ kind: "system", operation: "Waking VM: its task on a linked machine ended", vmId: id });
        void fleet.ensure(id).catch(() => {});
        break;
      }
    }
  }
}
