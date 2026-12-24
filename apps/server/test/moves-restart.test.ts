import { afterEach, describe, expect, test } from "bun:test";
import { cleanUp, digest, expectAsBefore, expectWork, journal, movingVm, sendMessage, steps, type TestBridge } from "./move-rig.ts";

afterEach(cleanUp);

describe("a restart of VM Bridge", () => {
  for (const { step, at, stopped } of steps) {
    test(`while ${step} puts the old VM back in use and leaves no new one behind`, async () => {
      const rig = await movingVm();
      const { vmId } = rig;
      const files = digest(rig.machine.path("workspace/app"));
      const crashed = Promise.withResolvers<TestBridge>();
      let held = false;
      rig.bridge.life.before = async (asked) => {
        if (rig.bridge.life.dead || !at(asked)) return;
        // Sent just before, to the VM that was moving.
        held = sendMessage(rig.bridge, "sent before the crash");
        crashed.resolve(rig.crash(rig.bridge));
      };
      await rig.bridge.moves.start(vmId, { provider: "daytona" });
      const bridge = await crashed.promise;
      void bridge.fleet.resume();
      await bridge.moves.resume();
      expect(bridge.moves.status(vmId)).toMatchObject({ step: "failed", note: expect.stringContaining("VM Bridge restarted") });
      await expectAsBefore({ bridge, rig, files, stopped });
      expect(held).toBe(stopped);
      expect(journal(rig.machine).filter((line) => line === "message sent before the crash")).toHaveLength(held ? 1 : 0);
    }, 90_000);
  }

  test("right after the exchange finishes the move", async () => {
    const rig = await movingVm();
    const { vmId, machine, machinesOn } = rig;
    const crashed = Promise.withResolvers<TestBridge>();
    const update = rig.bridge.fleet.swapMachines.bind(rig.bridge.fleet);
    rig.bridge.fleet.swapMachines = (...args) => {
      update(...args);
      crashed.resolve(rig.crash(rig.bridge));
    };
    await rig.bridge.moves.start(vmId, { provider: "daytona" });
    const bridge = await crashed.promise;
    void bridge.fleet.resume();
    await bridge.moves.resume();
    expect(bridge.store.vm(vmId)).toMatchObject({ provider: "daytona", state: "ready" });
    expect(bridge.store.vms().find((vm) => vm.movedTo === vmId)).toMatchObject({ provider: "boxd", state: "sleeping" });
    expect(machine.state).toBe("paused");
    expectWork(machinesOn("daytona")[0]!);
    expect(bridge.moves.status(vmId)).toBeNull();
  }, 90_000);
});
