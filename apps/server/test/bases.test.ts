import { afterEach, describe, expect, jest, setSystemTime, spyOn, test } from "bun:test";
import { SandboxError } from "@opencoredev/sandbox-sdk";
import type { AgentAuth } from "../src/agent-auth/profiles.ts";
import { openSocket } from "../src/bun/socket.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import { Fleet, SettingUp } from "../src/fleet.ts";
import type { Box, Driver } from "../src/providers/index.ts";
import type { CreateVm } from "../src/providers/types.ts";
import { Secrets, Settings } from "../src/settings.ts";
import { Skills } from "../src/skills.ts";
import { Store } from "../src/store.ts";
import type { Traffic } from "../src/traffic.ts";
import { baseMaxAgeMs, baseRetryMs, baseSetupLimitMs, baseStamp, chooseBase, renewRetryMs } from "../src/vm/bases.ts";
import { setupStamp } from "../src/vm/runtime.ts";
import { testEncryption } from "./key.ts";

const now = 1_000_000_000_000;

async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(5);
  expect(check()).toBe(true);
}
const stamp = setupStamp("1.0.0");

describe("choosing a base snapshot for a new VM", () => {
  const base = { snapshot: "snap1", stamp, createdAt: now - 60_000, builder: null };

  test("uses a recent snapshot that holds what setup installs now", () => {
    expect(chooseBase(base, stamp, now)).toEqual({ from: "snap1", rebuild: false });
  });

  test("creates the plain way and builds one when there is none", () => {
    const plain = { from: null, rebuild: true };
    expect(chooseBase(null, stamp, now)).toEqual(plain);
    expect(chooseBase({ ...base, snapshot: null }, stamp, now)).toEqual(plain);
  });

  test("keeps using an out of date or week old snapshot while a new one builds", () => {
    const previous = { from: "snap1", rebuild: true };
    expect(chooseBase(base, setupStamp("1.0.1"), now)).toEqual(previous);
    expect(chooseBase({ ...base, createdAt: now - baseMaxAgeMs }, stamp, now)).toEqual(previous);
  });
});

const fleets: Fleet[] = [];
afterEach(() => {
  for (const fleet of fleets.splice(0)) fleet.close();
});

/** A VM whose setup and T3 start succeed at once. */
function fakeBox(id: string) {
  const ok = (stdout = "") => ({ ok: true, exitCode: 0, stdout, stderr: "", output: stdout });
  return {
    id,
    run: async (command: string) => (command.includes("well-known") ? ok(`t3 ${btoa(JSON.stringify({ orchestrationProtocolVersion: 2 }))}`) : ok()),
    files: { write: async () => {}, read: async (path: string) => (path.includes("/t3-session-") ? "token" : Promise.reject(new Error("No such file."))) },
    process: () => ({ stop: async () => {} }),
  } as unknown as Box;
}

function setup() {
  const db = openDatabase(":memory:");
  const settings = new Settings(db);
  settings.set("providers", ["boxd"]);
  settings.set("defaultProvider", "boxd");
  settings.set("t3Version", "1.0.0");
  const store = new Store(db, testEncryption);
  const recorded: { operation?: string; status?: string; reason?: string }[] = [];
  const traffic = { record: (entry: (typeof recorded)[number]) => void recorded.push(entry) } as unknown as Traffic;
  const secrets = new Secrets(db, testEncryption);
  const agents = { vmSecrets: async () => ({}), adoptCodex: () => {} } as unknown as AgentAuth;
  const events: string[] = [];
  let boxes = 0;
  let snapshots = 0;
  const driver = {
    create: async (_input: unknown, from?: string) => {
      const box = fakeBox(`sb${++boxes}`);
      events.push(from ? `create ${box.id} from ${from}` : `create ${box.id}`);
      return box;
    },
    snapshot: async (box: Box) => {
      const id = `snap${++snapshots}`;
      events.push(`snapshot ${box.id} as ${id}`);
      return id;
    },
    destroy: async (sandboxId: string) => void events.push(`destroy ${sandboxId}`),
    deleteCheckpoint: async (snapshot: string) => void events.push(`delete ${snapshot}`),
    keepAlive: async () => {},
  };
  const fleet = new Fleet(store, settings, secrets, traffic, agents, new Skills(db, testEncryption), openSocket);
  fleet.driver = () => driver as unknown as Driver;
  fleets.push(fleet);
  return { fleet, store, settings, secrets, recorded, driver, events };
}

describe("base snapshots", () => {
  test("the first VMs start the plain way while one build runs, then new VMs start from its snapshot", async () => {
    const { fleet, store, events } = setup();
    await Promise.all([fleet.create(), fleet.create()]);
    await fleet.bases.settled();
    // One build for both creates: its VM is set up, saved and deleted.
    expect(events.filter((event) => event.startsWith("snapshot"))).toHaveLength(1);
    const builder = /^snapshot (\S+) as snap1$/.exec(events.find((event) => event.startsWith("snapshot"))!)![1];
    expect(events).toContain(`destroy ${builder}`);
    expect(store.base("boxd", "2x8")).toMatchObject({ snapshot: "snap1", stamp, builder: null });

    events.length = 0;
    await fleet.create();
    expect(events).toEqual([expect.stringMatching(/^create sb\d+ from snap1$/)]);
  });

  // Boat replaces the home folder's disk a minute after a start. A setup script that ran meanwhile could spoil the snapshot.
  test("only a build asks for a VM whose home folder is ready too, as its setup script runs there", async () => {
    const { fleet, driver } = setup();
    const create = driver.create;
    const asked: unknown[] = [];
    driver.create = async (input, from) => (asked.push((input as { usesHome?: boolean }).usesHome), create(input, from));
    await fleet.create();
    await fleet.bases.settled();
    expect(asked).toEqual([undefined, true]);
  });

  test("the build waits for the new VM, so it cannot take the last VM the provider allows", async () => {
    const { fleet, driver, events } = setup();
    const create = driver.create;
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    driver.create = async (input, from) => (events.length ? create(input, from) : (await held, create(input, from)));
    const creating = fleet.create();
    await Bun.sleep(10);
    expect(events).toEqual([]);
    release();
    await creating;
    await fleet.bases.settled();
    expect(events[0]).toBe("create sb1");
    expect(events[1]).toBe("create sb2");
    expect(events[2]).toBe("snapshot sb2 as snap1");
  });

  test("a new t3 version rebuilds while new VMs start from the old snapshot, which is deleted once the new one is saved", async () => {
    const { fleet, store, settings, events } = setup();
    store.saveBase("boxd", "2x8", { snapshot: "old", stamp, createdAt: Date.now() });
    settings.set("t3Version", "1.0.1");
    await fleet.create();
    expect(events[0]).toBe("create sb1 from old");
    // The provider stays usable, and says it is updating.
    expect(fleet.setup("boxd")).toEqual({ state: "ready", updatingSince: expect.any(Number) });
    await fleet.bases.settled();
    expect(fleet.setup("boxd")).toEqual({ state: "ready", updatingSince: null });
    expect(events.at(-1)).toBe("delete old");
    expect(store.base("boxd", "2x8")).toMatchObject({ snapshot: "snap1", stamp: setupStamp("1.0.1") });
  });

  test("the hourly T3 check rebuilds an out of date snapshot without waiting for a new VM", async () => {
    const { fleet, store, settings, events } = setup();
    store.saveBase("boxd", "2x8", { snapshot: "old", stamp, createdAt: Date.now() });
    await fleet.checkT3();
    await fleet.bases.settled();
    expect(events).toEqual([]);

    settings.set("t3Version", "1.0.1");
    await fleet.checkT3();
    await until(() => fleet.setup("boxd").state === "ready" && store.base("boxd", "2x8")?.snapshot === "snap1");
    expect(events).toContain("delete old");
  });

  test("a replaced snapshot the provider will not delete yet is deleted once the VMs made from it are", async () => {
    const { fleet, store, settings, driver, events } = setup();
    store.saveBase("boxd", "2x8", { snapshot: "old", stamp, createdAt: Date.now() });
    const vm = await fleet.create();
    // E2B refuses while a VM made from the snapshot exists.
    let inUse = true;
    driver.deleteCheckpoint = async (snapshot) => {
      if (inUse) throw new Error("Template is in use.");
      events.push(`delete ${snapshot}`);
    };
    settings.set("t3Version", "1.0.1");
    await fleet.create();
    await fleet.bases.settled();
    expect(store.retiredSnapshots("boxd")).toEqual(["old"]);

    inUse = false;
    await fleet.destroy(vm.id);
    await until(() => store.retiredSnapshots("boxd").length === 0);
    expect(events).toContain("delete old");
  });

  test("a snapshot the provider no longer has falls back to a plain create and is replaced", async () => {
    const { fleet, store, driver, events } = setup();
    store.saveBase("boxd", "2x8", { snapshot: "gone", stamp, createdAt: Date.now() });
    const create = driver.create;
    const missing = new SandboxError("Snapshot not found.", { code: "not_found" });
    driver.create = async (input, from) => (from === "gone" ? Promise.reject(missing) : create(input, from));
    const vm = await fleet.create();
    expect(events).toContain(`create ${vm.sandboxId}`);
    await fleet.bases.settled();
    expect(events).toContain("delete gone");
    expect(store.base("boxd", "2x8")?.snapshot).toBe("snap1");
  });

  test("a full plan or another error creating from a snapshot leaves the snapshot alone", async () => {
    const { fleet, store, driver, events } = setup();
    store.saveBase("boxd", "2x8", { snapshot: "snap0", stamp, createdAt: Date.now() });
    const create = driver.create;
    let refusal: Error = new SandboxError("Quota exceeded.", { code: "quota" });
    driver.create = async (input, from) => (from ? Promise.reject(refusal) : create(input, from));
    // Full: a plain create would be refused too, so none is tried.
    await expect(fleet.create()).rejects.toBe(refusal);
    expect(events).toEqual([]);
    refusal = new SandboxError("Bad gateway.", { code: "unavailable" });
    await fleet.create();
    await fleet.bases.settled();
    expect(events).toEqual(["create sb1"]);
    expect(store.base("boxd", "2x8")?.snapshot).toBe("snap0");
    expect(store.retiredSnapshots("boxd")).toEqual([]);
  });

  test("a build VM left by a restart is deleted before the next VM is created, so it cannot hold the last VM allowed", async () => {
    const { fleet, store, events } = setup();
    store.saveBase("boxd", "2x8", { builder: "stale" });
    await fleet.create();
    await fleet.bases.settled();
    expect(events[0]).toBe("destroy stale");
    expect(events[1]).toBe("create sb1");
    expect(store.base("boxd", "2x8")?.builder).toBeNull();
  });

  test("a build VM slow to delete holds up neither the snapshot nor new VMs, and stays on record until it is gone", async () => {
    const { fleet, store, driver, events } = setup();
    fleet.bases.removeWaitMs = 20;
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const destroy = driver.destroy;
    let destroys = 0;
    driver.destroy = async (id) => (destroys++, await held, destroy(id));
    await fleet.create();
    await fleet.bases.settled();
    const builder = store.base("boxd", "2x8")?.builder;
    expect(builder).toBeTruthy();
    expect(store.base("boxd", "2x8")?.snapshot).toBe("snap1");

    await fleet.create();
    expect(events.at(-1)).toMatch(/ from snap1$/);
    // The second create did not ask for the same delete again.
    expect(destroys).toBe(1);
    release();
    await until(() => store.base("boxd", "2x8")?.builder === null);
    expect(events).toContain(`destroy ${builder}`);
  });

  test("a build VM left on record is deleted on start, even for a removed provider, and a running build's is not", async () => {
    const { fleet, store, driver, events } = setup();
    store.saveBase("e2b", "4x4", { builder: "orphan" });
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    driver.snapshot = async () => (await held, "snap1");
    await fleet.create();
    await until(() => store.base("boxd", "2x8")?.builder != null);
    await fleet.resume();
    await until(() => events.includes("destroy orphan"));
    expect(store.builders("e2b")).toEqual([]);
    expect(events.filter((event) => event.startsWith("destroy"))).toEqual(["destroy orphan"]);
    release();
    await fleet.bases.settled();
  });

  test("removing a provider keeps a build VM it could not delete on record, so the next start deletes it", async () => {
    const { fleet, store, driver, events } = setup();
    store.saveBase("boxd", "2x8", { snapshot: "snap0", stamp, createdAt: Date.now(), builder: "stuck" });
    const destroy = driver.destroy;
    driver.destroy = async () => Promise.reject(new Error("Provider is down."));
    await fleet.bases.drop("boxd");
    expect(store.base("boxd", "2x8")).toEqual({ snapshot: null, stamp: null, createdAt: null, builder: "stuck" });
    expect(events).toContain("delete snap0");

    // As for a provider whose driver cannot even open.
    const open = fleet.driver;
    fleet.driver = () => {
      throw new Error("No API key.");
    };
    await fleet.bases.reap();
    fleet.driver = open;
    driver.destroy = destroy;
    await fleet.bases.reap();
    expect(events).toContain("destroy stuck");
    expect(store.builders()).toEqual([]);
  });

  test("a provider removed while its first build was being prepared builds nothing", async () => {
    const { fleet, settings, events } = setup();
    const preparing = fleet.prepareBase("boxd");
    settings.set("providers", []);
    await preparing;
    await fleet.bases.settled();
    expect(events).toEqual([]);
  });

  test("a failed build is not retried on every create", async () => {
    const { fleet, store, driver, events } = setup();
    driver.snapshot = async () => Promise.reject(new Error("Snapshots are not enabled."));
    await fleet.create();
    await fleet.bases.settled();
    await fleet.create();
    await fleet.bases.settled();
    // Two VMs, one build VM, and the build VM deleted after the failure.
    expect(events.filter((event) => event.startsWith("create"))).toHaveLength(3);
    expect(events.filter((event) => event.startsWith("destroy"))).toHaveLength(1);
    expect(store.base("boxd", "2x8")?.snapshot ?? null).toBeNull();
  });

  test("providers that cannot snapshot create the plain way and build nothing", async () => {
    const { fleet, store, driver, events } = setup();
    delete (driver as Partial<typeof driver>).snapshot;
    fleet.prepareBase("boxd");
    expect(fleet.setup("boxd")).toEqual({ state: "unsupported" });
    await fleet.create();
    await fleet.bases.settled();
    expect(events).toEqual(["create sb1"]);
    expect(store.base("boxd", "2x8")).toBeNull();
  });
});

describe("setting up a provider", () => {
  test("no VM is created on a provider while its first snapshot builds, and the first one starts from it", async () => {
    const { fleet, events } = setup();
    fleet.prepareBase("boxd");
    expect(fleet.setup("boxd")).toEqual({ state: "building", startedAt: expect.any(Number) });
    await expect(fleet.create()).rejects.toBeInstanceOf(SettingUp);
    await expect(fleet.create({ provider: "boxd", size: "4x16" })).rejects.toBeInstanceOf(SettingUp);
    await fleet.bases.settled();
    expect(fleet.setup("boxd")).toEqual({ state: "ready", updatingSince: null });
    events.length = 0;
    await fleet.create();
    expect(events).toEqual(["create sb2 from snap1"]);
  });

  test("the provider stays set up only once the build VM is deleted, so a plan with one VM has it free again", async () => {
    const { fleet, driver } = setup();
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const destroy = driver.destroy;
    driver.destroy = async (sandboxId) => (await held, destroy(sandboxId));
    fleet.prepareBase("boxd");
    await Bun.sleep(10);
    expect(fleet.setup("boxd").state).toBe("building");
    await expect(fleet.create()).rejects.toBeInstanceOf(SettingUp);
    release();
    await fleet.bases.settled();
    expect(fleet.setup("boxd").state).toBe("ready");
  });

  test("providers already added with no snapshot build on start and wait for it", async () => {
    const { fleet } = setup();
    await fleet.resume();
    expect(fleet.setup("boxd").state).toBe("building");
    await expect(fleet.create()).rejects.toBeInstanceOf(SettingUp);
    await fleet.bases.settled();
    expect(fleet.setup("boxd").state).toBe("ready");
  });

  test("while the default provider sets up, new VMs go to another added provider that is ready", async () => {
    const { fleet, store, settings } = setup();
    settings.set("providers", ["boxd", "e2b"]);
    store.saveBase("e2b", "4x4", { snapshot: "e2b-base", stamp, createdAt: Date.now() });
    fleet.prepareBase("boxd");
    expect((await fleet.create()).provider).toBe("e2b");
    // A repository rule naming it falls back the same way.
    settings.set("repoRules", [{ repo: "acme/app", provider: "boxd", size: null }]);
    expect(fleet.placement("https://github.com/acme/app").provider).toBe("e2b");
    await fleet.bases.settled();
    expect(fleet.placement("https://github.com/acme/app").provider).toBe("boxd");
  });

  test("a failed setup shows why, leaves the provider usable the plain way, and builds again only on retry", async () => {
    const { fleet, store, driver, events } = setup();
    const create = driver.create;
    // A plan whose only VM is taken: the build cannot get one.
    driver.create = async () => Promise.reject(new Error("Machine limit reached.\nUpgrade your plan."));
    fleet.prepareBase("boxd");
    await fleet.bases.settled();
    expect(fleet.setup("boxd")).toEqual({ state: "failed", reason: "Machine limit reached." });

    driver.create = create;
    await fleet.create();
    fleet.prepareBase("boxd");
    await fleet.bases.settled();
    // The VM, and no build after it.
    expect(events).toEqual(["create sb1"]);
    expect(fleet.setup("boxd").state).toBe("failed");

    fleet.prepareBase("boxd", true);
    expect(fleet.setup("boxd").state).toBe("building");
    await fleet.bases.settled();
    expect(fleet.setup("boxd")).toEqual({ state: "ready", updatingSince: null });
    expect(store.base("boxd", "2x8")?.snapshot).toBe("snap1");
  });

  test("every build logs its start, and its end with the time taken or the reason it failed", async () => {
    const { fleet, driver } = setup();
    const refused = new SandboxError("Boat POST /sandboxes failed (HTTP 401 unauthorized): unauthorized.", { code: "auth" });
    const logs: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: string) => void logs.push(line));
    const error = spyOn(console, "error").mockImplementation((line: string) => void logs.push(line));
    try {
      const create = driver.create;
      driver.create = async () => Promise.reject(refused);
      fleet.prepareBase("boxd");
      await fleet.bases.settled();
      // A rotated or revoked key: the reason says what to do, not the HTTP error.
      expect(fleet.setup("boxd")).toEqual({ state: "failed", reason: "boxd refused the API key. Enter a new one in Accounts." });
      driver.create = create;
      fleet.prepareBase("boxd", true);
      await fleet.bases.settled();
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
    expect(logs).toEqual([
      "[base boxd:2x8] build started",
      expect.stringMatching(/^\[base boxd:2x8\] build failed after \d+ s: boxd refused the API key\. Enter a new one in Accounts\.$/),
      "[base boxd:2x8] build started",
      expect.stringMatching(/^\[base boxd:2x8\] ready in \d+ s$/),
    ]);
  });

  test("a build given up while its VM is being deleted does not publish its snapshot", async () => {
    const { fleet, store, driver } = setup();
    let destroying = false;
    driver.destroy = () => ((destroying = true), new Promise<undefined>(() => {}));
    jest.useFakeTimers();
    try {
      fleet.prepareBase("boxd");
      for (let i = 0; i < 200 && !destroying; i++) await new Promise((resolve) => setImmediate(resolve));
      jest.advanceTimersByTime(baseSetupLimitMs);
    } finally {
      jest.useRealTimers();
    }
    await until(() => store.retiredSnapshots("boxd").includes("snap1"));
    expect(store.base("boxd", "2x8")?.snapshot ?? null).toBeNull();
    expect(fleet.setup("boxd").state).toBe("failed");
  });

  test("a build that hangs is given up at the limit: its VM is deleted and Retry builds again at once", async () => {
    const { fleet, store, driver, events } = setup();
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const snapshot = driver.snapshot;
    driver.snapshot = async (box) => (await held, snapshot(box));
    jest.useFakeTimers();
    try {
      fleet.prepareBase("boxd");
      // Fake timers stop `Bun.sleep`, so this waits on the event loop instead.
      for (let i = 0; i < 200 && !store.base("boxd", "2x8")?.builder; i++) await new Promise((resolve) => setImmediate(resolve));
      jest.advanceTimersByTime(baseSetupLimitMs);
    } finally {
      jest.useRealTimers();
    }
    const builder = events.find((event) => event.startsWith("create"))!.slice("create ".length);
    expect(fleet.setup("boxd")).toEqual({ state: "failed", reason: "Setup took longer than 15 minutes." });
    await until(() => events.includes(`destroy ${builder}`));
    expect(store.base("boxd", "2x8")?.builder).toBeNull();

    driver.snapshot = snapshot;
    fleet.prepareBase("boxd", true);
    expect(fleet.setup("boxd").state).toBe("building");
    await fleet.bases.settled();
    expect(store.base("boxd", "2x8")).toMatchObject({ snapshot: "snap1", builder: null });

    // The stuck call returns at last: its snapshot is too late to use and goes with the replaced ones.
    release();
    await until(() => store.retiredSnapshots("boxd").includes("snap2"));
    expect(store.base("boxd", "2x8")?.snapshot).toBe("snap1");
    expect(fleet.setup("boxd")).toEqual({ state: "ready", updatingSince: null });
  });

  test("a new region replaces the snapshot of every size, and no VM starts from the old region's meanwhile", async () => {
    const { fleet, store, events } = setup();
    store.saveBase("boxd", "2x8", { snapshot: "old", stamp, createdAt: Date.now() });
    store.saveBase("boxd", "4x16", { snapshot: "old-large", stamp, createdAt: Date.now() });
    fleet.bases.move("boxd");
    fleet.prepareBase("boxd", true);
    expect(fleet.setup("boxd").state).toBe("building");
    await expect(fleet.create()).rejects.toThrow(SettingUp);
    await fleet.bases.settled();
    expect(events).toEqual(expect.arrayContaining(["delete old", "delete old-large"]));

    events.length = 0;
    await fleet.create();
    expect(events).toEqual([expect.stringMatching(/^create sb\d+ from snap1$/)]);
    // Another size has none until a VM needs it.
    expect(store.base("boxd", "4x16")?.snapshot).toBeNull();
  });

  test("a build under way in the old region is never used, however late it ends", async () => {
    const { fleet, store, driver, events } = setup();
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const snapshot = driver.snapshot;
    driver.snapshot = async (box) => (await held, snapshot(box));
    fleet.prepareBase("boxd");
    await until(() => Boolean(store.base("boxd", "2x8")?.builder));
    const builder = store.base("boxd", "2x8")!.builder!;

    driver.snapshot = snapshot;
    fleet.bases.move("boxd");
    fleet.prepareBase("boxd", true);
    await fleet.bases.settled();
    expect(events).toContain(`destroy ${builder}`);
    expect(store.base("boxd", "2x8")).toMatchObject({ snapshot: "snap1", builder: null });

    release();
    await until(() => store.retiredSnapshots("boxd").includes("snap2"));
    expect(store.base("boxd", "2x8")?.snapshot).toBe("snap1");
    expect(fleet.setup("boxd")).toEqual({ state: "ready", updatingSince: null });
  });

  test("removing a provider does not wait for a build that was given up", async () => {
    const { fleet, store, settings, driver } = setup();
    driver.snapshot = () => new Promise<string>(() => {});
    jest.useFakeTimers();
    try {
      fleet.prepareBase("boxd");
      for (let i = 0; i < 200 && !store.base("boxd", "2x8")?.builder; i++) await new Promise((resolve) => setImmediate(resolve));
      jest.advanceTimersByTime(baseSetupLimitMs);
    } finally {
      jest.useRealTimers();
    }
    settings.set("providers", []);
    const dropped = await Promise.race([fleet.bases.drop("boxd").then(() => true), Bun.sleep(500).then(() => false)]);
    expect(dropped).toBe(true);
  });
});

describe("a repository's own snapshot", () => {
  const url = "https://github.com/Acme/app.git";
  const own = (store: Store) => store.base("boxd", "2x8", "acme/app");
  const rule = (setupScript: string) => [{ repo: "Acme/app", provider: null, size: null, setupScript }];

  /** `setup`, with the plain snapshot built, a repository opened, and the scripts each VM ran. */
  function opened() {
    const context = setup();
    const { store, driver, settings } = context;
    store.saveBase("boxd", "2x8", { snapshot: "plain", stamp, createdAt: Date.now() });
    store.insertProject({ id: "p1", url, branch: null, title: "app", createdAt: 0 });
    const ran: string[] = [];
    const script = { exit: 0, running: undefined as Promise<void> | undefined };
    const create = driver.create;
    driver.create = async (input, from) => {
      const box = await create(input, from);
      const run = box.run.bind(box) as unknown as (command: string, options?: { stdin?: string }) => Promise<unknown>;
      const answer = async (command: string, options?: { stdin?: string; signal?: AbortSignal }) => {
        const said = (stdout: string) => ({ ok: true, exitCode: 0, stdout, stderr: "", output: stdout });
        const written = /\/script' <<'VMBRIDGE_FILE'\n([^]*?)VMBRIDGE_FILE/.exec(options?.stdin ?? "")?.[1];
        if (written) {
          const text = Buffer.from(written, "base64").toString();
          if (!text.includes("vb-warm.sh")) ran.push(`${box.id}: ${text}`);
          return said("started");
        }
        if (options?.stdin?.includes("state=running")) {
          const { signal } = options;
          if (script.running) await Promise.race([script.running, new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()))]);
          return said(`exit ${script.exit}`);
        }
        if (options?.stdin?.includes("tail -c")) return said("Reading package lists\nE: no such package");
        return run(command, options);
      };
      return Object.assign(box, { run: answer });
    };
    return { ...context, ran, script, prepare: async () => (await context.fleet.prepareRepos(), context.fleet.bases.settled()), setScript: (text: string) => settings.set("repoRules", rule(text)) };
  }

  test("is built from the plain one by running its script, and holds nothing for other repositories", async () => {
    const { fleet, store, events, ran, prepare, setScript } = opened();
    setScript("install meteor");
    await prepare();
    expect(events).toEqual(["create sb1 from plain", "snapshot sb1 as snap1", "destroy sb1"]);
    expect(ran).toEqual(["sb1: install meteor"]);
    expect(own(store)).toMatchObject({ snapshot: "snap1", stamp: baseStamp("1.0.0", { script: "install meteor" }), builder: null });
    expect(store.base("boxd", "2x8")?.snapshot).toBe("plain");
    expect(fleet.repoSetups()).toEqual([{ repo: "Acme/app", source: "dashboard", snapshot: { state: "ready", updatingSince: null } }]);

    events.length = 0;
    await fleet.create({ init: fleet.initScript(url)! });
    await fleet.create();
    expect(events).toEqual(["create sb2 from snap1", "create sb3 from plain"]);
  });

  /** Every program the build runs on its VM, in order. `fail` makes the clone fail. */
  function programs(context: ReturnType<typeof opened>, fail = false) {
    const { driver } = context;
    const seen: string[] = [];
    const create = driver.create;
    driver.create = async (input, from) => {
      const box = await create(input, from);
      const run = box.run.bind(box) as (command: string, options?: { stdin?: string }) => ReturnType<Box["run"]>;
      return Object.assign(box, {
        run: async (command: string, options?: { stdin?: string }) => {
          const program = options?.stdin ?? command;
          seen.push(program);
          if (fail && program.includes("clone --quiet")) return { ok: false, exitCode: 128, stdout: "", stderr: "fatal: repository not found", output: "" };
          return run(command, options);
        },
      });
    };
    return seen;
  }

  test("also holds the repository, cloned after its script by the one program that gets the GitHub token", async () => {
    const context = opened();
    context.secrets.set("github.token", "ghp_secret");
    const seen = programs(context);
    context.setScript("install meteor");
    await context.prepare();
    const clone = seen.findIndex((program) => program.includes("clone --quiet"));
    expect(seen[clone]).toContain("-- 'https://github.com/Acme/app.git' '/workspace/app'");
    expect(seen.flatMap((program, index) => (program.includes("ghp_secret") ? [index] : []))).toEqual([clone]);
    expect(seen.findIndex((program) => program.includes("echo started"))).toBeLessThan(clone);
    expect(own(context.store)?.snapshot).toBe("snap1");
  });

  test("of a repository kept separate without the GitHub token is made without it, and never from one made with it", async () => {
    const context = opened();
    const { fleet, store, settings, secrets, events } = context;
    const seen = programs(context);
    secrets.set("github.token", "ghp_secret");
    context.setScript("install meteor");
    await context.prepare();
    expect(own(store)?.snapshot).toBe("snap1");

    const separate = (github: boolean) => settings.set("repoRules", [{ ...rule("install meteor")[0]!, separate: { github, agent: null } }]);
    separate(false);
    seen.length = 0;
    events.length = 0;
    // Until its own is ready, it starts from the one that holds nothing of anyone.
    await fleet.create({ init: fleet.initScript(url)!, url });
    expect(events[0]).toBe("create sb2 from plain");
    await context.prepare();
    expect(seen.some((program) => program.includes("clone --quiet"))).toBe(true);
    expect(seen.join()).not.toContain("ghp_secret");
    // The one made with it is deleted.
    await until(() => own(store) === null);
    events.length = 0;
    await fleet.create({ init: fleet.initScript(url)!, url });
    expect(events).toEqual(["create sb4 from snap2"]);

    // Allowed the token, it is as any other again.
    separate(true);
    seen.length = 0;
    await context.prepare();
    expect(seen.join()).toContain("ghp_secret");
  });

  test("still holds the tools when the repository cannot be cloned, and the logs say why", async () => {
    const context = opened();
    const seen = programs(context, true);
    context.setScript("install meteor");
    await context.prepare();
    expect(seen.some((program) => program.includes("rm -rf -- '/workspace/app'"))).toBe(true);
    expect(own(context.store)?.snapshot).toBe("snap1");
    expect(context.fleet.repoSetups()[0]?.snapshot).toEqual({ state: "ready", updatingSince: null });
    expect(context.recorded).toContainEqual(expect.objectContaining({ operation: "clone Acme/app into its snapshot", status: "error", reason: expect.stringContaining("repository not found") }));
  });

  test("a renewal whose clone fails keeps the snapshot that has the code, and does not call its tools broken", async () => {
    const context = opened();
    const { fleet, store } = context;
    context.setScript("install meteor");
    await context.prepare();
    programs(context, true);
    fleet.bases.rebuild("boxd", "2x8", "1.0.0", false, fleet.initScript(url)!, true);
    await fleet.bases.settled();
    expect(own(store)?.snapshot).toBe("snap1");
    expect(store.retiredSnapshots("boxd")).toEqual([]);
    expect(fleet.repoSetups()[0]?.snapshot).toEqual({ state: "ready", updatingSince: null });
  });

  // A lockfile that cannot be installed had a VM build for nothing every 10 minutes.
  test("a renewal that failed is not tried again for a day, while other builds are", async () => {
    const context = opened();
    const { fleet } = context;
    context.setScript("install meteor");
    await context.prepare();
    programs(context, true);
    const builds = () => context.recorded.filter(({ operation }) => operation === "clone Acme/app into its snapshot").length;
    const rebuild = async (renew: boolean) => {
      fleet.bases.rebuild("boxd", "2x8", "1.0.0", false, fleet.initScript(url)!, renew);
      await fleet.bases.settled();
      return builds();
    };
    const failedAt = Date.now();
    expect(await rebuild(true)).toBe(1);
    try {
      setSystemTime(failedAt + baseRetryMs + 60_000);
      expect(await rebuild(true)).toBe(1);
      setSystemTime(failedAt + renewRetryMs + 60_000);
      expect(await rebuild(true)).toBe(2);
      setSystemTime(failedAt + renewRetryMs + baseRetryMs + 120_000);
      expect(await rebuild(false)).toBe(3);
    } finally {
      setSystemTime();
    }
  });

  test("comes from the repository's vb-init.sh, unless a script is saved in the dashboard", async () => {
    const { fleet, store, settings, ran, prepare, setScript } = opened();
    const file = { text: "from file\r\n" as string | null };
    fleet.readInitFile = async (repo) => (expect(repo).toBe("acme/app"), file.text);
    const reread = () => store.saveInitFile("acme/app", store.initFile("acme/app")?.script ?? null, 0);
    await prepare();
    expect(fleet.repoSetups()[0]?.source).toBe("file");
    setScript("from dashboard");
    await prepare();
    settings.set("repoRules", []);
    // GitHub down: the script stays as last read.
    fleet.readInitFile = async () => Promise.reject(new Error("Could not reach GitHub."));
    reread();
    await prepare();
    expect(ran.map((line) => line.replace(/^sb\d+: /, ""))).toEqual(["from file\n", "from dashboard", "from file\n"]);

    // Deleted from the repository: its snapshot goes too.
    fleet.readInitFile = async () => null;
    reread();
    await prepare();
    await until(() => own(store) === null);
    expect(fleet.repoSetups()).toEqual([]);
    expect(store.retiredSnapshots("boxd")).toEqual([]);
  });

  test("a new T3 version waits for the repository's next new VM, so one nobody uses costs nothing", async () => {
    const { fleet, store, settings, events, prepare, setScript } = opened();
    setScript("install meteor");
    await prepare();
    settings.set("t3Version", "1.0.1");
    events.length = 0;
    await prepare();
    expect(events).toEqual([]);
    await fleet.create({ init: fleet.initScript(url)! });
    await fleet.bases.settled();
    expect(events[0]).toBe("create sb2 from snap1");
    expect(own(store)?.stamp).toBe(baseStamp("1.0.1", fleet.initScript(url)!));
  });

  test("a script that fails keeps the older snapshot, says why, and is not built again until it changes or on retry", async () => {
    const { fleet, store, events, ran, script, prepare, setScript } = opened();
    setScript("v1");
    await prepare();
    setScript("v2");
    script.exit = 100;
    await prepare();
    expect(own(store)?.snapshot).toBe("snap1");
    expect(fleet.repoSetups()[0]?.snapshot).toEqual({ state: "failed", reason: "The setup script failed (exit 100): E: no such package" });
    // Its VM is gone, and the plain snapshot untouched.
    expect(events.filter((event) => event.startsWith("destroy"))).toHaveLength(2);
    expect(fleet.setup("boxd").state).toBe("ready");

    await prepare();
    await fleet.create({ init: fleet.initScript(url)! });
    await fleet.bases.settled();
    expect(ran).toHaveLength(2);
    fleet.retryRepo("acme/app");
    await fleet.bases.settled();
    expect(ran).toHaveLength(3);
    script.exit = 0;
    setScript("v3");
    await prepare();
    expect(ran).toHaveLength(4);
    expect(fleet.repoSetups()[0]?.snapshot.state).toBe("ready");
  });

  test("a script changed while its snapshot builds stops that build, and the new one builds right away", async () => {
    const { fleet, store, script, events, ran, setScript } = opened();
    script.running = new Promise(() => {});
    setScript("v1");
    await fleet.prepareRepos();
    await until(() => ran.length === 1);
    setScript("v2");
    script.running = undefined;
    await fleet.prepareRepos();
    await until(() => own(store)?.snapshot != null);
    expect(ran).toEqual(["sb1: v1", "sb2: v2"]);
    // The first build made no snapshot, and its VM is gone.
    expect(events.filter((event) => event.startsWith("snapshot"))).toEqual(["snapshot sb2 as snap1"]);
    expect(events).toContain("destroy sb1");
    expect(fleet.repoSetups()[0]?.snapshot).toEqual({ state: "ready", updatingSince: null });
  });

  test("with limited internet access, the VM it is built on is limited too, and one that cannot be makes none", async () => {
    const { fleet, store, settings, driver, prepare } = opened();
    const asked: (string[] | undefined)[] = [];
    const create = driver.create;
    driver.create = async (input, from) => (asked.push((input as CreateVm).hosts), create(input, from));
    const limited = { ...rule("install meteor")[0]!, limitInternet: { hosts: ["api.example.com"] } };
    settings.set("repoRules", [limited]);
    await prepare();
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("api.example.com");
    expect(own(store)?.snapshot).toBe("snap1");

    settings.set("providers", ["boxd", "daytona"]);
    settings.set("repoRules", [{ ...limited, provider: "daytona" }]);
    await prepare();
    expect(asked).toHaveLength(1);
    expect(fleet.repoSetups()[0]?.snapshot).toEqual({ state: "failed", reason: "Daytona cannot limit internet access." });
  });

  test("a script saved before the repository is opened gets its snapshot too, and keeps it", async () => {
    const { fleet, store, settings, prepare } = opened();
    settings.set("repoRules", [{ repo: "Acme/later", provider: null, size: null, setupScript: "install meteor" }]);
    await prepare();
    await prepare();
    expect(store.base("boxd", "2x8", "acme/later")?.snapshot).toBe("snap1");
    expect(fleet.repoSetups()).toEqual([{ repo: "Acme/later", source: "dashboard", snapshot: { state: "ready", updatingSince: null } }]);
  });

  test("providers that cannot snapshot build nothing for it", async () => {
    const { fleet, driver, events, prepare, setScript } = opened();
    delete (driver as Partial<typeof driver>).snapshot;
    setScript("install meteor");
    await prepare();
    expect(events).toEqual([]);
    expect(fleet.repoSetups()[0]?.snapshot).toEqual({ state: "unsupported" });
  });
});
