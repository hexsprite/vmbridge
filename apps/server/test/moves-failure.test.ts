import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { SandboxError } from "@opencoredev/sandbox-sdk";
import { cleanUp, digest, expectAsBefore, expectWork, isProgram, journal, movingVm, save, steps, until } from "./move-rig.ts";

afterEach(cleanUp);

describe("a failure", () => {
  for (const { step, at, stopped } of steps) {
    test(`while ${step} leaves everything on the old VM`, async () => {
      const rig = await movingVm();
      const { bridge, vmId } = rig;
      const files = digest(rig.machine.path("workspace/app"));
      let broken = false;
      bridge.life.before = async (asked) => {
        if (broken || !at(asked)) return;
        broken = true;
        throw new Error("It broke here.");
      };
      await bridge.moves.start(vmId, { provider: "daytona" });
      await bridge.moves.settled();
      expect(broken).toBe(true);
      expect(bridge.moves.status(vmId)).toMatchObject({ step: "failed", note: expect.stringMatching(/It broke here\..* Everything is still on this VM, as before\./s) });
      await expectAsBefore({ bridge, rig, files, stopped });
    }, 90_000);
  }
});

test("T3 on the new VM missing a thread stops it there before the old VM runs again", async () => {
  const rig = await movingVm();
  const { bridge, vmId, machine, machinesOn } = rig;
  const files = digest(machine.path("workspace/app"));
  const running: string[] = [];
  bridge.life.before = async (asked) => {
    if (asked.what === "boxd start") running.push(...machinesOn("daytona").filter((entry) => journal(entry).at(-1) !== "stop").map((entry) => entry.id));
    if (asked.what !== "daytona start") return;
    const path = machinesOn("daytona")[0]!.path("workspace/.vmbridge/t3/userdata/state.json");
    const state = JSON.parse(readFileSync(path, "utf8")) as { threads: object[] };
    state.threads.pop();
    save(path, JSON.stringify(state));
  };
  await bridge.moves.start(vmId, { provider: "daytona" });
  await bridge.moves.settled();
  expect(bridge.moves.status(vmId)?.note).toStartWith('T3 on the new VM does not list "Add tests".');
  await expectAsBefore({ bridge, rig, files, stopped: true });
  expect(running).toEqual([]);
}, 60_000);

test("a full provider ends the move, rather than sending the VM to another one", async () => {
  const { bridge, vmId, cloud } = await movingVm();
  bridge.life.before = async (asked) => {
    if (asked.what === "daytona create") throw new SandboxError("Daytona is full.", { code: "quota", provider: "daytona" });
  };
  await bridge.moves.start(vmId, { provider: "daytona" });
  await bridge.moves.settled();
  expect(bridge.moves.status(vmId)?.note).toStartWith("Daytona is full.");
  expect([bridge.store.vms().map((vm) => vm.id), [...cloud.machines.values()].map((machine) => machine.provider)]).toEqual([[vmId], ["boxd"]]);
}, 60_000);

test("a cancel puts everything back without a trace", async () => {
  const rig = await movingVm();
  const { bridge, vmId } = rig;
  const files = digest(rig.machine.path("workspace/app"));
  bridge.life.before = async (asked) => void (isProgram("daytona run", "mover.mjs receive")(asked) && (await bridge.moves.dismiss(vmId)));
  await bridge.moves.start(vmId, { provider: "daytona" });
  await bridge.moves.settled();
  await expectAsBefore({ bridge, rig, files, stopped: true });
  expect(bridge.moves.status(vmId)).toBeNull();
}, 60_000);

test("stopping VM Bridge in the middle leaves neither VM running", async () => {
  const rig = await movingVm();
  const { bridge, vmId, machine, machinesOn } = rig;
  let stopped: Promise<void> | undefined;
  bridge.life.before = async (asked) => void (isProgram("daytona run", "mover.mjs receive")(asked) && (stopped ??= bridge.moves.stop(20_000)));
  await bridge.moves.start(vmId, { provider: "daytona" });
  await until(() => stopped !== undefined, "the stop");
  await stopped;
  expect([bridge.store.vm(vmId)?.state, machine.state, machinesOn("daytona").length]).toEqual(["sleeping", "paused", 0]);
  await bridge.fleet.ensure(vmId);
  expectWork(machine);
}, 60_000);

test("a new VM the provider will not delete stays in the list, unusable, until it goes", async () => {
  const { bridge, vmId, cloud } = await movingVm();
  const { moves, store, fleet } = bridge;
  bridge.life.before = async (asked) => {
    if (isProgram("boxd run", "mover.mjs send")(asked)) throw new Error("It broke here");
    if (asked.what === "daytona destroy") throw new Error("Daytona is down.");
  };
  await moves.start(vmId, { provider: "daytona" });
  await moves.settled();
  expect(moves.status(vmId)?.note).toContain("It broke here. Everything is still on this VM");
  const left = store.vms().find((vm) => vm.id !== vmId)!;
  expect(left).toMatchObject({ provider: "daytona", state: "error", error: expect.stringContaining("you may still pay for it: Daytona is down.") });
  await expect(fleet.ensure(left.id)).rejects.toThrow("holds an unfinished copy");
  await expect(moves.start(vmId, { provider: "daytona" })).rejects.toThrow(`Delete ${left.name} first.`);
  // Idle long enough, it is at least put to sleep.
  store.updateVm(left.id, { lastActivityAt: 0 });
  await bridge.hub.sweep();
  expect(store.vm(left.id)?.state).toBe("sleeping");
  bridge.life.before = async () => {};
  await moves.dismiss(vmId);
  expect([store.vms().map((vm) => vm.id), cloud.machines.size]).toEqual([[vmId], 1]);
}, 60_000);

test("an old VM that would not sleep is put to sleep later, and never used", async () => {
  const { bridge, vmId, machine } = await movingVm();
  const { moves, store, hub } = bridge;
  let failed = false;
  bridge.life.before = async (asked) => {
    if (asked.what !== "boxd sleep" || failed) return;
    failed = true;
    throw new Error("boxd is down.");
  };
  await moves.start(vmId, { provider: "daytona" });
  await moves.settled();
  const old = store.vms().find((vm) => vm.movedTo === vmId)!;
  expect([store.vm(vmId)?.state, old.state, machine.state]).toEqual(["ready", "error", "running"]);
  store.updateVm(old.id, { lastActivityAt: 0 });
  await hub.sweep();
  expect([store.vm(old.id)?.state, machine.state]).toEqual(["sleeping", "paused"]);
}, 60_000);
