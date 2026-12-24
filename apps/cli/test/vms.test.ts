import { afterAll, beforeAll, expect, test } from "bun:test";
import type { DeviceVm } from "@vmbridge/contracts";
import { table } from "../src/vms.ts";
import { localBridge } from "./local-bridge.ts";

let bridge: Awaited<ReturnType<typeof localBridge>>;
beforeAll(async () => {
  bridge = await localBridge();
}, 60_000);
afterAll(() => bridge.stop(), 60_000);

/** Makes a VM. `machine` is its ID at the provider. */
async function make() {
  const { out } = await bridge.vb(["new", "--json"]);
  const vm = JSON.parse(out) as DeviceVm;
  return { ...vm, machine: vm.sandboxId! };
}

test("lists, sleeps, wakes and deletes a VM by its name or ID", async () => {
  expect(await bridge.vb(["ls", "--json"])).toEqual({ out: "[]\n", err: "", code: 0 });
  const { id, name, machine } = await make();
  const { out } = await bridge.vb(["ls"]);
  expect(out.split("\n")[0]).toMatch(/^NAME +STATE +PROVIDER +SIZE +REPOSITORIES +ID$/);
  expect(out).toContain(`${name}  online  boxd      2 vCPU, 8 GB  -             ${id}`);

  expect(await bridge.vb(["sleep", name])).toEqual({ out: `${name} is asleep.\n`, err: "", code: 0 });
  const woken = await bridge.vb(["wake", id, "--json"]);
  expect(woken).toMatchObject({ err: "", code: 0 });
  expect(JSON.parse(woken.out)).toMatchObject({ id, name, state: "ready", projects: [] });

  expect(await bridge.vb(["rm", name])).toEqual({ out: "", err: `Add --yes to delete ${name} without being asked.\n`, code: 1 });
  expect(await bridge.vb(["rm", name, "--yes"])).toEqual({ out: `Deleted ${name}.\n`, err: "", code: 0 });
  expect(bridge.vms.events).toEqual([`create ${machine}`, `sleep ${machine}`, `wake ${machine}`, `destroy ${machine}`]);
  expect((await bridge.vb(["ls"])).out).toBe("No VMs yet. Make one with `vb new`.\n");
}, 30_000);

test("does not sleep or delete a VM something runs on, and names it, unless forced", async () => {
  const { name, machine } = await make();
  bridge.vms.threads.set(machine, [
    { id: "t1", title: "Fix login", status: "running", activeRunId: "r1" },
    // Its turn ended, but the build it waits for goes on.
    { id: "t2", title: "Long build", status: "completed", pendingBackgroundTasks: [{}] },
    { id: "t3", title: "Finished", status: "completed" },
  ]);
  const refused = (action: string) => ({ out: "", err: `"Fix login" and "Long build" are still running on ${name}. Add --force to ${action} anyway.\n`, code: 1 });
  expect(await bridge.vb(["sleep", name, "--json"])).toEqual(refused("put it to sleep"));
  expect(await bridge.vb(["rm", name, "--yes"])).toEqual(refused("delete it"));
  expect(bridge.vms.events).not.toContain(`sleep ${machine}`);

  expect(await bridge.vb(["sleep", name, "--force"])).toMatchObject({ code: 0 });
  // Asleep, nothing runs there, whatever its threads said last.
  expect(await bridge.vb(["rm", name, "--yes"])).toMatchObject({ code: 0 });
  expect(bridge.vms.events.slice(-2)).toEqual([`sleep ${machine}`, `destroy ${machine}`]);
}, 30_000);

test("says why a VM did not wake, here and in the dashboard", async () => {
  const { id, name } = await make();
  await bridge.vb(["sleep", name]);
  bridge.vms.faults.wake = new Error("No machine is free");
  const failed = await bridge.vb(["wake", name, "--json"]);
  bridge.vms.faults.wake = null;
  expect(failed).toMatchObject({ out: "", code: 1 });
  expect(failed.err).toStartWith("No machine is free");

  await bridge.vb(["sleep", name]);
  bridge.settings.set("budget", { monthlyUsd: 0, stopAtLimit: true });
  const spent = "VM Bridge reached this month's budget";
  for (const command of [["wake", name], ["new"]]) {
    const { out, err, code } = await bridge.vb(command);
    expect({ out, code }).toEqual({ out: "", code: 1 });
    expect(err).toStartWith(spent);
  }
  const answer = await bridge.dashboard(`/vms/${id}/wake`, {});
  expect(answer.ok).toBe(false);
  expect(((await answer.json()) as { error: string }).error).toStartWith(spent);
  bridge.settings.set("budget", { monthlyUsd: null, stopAtLimit: false });
}, 30_000);

test("refuses a name two VMs have, a VM that is not there and a request without a token", async () => {
  const [first, second] = [await make(), await make()];
  bridge.db.run("UPDATE vms SET name = 'twin' WHERE id IN (?, ?)", [first.id, second.id]);
  expect(await bridge.vb(["rm", "twin", "--yes"])).toEqual({ out: "", err: `2 VMs are named twin. Use the ID of one: ${first.id}, ${second.id}.\n`, code: 1 });
  expect(await bridge.vb(["sleep", first.id])).toMatchObject({ out: "twin is asleep.\n", code: 0 });
  expect(await bridge.vb(["wake", "nobody"])).toEqual({ out: "", err: "There is no VM nobody. `vb ls` lists them.\n", code: 1 });
  expect((await fetch(`${bridge.origin()}/api/vmbridge/vms/${second.id}`, { method: "DELETE" })).status).toBe(401);
}, 30_000);

test("an unknown command says so in one line", async () => {
  expect(await bridge.vb(["lst"])).toEqual({ out: "", err: "Unknown command: vmbridge lst. Run vmbridge --help.\n", code: 1 });
}, 30_000);

test("a table keeps its columns with wide characters, and prints no control characters", () => {
  expect(table([["NAME", "ID"], ["日本", "1"], ["a\x1b[2Jb", "2"]])).toEqual(["NAME   ID", "日本   1", "a[2Jb  2"]);
});
