import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { Fleet } from "../src/fleet.ts";
import { Store } from "../src/store.ts";
import { highMemory, parseStats, Stats } from "../src/vm/stats.ts";
import { testEncryption } from "./key.ts";

const gib = 2 ** 30;

/** Output of the stats command, shaped like a real VM's (Instabox, 4 vCPU and 8 GB). */
function output(parts: Partial<Record<string, string>> = {}) {
  const all: Record<string, string> = {
    cpu0: "6.96 20.87\nusage_usec 2736826\ncpu  100 0 157 2089 363 0 15 0 0 0",
    meminfo: "MemTotal:        8155548 kB\nMemAvailable:    7774384 kB",
    "memory.max": "",
    "memory.current": "",
    "memory.stat": "inactive_file 201015296",
    psi: "some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0",
    "cpu.max": "",
    nproc: "4",
    df: "Filesystem     1024-blocks    Used Available Capacity Mounted on\n/dev/vdb          20466256 4194576  16255296      21% /data",
    cpu1: "7.97 24.88\nusage_usec 2752819\ncpu  100 0 159 2488 365 0 15 0 0 0",
  };
  return Object.entries({ ...all, ...parts })
    .map(([name, text]) => `@${name}\n${text ? `${text}\n` : ""}`)
    .join("");
}

describe("parseStats", () => {
  test("reads a VM: meminfo, PSI, CPU from the cgroup counter, and df", () => {
    const stats = parseStats(output(), 1);
    expect(stats.memory).toEqual({ used: (8155548 - 7774384) * 1024, total: 8155548 * 1024 });
    expect(stats.memoryPressure).toBe(0);
    // 15993 µs of CPU over 1.01 s on 4 cores.
    expect(stats.cpu?.cores).toBe(4);
    expect(stats.cpu?.usage).toBeCloseTo(15993 / 1.01e6 / 4, 6);
    expect(stats.disk).toEqual({ used: (20466256 - 16255296) * 1024, total: 20466256 * 1024 });
    expect(stats.highMemory).toBe(false);
  });

  test("leaves pressure out when the kernel has no PSI", () => {
    expect(parseStats(output({ psi: "" }), 1).memoryPressure).toBeNull();
  });

  test("uses a container's cgroup v2 limits instead of the host's meminfo", () => {
    const stats = parseStats(
      output({ "memory.max": "536870912", "memory.current": "500000000", "memory.stat": "inactive_file 20000000", "cpu.max": "50000 100000" }),
      1,
    );
    // Inactive page cache is reclaimable, so it is not used.
    expect(stats.memory).toEqual({ used: 480_000_000, total: 536870912 });
    expect(stats.cpu?.cores).toBe(0.5);
    expect(stats.highMemory).toBe(false);
  });

  test("ignores an unlimited cgroup and falls back to /proc/stat without a cgroup CPU counter", () => {
    const stats = parseStats(
      output({
        "memory.max": "max",
        "memory.current": "300000000",
        "cpu.max": "max 100000",
        cpu0: "1.00 2.00\ncpu  100 0 100 700 100 0 0 0 0 0",
        cpu1: "2.00 3.00\ncpu  200 0 200 900 200 0 0 0 0 0",
      }),
      1,
    );
    expect(stats.memory?.total).toBe(8155548 * 1024);
    // 200 busy ticks out of 500.
    expect(stats.cpu?.cores).toBe(4);
    expect(stats.cpu?.usage).toBeCloseTo(0.4, 6);
  });

  test("reads df with a long device name and survives missing parts", () => {
    const df = "Filesystem                       1024-blocks    Used Available Capacity Mounted on\n/dev/disk/by-id/packstore-rootfs    29985524 3670060  26299080      13% /";
    expect(parseStats(output({ df }), 1).disk?.total).toBe(29985524 * 1024);
    expect(parseStats("", 1)).toEqual({ at: 1, memory: null, memoryPressure: null, cpu: null, disk: null, highMemory: false, gpus: [] });
  });

  test("reads each GPU from nvidia-smi, with what a GPU does not report left null", () => {
    // A Vast.ai RTX 4090 at idle, then a GPU whose driver reports no power or temperature.
    const gpu = "NVIDIA GeForce RTX 4090, 0, 40, 24564, 39, 28.82, 450.00\nNVIDIA A100-SXM4-80GB, 87, 61000, 81920, [N/A], [Not Supported], [Not Supported]";
    expect(parseStats(output({ gpu }), 1).gpus).toEqual([
      { name: "NVIDIA GeForce RTX 4090", usage: 0, memory: { used: 40 * 2 ** 20, total: 24564 * 2 ** 20 }, temperature: 39, power: { draw: 28.82, limit: 450 } },
      { name: "NVIDIA A100-SXM4-80GB", usage: 0.87, memory: { used: 61000 * 2 ** 20, total: 81920 * 2 ** 20 }, temperature: null, power: null },
    ]);
    // No nvidia-smi, or one that failed with a message.
    expect(parseStats(output(), 1).gpus).toEqual([]);
    expect(parseStats(output({ gpu: "NVIDIA-SMI has failed because it couldn't communicate with the NVIDIA driver." }), 1).gpus).toEqual([]);
  });
});

describe("highMemory", () => {
  test("flags 90% used or PSI some avg10 at 10", () => {
    expect(highMemory({ used: 9 * gib, total: 10 * gib }, 0)).toBe(true);
    expect(highMemory({ used: 8.9 * gib, total: 10 * gib }, 9.99)).toBe(false);
    expect(highMemory({ used: 1 * gib, total: 10 * gib }, 10)).toBe(true);
    expect(highMemory(null, null)).toBe(false);
  });

  test("applies to a parsed reading", () => {
    const full = output({ meminfo: "MemTotal:        8155548 kB\nMemAvailable:     400000 kB" });
    expect(parseStats(full, 1).highMemory).toBe(true);
    const stalled = output({ psi: "some avg10=23.50 avg60=4.00 avg300=1.00 total=99\nfull avg10=12.00 avg60=2.00 avg300=0.50 total=50" });
    expect(parseStats(stalled, 1)).toMatchObject({ memoryPressure: 23.5, highMemory: true });
  });
});

describe("highest use over the last week", () => {
  const day = 86_400_000;
  const noon = 20_000 * day + day / 2;
  const memory = (used: number) => ({ used: used * gib, total: 8 * gib });
  const setup = () => {
    const db = openDatabase(":memory:");
    const store = new Store(db, testEncryption);
    store.insertVm({ id: "a", provider: "boat", name: "a", size: "4x8", state: "ready", createdAt: 0 });
    return { db, store };
  };

  test("keeps the highest memory and CPU, each from its own moment, and forgets them after 7 days", () => {
    const { db, store } = setup();
    store.raisePeak("a", memory(3), 0.2, noon);
    store.raisePeak("a", memory(2), 0.9, noon + 1);
    store.raisePeak("a", null, null, noon + 2);
    expect(store.peaks(noon).get("a")).toEqual({ memory: memory(3), cpu: 0.9 });
    store.raisePeak("a", memory(1), 0.1, noon + 6 * day);
    expect(store.peaks(noon + 6 * day).get("a")).toEqual({ memory: memory(3), cpu: 0.9 });
    expect(store.peaks(noon + 7 * day).get("a")).toEqual({ memory: memory(1), cpu: 0.1 });
    // A VM that slept all week has none, and the old day goes with the next reading.
    expect(store.peaks(noon + 20 * day).size).toBe(0);
    store.raisePeak("a", memory(1), 0.1, noon + 7 * day);
    expect(db.all("SELECT day FROM vm_peaks ORDER BY day")).toEqual([{ day: 20_006 }, { day: 20_007 }]);
  });

  test("a reading that is not higher writes nothing, and a VM deleted meanwhile keeps nothing", () => {
    const { db, store } = setup();
    store.raisePeak("a", memory(3), 0.5, noon);
    const changes = () => db.one<{ count: number }>("SELECT total_changes() AS count")!.count;
    const before = changes();
    store.raisePeak("a", memory(3), 0.4, noon + 1);
    expect(changes()).toBe(before);
    store.deleteVm("a");
    store.raisePeak("a", memory(4), 0.6, noon + 2);
    expect(db.all("SELECT * FROM vm_peaks")).toEqual([]);
  });

  test("each reading of an awake VM counts, and stays once it sleeps", async () => {
    const { store } = setup();
    const box = { run: async () => ({ exitCode: 0, stdout: output() }) };
    const fleet = Object.assign(new EventEmitter(), { box: () => box as typeof box | undefined, connected: () => ["a"], diskRead: () => {} });
    const stats = new Stats(fleet as unknown as Fleet, store);
    await stats.sampleAll();
    fleet.box = () => undefined;
    fleet.emit("offline", "a");
    expect(stats.get("a")).toBeNull();
    expect(store.peaks().get("a")).toEqual({ memory: { used: (8155548 - 7774384) * 1024, total: 8155548 * 1024 }, cpu: expect.closeTo(15993 / 1.01e6 / 4, 6) });
  });
});
