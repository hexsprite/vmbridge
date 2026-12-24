import { describe, expect, test } from "bun:test";
import { providerIds, type ProviderId, type VmSize, type VmUsage } from "@vmbridge/contracts";
import { openDatabase } from "../src/bun/sqlite.ts";
import { asleepDiskOnly, estimate, isFree, pricing } from "../src/pricing.ts";
import { Store } from "../src/store.ts";
import { hoursElsewhere, Usage } from "../src/usage.ts";
import { testEncryption } from "./key.ts";

const minute = 60_000;
const hour = 60 * minute;
/** Each provider's mid size: the one test VMs get. */
const sizes = { aws: "instance", boat: "4x8", boxd: "2x8", railway: "2x4" } as const;
const hourly = (provider: ProviderId, size: VmSize) => pricing(provider).sizes.find((price) => price.size === size)?.runningHourly;

function setup() {
  const db = openDatabase(":memory:");
  const store = new Store(db, testEncryption);
  const awake = new Set<string>();
  /** VMs whose machine stopped and waits for the provider to have room. */
  const waiting = new Set<string>();
  const usage = new Usage(store, () => awake, (id) => waiting.has(id));
  const addVm = (id: string, provider: "aws" | "boat" | "boxd" | "railway" = "boat") =>
    store.insertVm({ id, provider, name: `vm-${id}`, size: sizes[provider], state: "provisioning", createdAt: 0 });
  // A fleet change: the VM connected, or VM Bridge put it to sleep.
  const wake = (id: string, at: number) => {
    store.updateVm(id, { state: "ready" });
    awake.add(id);
    usage.sync(at);
  };
  const sleep = (id: string, at: number, checkpoint: string | null = null) => {
    awake.delete(id);
    store.updateVm(id, { state: "sleeping", checkpoint });
    usage.sync(at);
  };
  return { db, store, awake, waiting, usage, addVm, wake, sleep };
}

describe("VM intervals", () => {
  test("wake and sleep make awake and asleep intervals", () => {
    const { usage, addVm, wake, sleep } = setup();
    addVm("a");
    wake("a", 0);
    sleep("a", 2 * hour);
    wake("a", 3 * hour);
    sleep("a", 4 * hour);
    const intervals = usage.intervals(0, 10 * hour, 5 * hour);
    expect(intervals.map((entry) => [entry.state, entry.startedAt, entry.endedAt])).toEqual([
      ["awake", 0, 2 * hour],
      ["asleep", 2 * hour, 3 * hour],
      ["awake", 3 * hour, 4 * hour],
      // Still asleep: runs to now.
      ["asleep", 4 * hour, 5 * hour],
    ]);
  });

  test("syncing again without a change keeps one interval", () => {
    const { usage, addVm, wake } = setup();
    addVm("a");
    wake("a", 0);
    usage.sync(10 * minute);
    usage.sync(20 * minute, true);
    expect(usage.intervals(0, hour, 30 * minute)).toHaveLength(1);
  });

  test("a VM waking from sleep counts as neither awake nor asleep until it connects", () => {
    const { store, usage, addVm, wake, sleep } = setup();
    addVm("a");
    store.updateVm("a", { sandboxId: "box-a", lastConnectedAt: 0, lastSleptAt: hour });
    sleep("a", hour);
    store.updateVm("a", { state: "starting" });
    usage.sync(2 * hour);
    wake("a", 3 * hour);
    expect(usage.intervals(0, 4 * hour, 4 * hour).map((entry) => [entry.state, entry.startedAt, entry.endedAt])).toEqual([
      ["asleep", hour, 2 * hour],
      ["awake", 3 * hour, 4 * hour],
    ]);
  });

  test("a dropped connection stays awake while VM Bridge reconnects, as the VM still runs", () => {
    const { store, awake, usage, addVm, wake } = setup();
    addVm("a");
    store.updateVm("a", { sandboxId: "box-a", lastConnectedAt: 1 });
    wake("a", 0);
    awake.delete("a");
    store.updateVm("a", { state: "starting" });
    usage.sync(hour);
    // A failed try leaves it in error until the next one.
    store.updateVm("a", { state: "error" });
    usage.sync(2 * hour);
    wake("a", 3 * hour);
    expect(usage.intervals(0, 4 * hour, 4 * hour).map((entry) => [entry.state, entry.startedAt, entry.endedAt])).toEqual([["awake", 0, 4 * hour]]);
  });

  test("a VM whose machine stopped and waits for room at the provider is asleep until it connects again", () => {
    const { store, awake, waiting, usage, addVm, wake } = setup();
    addVm("a", "aws");
    store.updateVm("a", { sandboxId: "i-a", lastConnectedAt: 1 });
    wake("a", 0);
    // AWS takes the spot instance back: the reconnects fail, and it waits for AWS to start it again.
    awake.delete("a");
    store.updateVm("a", { state: "error" });
    waiting.add("a");
    usage.sync(hour);
    waiting.delete("a");
    wake("a", 3 * hour);
    expect(usage.intervals(0, 4 * hour, 4 * hour).map((entry) => [entry.state, entry.startedAt, entry.endedAt])).toEqual([
      ["awake", 0, hour],
      ["asleep", hour, 3 * hour],
      ["awake", 3 * hour, 4 * hour],
    ]);
  });

  test("deleting a VM ends its interval and keeps its history", () => {
    const { store, usage, addVm, wake } = setup();
    addVm("a");
    wake("a", 0);
    store.deleteVm("a");
    usage.sync(hour);
    const report = usage.report(0, 2 * hour, 2 * hour);
    expect(report.vms).toMatchObject([{ vmId: "a", awakeMs: hour, deleted: true }]);
  });

  test("a renamed VM goes by its new name for all of its time, also once it is deleted", () => {
    const { store, usage, addVm, wake, sleep } = setup();
    addVm("a");
    wake("a", 0);
    sleep("a", hour);
    wake("a", 2 * hour);
    store.updateVm("a", { name: "Checkout rewrite" });
    usage.sync(2.5 * hour);
    expect(usage.report(0, 3 * hour, 3 * hour).vms.map((vm) => vm.name)).toEqual(["Checkout rewrite"]);
    store.deleteVm("a");
    usage.sync(3 * hour);
    expect(usage.report(0, 4 * hour, 4 * hour).vms).toMatchObject([{ name: "Checkout rewrite", deleted: true }]);
  });

  test("a crash ends awake intervals at the last heartbeat and keeps asleep ones going", () => {
    const { store, awake, usage, addVm, wake, sleep } = setup();
    addVm("a");
    addVm("b");
    wake("a", 0);
    wake("b", 0);
    sleep("b", minute);
    usage.sync(10 * minute, true);
    // VM Bridge dies at 12 minutes and starts again at 1 hour.
    awake.clear();
    const after = new Usage(store, () => awake);
    after.sync(hour);
    const intervals = after.intervals(0, 2 * hour, 2 * hour);
    expect(intervals.map((entry) => [entry.vmId, entry.state, entry.startedAt, entry.endedAt])).toEqual([
      ["a", "awake", 0, 10 * minute],
      ["b", "awake", 0, minute],
      ["b", "asleep", minute, 2 * hour],
    ]);
  });

  test("a clean stop ends awake intervals at the stop", () => {
    const { store, awake, usage, addVm, wake } = setup();
    addVm("a");
    wake("a", 0);
    usage.close(30 * minute);
    awake.clear();
    new Usage(store, () => awake).sync(hour);
    expect(usage.intervals(0, 2 * hour, 2 * hour).map((entry) => entry.endedAt)).toEqual([30 * minute]);
  });

  test("intervals are clipped to the range", () => {
    const { usage, addVm, wake, sleep } = setup();
    addVm("a");
    wake("a", 0);
    sleep("a", 4 * hour);
    expect(usage.intervals(hour, 2 * hour, 5 * hour).map((entry) => [entry.startedAt, entry.endedAt])).toEqual([[hour, 2 * hour]]);
  });

  test("repositories are credited with their VMs' awake time, including projects added while awake", () => {
    const { store, usage, addVm, wake, sleep } = setup();
    addVm("a");
    wake("a", 0);
    store.insertProject({ id: "p", url: "https://github.com/acme/app.git", branch: null, title: "app", createdAt: 0 });
    store.addProjectVm("p", "a");
    sleep("a", 3 * hour);
    expect(usage.report(0, 4 * hour, 4 * hour).repos).toEqual([{ repo: "acme/app", awakeMs: 3 * hour, vms: 1, estimate: { amount: expect.closeTo(3 * 0.036, 9), partial: false } }]);
  });

  /** VM `id` holding these repositories, awake for 10 hours. */
  const shared = (bridge: ReturnType<typeof setup>, id: string, repos: string[], provider?: "boat" | "railway") => {
    bridge.addVm(id, provider);
    for (const repo of repos) {
      if (!bridge.store.project(repo)) bridge.store.insertProject({ id: repo, url: `https://github.com/acme/${repo}.git`, branch: null, title: repo, createdAt: 0 });
      bridge.store.addProjectVm(repo, id);
    }
    bridge.wake(id, 0);
    bridge.sleep(id, 10 * hour);
  };
  const turn = (bridge: ReturnType<typeof setup>, vmId: string, threadId: string, runId: string, repo: string | null) =>
    bridge.store.recordTurn({ threadId, runId, at: hour, vmId, provider: "boat", repo: repo && `https://github.com/acme/${repo}.git`, agent: null, model: null });

  test("a VM no thread ran on is split evenly over its repositories, instead of counting in full for each", () => {
    const bridge = setup();
    shared(bridge, "a", ["one", "two", "three"]);
    const report = bridge.usage.report(0, 10 * hour, 10 * hour);
    expect(report.repos.map((entry) => [entry.repo, entry.awakeMs, entry.vms])).toEqual(["one", "two", "three"].map((repo) => [`acme/${repo}`, (10 * hour) / 3, 1]));
    for (const entry of report.repos) expect(entry.estimate.amount).toBeCloseTo(0.36 / 3, 9);
    expect(report.threads).toEqual([]);
  });

  test("cost follows the turns, and repositories add up to the total", () => {
    const bridge = setup();
    shared(bridge, "a", ["one", "two", "idle"]);
    shared(bridge, "b", ["one"], "railway");
    shared(bridge, "none", []);
    for (const run of ["r1", "r2"]) turn(bridge, "a", "t1", run, "one");
    turn(bridge, "a", "t2", "r3", "two");
    turn(bridge, "a", "t3", "r4", null);
    // The same thread on a second VM, as after a handoff, adds that VM's share.
    turn(bridge, "b", "t1", "r5", "one");
    const { repos, threads, total, vms } = bridge.usage.report(0, 12 * hour, 12 * hour);
    const boat = 0.36;
    const railway = vms.find((vm) => vm.vmId === "b")!.estimate.amount;
    // Railway does not publish what a sleeping VM costs, so its part of any total is partial.
    expect(repos).toEqual([
      { repo: "acme/one", awakeMs: 15 * hour, vms: 2, estimate: { amount: expect.closeTo(boat / 2 + railway, 9), partial: true } },
      { repo: null, awakeMs: 12.5 * hour, vms: 2, estimate: { amount: expect.closeTo(boat / 4 + boat, 9), partial: false } },
      { repo: "acme/two", awakeMs: 2.5 * hour, vms: 1, estimate: { amount: expect.closeTo(boat / 4, 9), partial: false } },
    ]);
    expect(repos.reduce((sum, repo) => sum + repo.estimate.amount, 0)).toBeCloseTo(total.amount, 9);
    expect(threads.map(({ threadId, repo, turns }) => [threadId, repo, turns])).toEqual([["t1", "acme/one", 3], ["t2", "acme/two", 1], ["t3", null, 1]]);
    expect(threads[0]!.estimate.amount).toBeCloseTo(boat / 2 + railway, 9);
  });

  test("only the ten most expensive threads are listed", () => {
    const bridge = setup();
    shared(bridge, "a", ["one"]);
    for (let thread = 1; thread <= 12; thread++) for (let run = 0; run < thread; run++) turn(bridge, "a", `t${thread}`, `r${run}`, "one");
    const { threads } = bridge.usage.report(0, 10 * hour, 10 * hour);
    expect(threads.map((entry) => entry.threadId)).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3].map((thread) => `t${thread}`));
  });
});

describe("cost now", () => {
  const costOf = (usage: Usage, id = "a") => usage.hourly().get(id);

  test("follows the VM awake and asleep, at the prices usage is billed at", () => {
    const { store, usage, addVm, wake, sleep } = setup();
    addVm("a");
    store.updateVm("a", { sandboxId: "box-a" });
    wake("a", 0);
    expect(costOf(usage)).toEqual({ hourly: hourly("boat", "4x8")!, diskOnly: false });
    sleep("a", hour);
    expect(costOf(usage)).toEqual({ hourly: 0, diskOnly: false });
    // Its machine runs again before VM Bridge connects.
    store.updateVm("a", { state: "starting", lastConnectedAt: 1, lastSleptAt: 2 });
    expect(costOf(usage)?.hourly).toBe(hourly("boat", "4x8")!);
  });

  test("is what the Usage page counts for an hour, and a price nobody publishes is unknown, not zero", () => {
    const { store, usage, addVm, wake, sleep } = setup();
    addVm("a", "boxd");
    addVm("b", "railway");
    for (const id of ["a", "b"]) {
      store.updateVm(id, { sandboxId: `box-${id}` });
      wake(id, 0);
    }
    const billed = usage.report(0, hour, hour).vms.find((vm) => vm.vmId === "a")!.estimate.amount;
    expect(billed).toBeGreaterThan(0);
    expect(costOf(usage)?.hourly).toBeCloseTo(billed, 6);
    sleep("b", hour);
    expect(costOf(usage, "b")).toEqual({ hourly: null, diskOnly: false });
  });

  test("a machine with its own price uses it, and pays for its disk while stopped", () => {
    const { store, waiting, usage, addVm, awake, wake } = setup();
    addVm("a", "aws");
    store.updateVm("a", { sandboxId: "i-a", lastConnectedAt: 1 });
    wake("a", 0);
    expect(costOf(usage)).toEqual({ hourly: null, diskOnly: false });
    store.updateVm("a", { runningHourly: 0.09, asleepHourly: 0.004 });
    expect(costOf(usage)).toEqual({ hourly: 0.09, diskOnly: false });
    // AWS took it back.
    awake.delete("a");
    store.updateVm("a", { state: "error" });
    waiting.add("a");
    expect(costOf(usage)).toEqual({ hourly: 0.004, diskOnly: true });
  });

  test("a VM on the user's own computer is free awake and asleep, not billed for its disk", () => {
    const { store, usage } = setup();
    store.insertVm({ id: "a", provider: "docker", name: "vm-a", size: "2x4", state: "sleeping", createdAt: 0 });
    store.updateVm("a", { sandboxId: "box-a" });
    expect(costOf(usage)).toEqual({ hourly: 0, diskOnly: false });
    store.updateVm("a", { state: "starting", lastConnectedAt: 2 });
    expect(costOf(usage)).toEqual({ hourly: 0, diskOnly: false });
  });

  test("a VM that failed to sleep still costs its awake price, and one never created costs nothing", () => {
    const { store, usage, addVm, awake, wake } = setup();
    addVm("a");
    store.updateVm("a", { sandboxId: "box-a", lastConnectedAt: 1 });
    wake("a", 0);
    awake.delete("a");
    store.updateVm("a", { state: "error" });
    expect(costOf(usage)?.hourly).toBe(hourly("boat", "4x8")!);
    addVm("b");
    store.updateVm("b", { state: "error" });
    expect(costOf(usage, "b")).toEqual({ hourly: 0, diskOnly: false });
  });
});

describe("snapshots", () => {
  test("base snapshots stay open while replaced ones wait for deletion", () => {
    const { db, store, usage } = setup();
    store.saveBase("boat", "4x8", { snapshot: "s1", createdAt: 0 });
    usage.sync(hour);
    store.saveBase("boat", "4x8", { snapshot: "s2", createdAt: 2 * hour });
    store.retireSnapshot("boat", "s1");
    usage.sync(2 * hour);
    store.forgetRetired("boat", "s1");
    usage.sync(3 * hour);
    const spans = usage.snapshotSpans(0, 10 * hour, 4 * hour);
    expect(spans.map((span) => [span.snapshot, span.startedAt, span.endedAt])).toEqual([
      ["s1", 0, 3 * hour],
      ["s2", 2 * hour, 4 * hour],
    ]);
    expect(db.one("SELECT COUNT(*) AS count FROM snapshot_usage")).toEqual({ count: 2 });
  });

  test("a sleep checkpoint is kept until the VM wakes", () => {
    const { store, usage, addVm, wake, sleep } = setup();
    addVm("a", "railway");
    wake("a", 0);
    sleep("a", hour, "cp1");
    store.updateVm("a", { checkpoint: null });
    wake("a", 3 * hour);
    const report = usage.report(0, 4 * hour, 4 * hour);
    expect(report.snapshots).toEqual([{ provider: "railway", kind: "checkpoint", count: 1, heldMs: 2 * hour }]);
  });
});

describe("costs", () => {
  test("every size of every provider is priced", () => {
    // AWS and ComputeSDK have no price per size: each VM is priced on its own.
    const unpriced = providerIds
      .filter((id) => id !== "aws" && id !== "computesdk")
      .flatMap((provider) => pricing(provider).sizes.filter((price) => price.runningHourly === null).map((price) => `${provider} ${price.size}`));
    expect(unpriced).toEqual([]);
  });

  test("hourly prices follow the published rates", () => {
    // boxd: 2 vCPU, 8 GiB at $0.047 and $0.014.
    expect(hourly("boxd", "2x8")).toBeCloseTo(2 * 0.047 + 8 * 0.014, 6);
    expect(hourly("boxd", "8x32")).toBeCloseTo(8 * 0.047 + 32 * 0.014, 6);
    // Railway: $40 a vCPU and $20 a GB for a 30 day month.
    expect(hourly("railway", "2x4")).toBeCloseTo((2 * 40 + 4 * 20) / 720, 4);
    // bead publishes the whole machine too.
    expect(hourly("bead", "4x8")).toBeCloseTo(0.034, 6);
    // Boat prices machines flat.
    expect(hourly("boat", "8x16")).toBe(0.072);
    expect(hourly("boat", "16x32")).toBe(0.2);
    // Daytona: 2 vCPU, 4 GiB, and its 8 GiB reserved disk.
    expect(hourly("daytona", "2x4")).toBeCloseTo(2 * 0.0504 + 4 * 0.0162 + 8 * 0.000108, 6);
  });

  test("estimates charge awake and asleep time in US dollars, and flag asleep time without a price", () => {
    expect(estimate("boat", "4x8", 10 * hour, 100 * hour)).toEqual({ amount: 0.36, partial: false });
    // boxd hibernates, so asleep it bills only the disk written, which is storage and left out like every provider's.
    expect(estimate("boxd", "2x8", hour, 700 * hour)).toEqual({ amount: hourly("boxd", "2x8")!, partial: false });
    expect(estimate("railway", "2x4", hour, hour).partial).toBe(true);
    expect(estimate("railway", "2x4", hour, 0).partial).toBe(false);
  });

  test("a VM priced on its own is billed at the price of each wake, and unknown until its price arrives", () => {
    const { store, usage, addVm, wake, sleep } = setup();
    addVm("a", "aws");
    wake("a", 0);
    // The price arrives after the VM woke, and counts for the whole interval.
    store.updateVm("a", { machine: "t3.large, on-demand", runningHourly: 0.1, asleepHourly: 0.01 });
    usage.sync(minute);
    sleep("a", 2 * hour);
    // A spot price changed by the next wake: the first two hours keep the old one.
    store.updateVm("a", { machine: "t3.large, spot", runningHourly: 0.04 });
    wake("a", 12 * hour);
    sleep("a", 13 * hour);
    const [vm] = usage.report(0, 13 * hour, 13 * hour).vms;
    expect(vm!.machine).toBe("t3.large, spot");
    expect(vm!.estimate.amount).toBeCloseTo(2 * 0.1 + 10 * 0.01 + 0.04, 6);
    expect(vm!.estimate.partial).toBe(false);

    addVm("b", "aws");
    wake("b", 0);
    sleep("b", hour);
    const b = usage.report(0, hour, hour).vms.find((entry) => entry.vmId === "b");
    expect(b!.estimate).toEqual({ amount: 0, partial: true });
  });

  test("microsandbox bills each VM by its recorded compute tier and marks unknown-tier awake time partial", () => {
    const { store, usage, wake, sleep } = setup();
    store.insertVm({ id: "msb-perf", provider: "microsandbox", name: "msb-perf", size: "4x8", state: "provisioning", createdAt: 0 });
    wake("msb-perf", 0);
    // Performance rate arrives from Driver.machine after wake: 4*0.048 + 8*0.003 + 40*0.0000625 = 0.2185/hr.
    store.updateVm("msb-perf", { machine: "4 vCPU, 8 GB, Performance", runningHourly: 0.2185, asleepHourly: 0.0025 });
    usage.sync(minute);
    sleep("msb-perf", 2 * hour);

    store.insertVm({ id: "msb-unknown", provider: "microsandbox", name: "msb-unknown", size: "4x8", state: "provisioning", createdAt: 0 });
    wake("msb-unknown", 0);
    sleep("msb-unknown", hour);

    const report = usage.report(0, 3 * hour, 3 * hour);
    const perf = report.vms.find((entry) => entry.vmId === "msb-perf")!;
    expect(perf.sizeLabel).toBe("4 vCPU, 8 GB, Performance");
    expect(perf.estimate.amount).toBeCloseTo(2 * 0.2185 + 1 * 0.0025, 6);
    expect(perf.estimate.partial).toBe(false);

    const unknown = report.vms.find((entry) => entry.vmId === "msb-unknown")!;
    // Unknown awake tier is partial ($0 awake), while asleep disk ($0.0025/hr for 2h) stays exact.
    expect(unknown.estimate.amount).toBeCloseTo(2 * 0.0025, 6);
    expect(unknown.estimate.partial).toBe(true);
  });

  test("a Vast.ai VM costs what its machine does, and at least the cheapest offer while that is unknown", () => {
    const { store, usage, wake, sleep } = setup();
    for (const id of ["h100", "unread"]) store.insertVm({ id, provider: "vast", name: id, size: "4x8", state: "provisioning", createdAt: 0 });
    store.updateVm("h100", { machine: "H100 PCIE, 16 vCPU", runningHourly: 2.5444, asleepHourly: 0.0222 });
    for (const id of ["h100", "unread"]) {
      wake(id, 0);
      sleep(id, 2 * hour);
    }
    const { vms } = usage.report(0, 12 * hour, 12 * hour);
    const costOf = (id: string) => vms.find((vm) => vm.vmId === id)!.estimate;
    expect(costOf("h100")).toEqual({ amount: expect.closeTo(2 * 2.5444 + 10 * 0.0222, 6), partial: false });
    expect(costOf("unread")).toEqual({ amount: expect.closeTo(estimate("vast", "4x8", 2 * hour, 10 * hour).amount, 6), partial: true });
  });

  test("Agent37, listed as the cheapest cloud, has the lowest price at every size it offers", () => {
    const others = providerIds.filter((provider) => provider !== "agent37" && !isFree(provider));
    for (const { size, runningHourly } of pricing("agent37").sizes) {
      for (const provider of others) expect(hourly(provider, size) ?? Infinity).toBeGreaterThan(runningHourly!);
    }
  });

  test("only VMs on the user's own computer or machines are free, and their cost is known to be nothing", () => {
    expect(providerIds.filter(isFree)).toEqual(["docker", "ssh"]);
    expect(estimate("docker", "2x4", 100 * hour, 100 * hour)).toEqual({ amount: 0, partial: false });
    expect(asleepDiskOnly("docker")).toBe(false);
  });

  test("the report totals every provider in one US dollar figure", () => {
    const { usage, addVm, wake, sleep } = setup();
    addVm("a", "boat");
    addVm("b", "boxd");
    wake("a", 0);
    wake("b", 0);
    sleep("a", hour);
    sleep("b", hour);
    const report = usage.report(0, hour, hour);
    expect(report.total.amount).toBeCloseTo(0.036 + hourly("boxd", "2x8")!, 6);
    expect(report.total.partial).toBe(false);
  });
});

describe("the same hours on another provider", () => {
  const vm = (provider: ProviderId, size: VmSize, awakeHours: number, asleepHours: number): VmUsage => ({
    vmId: `${provider}-${size}`, name: "vm", provider, size, machine: null, sizeLabel: size, deleted: false,
    awakeMs: awakeHours * hour, asleepMs: asleepHours * hour, estimate: estimate(provider, size, awakeHours * hour, asleepHours * hour),
  });
  const elsewhere = (vms: VmUsage[], added: ProviderId[]) => hoursElsewhere(vms, added);

  test("names the added provider that saves the most, with only the VMs it has a size for", () => {
    const vms = [vm("daytona", "4x8", 40, 100), vm("e2b", "4x8", 10, 0), vm("e2b", "4x4", 100, 0)];
    expect(elsewhere(vms, ["daytona", "e2b", "instabox", "boat"])).toEqual({
      provider: "instabox",
      // Instabox has no 4 vCPU, 4 GB size, so that VM is left out of both figures.
      vms: 2,
      current: { amount: expect.closeTo(vms[0]!.estimate.amount + vms[1]!.estimate.amount, 9), partial: false },
      there: expect.closeTo(50 * 0.034, 9),
    });
    // What it costs asleep counts too: Agent37 bills the disk.
    expect(elsewhere([vm("daytona", "4x8", 40, 100)], ["agent37"])!.there).toBeCloseTo(estimate("agent37", "4x8", 40 * hour, 100 * hour).amount, 9);
  });

  test("never names the user's own computer, which is free and would always win", () => {
    const vms = [vm("daytona", "4x8", 40, 100)];
    expect(elsewhere(vms, ["docker"])).toBeNull();
    expect(elsewhere(vms, ["docker", "instabox"])).toMatchObject({ provider: "instabox" });
    expect(elsewhere([vm("docker", "4x8", 40, 100)], ["instabox"])).toBeNull();
  });

  test("a cost known only in part is compared at the known part, and says so", () => {
    const [asleepUnknown] = [vm("e2b", "4x8", 10, 100)];
    expect(asleepUnknown.estimate.partial).toBe(true);
    expect(elsewhere([asleepUnknown], ["boat"])).toMatchObject({ provider: "boat", current: { partial: true } });
    // The other way round it cannot be told, since E2B does not publish what a sleeping VM costs.
    expect(elsewhere([vm("daytona", "4x8", 10, 100)], ["e2b"])).toBeNull();
  });

  test("says nothing when no added provider is cheaper, or when the prices do not mean the same", () => {
    expect(elsewhere([vm("instabox", "4x8", 40, 0)], ["instabox", "daytona"])).toBeNull();
    expect(elsewhere([], ["instabox"])).toBeNull();
    // boxd, Railway and bead bill only what is used, and a Vast.ai VM has a GPU.
    for (const provider of ["boxd", "railway", "bead", "vast"] as const) {
      const size = provider === "boxd" ? "4x16" : "4x8";
      expect(elsewhere([vm(provider, size, 100, 0)], ["instabox", "agent37"])).toBeNull();
      expect(elsewhere([vm("daytona", "4x8", 100, 0)], [provider])).toBeNull();
    }
  });
});
