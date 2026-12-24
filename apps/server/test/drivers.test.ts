import { afterEach, describe, expect, test } from "bun:test";
import { providers, sizeOf } from "../src/providers/index.ts";
import type { CreateVm } from "../src/providers/types.ts";
import { fakeProvider, restoreProviders, type FakedProvider } from "./provider-fakes.ts";

afterEach(restoreProviders);

const newVm = (id: FakedProvider, more: Partial<CreateVm> = {}): CreateVm => ({
  key: "vm-1",
  size: sizeOf(id, providers[id].defaultSize),
  labels: { vmbridge: "b1" },
  ports: [3773],
  ...more,
});

/**
 * What a new VM of the default size must ask each provider for: its machine, and a limit that stops the VM should
 * VM Bridge be down. Railway has no such limit that keeps the disk, and Docker has none.
 */
const asked: Record<FakedProvider, Record<string, unknown>> = {
  bead: { cpuCount: 4, memoryMB: 8192, timeout: 3600, autoPause: true },
  daytona: { snapshot: "daytona-medium", autoStopInterval: 60, public: false },
  docker: { Image: "node:22-bookworm", HostConfig: { NanoCpus: 2e9, Memory: 4 * 1024 ** 3 } },
  e2b: { templateID: "tpl-4x4", timeout: 3600, autoPause: true },
  freestyle: { snapshotId: "freestyle/ubuntu", idleTimeoutSeconds: 3600 },
  railway: { resources: { cpu: 2, memoryGB: 4 }, publicDomains: [{ port: 3773 }], environmentId: "env-1" },
  superserve: { from_template: "superserve/python-3.11", timeout_seconds: 43_200, preview_access: "private" },
};

describe.each(Object.keys(asked) as FakedProvider[])("%s", (id) => {
  const checkpoints = providers[id].features.sleep === "checkpoint";
  // On the user's own computer there is no key and no plan.
  const account = test.skipIf(id === "docker");

  account("accepts a right key, and refuses a wrong one without showing it", async () => {
    const { open } = fakeProvider(id);
    await open().verify();
    const error = await open("live_wrong_secret").verify().then(() => undefined, (cause: unknown) => cause);
    expect(error).toMatchObject({ code: "auth" });
    expect(Bun.inspect(error)).not.toContain("live_wrong_secret");
  });

  test("a new VM gets its size, and a limit in case VM Bridge is down", async () => {
    const { account, open } = fakeProvider(id);
    const box = await open().create(newVm(id));
    expect([...account.vms.keys()]).toEqual([box.id]);
    expect(account.vms.get(box.id)!.request).toMatchObject(asked[id]);
  });

  test("lists the VMs with VM Bridge's labels, and no others", async () => {
    const { open } = fakeProvider(id);
    const driver = open();
    const mine = await driver.create(newVm(id));
    await driver.create(newVm(id, { key: "vm-2", labels: { vmbridge: "another" } }));
    expect(await driver.list({ vmbridge: "b1" })).toEqual([expect.objectContaining({ id: mine.id, key: "vm-1", labels: expect.objectContaining({ vmbridge: "b1" }) })]);
    expect(await driver.states({ vmbridge: "b1" })).toEqual(new Map([[mine.id, "running"]]));
  });

  test("sleeps and wakes with its labels", async () => {
    const { account, open } = fakeProvider(id);
    const driver = open();
    const box = await driver.create(newVm(id));
    const { checkpoint } = await driver.sleep(box);
    expect(account.vms.get(box.id)?.awake ?? false).toBe(false);
    if (checkpoints) expect([...account.snapshots]).toEqual([checkpoint!]);
    else {
      expect(checkpoint).toBeUndefined();
      expect((await driver.states({ vmbridge: "b1" })).get(box.id)).toBeOneOf(["paused", "stopped"]);
    }

    // As after a restart of VM Bridge, when nothing of the VM is in memory.
    const restarted = open();
    const woken = await restarted.wake({ ...newVm(id), sandboxId: box.id, checkpoint: checkpoint ?? null });
    if (!checkpoints) expect(woken.id).toBe(box.id);
    expect(await restarted.states({ vmbridge: "b1" })).toEqual(new Map([[woken.id, "running"]]));
  });

  test("a VM deleted at the provider is `not_found`, which marks it as gone", async () => {
    const { account, open } = fakeProvider(id);
    const driver = open();
    const box = await driver.create(newVm(id));
    account.vms.clear();
    for (const from of [driver, open()]) {
      await expect(from.connect(box.id)).rejects.toMatchObject({ code: "not_found" });
      await expect(from.wake({ ...newVm(id), sandboxId: box.id, checkpoint: null })).rejects.toMatchObject({ code: "not_found" });
      expect(await from.states({ vmbridge: "b1" })).toEqual(new Map());
    }
  });

  test("deletes a VM, awake or asleep, and one already gone is fine", async () => {
    const { account, open } = fakeProvider(id);
    const driver = open();
    const awake = await driver.create(newVm(id));
    await driver.destroy(awake.id);
    expect(account.vms.size).toBe(0);
    await driver.destroy(awake.id);

    const asleep = await driver.create(newVm(id, { key: "vm-2" }));
    await driver.sleep(asleep);
    await open().destroy(asleep.id);
    expect(account.vms.size).toBe(0);
  });

  account("a full plan is a `quota` error, which stops VM Bridge from trying another way", async () => {
    const { account, open } = fakeProvider(id);
    account.refuseCreate = 429;
    await expect(open().create(newVm(id))).rejects.toMatchObject({ code: "quota" });
    await expect(open().create(newVm(id), "base-1")).rejects.toMatchObject({ code: "quota" });
    expect(account.vms.size).toBe(0);
  });

  account("a provider with no machine to give fails the create, and the next one works", async () => {
    const { account, open } = fakeProvider(id);
    const driver = open();
    account.refuseCreate = 503;
    // Some adapters cannot tell whether a refused create still made the VM, and say so.
    await expect(driver.create(newVm(id))).rejects.toMatchObject({ code: expect.stringMatching(/^(unavailable|outcome_unknown)$/) });
    account.refuseCreate = undefined;
    const box = await driver.create(newVm(id));
    expect([...account.vms.keys()]).toEqual([box.id]);
  });

  test("a VM that cannot be set up is deleted again", async () => {
    const { account, open } = fakeProvider(id);
    account.setupFails = true;
    await expect(open().create(newVm(id), account.snapshot("base-1"))).rejects.toThrow();
    expect(account.sent(/^POST /).length).toBeGreaterThan(0);
    expect(account.vms.size).toBe(0);
  });

  test("a VM becomes a base snapshot new VMs start from, and deleting it twice is fine", async () => {
    const { account, open } = fakeProvider(id);
    const driver = open();
    const builder = await driver.create(newVm(id));
    const snapshot = await driver.snapshot!(await driver.connect(builder.id));
    expect([...account.snapshots]).toEqual([snapshot]);

    const box = await driver.create(newVm(id, { key: "vm-2" }), snapshot);
    expect(JSON.stringify(account.vms.get(box.id)!.request)).toContain(snapshot);
    // Docker keeps a snapshot while a VM made from it exists.
    await driver.destroy(box.id);

    await driver.deleteCheckpoint(snapshot);
    expect(account.snapshots.size).toBe(0);
    await driver.deleteCheckpoint(snapshot);
  });
});

describe("a create sent again", () => {
  // Daytona's own create does not look the key up first.
  test.each(["bead", "docker", "e2b", "freestyle", "railway", "superserve"] as const)("on %s finds the VM the first one made", async (id) => {
    const { account, open } = fakeProvider(id);
    const first = await open().create(newVm(id));
    const second = await open().create(newVm(id));
    expect(second.id).toBe(first.id);
    expect(account.vms.size).toBe(1);
  });
});

describe("Daytona", () => {
  test("a VM deleted while it is still stopping is deleted once it has stopped", async () => {
    const { account, open } = fakeProvider("daytona");
    const driver = open();
    const box = await driver.create(newVm("daytona"));
    await driver.sleep(box);
    account.passing.push("stopping", "stopping");
    await driver.destroy(box.id);
    expect(account.vms.size).toBe(0);
  });

  test("a VM woken while it is still stopping starts once it has stopped", async () => {
    const { account, open } = fakeProvider("daytona");
    const driver = open();
    const box = await driver.create(newVm("daytona"));
    await driver.sleep(box);
    account.passing.push("stopping", "stopping");
    await driver.wake({ ...newVm("daytona"), sandboxId: box.id, checkpoint: null });
    expect(account.sent(/^POST .*\/start$/)).toHaveLength(1);
    expect(account.vms.get(box.id)!.awake).toBe(true);
  });

  test("a new VM goes to the organization's own region, not one the SDK picks", async () => {
    const { account, open } = fakeProvider("daytona");
    const box = await open().create(newVm("daytona"));
    expect(account.vms.get(box.id)!.request).not.toHaveProperty("target");
  });
});

describe("E2B", () => {
  test("waking and working each give a VM a full hour again, as E2B's limit counts from the last one set", async () => {
    const { account, open } = fakeProvider("e2b");
    const driver = open();
    const box = await driver.create(newVm("e2b"));
    await driver.sleep(box);
    const limits = () => account.sent(/^POST .*\/timeout$/).map((call) => call.body);
    const woken = await driver.wake({ ...newVm("e2b"), sandboxId: box.id, checkpoint: null });
    expect(limits()).toEqual([{ timeout: 3600 }]);
    await driver.keepAlive(woken);
    expect(limits()).toEqual([{ timeout: 3600 }, { timeout: 3600 }]);
  });

  test("a size with no template yet gets one built, once for VMs created together", async () => {
    const { account, open } = fakeProvider("e2b");
    const driver = open();
    const size = sizeOf("e2b", "4x8");
    const boxes = await Promise.all(["vm-1", "vm-2"].map((key) => driver.create(newVm("e2b", { key, size }))));
    expect(boxes.map((box) => account.vms.get(box.id)!.request.templateID)).toEqual(["built-vmbridge-4cpu-8gb", "built-vmbridge-4cpu-8gb"]);
    expect(account.sent(/^POST \/v3\/templates$/).map((call) => call.body)).toEqual([expect.objectContaining({ name: "vmbridge-4cpu-8gb", cpuCount: 4, memoryMB: 8192 })]);
  });

  test("a template that failed to build is built again for the next VM", async () => {
    const { account, open } = fakeProvider("e2b");
    const driver = open();
    const vm = newVm("e2b", { size: sizeOf("e2b", "4x8") });
    account.setupFails = true;
    await expect(driver.create(vm)).rejects.toThrow("template build");
    account.setupFails = false;
    await driver.create(vm);
    expect(account.vms.size).toBe(1);
  });
});

describe("bead", () => {
  test("waking and working each give a VM a full hour again", async () => {
    const { account, open } = fakeProvider("bead");
    const driver = open();
    const box = await driver.create(newVm("bead"));
    await driver.sleep(box);
    const woken = await driver.wake({ ...newVm("bead"), sandboxId: box.id, checkpoint: null });
    expect(account.sent(/\/connect$/).map((call) => call.body.timeout)).toEqual([3600]);
    await driver.keepAlive(woken);
    expect(account.sent(/\/timeout$/).map((call) => call.body.timeout)).toEqual([3600]);
  });

  test("a VM still open when a new key is saved uses it", async () => {
    const { account, open } = fakeProvider("bead");
    let saved = { apiKey: account.key };
    const driver = open(account.key, () => saved);
    const box = await driver.create(newVm("bead"));
    account.key = "live_new_secret";
    await expect(driver.keepAlive(box)).rejects.toMatchObject({ code: "auth" });
    saved = { apiKey: account.key };
    await driver.keepAlive(box);
    expect(await driver.sleep(box)).toEqual({});
    expect(account.vms.get(box.id)!.awake).toBe(false);
  });
});

describe("Freestyle", () => {
  test("each size starts from the snapshot of that size", async () => {
    const { account, open } = fakeProvider("freestyle");
    const driver = open();
    for (const size of providers.freestyle.sizes) await driver.create(newVm("freestyle", { key: size.id, size }));
    expect([...account.vms.values()].map((vm) => vm.request.snapshotId)).toEqual([
      "freestyle/ubuntu-sm",
      "freestyle/ubuntu",
      "freestyle/ubuntu-lg",
      "freestyle/ubuntu-xl",
      "freestyle/ubuntu-2xl",
    ]);
  });
});

describe("Railway", () => {
  test("a VM whose checkpoint fails is not deleted", async () => {
    const { account, open } = fakeProvider("railway");
    const driver = open();
    const box = await driver.create(newVm("railway"));
    account.snapshot = () => {
      throw new Error("The disk could not be saved.");
    };
    await expect(driver.sleep(box)).rejects.toThrow();
    expect([...account.vms.keys()]).toEqual([box.id]);
  });

  test("a VM is never given Railway's idle limit, which would delete it with its disk", async () => {
    const { account, open } = fakeProvider("railway");
    const box = await open().create(newVm("railway"));
    expect(account.vms.get(box.id)!.request).not.toHaveProperty("idleTimeoutMinutes");
  });
});
