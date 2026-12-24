import { afterEach, expect, test } from "bun:test";
import { createSandbox, SandboxError } from "@opencoredev/sandbox-sdk";
import type { Provider } from "@opencoredev/sandbox-sdk/provider";
import { liveChecks } from "../dev/live-checks.ts";
import { providers, sizeOf, type Driver } from "../src/providers/index.ts";
import type { Check } from "./conformance.ts";
import { fakeProvider, restoreProviders, type FakeAccount } from "./provider-fakes.ts";

afterEach(restoreProviders);

const size = sizeOf("bead", providers.bead.defaultSize);

/** Runs `checks` on bead's driver and a fake account, as `scripts/live.ts bead --checks` would on a real one. */
function run(driver: Driver, checks: Record<string, (provider: Provider) => Promise<unknown>>, stop = new AbortController().signal) {
  const lines: string[] = [];
  const list = (provider: Provider): Check[] =>
    Object.entries(checks).map(([name, body]) => ({ name, timeoutMs: 1_000, run: async () => void (await body(provider)) }));
  return liveChecks({ driver, size, stop, log: (line) => lines.push(line), checks: list, retryMs: 5 }).then((result) => ({ ...result, lines }));
}

const requests = (account: FakeAccount) => account.sent(/^POST \/v2\/sandboxes$/).map((call) => call.body);

test("VMs a check leaves behind are deleted, and the VMs of others are not", async () => {
  const { account, open } = fakeProvider("bead");
  const mine = await open().create({ key: "vm-1", size, labels: { vmbridge: "b1" }, ports: [] });
  const result = await run(open(), {
    works: async (provider) => (await createSandbox(provider)).close(),
    breaks: async (provider) => {
      await createSandbox(provider);
      throw new Error("Not what was expected.");
    },
  });
  expect(result).toMatchObject({ failed: ["breaks"], left: [] });
  expect(requests(account)).toHaveLength(3);
  expect(requests(account).at(-1)).toMatchObject({ cpuCount: 4, memoryMB: 8192, metadata: { vbc: "1" } });
  expect([...account.vms.keys()]).toEqual([mine.id]);
});

test("the time limit ends a check that hangs, starts no more, and still deletes a VM that was being made", async () => {
  const { account, open } = fakeProvider("bead");
  const driver = open();
  const booting = Promise.withResolvers<void>();
  const create = driver.sdk!.create;
  const slow = { ...driver, sdk: { ...driver.sdk!, create: async (input) => booting.promise.then(() => create(input)) } as Provider };
  const stop = new AbortController();
  setTimeout(() => stop.abort(new Error("The time limit is over.")), 20);
  setTimeout(booting.resolve, 60);
  let later = false;
  const result = await run(slow, { hangs: (provider) => createSandbox(provider).then(() => new Promise(() => {})), later: async () => void (later = true) }, stop.signal);
  expect(result).toMatchObject({ failed: ["The time limit is over."], left: [] });
  expect(later).toBe(false);
  expect(requests(account)).toHaveLength(1);
  expect(account.vms.size).toBe(0);
});

test("VMs from a run that was killed are deleted first", async () => {
  const { account, open } = fakeProvider("bead");
  await open().create({ key: "old", size, labels: { vbc: "1" }, ports: [] });
  let before = -1;
  expect(await run(open(), { counts: async () => void (before = account.vms.size) })).toMatchObject({ failed: [], left: [] });
  expect(before).toBe(0);
});

test("a delete that fails is tried again, and a VM that stays is named", async () => {
  const { account, open } = fakeProvider("bead");
  const driver = open();
  let refusals = 2;
  const destroy = async (id: string) => {
    if (refusals-- > 0) throw new SandboxError("Busy.", { code: "unavailable", provider: "bead" });
    await driver.destroy(id);
  };
  const leaves = { leaves: (provider: Provider) => createSandbox(provider) };
  expect(await run({ ...driver, destroy }, leaves)).toMatchObject({ failed: [], left: [] });
  expect(account.vms.size).toBe(0);

  refusals = Infinity;
  const { left } = await run({ ...driver, destroy }, leaves);
  expect(left).toEqual([...account.vms.keys()]);
  expect(left).toHaveLength(1);
});
