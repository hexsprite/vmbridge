// What a sleep would stop on a VM, and the sleeps a person asks for that wait for it or are refused.
import { mayBeAwake } from "../fleet.ts";
import type { Store, VmRow } from "../store.ts";
import { describeOpenCodeSessions, type OpenCodeSessions } from "../vm/opencode-sessions.ts";
import type { Commands } from "./exec.ts";
import type { Hub } from "./hub.ts";
import { hasLiveWork, inBackground, str, threadsOf, type Row, type Shell } from "./types.ts";

export interface SleepDeps {
  store: Store;
  hub: Hub;
  openCodeSessions: Pick<OpenCodeSessions, "get">;
  commands: Pick<Commands, "on">;
}

/** Titles of the threads that run. One that waits for a background task counts too: a sleep would end that task. */
const titlesOf = (threads: Row[]) =>
  threads.filter((thread) => hasLiveWork({ threads: [thread] }) || inBackground(thread)).map((thread) => str(thread.title) ?? "Untitled");

/** Titles of what runs on a VM, which a sleep or delete would cut off. */
export async function runningOn({ store, hub, openCodeSessions, commands }: SleepDeps, vm: VmRow): Promise<string[]> {
  const { fleet } = hub;
  if (!mayBeAwake(vm) && !fleet.machineReady(vm.id)) return [];
  const backend = fleet.backend(vm.id);
  const [shell, openCodeBusy] = await Promise.all([
    backend?.json<Shell>("/api/orchestration/shell").catch(() => null),
    backend && fleet.openCodeBusy(vm.id),
  ]);
  // What the VM last reported stands in for one that does not answer now.
  const running = titlesOf(shell ? threadsOf(shell) : hub.vmThreads(vm.id));
  const openCode = describeOpenCodeSessions(openCodeSessions.get(vm.id), vm.id, store)
    .filter((session) => session.activity.state === "working")
    .map((session) => session.title);
  // Its sessions are read only every few seconds, so OpenCode itself says whether any agent runs now.
  if (openCodeBusy ?? openCode.length) running.push(...(openCode.length ? openCode : ["OpenCode"]));
  return [...running, ...commands.on(vm.id)];
}

/**
 * Puts a VM to sleep unless something runs on it. Looked at again as the VM is taken away, as an agent can start while
 * its threads are saved. Returns what runs, and nothing once the VM sleeps.
 */
export async function sleepUnlessRunning(deps: SleepDeps, vmId: string): Promise<string[]> {
  const { store, hub } = deps;
  const { fleet } = hub;
  fleet.checkMoving(vmId);
  const other = ["A command or request"];
  const look = async () => {
    const vm = store.vm(vmId);
    const running = vm ? await runningOn(deps, vm) : [];
    return running.length === 0 && fleet.leased(vmId) ? other : running;
  };
  let running = await look();
  if (running.length > 0) return running;
  await Promise.all([hub.saveBeforeSleep(vmId), hub.keepFiles(vmId)]);
  await fleet.sleep(vmId, fleet.backend(vmId) && (async () => (running = await look()).length === 0));
  // A request that arrived right after that look also keeps it awake.
  return running.length === 0 && fleet.backend(vmId) ? other : running;
}

/** Restarts T3 on a VM unless a thread runs in it. Returns those that do, and nothing once T3 is back. */
export async function restartUnlessRunning({ hub }: SleepDeps, vmId: string): Promise<string[]> {
  const shell = await hub.fleet.backend(vmId)?.json<Shell>("/api/orchestration/shell").catch(() => null);
  const running = titlesOf(shell ? threadsOf(shell) : hub.vmThreads(vmId));
  if (running.length === 0) await hub.fleet.restartNow(vmId);
  return running;
}

/** Puts a VM to sleep now or, while something runs on it, leaves that to the first idle sweep that finds nothing does. */
export async function sleepWhenDone(deps: SleepDeps, vmId: string): Promise<string[]> {
  const { store, hub } = deps;
  const running = await sleepUnlessRunning(deps, vmId);
  // Without a connection there is no telling when its work is done.
  if (running.length === 0 || !hub.fleet.backend(vmId)) return running;
  store.updateVm(vmId, { sleepWhenDone: true });
  hub.fleet.emit("changed");
  return [];
}
