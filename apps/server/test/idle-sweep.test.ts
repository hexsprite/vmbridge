import { EventEmitter } from "node:events";
import { expect, test } from "bun:test";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { Fleet } from "../src/fleet.ts";
import { Hub } from "../src/gateway/hub.ts";
import type { Shell } from "../src/gateway/types.ts";
import { Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import type { Traffic } from "../src/traffic.ts";
import type { Backend } from "../src/vm/backend.ts";
import { testEncryption } from "./key.ts";

const idle: Shell = { threads: [{ id: "t1", status: "idle" }] };

/** Awake VMs, idle since long ago. `read` answers each VM's idle check. */
function setup(ids: string[], read: (vmId: string) => Promise<Shell>) {
  const store = new Store(openDatabase(":memory:"), testEncryption);
  for (const id of ids) store.insertVm({ id, provider: "boxd", name: id, size: "2x8", state: "ready", createdAt: 0 });
  const recorded: Parameters<Traffic["record"]>[0][] = [];
  const traffic = { record: (event: Parameters<Traffic["record"]>[0]) => void recorded.push(event) } as unknown as Traffic;
  const connected = new Map(ids.map((id) => [id, { json: () => read(id) } as unknown as Backend]));
  const slept: string[] = [];
  const fleet = Object.assign(new EventEmitter(), {
    connected: () => [...connected.keys()],
    backend: (id: string) => connected.get(id),
    leased: () => false,
    writingCredentials: () => false,
    shareCredentials: async () => {},
    moving: () => null,
    reserved: () => null,
    ending: async () => false,
    stale: () => false,
    t3Update: () => null,
    openCodeBusy: async () => false,
    idleMinutes: () => 5,
    sleep: async (id: string) => {
      connected.delete(id);
      slept.push(id);
    },
  }) as unknown as Fleet;
  const hub = new Hub(store, new Settings(store.db), fleet, traffic, { get: () => null, lastDisk: () => null });
  const logged = () => recorded.filter((event) => event.status === "error").map(({ operation, vmId, reason }) => ({ operation, vmId, reason }));
  return { hub, fleet, slept, logged, connected };
}

test("a VM that does not answer holds none of the others up, stays connected, and is logged once until it answers", async () => {
  let give: (error: Error) => void = () => {};
  let silent = true;
  const { hub, fleet, slept, logged, connected } = setup(["frozen", "vm2", "vm3"], (vmId) => {
    if (vmId !== "frozen") return Promise.resolve(idle);
    // Busy when it does answer, so it stays awake.
    return silent ? new Promise((_, reject) => (give = reject)) : Promise.resolve({ threads: [{ id: "t2", status: "running" }] });
  });
  Object.assign(fleet, { touch: () => {}, keepAlive: async () => {} });
  const failure = { operation: "Idle check failed", vmId: "frozen", reason: "It did not answer." };

  const first = hub.sweep();
  await Bun.sleep(5);
  expect(slept).toEqual(["vm2", "vm3"]);
  give(new Error("It did not answer."));
  await first;
  expect(logged()).toEqual([failure]);

  const sweep = async () => {
    const running = hub.sweep();
    await Bun.sleep(1);
    give(new Error("It did not answer."));
    await running;
  };
  await sweep();
  expect(logged()).toEqual([failure]);
  silent = false;
  await sweep();
  silent = true;
  await sweep();
  expect(logged()).toEqual([failure, failure]);
  expect([...connected.keys()]).toEqual(["frozen"]);
  expect(slept).toEqual(["vm2", "vm3"]);
});

test("VMs are checked a few at a time, and one whose check breaks does not end the sweep", async () => {
  const ids = Array.from({ length: 10 }, (_, index) => `vm${index}`);
  let checking = 0;
  let most = 0;
  const { hub, fleet, slept, logged } = setup(ids, async () => {
    most = Math.max(most, ++checking);
    await Bun.sleep(2);
    checking--;
    return idle;
  });
  fleet.openCodeBusy = async (vmId) => {
    if (vmId === "vm0") throw new Error("broken");
    return false;
  };
  await hub.sweep();
  expect(most).toBe(4);
  expect(slept.sort()).toEqual(ids.slice(1));
  expect(logged()).toEqual([{ operation: "idle sweep", vmId: "vm0", reason: "broken" }]);
});
