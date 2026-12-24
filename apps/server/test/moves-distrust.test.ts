import { afterEach, describe, expect, test } from "bun:test";
import { saveEnvVars } from "../src/settings.ts";
import { cleanUp, digest, movingVm, sendMessage, steps, until } from "./move-rig.ts";

afterEach(cleanUp);

const later = () => Date.now() + 60 * 60_000;

describe("a VM marked as not trusted", () => {
  for (const { step, at, stopped } of steps) {
    test(`while ${step} for its move gets only the stop, and its copy goes`, async () => {
      const { bridge, cloud, vmId, name, machine } = await movingVm();
      const { fleet, hub, moves, store } = bridge;
      const files = digest(machine.path("workspace/app"));
      let marked: Promise<void> | undefined;
      const asked: string[] = [];
      bridge.life.before = async (next) => {
        if (marked) asked.push(next.what);
        else if (at(next)) marked = fleet.distrust(vmId);
      };
      await moves.start(vmId, { provider: "daytona" });
      await moves.settled();
      await marked;
      await until(() => cloud.machines.size === 1 && store.vms().length === 1, "the copy to go");
      expect(asked.filter((what) => what.startsWith("boxd"))).toEqual(["boxd connect", "boxd sleep"]);
      expect(store.vm(vmId)).toMatchObject({ provider: "boxd", sandboxId: machine.id, state: "sleeping", distrustedAt: expect.any(Number) });
      expect([machine.state, moves.status(vmId)]).toEqual(["paused", null]);
      expect(digest(machine.path("workspace/app"))).toBe(files);
      // Its threads said that messages go out once it has moved.
      const said = JSON.stringify(hub.sleepingProjection("t1", vmId));
      expect(said).not.toContain("Moving to");
      if (stopped) expect(said).toContain(`${name} is marked as not trusted`);
      expect(sendMessage(bridge, "after")).toBe(false);
    }, 90_000);
  }

  test("cannot move, and the files of a move that waits for agents never leave it", async () => {
    const { bridge, vmId, name, machinesOn } = await movingVm();
    const { fleet, moves, store } = bridge;
    const release = fleet.lease(vmId);
    await moves.start(vmId, { provider: "daytona" });
    await until(() => moves.status(vmId)?.step === "waiting", "the move to wait");
    await fleet.distrust(vmId);
    release();
    await moves.settled();
    expect([machinesOn("daytona"), moves.status(vmId), store.vm(vmId)?.state]).toEqual([[], null, "sleeping"]);
    await expect(moves.start(vmId, { provider: "daytona" })).rejects.toThrow(`${name} is marked as not trusted`);
  }, 60_000);
});

test("the old VM of a move is marked with the VM that has its work, held the same, and stays cut off once that one is deleted", async () => {
  const { bridge, vmId, machine, machinesOn } = await movingVm("aws");
  const { fleet, hub, moves, secrets, settings, store } = bridge;
  saveEnvVars(secrets, { SHOP_KEY: "shop-secret" });
  await fleet.shareCredentials();
  const before = store.given(vmId);
  // Changed before the move, so only the old machine had the first value.
  saveEnvVars(secrets, { SHOP_KEY: "shop-secret-2" });
  settings.set("defaultProvider", "daytona");
  await moves.start(vmId, { provider: "daytona" });
  await moves.settled();
  const old = store.vms().find((vm) => vm.movedTo === vmId)!;
  expect(before).toHaveLength(1);
  for (const id of [vmId, old.id]) expect(store.given(id).map(({ name }) => name)).toEqual(["SHOP_KEY", "SHOP_KEY"]);

  await fleet.distrust(vmId);
  await until(() => store.vm(old.id)?.distrustedAt !== null, "the old VM to be marked");
  expect([machinesOn("daytona")[0]!.state, machine.state]).toEqual(["stopped", "stopped"]);
  // Started at the provider: stopped, not used and not deleted.
  machine.state = "running";
  await fleet.watchMachines(later());
  await until(() => machine.state === "stopped", "the old VM to be stopped again");

  fleet.trust(vmId);
  expect(store.vms().map((vm) => vm.distrustedAt)).toEqual([null, null]);
  await fleet.distrust(vmId);
  await hub.deleteVm(vmId);
  expect(store.vms()).toMatchObject([{ id: old.id, movedTo: null, distrustedAt: expect.any(Number) }]);
  await expect(fleet.ensure(old.id)).rejects.toThrow("is marked as not trusted");
  expect<string>(machine.state).toBe("stopped");
}, 60_000);
