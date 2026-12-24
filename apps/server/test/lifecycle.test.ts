import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import type { AgentAuth, AgentSecrets } from "../src/agent-auth/profiles.ts";
import { BudgetReached } from "../src/budget.ts";
import { bunMachine } from "../src/bun/machine.ts";
import { openSocket } from "../src/bun/socket.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import { Fleet } from "../src/fleet.ts";
import { Clones } from "../src/gateway/clones.ts";
import { FileTrees } from "../src/gateway/files.ts";
import { Hub } from "../src/gateway/hub.ts";
import { Rpc, type RpcClient } from "../src/gateway/rpc.ts";
import { threadStamp } from "../src/gateway/saved.ts";
import type { Projection, Shell, Wire } from "../src/gateway/types.ts";
import { SandboxError } from "@opencoredev/sandbox-sdk";
import type { SandboxInfo } from "@opencoredev/sandbox-sdk/provider";
import { providers, type Box, type Driver } from "../src/providers/index.ts";
import { noCapacity, type CreateVm } from "../src/providers/types.ts";
import { saveEnvVars, saveRepoEnvVars, Secrets, Settings } from "../src/settings.ts";
import { Skills } from "../src/skills.ts";
import type { VmLoad } from "../src/placement.ts";
import { Store } from "../src/store.ts";
import { Traffic } from "../src/traffic.ts";
import { T3Rejected } from "../src/vm/backend.ts";
import { takeCheckout } from "../src/vm/saved-checkout.ts";
import { programFiles } from "./vm-program.ts";
import { testEncryption } from "./key.ts";

/** No resource readings: placement goes by thread counts and size labels alone. */
const unmeasured = { get: () => null, lastDisk: () => null };

/** Returned by a fake T3 answer to leave the request open, as T3 does for streams. */
const open = Symbol("open");
/** Returned by a fake T3 answer to fail the request, as T3 does when it rejects a command. */
const fail = Symbol("fail");

/** Just enough of a T3 server for a `Backend`: socket tickets, the RPC socket, and the shell read. */
function fakeT3() {
  const sockets = new Set<ServerWebSocket<unknown>>();
  const state = {
    sockets,
    shell: { threads: [{ id: "t1", status: "idle" }], archivedThreads: [], projects: [] } as Shell,
    answer: (tag: string, _payload: Wire, _requestId?: unknown): unknown => (tag.toLowerCase().includes("subscribe") ? open : null),
    /** A thread's whole history, as `GET /api/orchestration/threads/:threadId` answers it. */
    thread: async (threadId: string): Promise<Response> =>
      Response.json({ snapshotSequence: 1, projection: { thread: { id: threadId }, updatedAt: "2026-01-01T00:00:00.000Z", turnItems: [], visibleTurnItems: [] } }),
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      const path = new URL(request.url).pathname;
      if (path === "/api/auth/websocket-ticket/rpc") return Response.json({ ticket: "ticket" });
      if (path === "/api/orchestration/shell") return Response.json(state.shell);
      const thread = /^\/api\/orchestration\/threads\/([^/]+)$/.exec(path);
      if (thread) return state.thread(decodeURIComponent(thread[1]!));
      if (path === "/api/projects") return Response.json({ projects: [] });
      if (path === "/api/projects/mutate") return Response.json({});
      if (path === "/ws" && server.upgrade(request, { data: undefined })) return undefined;
      return new Response(null, { status: 404 });
    },
    websocket: {
      open: (socket) => void sockets.add(socket),
      close: (socket) => void sockets.delete(socket),
      async message(socket, raw) {
        const frame = JSON.parse(String(raw)) as Wire;
        if (frame._tag !== "Request") return;
        const value = await state.answer(String(frame.tag), frame.payload as Wire, frame.id);
        if (value === open) return;
        const exit = value === fail ? { _tag: "Failure", cause: [] } : { _tag: "Success", value };
        socket.send(JSON.stringify({ _tag: "Exit", requestId: frame.id, exit }));
      },
    },
  });
  servers.push(server);
  return { ...state, state, url: `http://127.0.0.1:${server.port}` };
}

const servers: ReturnType<typeof Bun.serve>[] = [];
const fleets: Fleet[] = [];
const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const fleet of fleets.splice(0)) fleet.close();
  for (const server of servers.splice(0)) server.stop(true);
});

const ok = (stdout = "") => ({ ok: true, exitCode: 0, stdout, stderr: "", output: stdout });
const failed = { ok: false, exitCode: 1, stdout: "", stderr: "", output: "" };
const envPath = "/workspace/.vmbridge/env";

function gate() {
  let release = () => {};
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
}

async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(5);
  expect(check()).toBe(true);
}

function setup(skillRoots?: string[]) {
  const t3 = fakeT3();
  const db = openDatabase(":memory:");
  const settings = new Settings(db);
  settings.set("providers", ["boxd"]);
  settings.set("defaultProvider", "boxd");
  settings.set("t3Version", "1.0.0");
  const store = new Store(db, testEncryption);
  const secrets = new Secrets(db, testEncryption);
  const recorded: Parameters<Traffic["record"]>[0][] = [];
  const traffic = { record: (event: Parameters<Traffic["record"]>[0]) => void recorded.push(event) } as unknown as Traffic;
  const signIns: AgentSecrets = {};
  const agents = { vmSecrets: async () => ({ ...signIns }), adoptCodex: () => {}, codexDue: () => false } as unknown as AgentAuth;
  const skills = new Skills(db, testEncryption, bunMachine(undefined, () => skillRoots ?? []));

  /** The VM's files, and its T3 server: whether it runs and the env file it started with, as agents inherit it. */
  const files: Record<string, string> = {};
  const server = { running: false, env: "", starts: 0, restarts: 0, failRestart: false };
  /** The T3 version setup installed last, how often setup ran for a new one, and whether installing fails. */
  const t3Install = { version: "", installs: 0, fail: false };
  /**
   * What OpenCode's server on the VM says about its agents, or another probe `answer`, and how often VM Bridge stopped
   * it. With `failStop`, stopping it fails.
   */
  const opencode = {
    busy: false,
    schedule: "unknown",
    answer: undefined as string | undefined,
    starts: 0,
    stops: 0,
    failStart: false,
    failStop: false,
    startGate: undefined as ReturnType<typeof gate> | undefined,
    activityGate: undefined as ReturnType<typeof gate> | undefined,
  };
  /** What each skills sync sent, and the order skill syncs and T3 starts happened in. */
  const synced: { skills: { name: string; files?: unknown[] }[]; instructions: { agent: string; text: string }[] }[] = [];
  const order: string[] = [];
  /** Every call that reaches the VM: commands, file reads and writes, starts and preview URLs. */
  const calls: string[] = [];
  const startedPath = "/workspace/.vmbridge/t3/credentials";
  const startedVersionPath = "/workspace/.vmbridge/t3/version";
  const startServer = () => {
    server.running = true;
    server.env = files[envPath] ?? "";
    // As start-t3.sh does.
    files[startedPath] = /^VMBRIDGE_CREDENTIALS=(.*)$/m.exec(server.env)?.[1] ?? "";
    files[startedVersionPath] = t3Install.version;
  };
  /** Does what a program `prepareVm` or `writeCredentials` sends does to the files, and reports as `prepareVm` reads it. */
  const runProgram = async (program: string) => {
    if (program.includes("Starting OpenCode") || program.includes("opencode/server.log")) {
      opencode.starts++;
      if (opencode.startGate) await opencode.startGate.promise;
      return opencode.failStart ? failed : ok("up");
    }
    // OpenCode's stop script.
    if (program.includes("pkill -KILL")) {
      if (opencode.failStop) return failed;
      opencode.stops++;
      return ok();
    }
    Object.assign(files, programFiles(program));
    for (const [, paths] of program.matchAll(/^rm -f (.+)$/gm)) for (const path of paths!.split(" ")) delete files[path];
    const incoming = Object.entries(files).find(([path]) => path.startsWith("/workspace/.vmbridge/codex/auth.json.incoming-"));
    if (incoming) {
      files["/workspace/.vmbridge/codex/auth.json"] = incoming[1];
      delete files[incoming[0]];
    }
    if (!program.includes("setup.sh")) return ok();
    // As setup does when the VM's stamp is for another version.
    const version = /setup\.sh '([^']+)'/.exec(program)?.[1];
    if (version && version !== t3Install.version) {
      if (t3Install.fail) return failed;
      t3Install.version = version;
      t3Install.installs++;
    }
    const report = [
      files["/workspace/.vmbridge/skills.json"] !== undefined && `skills ${btoa(files["/workspace/.vmbridge/skills.json"])}`,
      server.running && `t3 ${btoa(JSON.stringify({ orchestrationProtocolVersion: 2 }))}`,
      files[startedPath] !== undefined && `started ${files[startedPath]}`,
      files[startedVersionPath] !== undefined && `version ${files[startedVersionPath]}`,
    ];
    return ok(report.filter(Boolean).join("\n"));
  };
  const box = {
    id: "sb1",
    run: async (command: string, options: { stdin?: string } = {}) => {
      calls.push(command);
      if (command === "bash -s") return runProgram(options.stdin!);
      // The token goes to a file, as a provider may keep what commands print.
      const session = /auth session issue .* > (\S+)$/.exec(command)?.[1];
      if (session) {
        files[session] = "token\n";
        return ok();
      }
      if (command.includes("well-known")) return server.running ? ok(JSON.stringify({ orchestrationProtocolVersion: 2 })) : failed;
      if (command.startsWith("rm -f ")) for (const path of command.slice(6).split(" ")) delete files[path];
      if (command.includes(" schedule ||")) return ok(opencode.schedule);
      if (command.includes("/api/session/active")) {
        const answer = opencode.answer ?? (opencode.busy ? "busy" : "idle");
        if (opencode.activityGate) await opencode.activityGate.promise;
        return ok(answer);
      }
      // As skills.mjs does, minus the files.
      if (command.includes("skills.mjs")) {
        const incoming = JSON.parse(files[command.split(" ").at(-1)!]!) as {
          fingerprint: string;
          skills: { name: string; hash: string }[];
          instructions: { agent: string; text: string }[];
        };
        synced.push(incoming);
        order.push("skills");
        const applied = Object.fromEntries(incoming.skills.map((skill) => [skill.name, skill.hash]));
        files["/workspace/.vmbridge/skills.json"] = JSON.stringify({ fingerprint: incoming.fingerprint, skills: applied });
      }
      return ok();
    },
    files: {
      read: async (path: string) => {
        calls.push(`read ${path}`);
        if (files[path] === undefined) throw new Error("No such file.");
        return files[path];
      },
      write: async (written: Record<string, string>) => {
        calls.push(`write ${Object.keys(written).join(" ")}`);
        Object.assign(files, written);
      },
    },
    start: async () => {
      calls.push("start");
      server.starts++;
      order.push("start");
      startServer();
    },
    process: () => ({
      stop: async () => {},
      restart: async () => {
        server.restarts++;
        order.push("restart");
        for (const socket of t3.sockets) socket.close();
        startServer();
        if (server.failRestart) throw new Error("T3 did not answer in time.");
      },
    }),
    preview: async () => (calls.push("preview"), { url: t3.url, headers: {} }),
  } as unknown as Box;
  const events: string[] = [];
  // Pauses by default, like boxd and Instabox: T3 keeps running through sleep.
  const driver = {
    create: async () => (events.push("create"), box),
    wake: async () => (events.push("wake"), box),
    sleep: async (): Promise<{ checkpoint?: string }> => (events.push("sleep"), {}),
    destroy: async (sandboxId: string) => void events.push(`destroy ${sandboxId}`),
    connect: async () => box,
    keepAlive: async () => {},
    deleteCheckpoint: async (checkpoint: string) => void events.push(`delete checkpoint ${checkpoint}`),
    list: async (): Promise<SandboxInfo[]> => [],
  };
  /** Another Fleet on the same database, as after VM Bridge restarts. */
  const newFleet = () => {
    const fleet = new Fleet(store, settings, secrets, traffic, agents, skills, openSocket);
    fleet.driver = () => driver as unknown as Driver;
    fleets.push(fleet);
    return fleet;
  };
  const fleet = newFleet();
  return { t3, db, store, settings, secrets, fleet, newFleet, driver, box, events, traffic, recorded, signIns, agents, files, server, t3Install, opencode, skills, synced, order, calls };
}

describe("cancelling project setup", () => {
  function gateway() {
    const context = setup();
    const { store, settings, fleet, traffic } = context;
    const hub = new Hub(store, settings, fleet, traffic, unmeasured);
    fleet.onConnect = async () => {};
    const clones = new Clones(hub);
    const rpc = new Rpc(hub, clones, {} as never, traffic, () => false);
    const sent = new Map<number, Wire>();
    const client: RpcClient = {
      clientId: "device",
      cancels: new Map(),
      open: () => true,
      send: (frame) => void sent.set(Number(frame.requestId), frame.exit as Wire),
    };
    const request = async (id: number, tag: string, payload: Wire) => {
      await rpc.handle(client, { _tag: "Request", id, tag, payload });
      return sent.get(id)?.value;
    };
    const launch = (id: number, threadId: string, type = "worktree") =>
      request(id, "orchestration.launchThread", { commandId: "launch-" + id, projectId: "p1", threadId, workspaceStrategy: { type } });
    const interrupt = (requestId: number) => rpc.handle(client, { _tag: "Interrupt", requestId });
    return { ...context, hub, clones, sent, client, request, launch, interrupt };
  }

  const project = { projectId: "p1", remoteUrl: "https://github.com/acme/app.git" };

  test("cancelling a clone during create discards only the new VM and permits an immediate retry", async () => {
    const { driver, box, events, store, request, clones, hub } = gateway();
    const creating = gate();
    driver.create = async () => (events.push("create"), await creating.promise, box);
    await request(1, "projectClone.start", project);
    await until(() => events.includes("create"));
    expect(await request(2, "projectClone.cancel", project)).toEqual({ applied: true });
    expect(await request(3, "projectClone.cancel", project)).toEqual({ applied: false });
    const [cancelled] = new Clones(hub).list();
    expect(cancelled).toMatchObject({ phase: "cancelled", error: null, endedAt: expect.any(String) });
    expect(await request(4, "projectClone.retry", project)).toEqual({ applied: true });
    creating.release();
    await clones.settle();
    expect(events).toEqual(["create", "destroy sb1", "create", "wake"]);
    expect(store.vms()).toHaveLength(1);
    expect(clones.list()[0]?.phase).toBe("done");
    expect(Number(clones.list()[0]?.sequence)).toBeGreaterThan(Number(cancelled?.sequence));
    expect(await request(5, "projectClone.cancel", project)).toEqual({ applied: false });
    hub.close();
  });

  for (const shared of [false, true]) {
    test(`cancelling a clone during VM preparation ${shared ? "preserves a shared wake" : "stops the command and sleeps the VM"}`, async () => {
      const { request, clones, fleet, store, box, events, server, hub } = gateway();
      const preparing = gate();
      const finish = gate();
      const run = box.run.bind(box);
      let signal: AbortSignal | undefined;
      box.run = (async (command: string, options?: { stdin?: string; signal?: AbortSignal }) => {
        if (options?.stdin?.includes("setup.sh")) {
          signal = options.signal;
          preparing.release();
          await finish.promise;
        }
        return run(command, options);
      }) as typeof box.run;
      await request(1, "projectClone.start", project);
      await preparing.promise;
      const vmId = store.vms()[0]!.id;
      const other = shared ? fleet.ensure(vmId) : undefined;
      expect(await request(2, "projectClone.cancel", project)).toEqual({ applied: true });
      finish.release();
      await Promise.all([clones.settle(), other]);
      expect(signal?.aborted).toBe(!shared);
      expect(server.starts).toBe(shared ? 1 : 0);
      expect(events).toEqual(shared ? ["create", "wake"] : ["create", "wake", "sleep"]);
      expect(store.vm(vmId)?.state).toBe(shared ? "ready" : "sleeping");
      expect(store.project("p1")?.vms).toEqual([]);
      expect(clones.list()[0]?.phase).toBe("cancelled");
      expect(await request(3, "projectClone.retry", project)).toEqual({ applied: true });
      await clones.settle();
      expect(clones.list()[0]?.phase).toBe("done");
      expect(store.project("p1")?.vms[0]?.vmId).toBe(vmId);
      hub.close();
    });
  }

  test("a new wake during cancellation waits for the replacement checkpoint", async () => {
    const { request, clones, fleet, driver, box, store, events, hub } = gateway();
    const waking = gate();
    const sleeping = gate();
    driver.wake = async () => {
      events.push("wake");
      await waking.promise;
      return box;
    };
    driver.sleep = async () => {
      events.push("sleep");
      await sleeping.promise;
      return { checkpoint: "saved" };
    };
    await request(1, "projectClone.start", project);
    await until(() => events.includes("wake"));
    const vmId = store.vms()[0]!.id;
    await request(2, "projectClone.cancel", project);
    waking.release();
    await until(() => events.includes("sleep"));
    driver.wake = async () => {
      events.push("wake");
      expect(store.vm(vmId)?.checkpoint).toBe("saved");
      return { ...box, id: "restored" };
    };
    const next = fleet.ensure(vmId);
    sleeping.release();
    await Promise.all([next, clones.settle()]);
    expect(events).toEqual(["create", "wake", "sleep", "wake", "delete checkpoint saved"]);
    expect(store.vm(vmId)).toMatchObject({ state: "ready", checkpoint: null, sandboxId: "restored" });
    expect(clones.list()[0]?.phase).toBe("cancelled");
    expect(store.project("p1")?.vms).toEqual([]);
    hub.close();
  });

  test("a cancelled wake that finds no capacity does not queue a provider retry", async () => {
    const { driver, fleet, store, clones, request, hub } = gateway();
    const waking = gate();
    const finish = gate();
    driver.wake = async () => {
      waking.release();
      await finish.promise;
      throw noCapacity("Unavailable", "boxd", "sb1");
    };
    await request(1, "projectClone.start", project);
    await waking.promise;
    expect(await request(2, "projectClone.cancel", project)).toEqual({ applied: true });
    finish.release();
    await clones.settle();
    const vm = store.vms()[0]!;
    expect(fleet.waitingForMachine(vm.id)).toBe(false);
    expect(vm.state).toBe("sleeping");
    hub.close();
  });

  test("a cancelled Git command cannot register a late checkout or affect another project on its VM", async () => {
    const { request, clones, box, store, fleet, hub, events, calls } = gateway();
    clones.add("https://github.com/acme/other.git", { id: "other" });
    const vmId = await fleet.place("other");
    const before = store.project("other");
    const run = box.run.bind(box);
    const cloning = gate();
    let signal: AbortSignal | undefined;
    let staging: string | undefined;
    box.run = (async (command: string, options?: { signal?: AbortSignal }) => {
      if (!command.includes("git clone")) return run(command, options);
      signal = options?.signal;
      staging = /^  staging='(.+)'$/m.exec(command)?.[1];
      await cloning.promise;
      return ok();
    }) as typeof box.run;
    const backend = fleet.backend(vmId)!;
    const requests: string[] = [];
    const http = backend.http.bind(backend);
    backend.http = (path, init) => {
      requests.push(path);
      return http(path, init);
    };
    await request(1, "projectClone.start", project);
    await until(() => !!signal);
    expect(fleet.leased(vmId)).toBe(true);
    expect(await request(2, "projectClone.cancel", project)).toEqual({ applied: true });
    expect(signal?.aborted).toBe(true);
    expect(fleet.leased(vmId)).toBe(false);
    cloning.release();
    await clones.settle();
    expect(requests).toEqual([]);
    expect(staging).toStartWith("/workspace/.vmbridge/clone-");
    expect(calls.at(-1)).toBe(`rm -rf -- '${staging}'`);
    expect(store.project("p1")?.vms).toEqual([]);
    expect(store.project("other")).toEqual(before);
    expect(clones.list()[0]?.phase).toBe("cancelled");
    expect(events).toEqual(["create", "wake"]);
    hub.close();
  });

  test("cancelling the registration lookup aborts the read and a retry registers exactly once", async () => {
    const { fleet, store, request, clones, hub } = gateway();
    const vmId = await fleet.any();
    const backend = fleet.backend(vmId)!;
    const reading = gate();
    const finish = gate();
    const http = backend.http.bind(backend);
    let readSignal: AbortSignal | null | undefined;
    let posts = 0;
    backend.http = async (path, init) => {
      if (path === "/api/projects") {
        readSignal = init?.signal;
        reading.release();
        await finish.promise;
        return Response.json({ projects: [] });
      }
      if (path === "/api/projects/mutate") posts++;
      return http(path, init);
    };
    await request(1, "projectClone.start", project);
    await reading.promise;
    expect(await request(2, "projectClone.cancel", project)).toEqual({ applied: true });
    finish.release();
    await clones.settle();
    expect(readSignal?.aborted).toBe(true);
    expect(posts).toBe(0);
    expect(store.project("p1")?.vms).toEqual([]);
    expect(await request(3, "projectClone.retry", project)).toEqual({ applied: true });
    await clones.settle();
    expect(posts).toBe(1);
    expect(clones.list()[0]?.phase).toBe("done");
    hub.close();
  });

  test("cancelling a launch during registration keeps the accepted checkout without launching", async () => {
    const { fleet, store, request, clones, launch, hub, sent, calls } = gateway();
    clones.add(project.remoteUrl, { id: "p1" });
    const vmId = await fleet.any();
    const backend = fleet.backend(vmId)!;
    const submitted = gate();
    const finish = gate();
    const http = backend.http.bind(backend);
    let posts = 0;
    backend.http = async (path, init) => {
      if (path === "/api/projects/mutate") {
        posts++;
        submitted.release();
        await finish.promise;
      }
      return http(path, init);
    };
    const pending = launch(1, "late");
    await submitted.promise;
    expect(await request(2, "worktreeSetup.cancel", { threadId: "late" })).toEqual({ cancelled: true });
    const held = fleet.leased(vmId);
    finish.release();
    await pending;
    expect(held).toBe(true);
    expect(fleet.leased(vmId)).toBe(false);
    expect(store.project("p1")?.vms[0]?.checkoutPath).toBe("/workspace/app");
    expect(store.threadVm("late")).toBeNull();
    expect(store.command("launch-1")).toBeUndefined();
    expect(sent.get(1)?._tag).toBe("Failure");
    expect(hub.setupSnapshot("late")?.phase).toBe("cancelled");
    await launch(3, "again");
    await until(() => sent.has(3));
    expect(posts).toBe(1);
    expect(calls.filter((command) => command.includes("git clone"))).toHaveLength(1);
    hub.close();
  });

  test("a late clone cancellation leaves an already submitted registration intact", async () => {
    const { fleet, store, request, clones, hub } = gateway();
    const vmId = await fleet.any();
    const backend = fleet.backend(vmId)!;
    const registering = gate();
    const submitted = gate();
    const http = backend.http.bind(backend);
    backend.http = async (path, init) => {
      if (path === "/api/projects/mutate") {
        submitted.release();
        await registering.promise;
      }
      return http(path, init);
    };
    await request(1, "projectClone.start", project);
    await submitted.promise;
    expect(await request(2, "projectClone.cancel", project)).toEqual({ applied: false });
    registering.release();
    await clones.settle();
    expect(store.project("p1")?.vms[0]?.checkoutPath).toBeTruthy();
    expect(clones.list()[0]?.phase).toBe("done");
    hub.close();
  });

  test("a launch or thread command cannot retry an unfinished clone", async () => {
    const { request, clones, driver, box, events, launch, hub, sent, store } = gateway();
    const creating = gate();
    driver.create = async () => (events.push("create"), await creating.promise, box);
    await request(1, "projectClone.start", project);
    await until(() => events.includes("create"));
    const queued = launch(2, "queued", "root");
    await request(3, "projectClone.cancel", project);
    creating.release();
    await Promise.all([queued, clones.settle()]);
    await launch(4, "late");
    await request(5, "orchestration.dispatchCommand", { type: "thread.create", threadId: "created", projectId: "p1", commandId: "create" });
    await request(6, "orchestration.dispatchCommand", { type: "thread.turn.start", bootstrap: { createThread: { projectId: "p1" } }, commandId: "turn" });
    expect(JSON.stringify(sent.get(2))).toContain("still being cloned");
    for (const id of [4, 5, 6]) expect(JSON.stringify(sent.get(id))).toContain("Retry the clone first");
    expect(events).toEqual(["create", "destroy sb1"]);
    expect(store.vms()).toEqual([]);
    expect(store.command("launch-2")).toBeUndefined();
    expect(store.command("create")).toBeUndefined();
    expect(await request(7, "projectClone.retry", project)).toEqual({ applied: true });
    await clones.settle();
    await launch(8, "again");
    await until(() => sent.has(8));
    expect(sent.get(8)?._tag).toBe("Success");
    hub.close();
  });

  test("a launch interrupted in the project queue cannot place or send after the lock opens", async () => {
    const { fleet, clones, driver, box, events, launch, interrupt, hub, sent, store } = gateway();
    const creating = gate();
    driver.create = async () => (events.push("create"), await creating.promise, box);
    clones.add(project.remoteUrl, { id: "p1" });
    const placing = fleet.place("p1");
    await until(() => events.includes("create"));
    const pending = launch(2, "queued", "root");
    await interrupt(2);
    expect(hub.listenerCount("placement")).toBe(0);
    creating.release();
    await Promise.all([pending, placing]);
    expect(store.project("p1")?.vms[0]?.checkoutPath).toBeTruthy();
    expect(sent.has(2)).toBe(false);
    expect(store.threadVm("queued")).toBeNull();
    expect(store.command("launch-2")).toBeUndefined();
    expect(hub.setupSnapshot("queued")?.phase).toBe("cancelled");
    hub.close();
  });

  test("worktree cancellation during placement ends the launch without claiming the command or forwarding it", async () => {
    const { driver, box, events, store, request, launch, hub, clones, sent, calls, client } = gateway();
    clones.add(project.remoteUrl, { id: "p1" });
    const waking = gate();
    driver.wake = async () => (events.push("wake"), await waking.promise, box);
    const pending = launch(1, "new");
    await until(() => events.includes("wake"));
    const vm = store.vms()[0]!;
    expect(await request(2, "worktreeSetup.cancel", { threadId: "new" })).toEqual({ cancelled: true });
    expect(await request(3, "worktreeSetup.cancel", { threadId: "new" })).toEqual({ cancelled: false });
    const snapshot = hub.setupSnapshot("new");
    expect(snapshot).toMatchObject({ phase: "cancelled", error: null, stages: [expect.objectContaining({ status: "skipped" })] });
    expect(sent.get(1)?._tag).toBe("Failure");
    expect(client.cancels.size).toBe(0);
    waking.release();
    await pending;
    expect(hub.setupSnapshot("new")).toEqual(snapshot);
    expect(calls.some((command) => command.includes("git clone"))).toBe(false);
    expect(store.threadVm("new")).toBeNull();
    expect(store.project("p1")?.vms).toEqual([]);
    expect(store.command("launch-1")).toBeUndefined();
    expect(hub.fleet.leased(vm.id)).toBe(false);
    hub.close();
  });

  test("an interrupt releases its hold immediately and leaves a concurrent wake alone", async () => {
    const { fleet, driver, box, events, store, launch, interrupt, hub, clones, sent, t3, client } = gateway();
    clones.add(project.remoteUrl, { id: "p1" });
    const vmId = await fleet.place("p1");
    await fleet.sleep(vmId);
    events.length = 0;
    const waking = gate();
    driver.wake = async () => (events.push("wake"), await waking.promise, box);
    const forwarded: unknown[] = [];
    t3.state.answer = (tag, payload) => {
      if (tag === "orchestration.launchThread") forwarded.push(payload.threadId);
      return tag.toLowerCase().includes("subscribe") ? open : null;
    };
    const pending = launch(1, "first", "root");
    await until(() => events.includes("wake"));
    expect(fleet.leased(vmId)).toBe(true);
    const shared = fleet.ensure(vmId);
    await interrupt(1);
    expect(fleet.leased(vmId)).toBe(false);
    expect(hub.setupSnapshot("first")?.phase).toBe("cancelled");
    waking.release();
    await Promise.all([pending, shared, launch(2, "second")]);
    await until(() => sent.has(2));
    expect(events).toEqual(["wake"]);
    expect(forwarded).toEqual(["second"]);
    expect(sent.has(1)).toBe(false);
    expect(client.cancels.size).toBe(0);
    expect(store.threadVm("first")).toBeNull();
    expect(fleet.load(store.vm(vmId)!).turns).toBe(1);
    hub.close();
  });

  test("after handoff, T3 decides whether setup can still be cancelled", async () => {
    const { request, clones, t3, hub, sent, launch, interrupt, store, fleet } = gateway();
    clones.add(project.remoteUrl, { id: "p1" });
    const forwarded: string[] = [];
    t3.state.answer = (tag) => {
      forwarded.push(tag);
      return tag === "worktreeSetup.cancel" ? { cancelled: false } : open;
    };
    await request(1, "subscribeWorktreeSetup", { threadId: "new" });
    await launch(2, "new");
    await request(3, "worktreeSetup.cancel", { threadId: "new" });
    await until(() => sent.has(3));
    expect(sent.get(3)?.value).toEqual({ cancelled: false });
    expect(forwarded).toContain("subscribeWorktreeSetup");
    expect(forwarded).toContain("worktreeSetup.cancel");
    expect(hub.setupSnapshot("new")?.phase).toBe("running");
    await interrupt(2);
    expect(hub.setupSnapshot("new")?.phase).not.toBe("cancelled");
    await interrupt(1);
    expect(fleet.leased(store.threadVm("new")!)).toBe(false);
    hub.close();
  });
});

describe("creating and deleting VMs", () => {
  test("deleting a VM still being created waits for it, then deletes it at the provider", async () => {
    const { fleet, store, driver, box, events } = setup();
    const created = gate();
    driver.create = async () => (events.push("create"), await created.promise, box);

    const creating = fleet.create();
    const [vm] = store.vms();
    expect(vm?.state).toBe("provisioning");
    const deleting = fleet.destroy(vm!.id);
    await Bun.sleep(5);
    expect(store.vm(vm!.id)).not.toBeNull();

    created.release();
    await creating;
    await deleting;
    expect(events).toEqual(["create", "destroy sb1"]);
    expect(store.vm(vm!.id)).toBeNull();
  });

  test("two requests for T3's configuration at once start one VM", async () => {
    const { fleet, store, events } = setup();
    const [a, b] = await Promise.all([fleet.any(), fleet.any()]);
    expect(a).toBe(b);
    expect(store.vms()).toHaveLength(1);
    expect(events).toEqual(["create", "wake"]);
  });

  test("records create, first start, sleep, wake and delete for analytics, but not a reconnect", async () => {
    const { fleet, store, newFleet } = setup();
    const waking: [string, boolean][] = [];
    fleet.on("waking", (id, fromSleep) => waking.push([id, fromSleep]));
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    await fleet.sleep(vm.id);
    // A wake connects after the sleep, never in the same millisecond as here.
    await Bun.sleep(2);
    await fleet.ensure(vm.id);
    // VM Bridge restarts while the VM runs: connecting again is not a start.
    fleet.close();
    const after = newFleet();
    after.on("waking", (id, fromSleep) => waking.push([id, fromSleep]));
    await after.ensure(vm.id);
    await after.destroy(vm.id);
    // Each wake tells the threads it is coming; the reconnect says it is not a wake from sleep.
    expect(waking).toEqual([[vm.id, true], [vm.id, true], [vm.id, false]]);
    const recorded = store.vmEvents(0, Date.now() + 1);
    expect(recorded.map((event) => event.kind)).toEqual(["create", "start", "sleep", "wake", "delete"]);
    expect(recorded.every((event) => event.vmId === vm.id && event.provider === "boxd")).toBe(true);
    expect(recorded.find((event) => event.kind === "wake")?.durationMs).toBeNumber();
  });
});

describe("VMs on machines the user already has", () => {
  test("take the machine's name and prices once it runs, and keep their own name when it has none", async () => {
    const { fleet, store, driver } = setup();
    const machine = { name: "dev box" as string | null, machine: "t3.large, on-demand", runningHourly: 0.1, asleepHourly: 0.01 };
    const withMachine = Object.assign(driver, { machine: async () => machine });
    const named = await fleet.create();
    await fleet.ensure(named.id);
    await until(() => store.vm(named.id)?.name === "dev box");
    expect(store.vm(named.id)).toMatchObject({ machine: "t3.large, on-demand", runningHourly: 0.1, asleepHourly: 0.01 });

    withMachine.machine = async () => ({ ...machine, name: null, machine: "t3.small, spot" });
    const unnamed = await fleet.create();
    await fleet.ensure(unnamed.id);
    await until(() => store.vm(unnamed.id)?.machine === "t3.small, spot");
    expect(store.vm(unnamed.id)?.name).toBe(unnamed.name);
  });
});

describe("VMs VM Bridge lost track of", () => {
  const sandbox = (id: string, key: string | undefined, bridge: string): SandboxInfo => ({ id, key, labels: { "sandbox-sdk": "1", vmbridge: bridge }, state: "running", createdAt: 0 });

  test("deletes this bridge's VMs nobody has on record and drops creates a restart cut short, touching nothing else", async () => {
    const { fleet, store, settings, driver, events } = setup();
    const ours = settings.get("bridgeId").slice(0, 12);
    const kept = await fleet.create();
    // Created before VM Bridge stopped: the row never got its sandbox.
    store.insertVm({ id: "aaaaaaaaaaaa", provider: "boxd", name: "vm-aaaaaa", size: "2x8", state: "provisioning", createdAt: 0 });
    store.saveBase("boxd", "2x8", { builder: "sb-builder" });
    driver.list = async () => [
      sandbox("sb1", kept.id, ours),
      sandbox("sb-stuck", "aaaaaaaaaaaa", ours),
      sandbox("sb-deleted-row", "bbbbbbbbbbbb-m1abc", ours),
      sandbox("sb-build", "base-cccccccccccc", ours),
      sandbox("sb-builder", "base-dddddddddddd", ours),
      sandbox("sb-other-bridge", "eeeeeeeeeeee", "otherbridge0"),
      sandbox("sb-no-key", undefined, ours),
      sandbox("sb-own-key", "my-app", ours),
    ];
    events.length = 0;
    await fleet.reconcile("boxd");
    expect(events).toEqual(["destroy sb-stuck", "destroy sb-deleted-row", "destroy sb-build"]);
    expect(store.vm("aaaaaaaaaaaa")).toBeNull();
    expect(store.vm(kept.id)).not.toBeNull();
  });

  test("leaves a VM alone while its create runs", async () => {
    const { fleet, store, settings, driver, box, events } = setup();
    const created = gate();
    driver.create = async () => (events.push("create"), await created.promise, box);
    const creating = fleet.create();
    await until(() => events.includes("create"));
    const [vm] = store.vms();
    driver.list = async () => [sandbox("sb1", vm!.id, settings.get("bridgeId").slice(0, 12))];
    await fleet.reconcile("boxd");
    created.release();
    await creating;
    expect(events).toEqual(["create"]);
    expect(store.vm(vm!.id)).toMatchObject({ sandboxId: "sb1" });
  });

  test("records whether it worked, so a failure from a refused key clears once the provider answers", async () => {
    const { fleet, driver, recorded } = setup();
    driver.list = async () => {
      throw new Error("Boat GET /sandboxes failed (HTTP 401 unauthorized)");
    };
    await fleet.reconcile("boxd");
    driver.list = async () => [];
    await fleet.reconcile("boxd");
    expect(recorded).toEqual([
      { kind: "provider", operation: "look for untracked VMs", provider: "boxd", status: "error", reason: "Boat GET /sandboxes failed (HTTP 401 unauthorized)" },
      { kind: "provider", operation: "look for untracked VMs", provider: "boxd", status: "ok" },
    ]);
  });

  test("runs on start, before VMs reconnect", async () => {
    const { store, settings, driver, events, newFleet } = setup();
    driver.list = async () => [sandbox("sb-lost", "ffffffffffff", settings.get("bridgeId").slice(0, 12))];
    await newFleet().resume();
    await until(() => events.includes("destroy sb-lost"));
    expect(store.vms()).toEqual([]);
  });
});

describe("waking", () => {
  test("a VM that wakes but fails setup is closed and put back to sleep", async () => {
    const { fleet, store, t3, events } = setup();
    fleet.onConnect = async () => {
      throw new Error("T3 sent something unexpected.");
    };
    const failures: string[] = [];
    fleet.on("wakeFailed", (_, reason) => failures.push(reason));
    const vm = await fleet.create();
    await expect(fleet.ensure(vm.id)).rejects.toThrow("T3 sent something unexpected.");
    expect(failures).toEqual(["T3 sent something unexpected."]);
    expect(events).toEqual(["create", "wake", "sleep"]);
    expect(store.vm(vm.id)).toMatchObject({ state: "error", error: "T3 sent something unexpected." });
    expect(fleet.backend(vm.id)).toBeUndefined();
    await until(() => t3.sockets.size === 0);
  });

  test("the ready OpenCode connection follows starts, replacement and sleep", async () => {
    const { fleet } = setup();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    const starting = fleet.opencode(vm.id);
    expect(fleet.readyOpenCode(vm.id)).toBeNull();
    const first = await starting;
    expect(fleet.readyOpenCode(vm.id)).toBe(first);
    fleet.forgetOpenCode(vm.id, first);
    expect(fleet.readyOpenCode(vm.id)).toBeNull();
    const next = await fleet.opencode(vm.id);
    fleet.forgetOpenCode(vm.id, first);
    expect(fleet.readyOpenCode(vm.id)).toBe(next);
    await fleet.sleep(vm.id);
    expect(fleet.readyOpenCode(vm.id)).toBeNull();
  });

  test("looking for a running OpenCode never starts one, runs nothing on the VM, and skips VMs it never ran on", async () => {
    const { fleet, store, calls } = setup();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    calls.length = 0;
    expect(await fleet.runningOpenCode(vm.id)).toBeNull();
    expect(calls).toEqual([]);

    // After a restart VM Bridge holds no connection: one preview makes it, and later looks reuse it.
    store.updateVm(vm.id, { opencodePassword: "pw" });
    expect(await fleet.runningOpenCode(vm.id)).not.toBeNull();
    expect(await fleet.runningOpenCode(vm.id)).not.toBeNull();
    expect(calls).toEqual(["preview"]);

    await fleet.sleep(vm.id);
    calls.length = 0;
    expect(await fleet.runningOpenCode(vm.id)).toBeNull();
    expect(calls).toEqual([]);
  });

  test("a dev server's preview is reused until the provider's key changes, then made with the new key", async () => {
    const { fleet, store, driver } = setup();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    store.updateVm(vm.id, { opencodePassword: "pw" });
    let made = 0;
    // Saving a new key opens a new driver, as `Fleet.driver` does.
    const keyed = (key: string) => ({ ...driver, preview: async () => (made++, { url: "https://relay.test", headers: { key } }) }) as unknown as Driver;
    const old = keyed("old");
    fleet.driver = () => old;
    await fleet.portPreview(vm.id, 3000);
    expect((await fleet.portPreview(vm.id, 3000))?.headers?.key).toBe("old");
    expect(made).toBe(1);

    const replaced = keyed("new");
    fleet.driver = () => replaced;
    expect((await fleet.portPreview(vm.id, 3000))?.headers?.key).toBe("new");
    expect(made).toBe(2);
  });

  test("waking a paused VM takes one command in it, and using a connected VM takes none", async () => {
    const { fleet, calls } = setup();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    await fleet.sleep(vm.id);
    calls.length = 0;
    await fleet.ensure(vm.id);
    expect(calls).toEqual(["bash -s", "preview"]);
    calls.length = 0;
    await fleet.ensure(vm.id);
    expect(calls).toEqual([]);
  });

  test("T3 refusing a request is told apart from the socket dropping", async () => {
    const { fleet, t3 } = setup();
    const backend = await fleet.ensure((await fleet.create()).id);
    t3.state.answer = () => fail;
    expect(await backend.call("orchestration.dispatchCommand", {}).catch((error: unknown) => error)).toBeInstanceOf(T3Rejected);
    t3.state.answer = () => {
      for (const socket of t3.sockets) socket.close();
      return open;
    };
    const dropped = await backend.call("orchestration.dispatchCommand", {}).catch((error: unknown) => error);
    expect(dropped).toBeInstanceOf(Error);
    expect(dropped).not.toBeInstanceOf(T3Rejected);
  });
});

describe("a spent budget", () => {
  const reason = "VM Bridge reached this month's budget of $1.00.";

  test("refuses new VMs and wakes with its reason, leaving a sleeping VM asleep until the budget is raised", async () => {
    const { fleet, store, events } = setup();
    fleet.onConnect = async () => {};
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    await fleet.sleep(vm.id);
    // A wake connects after the sleep, never in the same millisecond as here.
    await Bun.sleep(2);
    fleet.refusal = () => reason;
    events.length = 0;

    await expect(fleet.create()).rejects.toThrow(reason);
    await expect(fleet.ensure(vm.id)).rejects.toBeInstanceOf(BudgetReached);
    expect(events).toEqual([]);
    expect(store.vms().map((entry) => entry.state)).toEqual(["sleeping"]);

    fleet.refusal = () => null;
    await fleet.ensure(vm.id);
    expect(events).toEqual(["wake"]);
  });

  test("never stops a VM already running: it keeps serving, and a dropped connection reconnects", async () => {
    const { fleet, store, t3, events } = setup();
    fleet.reconnectPausesMs = [1, 1, 1];
    fleet.onConnect = async () => {};
    const vm = await fleet.create();
    const before = await fleet.ensure(vm.id);
    t3.state.shell = { threads: [{ id: "t1", status: "running" }], archivedThreads: [], projects: [] } as Shell;
    fleet.refusal = () => reason;
    events.length = 0;

    expect(await fleet.ensure(vm.id)).toBe(before);
    for (const socket of t3.sockets) socket.close();
    await until(() => Boolean(fleet.backend(vm.id)?.open) && fleet.backend(vm.id) !== before);
    expect(store.vm(vm.id)?.state).toBe("ready");
    expect(events).toEqual(["wake"]);
  });
});

describe("machines that stop and start without VM Bridge", () => {
  // As on AWS, where VMs run on the user's own instances, and spot instances come and go with AWS's capacity.
  beforeEach(() => void (providers.boxd.existingMachines = true));
  afterEach(() => void delete providers.boxd.existingMachines);
  const noRoom = () => noCapacity("AWS has no capacity for this instance right now.", "aws", "sb1");

  test("a wake the provider has no capacity for is tried 3 times 5 seconds apart, then after 1 minute and every 2 minutes, and says when the VM is back", async () => {
    const { fleet, store, driver, box, events } = idleFleet();
    Object.assign(driver, { states: async () => new Map([["sb1", "paused"]]) });
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    await fleet.sleep(vm.id);
    await Bun.sleep(2);
    let capacity = false;
    driver.wake = async () => {
      events.push("wake");
      if (!capacity) throw noRoom();
      return box;
    };
    let failures = 0;
    fleet.on("wakeFailed", () => failures++);
    const back: string[] = [];
    fleet.on("back", (id) => back.push(id));

    await expect(fleet.ensure(vm.id)).rejects.toThrow("no capacity");
    expect(store.vm(vm.id)).toMatchObject({ state: "error", error: "AWS has no capacity for this instance right now. VM Bridge keeps trying and tells you when it is up." });
    for (const pauseMs of [5_000, 5_000, 5_000, 60_000, 2 * 60_000, 2 * 60_000]) {
      events.length = 0;
      const failedAt = Date.now();
      fleet.retryWaiting(failedAt + pauseMs - 1_000);
      expect(events).toEqual([]);
      const before = failures;
      fleet.retryWaiting(failedAt + pauseMs);
      await until(() => failures === before + 1);
      await Bun.sleep(2);
      expect(events).toEqual(["wake"]);
    }

    capacity = true;
    fleet.retryWaiting(Date.now() + 2 * 60_000);
    await until(() => Boolean(fleet.backend(vm.id)));
    expect(back).toEqual([vm.id]);
    expect(fleet.waitingForMachine(vm.id)).toBe(false);
  });

  test("a spot instance AWS takes back mid-turn is not put to sleep, and connects again once AWS starts it", async () => {
    const { fleet, store, driver, box, t3, events, hub } = idleFleet();
    fleet.reconnectPausesMs = [1, 1, 1];
    let machine = "running";
    Object.assign(driver, { states: async () => new Map([["sb1", machine]]) });
    const vm = await fleet.create();
    const before = await fleet.ensure(vm.id);
    const back: string[] = [];
    fleet.on("back", (id) => back.push(id));

    // AWS stops the instance: T3's connection drops, and AWS refuses to start it until it has capacity again.
    machine = "paused";
    driver.wake = async () => {
      events.push("wake");
      if (machine !== "running") throw noRoom();
      return box;
    };
    events.length = 0;
    for (const socket of t3.sockets) socket.close();
    await until(() => events.length === 3);
    await Bun.sleep(5);
    expect(store.vm(vm.id)?.state).toBe("error");
    expect(fleet.waitingForMachine(vm.id)).toBe(true);
    // However long it waits, the idle sweep leaves it to the fleet.
    await hub.sweep(Date.now() + 24 * 60 * 60_000);
    expect(events).not.toContain("sleep");

    machine = "running";
    await fleet.watchMachines();
    await until(() => Boolean(fleet.backend(vm.id)) && fleet.backend(vm.id) !== before);
    expect(back).toEqual([vm.id]);
    expect(events).toEqual(["wake", "wake", "wake", "wake"]);
  });

  test("a VM AWS warns it takes back is told about once, saves its threads, and holds messages until it is back", async () => {
    const { fleet, store, driver, box, t3, recorded, hub } = idleFleet();
    fleet.reconnectPausesMs = [1, 1, 1];
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    const asked: string[][] = [];
    let marked = new Set<string>();
    Object.assign(driver, { reclaiming: async (ids: string[]) => (asked.push(ids), marked) });
    const notices: string[] = [];
    fleet.on("notice", (notice) => notices.push(notice.title));

    await fleet.watchReclaims();
    expect(asked).toEqual([["sb1"]]);
    expect(notices).toEqual([]);

    marked = new Set(["sb1"]);
    await fleet.watchReclaims();
    await until(() => recorded.some((event) => event.operation === "Save threads before the VM is taken back"));
    expect(recorded.find((event) => event.operation === "Save threads before the VM is taken back")?.status).toBe("ok");
    expect(notices).toEqual([`${providers.boxd.label} is taking ${vm.name} back`]);
    expect(store.vmEventTimes(vm.id, "reclaim", 0)).toHaveLength(1);
    // Not asked again while AWS takes it.
    await fleet.watchReclaims();
    expect(asked).toHaveLength(2);
    expect(notices).toHaveLength(1);

    // AWS stops it: its messages wait instead of waking it, and nothing more counts against it once it is refused.
    driver.wake = async () => {
      throw noCapacity("This spot instance cannot start until AWS has capacity for it again.", "aws", "sb1", true);
    };
    for (const socket of t3.sockets) socket.close();
    await until(() => fleet.machineAway(vm.id));
    store.setThreadVm("t1", vm.id);
    expect(hub.holdsMessage({ type: "message.dispatch", threadId: "t1" })).toBe(true);
    expect(hub.holdsMessage({ type: "thread.settle", threadId: "t1" })).toBe(false);
    expect(store.vmEventTimes(vm.id, "reclaim", 0)).toHaveLength(1);
    expect(store.vmEventTimes(vm.id, "no_capacity", 0)).toEqual([]);

    driver.wake = async () => box;
    Object.assign(driver, { states: async () => new Map([["sb1", "running"]]) });
    await fleet.watchMachines();
    await until(() => Boolean(fleet.backend(vm.id)));
    expect(fleet.machineAway(vm.id)).toBe(false);
    expect(notices.at(-1)).toBe(`${vm.name} is up`);
  });

  test("a wake AWS has no capacity for counts once against the VM, however often it is tried again", async () => {
    const { fleet, store, driver } = idleFleet();
    Object.assign(driver, { states: async () => new Map([["sb1", "paused"]]) });
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    await fleet.sleep(vm.id);
    driver.wake = async () => {
      throw noRoom();
    };
    await expect(fleet.ensure(vm.id)).rejects.toThrow("no capacity");
    fleet.retryWaiting(Date.now() + 5_000);
    await Bun.sleep(5);
    fleet.retryWaiting(Date.now() + 5_000);
    await Bun.sleep(5);
    expect(store.vmEventTimes(vm.id, "no_capacity", 0)).toHaveLength(1);
  });

  test("a sleeping VM whose machine was started outside VM Bridge shows as awake, unless VM Bridge was putting it to sleep", async () => {
    const { fleet, driver, events } = idleFleet();
    let machine = "paused";
    Object.assign(driver, { states: async () => new Map([["sb1", machine]]) });
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    const checkedAt = Date.now();
    await Bun.sleep(2);
    await fleet.sleep(vm.id);
    // Read as running before the sleep finished: the machine was still stopping.
    machine = "running";
    events.length = 0;
    await fleet.watchMachines(checkedAt);
    expect(events).toEqual([]);

    // Started by the user once it slept.
    await Bun.sleep(2);
    const back: string[] = [];
    fleet.on("back", (id) => back.push(id));
    await fleet.watchMachines();
    await until(() => Boolean(fleet.backend(vm.id)));
    expect(events).toEqual(["wake"]);
    expect(back).toEqual([vm.id]);
  });
});

describe("checkpoints", () => {
  test("waking from a checkpoint deletes the checkpoint", async () => {
    const { fleet, store, driver, box, events } = setup();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    driver.sleep = async () => (events.push("sleep"), { checkpoint: "cp1" });
    await fleet.sleep(vm.id);
    driver.wake = async () => (events.push("wake"), { ...box, id: "sb2" });
    await fleet.ensure(vm.id);
    expect(events).toEqual(["create", "wake", "sleep", "wake", "delete checkpoint cp1"]);
    expect(store.vm(vm.id)).toMatchObject({ sandboxId: "sb2", checkpoint: null });
  });

  test("a checkpoint that could not be deleted after a wake is deleted by the next sweep", async () => {
    const { fleet, store, driver, box, events } = setup();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    driver.sleep = async () => (events.push("sleep"), { checkpoint: "cp1" });
    await fleet.sleep(vm.id);
    driver.wake = async () => (events.push("wake"), { ...box, id: "sb2" });
    driver.deleteCheckpoint = async () => {
      throw new Error("Railway is down.");
    };
    await fleet.ensure(vm.id);
    expect(store.retiredSnapshots("boxd")).toEqual(["cp1"]);
    driver.deleteCheckpoint = async (checkpoint) => void events.push(`delete checkpoint ${checkpoint}`);
    await fleet.bases.sweep("boxd");
    expect(events.at(-1)).toBe("delete checkpoint cp1");
    expect(store.retiredSnapshots("boxd")).toEqual([]);
  });

  test("deleting a VM asleep as a checkpoint deletes the checkpoint", async () => {
    const { fleet, driver, events } = setup();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    driver.sleep = async () => (events.push("sleep"), { checkpoint: "cp1" });
    await fleet.sleep(vm.id);
    await fleet.destroy(vm.id);
    expect(events).toEqual(["create", "wake", "sleep", "destroy sb1", "delete checkpoint cp1"]);
  });

  test("a VM a failed wake put back to sleep as a checkpoint is not slept again", async () => {
    const { fleet, store, driver, events } = setup();
    fleet.onConnect = async () => {
      throw new Error("T3 sent something unexpected.");
    };
    driver.sleep = async () => (events.push("sleep"), { checkpoint: "cp1" });
    const vm = await fleet.create();
    await expect(fleet.ensure(vm.id)).rejects.toThrow("T3 sent something unexpected.");
    await fleet.sleep(vm.id);
    expect(events).toEqual(["create", "wake", "sleep"]);
    expect(store.vm(vm.id)).toMatchObject({ state: "error", checkpoint: "cp1" });
  });
});

describe("placing new threads", () => {
  /** A project already on its primary VM, and the live turns placement sees on each VM (2 vCPUs each). */
  async function placed() {
    const context = setup();
    context.fleet.onConnect = async () => {};
    context.store.insertProject({ id: "p1", url: "https://github.com/acme/app.git", branch: null, title: "app", createdAt: 0 });
    const turns = new Map<string, number>();
    context.fleet.load = (vm): VmLoad => ({ vmId: vm.id, awake: Boolean(context.fleet.backend(vm.id)), turns: turns.get(vm.id) ?? 0, vcpus: 2, memory: null, disk: null });
    const primary = await context.fleet.place("p1");
    const claimed: string[] = [];
    const placeThread = (only?: ReadonlySet<string>) =>
      context.fleet.placeThread("p1", {
        only,
        placed: (vmId) => claimed.push(vmId),
        progress: () => {},
      });
    return { ...context, primary, turns, claimed, placeThread };
  }

  test("a VM with room takes the thread", async () => {
    const { primary, turns, events, placeThread, claimed } = await placed();
    turns.set(primary, 3);
    expect(await placeThread()).toEqual({ vmId: primary, notice: null });
    expect(claimed).toEqual([primary]);
    expect(events).toEqual(["create", "wake"]);
  });

  test("the VM woken early for a new thread is the one placement then gives it, and none while it would add one", async () => {
    const { primary, turns, fleet, placeThread } = await placed();
    expect(fleet.nextThreadVm("p1")).toBe(primary);
    turns.set(primary, 4);
    expect(fleet.nextThreadVm("p1")).toBeNull();
    const second = (await placeThread()).vmId;
    expect(second).not.toBe(primary);
    expect(fleet.nextThreadVm("p1")).toBe(second);
    expect((await placeThread()).vmId).toBe(second);
  });

  test("a full VM gets a second one, which holds the same project under the same ID", async () => {
    const { primary, turns, store, placeThread } = await placed();
    turns.set(primary, 4);
    const second = await placeThread();
    expect(second.notice).toBeNull();
    expect(second.vmId).not.toBe(primary);
    expect(store.project("p1")?.vms.map((entry) => entry.vmId)).toEqual([primary, second.vmId]);
    expect(store.project("p1")?.vms[1]?.checkoutPath).toBe("/workspace/app");
  });

  test("a changed size or provider applies to new threads, which share the new VM, and leaves the old one as it is", async () => {
    const { primary, fleet, store, settings, events, placeThread } = await placed();
    settings.set("repoRules", [{ repo: "acme/app", provider: null, size: "4x16" }]);
    expect(fleet.nextThreadVm("p1")).toBeNull();
    const bigger = (await placeThread()).vmId;
    expect(store.vm(bigger)).toMatchObject({ provider: "boxd", size: "4x16" });
    expect((await placeThread()).vmId).toBe(bigger);

    settings.set("providers", ["boxd", "e2b"]);
    settings.set("repoRules", [{ repo: "acme/app", provider: "e2b", size: null }]);
    const moved = (await placeThread()).vmId;
    expect(store.vm(moved)?.provider).toBe("e2b");
    expect((await placeThread()).vmId).toBe(moved);
    expect(store.project("p1")?.vms.map((entry) => entry.vmId)).toEqual([primary, bigger, moved]);
    expect(events.filter((event) => event !== "create" && event !== "wake")).toEqual([]);
    // The project's own folder, and a branch only the old VM has, are still there.
    expect(await fleet.place("p1")).toBe(primary);
    expect((await placeThread(new Set([primary]))).vmId).toBe(primary);
  });

  test("a default changed since, or a rule for a provider removed since, moves no threads", async () => {
    const { primary, settings, placeThread } = await placed();
    settings.set("vmSizes", { boxd: "4x16" });
    expect((await placeThread()).vmId).toBe(primary);
    settings.set("repoRules", [{ repo: "acme/app", provider: "e2b", size: null }]);
    expect((await placeThread()).vmId).toBe(primary);
  });

  test("when no VM of the new size can be added, new threads go on using the old one", async () => {
    const { primary, settings, driver, placeThread } = await placed();
    settings.set("repoRules", [{ repo: "acme/app", provider: null, size: "4x16" }]);
    driver.create = async () => {
      throw new SandboxError("Machine limit reached.", { code: "quota" });
    };
    expect((await placeThread()).vmId).toBe(primary);
  });

  test("a new repository shares a VM that has room, and gets a new VM once none has", async () => {
    const { primary, turns, fleet, store, events } = await placed();
    store.insertProject({ id: "p2", url: "https://github.com/acme/web.git", branch: null, title: "web", createdAt: 0 });
    events.length = 0;
    expect(await fleet.place("p2")).toBe(primary);
    expect(events).not.toContain("create");
    expect(store.project("p2")?.vms.map((entry) => [entry.vmId, entry.checkoutPath])).toEqual([[primary, "/workspace/web"]]);

    turns.set(primary, 4);
    store.insertProject({ id: "p3", url: "https://github.com/acme/api.git", branch: null, title: "api", createdAt: 0 });
    const third = await fleet.place("p3");
    expect(third).not.toBe(primary);
    expect(events).toContain("create");
  });

  test("a new repository wakes a sleeping VM on the user's own machine, whatever size it would ask for", async () => {
    const { primary, fleet, store, settings, events } = await placed();
    const definition = providers.boxd;
    definition.existingMachines = true;
    try {
      settings.set("vmSizes", { boxd: store.vm(primary)!.size === "4x16" ? "1x4" : "4x16" });
      await fleet.sleep(primary);
      await Bun.sleep(2);
      store.insertProject({ id: "p2", url: "https://github.com/acme/web.git", branch: null, title: "web", createdAt: 0 });
      events.length = 0;
      expect(await fleet.place("p2")).toBe(primary);
      expect(events).not.toContain("create");
    } finally {
      delete definition.existingMachines;
    }
  });

  test("with every machine the user picked in use, nothing asks for another: threads and repositories share the busy VM", async () => {
    const { primary, turns, fleet, store, events, placeThread } = await placed();
    const definition = providers.boxd;
    definition.existingMachines = true;
    definition.machineCount = () => 1;
    try {
      turns.set(primary, 4);
      events.length = 0;
      const placement = await placeThread();
      expect(placement.vmId).toBe(primary);
      expect(placement.notice).not.toBeNull();
      store.insertProject({ id: "p2", url: "https://github.com/acme/web.git", branch: null, title: "web", createdAt: 0 });
      expect(await fleet.place("p2")).toBe(primary);
      expect(events).not.toContain("create");
    } finally {
      delete definition.existingMachines;
      delete definition.machineCount;
    }
  });

  test("when no new VM can be made, a new repository shares a busy one, and leaves no error card", async () => {
    const { primary, turns, fleet, store, driver } = await placed();
    turns.set(primary, 4);
    driver.create = async () => {
      throw new Error("Every AWS instance you picked is in use by a VM.");
    };
    store.insertProject({ id: "p2", url: "https://github.com/acme/web.git", branch: null, title: "web", createdAt: 0 });
    expect(await fleet.place("p2")).toBe(primary);
    expect(store.vms().map((vm) => vm.id)).toEqual([primary]);
  });

  test("a full repository's next thread goes to another repository's VM with room before a new VM", async () => {
    const { primary, turns, fleet, store, events, placeThread } = await placed();
    turns.set(primary, 4);
    store.insertProject({ id: "p2", url: "https://github.com/acme/web.git", branch: null, title: "web", createdAt: 0 });
    const other = await fleet.place("p2");
    expect(other).not.toBe(primary);
    events.length = 0;
    expect(await placeThread()).toEqual({ vmId: other, notice: null });
    expect(events).not.toContain("create");
    expect(store.project("p1")?.vms.map((entry) => [entry.vmId, entry.checkoutPath])).toEqual([
      [primary, "/workspace/app"],
      [other, "/workspace/app"],
    ]);
  });

  /** `placed`, with a second repository that has a setup script. `steps` lists the scripts and clones in the order VMs got them. */
  async function withScript() {
    const context = await placed();
    const { store, settings, box } = context;
    store.insertProject({ id: "p2", url: "https://github.com/acme/meteor.git", branch: null, title: "meteor", createdAt: 0 });
    settings.set("repoRules", [{ repo: "acme/meteor", provider: null, size: null, setupScript: "install meteor" }]);
    const steps: string[] = [];
    const script = { exit: 0, running: undefined as ReturnType<typeof gate> | undefined };
    const run = box.run.bind(box);
    box.run = (async (command: string, options?: { stdin?: string }) => {
      const said = (stdout: string) => ({ ok: true, exitCode: 0, stdout, stderr: "", output: stdout });
      const written = Object.entries(programFiles(options?.stdin ?? "")).find(([path]) => path.endsWith("/script"));
      if (written) return steps.push(written[1]), said("started");
      if (options?.stdin?.includes("state=running")) return await script.running?.promise, said(`exit ${script.exit}`);
      if (options?.stdin?.includes("tail -c")) return said("E: no such package");
      const cloned = /git clone .*github\.com\/([^']+)\.git/.exec(command)?.[1];
      if (cloned) steps.push(`clone ${cloned}`);
      return run(command, options);
    }) as typeof box.run;
    return { ...context, steps, script };
  }

  test("a repository with a setup script gets a VM of its own, where the script runs before the clone", async () => {
    const { primary, fleet, store, settings, steps } = await withScript();
    const own = await fleet.place("p2");
    expect(own).not.toBe(primary);
    expect(steps).toEqual(["install meteor", "clone acme/meteor"]);
    // Both VMs have room, but only one is anyone's to join.
    store.insertProject({ id: "p3", url: "https://github.com/acme/web.git", branch: null, title: "web", createdAt: 0 });
    expect(await fleet.place("p3")).toBe(primary);

    // A changed script is for new VMs: it never holds up one the repository is already on.
    settings.set("repoRules", [{ repo: "acme/meteor", provider: null, size: null, setupScript: "install meteor 3" }]);
    await fleet.sleep(own);
    expect(await fleet.place("p2")).toBe(own);
    expect(steps).toEqual(["install meteor", "clone acme/meteor", "clone acme/web"]);
  });

  test("a checkout the VM's snapshot came with is brought up to date before anything is cloned", async () => {
    const { fleet, box } = await withScript();
    const commands: string[] = [];
    const run = box.run.bind(box);
    box.run = ((command: string, options?: { stdin?: string }) => (commands.push(command), run(command, options))) as typeof box.run;
    await fleet.place("p2");
    const clone = commands.find((command) => command.includes("git clone"))!;
    const take = clone.indexOf(takeCheckout("acme/meteor", "https://github.com/acme/meteor.git", "/workspace/meteor", null));
    expect(take).toBeGreaterThan(0);
    expect(take).toBeLessThan(clone.indexOf("git clone"));
  });

  test("no repository joins a VM while the setup script it was made for still runs there", async () => {
    const { primary, turns, fleet, store, steps, script } = await withScript();
    script.running = gate();
    // Cancellable, as when T3 opens it: it is not on the VM's record until its checkout is.
    const placing = fleet.place("p2", undefined, { signal: new AbortController().signal });
    await until(() => steps.length === 1);
    turns.set(primary, 4);
    store.insertProject({ id: "p3", url: "https://github.com/acme/web.git", branch: null, title: "web", createdAt: 0 });
    const third = await fleet.place("p3");
    script.running.release();
    expect(new Set([primary, await placing, third]).size).toBe(3);
  });

  test("no repository joins an empty VM either, while the setup script of the one that took it runs there", async () => {
    const context = setup();
    const { fleet, store, settings, box } = context;
    fleet.onConnect = async () => {};
    const empty = (await fleet.create()).id;
    store.insertProject({ id: "p2", url: "https://github.com/acme/meteor.git", branch: null, title: "meteor", createdAt: 0 });
    store.insertProject({ id: "p3", url: "https://github.com/acme/web.git", branch: null, title: "web", createdAt: 0 });
    settings.set("repoRules", [{ repo: "acme/meteor", provider: null, size: null, setupScript: "install meteor" }]);
    const running = gate();
    let started = false;
    const run = box.run.bind(box);
    box.run = (async (command: string, options?: { stdin?: string }) => {
      if (options?.stdin?.includes("echo started")) return (started = true), ok("started");
      if (options?.stdin?.includes("state=running")) return await running.promise, ok("exit 0");
      return run(command, options);
    }) as typeof box.run;
    const placing = fleet.place("p2", undefined, { signal: new AbortController().signal });
    await until(() => started);
    expect(await fleet.place("p3")).not.toBe(empty);
    running.release();
    expect(await placing).toBe(empty);
  });

  test("with no room for a VM of its own, it shares one and runs the script there", async () => {
    const { primary, fleet, driver, steps } = await withScript();
    driver.create = async () => {
      throw new SandboxError("Machine limit reached.", { code: "quota" });
    };
    expect(await fleet.place("p2")).toBe(primary);
    expect(steps).toEqual(["install meteor", "clone acme/meteor"]);
  });

  test("a setup script that fails is reported, and the repository is set up without its tools", async () => {
    const { fleet, store, recorded, steps, script } = await withScript();
    const notices: string[] = [];
    fleet.on("notice", (notice) => notices.push(`${notice.title}: ${notice.body}`));
    script.exit = 100;
    const own = await fleet.place("p2");
    expect(steps).toEqual(["install meteor", "clone acme/meteor"]);
    expect(store.vm(own)?.state).toBe("ready");
    const reason = "The setup script failed (exit 100): E: no such package";
    expect(notices).toEqual([`Setting up meteor did not finish: ${reason}`]);
    expect(recorded).toContainEqual({ kind: "system", operation: "run the setup script of acme/meteor", vmId: own, status: "error", reason });

    // This provider has no snapshots, so the dashboard tells how it went on the VM, and a retry runs it there.
    const state = () => fleet.repoSetups().find((entry) => entry.repo === "acme/meteor")!.snapshot;
    expect(state()).toEqual({ state: "failed", reason });
    script.exit = 0;
    fleet.retryRepo("acme/meteor");
    expect(state().state).toBe("building");
    await until(() => state().state === "unsupported");
    expect(steps).toEqual(["install meteor", "clone acme/meteor", "install meteor"]);
  });

  /** `placed`, with every kind of sign-in and a shared variable, and the repository then kept separate with only Claude's. */
  async function separated() {
    const context = await placed();
    const { settings, secrets, signIns, files, server } = context;
    secrets.set("github.token", "ghp_secret");
    settings.set("github", { login: "me", name: null, email: "me@example.com" } as never);
    saveEnvVars(secrets, { DATABASE_URL: "postgres://main" });
    Object.assign(signIns, { claudeOAuthToken: "claude-token", opencodeApiKey: "opencode-key", codexAuthJson: "{}", codexSignIn: "codex" });
    const keep = (separate?: { github: boolean; agent: "claude" | null }) =>
      settings.set("repoRules", [{ repo: "Acme/app", provider: null, size: null, ...(separate && { separate }) }]);
    keep({ github: false, agent: "claude" });
    /** The secrets the last VM to connect got, in its files and in what T3 started with. */
    const given = () => ["ghp_secret", "postgres://main", "claude-token", "opencode-key"].filter((secret) => `${files[envPath]}${server.env}`.includes(secret));
    const codex = () => files["/workspace/.vmbridge/codex/auth.json"];
    return { ...context, keep, given, codex };
  }

  test("a repository kept separate gets a new VM with only what it is allowed, and everything of it goes there", async () => {
    const { primary, fleet, store, files, given, codex, keep, placeThread } = await separated();
    expect(fleet.nextThreadVm("p1")).toBeNull();
    const own = (await placeThread()).vmId;
    expect(own).not.toBe(primary);
    expect(store.vm(own)?.own).toEqual({ repo: "acme/app", separate: { github: false, agent: "claude" } });
    expect(given()).toEqual(["claude-token"]);
    expect(codex()).toBeUndefined();
    expect(files["/workspace/.vmbridge/git-credentials"]).toBeUndefined();
    // New automations, threads in the project's folder and OpenCode ask for the project's own VM.
    expect(await fleet.place("p1")).toBe(own);
    expect(await fleet.place("p1", undefined, { forOpenCode: true })).toBe(own);
    expect(store.project("p1")?.vms.map((entry) => entry.vmId)).toEqual([own, primary]);
    expect((await placeThread()).vmId).toBe(own);

    // Allowed later, it reaches the VM it has.
    keep({ github: true, agent: null });
    await fleet.shareCredentials();
    expect(given()).toContain("ghp_secret");
    expect(given()).not.toContain("postgres://main");
  });

  test("nothing else joins the VM of a repository kept separate, however full the others are", async () => {
    const { primary, turns, fleet, store, settings, placeThread } = await separated();
    const own = (await placeThread()).vmId;
    turns.set(primary, 4);
    store.insertProject({ id: "p2", url: "https://github.com/acme/web.git", branch: null, title: "web", createdAt: 0 });
    const second = await fleet.place("p2");
    expect([primary, own]).not.toContain(second);
    await expect(fleet.prepareLinkedProject(own, "p2")).rejects.toThrow("may not go on that VM");
    await expect(fleet.prepareLinkedProject(primary, "p1")).rejects.toThrow("may not go on that VM");
    // Nor does work without a repository.
    await fleet.destroy(primary);
    await fleet.destroy(second);
    expect(await fleet.any()).not.toBe(own);
    // No longer separate: the VM stays its own and limited, and new threads go back to VMs with everything.
    settings.set("repoRules", []);
    const shared = (await placeThread()).vmId;
    expect(shared).not.toBe(own);
    expect(store.vm(shared)?.own).toBeNull();
  });

  test("it never shares when it can have no VM of its own, and never takes a machine others used", async () => {
    const { primary, driver, store, placeThread } = await separated();
    const create = driver.create;
    driver.create = async () => {
      throw new SandboxError("Machine limit reached.", { code: "quota" });
    };
    await expect(placeThread()).rejects.toThrow("Machine limit reached.");
    expect(store.project("p1")?.vms.map((entry) => entry.vmId)).toEqual([primary]);
    driver.create = create;
    // A branch only the VM it left has.
    await placeThread();
    await expect(placeThread(new Set([primary]))).rejects.toThrow("This branch is only on a VM");
    const definition = providers.boxd;
    definition.existingMachines = true;
    try {
      for (const vm of store.vms()) if (vm.own) store.deleteVm(vm.id);
      await expect(placeThread()).rejects.toThrow("can hold files of other repositories");
    } finally {
      delete definition.existingMachines;
    }
  });

  test("a repository with variables of its own gets its own VMs, which alone have them, over the shared ones", async () => {
    const { primary, turns, fleet, store, settings, secrets, files, given, keep, placeThread } = await separated();
    keep();
    saveRepoEnvVars(settings, secrets, "acme/app", { DATABASE_URL: "postgres://side" });
    const own = (await placeThread()).vmId;
    expect(own).not.toBe(primary);
    expect(store.vm(own)?.own).toEqual({ repo: "acme/app" });
    expect(files[envPath]).toContain("export DATABASE_URL='postgres://side'");
    expect(given()).toEqual(["ghp_secret", "claude-token", "opencode-key"]);

    // Another repository does not join it, and its VM does not get them.
    turns.set(primary, 4);
    store.insertProject({ id: "p2", url: "https://github.com/acme/web.git", branch: null, title: "web", createdAt: 0 });
    expect([primary, own]).not.toContain(await fleet.place("p2"));
    expect(files[envPath]).toContain("export DATABASE_URL='postgres://main'");

    // Kept separate too, it moves to a clean VM, with only its own variables.
    keep({ github: false, agent: "claude" });
    saveRepoEnvVars(settings, secrets, "acme/app", { API_KEY: "side-key" });
    const separate = (await placeThread()).vmId;
    expect(separate).not.toBe(own);
    expect(files[envPath]).toContain("export API_KEY='side-key'");
    expect(given()).toEqual(["claude-token"]);

    // Without any, it goes on using the VM it has.
    keep();
    saveRepoEnvVars(settings, secrets, "acme/app", {});
    expect((await placeThread()).vmId).toBe(own);
  });

  test("a changed variable of one repository marks only its VMs as behind", async () => {
    const { primary, fleet, store, settings, secrets, keep, placeThread } = await separated();
    keep();
    saveRepoEnvVars(settings, secrets, "acme/app", { API_KEY: "one" });
    const own = (await placeThread()).vmId;
    await fleet.shareCredentials();
    for (const id of [primary, own]) await fleet.sleep(id);
    saveRepoEnvVars(settings, secrets, "acme/app", { API_KEY: "two" });
    const before = fleet.behind(store.vm(primary)!);
    await fleet.shareCredentials();
    expect(fleet.behind(store.vm(own)!)).toBe(true);
    expect(fleet.behind(store.vm(primary)!)).toBe(before);
  });

  test("a Codex sign-in that refreshes does not reach a VM limited to another agent", async () => {
    const { primary, fleet, agents, codex, placeThread } = await separated();
    await placeThread();
    await fleet.sleep(primary);
    Object.assign(agents, { codexDue: () => true, refreshCodex: async () => "refreshed" });
    await fleet.syncCodexAuth();
    expect(codex()).toBeUndefined();
  });

  test("a repository named like one already on the VM goes in under its owner's name", async () => {
    const { primary, fleet, store } = await placed();
    store.insertProject({ id: "p2", url: "https://github.com/other/app.git", branch: null, title: "app", createdAt: 0 });
    expect(await fleet.place("p2")).toBe(primary);
    expect(store.project("p2")?.vms[0]?.checkoutPath).toBe("/workspace/other-app");
  });

  test("two repositories with the same name placed at once on one VM get different folders", async () => {
    const { primary, fleet, store } = await placed();
    store.insertProject({ id: "p2", url: "https://github.com/acme/web.git", branch: null, title: "web", createdAt: 0 });
    store.insertProject({ id: "p3", url: "https://github.com/other/web.git", branch: null, title: "web", createdAt: 0 });
    expect(await Promise.all([fleet.place("p2"), fleet.place("p3")])).toEqual([primary, primary]);
    const folders = ["p2", "p3"].map((id) => store.project(id)?.vms[0]?.checkoutPath);
    expect(folders.toSorted()).toEqual(["/workspace/other-web", "/workspace/web"]);
  });

  test("with the budget spent, a full project gets no new VM: the thread goes to its awake VM with the busy notice", async () => {
    const { primary, turns, fleet, store, events, placeThread } = await placed();
    turns.set(primary, 4);
    fleet.refusal = () => "VM Bridge reached this month's budget.";
    events.length = 0;
    const placement = await placeThread();
    expect(placement.vmId).toBe(primary);
    expect(placement.notice).not.toBeNull();
    expect(store.vms()).toHaveLength(1);
    expect(events).toEqual([]);
  });

  test("with the budget spent, a thread for a sleeping project fails with the budget's reason", async () => {
    const { primary, fleet, placeThread } = await placed();
    await fleet.sleep(primary);
    await Bun.sleep(2);
    fleet.refusal = () => "VM Bridge reached this month's budget.";
    await expect(placeThread()).rejects.toThrow("VM Bridge reached this month's budget.");
  });

  test("waking a VM for a placement says which VM, and what the wake is doing as it goes", async () => {
    const { primary, fleet, store } = await placed();
    await fleet.sleep(primary);
    await Bun.sleep(2);
    const steps: string[] = [];
    const details: string[] = [];
    await fleet.placeThread("p1", {
      placed: () => {},
      progress: (step) => steps.push(step),
      detail: (text) => details.push(text),
    });
    expect(steps).toEqual([`Waking ${store.vm(primary)!.name} on boxd`]);
    expect(details).toEqual(["Waiting for boxd", "Preparing the VM", "Starting T3", "Waiting for T3 to answer", "Reading T3's settings"]);
  });

  test("for OpenCode, a placement waits only until the VM is prepared, never for T3, which goes on starting", async () => {
    const { primary, fleet } = await placed();
    await fleet.sleep(primary);
    await Bun.sleep(2);
    const t3Answers = gate();
    fleet.onConnect = () => t3Answers.promise;
    const details: string[] = [];
    const placement = await fleet.placeThread("p1", {
      placed: () => {},
      progress: () => {},
      detail: (text) => details.push(text),
      forOpenCode: true,
    });
    expect(placement.vmId).toBe(primary);
    expect(details).toEqual(["Waiting for boxd", "Preparing the VM"]);
    expect(fleet.machineReady(primary)).toBe(true);
    expect(fleet.backend(primary)).toBeUndefined();
    t3Answers.release();
    await until(() => Boolean(fleet.backend(primary)));
  });

  test("T3 failing after OpenCode took the VM leaves it awake for OpenCode", async () => {
    const { primary, fleet, store, events } = await placed();
    await fleet.sleep(primary);
    await Bun.sleep(2);
    const t3Answers = gate();
    fleet.onConnect = async () => {
      await t3Answers.promise;
      throw new Error("T3 sent something unexpected.");
    };
    const wake = fleet.ensure(primary);
    wake.catch(() => {});
    await fleet.machine(primary);
    // As a worktree being made, or OpenCode starting, holds it.
    const release = fleet.lease(primary);
    events.length = 0;
    t3Answers.release();
    await expect(wake).rejects.toThrow("T3 sent something unexpected.");
    release();
    expect(events).toEqual([]);
    expect(store.vm(primary)).toMatchObject({ state: "error" });
    expect(fleet.machineReady(primary)).toBe(true);
  });

  test("a sleeping VM with room is woken before a new one is made", async () => {
    const { primary, turns, fleet, events, placeThread } = await placed();
    turns.set(primary, 4);
    const second = (await placeThread()).vmId;
    await fleet.sleep(second);
    events.length = 0;
    expect(await placeThread()).toEqual({ vmId: second, notice: null });
    expect(events).toEqual(["wake"]);
  });

  test("a thread starting from a branch only one VM has goes there, asleep or busy, and by the usual rules once that VM is gone", async () => {
    const { primary, turns, fleet, store, events, placeThread } = await placed();
    turns.set(primary, 4);
    const second = (await placeThread()).vmId;
    await fleet.sleep(second);
    turns.set(primary, 0);
    events.length = 0;
    expect(await placeThread(new Set([second]))).toEqual({ vmId: second, notice: null });
    expect(events).toEqual(["wake"]);

    // Busy, it still takes the thread, as a new VM would not have the branch either.
    turns.set(second, 4);
    expect(await placeThread(new Set([second]))).toEqual({ vmId: second, notice: "This VM is running 4 threads on 2 vCPUs, so this one may be slow." });
    expect(store.project("p1")?.vms).toHaveLength(2);

    store.removeVmFromProjects(second);
    expect((await placeThread(new Set([second]))).vmId).toBe(primary);
  });

  test("when the provider refuses another VM, the thread goes to the least loaded one with a notice, and later threads do not ask again", async () => {
    const { primary, turns, store, driver, events, placeThread } = await placed();
    turns.set(primary, 5);
    driver.create = async () => {
      events.push("create");
      throw new Error("Quota exceeded.");
    };
    events.length = 0;
    expect(await placeThread()).toEqual({ vmId: primary, notice: "This VM is running 5 threads on 2 vCPUs, so this one may be slow." });
    // The refused VM leaves no row behind.
    expect(store.vms().map((vm) => vm.id)).toEqual([primary]);
    expect((await placeThread()).vmId).toBe(primary);
    expect(events).toEqual(["create"]);
  });
});

function idleFleet() {
  const context = setup();
  const hub = new Hub(context.store, context.settings, context.fleet, context.traffic, unmeasured);
  // Only the fleet's own lifecycle is under test here, not T3's streams.
  context.fleet.onConnect = async () => {};
  return { ...context, hub };
}

describe("limited internet access", () => {
  const rule = (hosts: string[], provider: "daytona" | null = null) => [{ repo: "acme/app", provider, size: null, limitInternet: { hosts } }];

  /** A repository with limited access, and what the provider says its VMs reach. */
  function limited() {
    const context = setup();
    const { store, settings, fleet, driver, signIns } = context;
    fleet.onConnect = async () => {};
    signIns.claudeOAuthToken = "claude-token";
    settings.set("repoRules", rule(["api.example.com"]));
    store.insertProject({ id: "p1", url: "https://github.com/acme/app.git", branch: null, title: "app", createdAt: 0 });
    const asked: (string[] | undefined)[] = [];
    const provider = { reach: undefined as string[] | null | undefined };
    Object.assign(driver, {
      create: async (input: CreateVm) => (asked.push(input.hosts), context.box),
      reachableHosts: async () => (provider.reach === undefined ? [...asked.at(-1)!, "8.8.8.8/32"] : provider.reach),
    });
    return { ...context, asked, provider };
  }

  test("its VMs are made with the usual hosts, its own and the Claude service in use, and belong to it alone", async () => {
    const { store, fleet, asked, signIns } = limited();
    signIns.anthropicBaseUrl = "https://claude.internal.example.org/v1";
    const own = await fleet.place("p1");
    expect(asked).toHaveLength(1);
    for (const host of ["github.com", "registry.npmjs.org", "*.anthropic.com", "*.openai.com", "opencode.ai", "api.example.com", "claude.internal.example.org"]) {
      expect(asked[0]).toContain(host);
    }
    expect(store.vm(own)?.own).toEqual({ repo: "acme/app", internet: { hosts: asked[0]!, added: ["api.example.com"] } });
    store.insertProject({ id: "p2", url: "https://github.com/acme/web.git", branch: null, title: "web", createdAt: 0 });
    expect(await fleet.place("p2")).not.toBe(own);
    expect(asked[1]).toBeUndefined();
  });

  test("another list of hosts, or none, is for new threads on another VM", async () => {
    const { settings, fleet, asked } = limited();
    const launch = async () => (await fleet.placeThread("p1", { progress: () => {}, placed: () => {} })).vmId;
    const first = await launch();
    expect(await launch()).toBe(first);
    settings.set("repoRules", rule(["api.example.com", "other.example.com"]));
    const second = await launch();
    expect(second).not.toBe(first);
    expect(asked[1]).toContain("other.example.com");
    settings.set("repoRules", []);
    expect([first, second]).not.toContain(await launch());
  });

  test("a VM whose provider does not confirm the limit gets no sign-in and goes back to sleep", async () => {
    for (const reach of [null, ["*"], ["github.com", "evil.example.com"]]) {
      const { store, fleet, provider, files, events } = limited();
      provider.reach = reach;
      await expect(fleet.place("p1")).rejects.toThrow("does not confirm this VM's limited internet access");
      expect(files[envPath]).toBeUndefined();
      expect(events).toContain("sleep");
      expect(store.vms()[0]?.state).toBe("error");
    }
    // Lost while it slept, such as when a wake restores it as another sandbox.
    const { fleet, store, provider } = limited();
    const own = await fleet.place("p1");
    await fleet.sleep(own);
    await Bun.sleep(2);
    provider.reach = null;
    await expect(fleet.ensure(own)).rejects.toThrow("does not confirm");
    expect(store.vm(own)?.state).toBe("error");
  });

  test("a provider that cannot limit it makes no VM", async () => {
    const { settings, fleet, store, asked } = limited();
    settings.set("providers", ["boxd", "daytona"]);
    settings.set("repoRules", rule([], "daytona"));
    await expect(fleet.place("p1")).rejects.toThrow("which Daytona cannot do");
    expect(asked).toEqual([]);
    expect(store.vms()).toEqual([]);
  });
});

describe("a VM made for one thread", () => {
  /** A repository with a rule for a VM per thread, on its shared VM, and what the VMs answer when asked for unsaved work. */
  async function perThread() {
    const context = setup();
    const { store, settings, db, fleet, box, t3 } = context;
    const traffic = new Traffic(db);
    const hub = new Hub(store, settings, fleet, traffic, unmeasured);
    fleet.onConnect = async () => {};
    settings.set("repoRules", [{ repo: "acme/app", provider: null, size: null, vmPerThread: true }]);
    store.insertProject({ id: "p1", url: "https://github.com/acme/app.git", branch: null, title: "app", createdAt: 0 });
    const home = await fleet.place("p1");
    const unsaved = { answer: "clear", asked: 0, during: () => {} };
    const run = box.run.bind(box);
    box.run = (async (command: string, options?: { stdin?: string }) => {
      if (!options?.stdin?.includes("has changes that are not committed")) return run(command, options);
      unsaved.asked++;
      unsaved.during();
      return unsaved.answer === "fail" ? failed : ok(unsaved.answer);
    }) as typeof box.run;
    const launch = (threadId: string, options: { forOpenCode?: boolean; only?: ReadonlySet<string> } = {}) =>
      fleet.placeThread("p1", { ...options, progress: () => {}, placed: (vmId) => store.setThreadVm(threadId, vmId) });
    /** The one T3 all the fake VMs share reports the thread. As T3 does, it lists an archived one only when asked for those. */
    const listed = { archived: [] as Wire[] };
    const answer = t3.state.answer;
    t3.state.answer = (tag, payload, id) => (tag === "orchestration.getArchivedShellSnapshot" ? { threads: listed.archived } : answer(tag, payload, id));
    const report = (vmId: string, archived: boolean, thread: Wire = {}) => {
      const row = { id: "t1", status: "idle", projectId: "p1", ...thread };
      // A subagent's thread stays open when the thread that started it is archived.
      const child = { id: "t1-child", status: "idle", projectId: "p1", lineage: { parentThreadId: "t1", relationshipToParent: "subagent" } };
      listed.archived = archived ? [row] : [];
      hub["schedules"].set(vmId, { tasks: [] });
      t3.state.shell = { threads: archived ? [child] : [row, child], archivedThreads: [], projects: [] } as Shell;
      store.setThreadVm("t1", vmId);
      hub["applyShell"](vmId, { kind: "snapshot", snapshot: t3.state.shell });
    };
    const problem = (vmId: string) => traffic.problems().vms.get(vmId);
    return { ...context, traffic, hub, home, unsaved, launch, report, listed, problem };
  }
  const later = () => Date.now() + 24 * 60 * 60_000;

  test("each new thread gets a new one, while OpenCode, automations and a branch's threads do not", async () => {
    const { store, settings, fleet, home, driver, launch } = await perThread();
    const first = (await launch("a")).vmId;
    const second = (await launch("b")).vmId;
    expect(new Set([home, first, second]).size).toBe(3);
    expect(store.vm(first)?.own).toEqual({ repo: "acme/app", thread: true });
    expect(store.vm(home)?.own).toBeNull();
    expect((await launch("c", { forOpenCode: true })).vmId).toBe(home);
    expect(await fleet.place("p1")).toBe(home);
    expect((await launch("d", { only: new Set([first]) })).vmId).toBe(first);
    // Nothing else goes on one either, even once the rule is off.
    store.insertProject({ id: "p2", url: "https://github.com/acme/web.git", branch: null, title: "web", createdAt: 0 });
    await fleet.destroy(home);
    expect([first, second]).not.toContain(await fleet.place("p2"));
    settings.set("repoRules", []);
    expect([first, second]).not.toContain((await launch("e")).vmId);
    // When none can be added, the thread shares, and says so.
    settings.set("repoRules", [{ repo: "acme/app", provider: null, size: null, vmPerThread: true }]);
    driver.create = async () => {
      throw new SandboxError("Machine limit reached.", { code: "quota" });
    };
    const shared = await launch("f");
    expect([first, second]).not.toContain(shared.vmId);
    expect(shared.notice).toBe("VM Bridge could not add a VM for this thread, so it shares one.");
  });

  test("is deleted once its thread is archived, idle and has nothing to lose, and no other VM ever is", async () => {
    const { store, hub, home, events, unsaved, launch, report } = await perThread();
    const own = (await launch("t1")).vmId;
    report(own, false);
    await hub.sweep();
    expect(unsaved.asked).toBe(0);
    report(own, true);
    // Not before it is idle.
    await hub.sweep();
    expect(unsaved.asked).toBe(0);
    await hub.sweep(later());
    expect(unsaved.asked).toBe(1);
    expect(store.vm(own)).toBeNull();
    expect(events.filter((event) => event.startsWith("destroy"))).toHaveLength(1);
    expect(store.vm(home)).not.toBeNull();
  });

  test("stays and says why while anything on it would be lost, or that cannot be told", async () => {
    const { store, fleet, hub, events, unsaved, launch, report, problem } = await perThread();
    const own = (await launch("t1")).vmId;
    report(own, true);
    unsaved.answer = "app has commits that are not pushed.";
    await hub.sweep(later());
    expect(problem(own)).toBe("Not deleted: app has commits that are not pushed.");
    expect(store.vm(own)?.state).toBe("sleeping");
    // Not woken again for it, by this VM Bridge or the next.
    await hub.sweep(later());
    const restarted = new Hub(store, new Settings(store.db), fleet, new Traffic(store.db), unmeasured);
    fleet.onConnect = async () => {};
    await restarted.sweep(later());
    expect(store.vm(own)?.state).toBe("sleeping");
    expect(unsaved.asked).toBe(1);

    // Used again, the reason goes. Archived again, it is looked at again.
    await fleet.ensure(own);
    report(own, false);
    await hub.sweep();
    expect(problem(own)).toBeUndefined();
    report(own, true);
    unsaved.answer = "fail";
    await hub.sweep(later());
    expect(problem(own)).toStartWith("Not deleted: It could not be checked.");
    expect(events.filter((event) => event.startsWith("destroy"))).toEqual([]);
  });

  test("stays for an automation, OpenCode, a linked agent, a task still waited for, or when its thread was deleted instead", async () => {
    const { store, settings, fleet, hub, unsaved, launch, report, listed, problem } = await perThread();
    const own = (await launch("t1")).vmId;
    const checked = async (thread?: Wire) => {
      await fleet.ensure(own);
      report(own, true, thread);
      if (!thread) listed.archived = [];
      await hub.sweep(later());
      return problem(own);
    };
    const tied = async (schedule?: { tasks: { id: string }[] }) => {
      await fleet.ensure(own);
      report(own, true);
      if (schedule) hub["schedules"].set(own, schedule);
      else hub["schedules"].delete(own);
      await hub.sweep(later());
      return problem(own);
    };
    expect(await tied({ tasks: [{ id: "nightly" }] })).toBe("Not deleted: It has an automation.");
    expect(await tied()).toBe("Not deleted: T3 on it did not say whether it has automations.");
    settings.set("peerRoutes", [{ source: "other", target: own, environmentId: "e", port: 1, bearerHash: "x" }]);
    expect(await checked()).toBe("Not deleted: Agents on another VM are linked to it.");
    settings.set("peerRoutes", []);
    store.updateVm(own, { opencodePassword: "secret" });
    expect(await checked()).toStartWith("Not deleted: OpenCode was used on it");
    store.updateVm(own, { opencodePassword: null });
    expect(await checked({ pendingBackgroundTasks: [{ id: "task" }] })).toBe("Not deleted: Its thread still waits for a task.");
    expect(await checked()).toBe("Not deleted: It has no archived thread.");
    expect(unsaved.asked).toBe(0);
    expect(store.vm(own)).not.toBeNull();
  });

  test("stays when the thread comes back, or a request takes the VM, while it is being checked", async () => {
    const { store, fleet, hub, unsaved, launch, report } = await perThread();
    const own = (await launch("t1")).vmId;
    report(own, true);
    unsaved.during = () => report(own, false);
    await hub.sweep(later());
    expect(unsaved.asked).toBe(1);
    expect(store.vm(own)).not.toBeNull();

    await fleet.ensure(own);
    report(own, true);
    let release = () => {};
    unsaved.during = () => void (release = fleet.lease(own));
    await hub.sweep(later());
    expect(unsaved.asked).toBe(2);
    expect(store.vm(own)).not.toBeNull();
    release();
  });

  test("archived while it slept, it is woken once to be checked, and a provider that cannot delete it leaves it asleep", async () => {
    const { store, fleet, hub, driver, unsaved, launch, report, problem } = await perThread();
    const own = (await launch("t1")).vmId;
    await fleet.sleep(own);
    await Bun.sleep(2);
    report(own, true);
    driver.destroy = async () => {
      throw new Error("Try again later.");
    };
    await hub.sweep();
    await until(() => Boolean(fleet.backend(own)));
    await hub.sweep(later());
    expect(unsaved.asked).toBe(1);
    expect(problem(own)).toBe("Not deleted: The provider could not delete it. Try again later.");
    expect(store.vm(own)?.state).toBe("sleeping");
  });
});

describe("idle sleep", () => {
  const later = () => Date.now() + 24 * 60 * 60_000;

  test("is dropped when a request takes the VM while transcripts are being saved", async () => {
    const { fleet, hub, t3, events } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    let release = () => {};
    const read = t3.state.thread;
    t3.state.thread = (threadId) => {
      release = fleet.lease(vm.id);
      return read(threadId);
    };

    await hub.sweep(later());
    expect(events).toEqual(["create", "wake"]);
    expect(fleet.backend(vm.id)).toBeDefined();
    release();
  });

  test("waits while an agent runs in OpenCode, which counts as activity, and goes ahead an idle period after it stops", async () => {
    const { fleet, hub, store, events, opencode } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    opencode.busy = true;
    const first = later();
    await hub.sweep(first);
    expect(events).toEqual(["create", "wake"]);
    expect(store.vm(vm.id)?.lastActivityAt).toBe(first);

    opencode.busy = false;
    // Within the idle period of the last time it was busy, the VM is not even asked.
    await hub.sweep(first + 60_000);
    expect(events).toEqual(["create", "wake"]);
    await hub.sweep(first + 24 * 60 * 60_000);
    expect(events).toEqual(["create", "wake", "sleep"]);
  });

  test("a failed scheduled wake retries and starts OpenCode without waiting for T3", async () => {
    const { fleet, hub, driver, store, opencode } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    const due = later() + 600_000;
    opencode.answer = "idle " + due;
    await hub.sweep(later());
    const wake = driver.wake;
    driver.wake = async () => {
      throw new Error("Temporary wake failure");
    };
    await hub.sweep(due - 90_000);
    await until(() => store.vm(vm.id)?.state === "error");
    expect(store.snapshot(vm.id, "opencode_due")).toBe(due);
    driver.wake = wake;
    const t3 = gate();
    fleet.onConnect = () => t3.promise;
    try {
      await hub.sweep(due - 30_000);
      await until(() => store.snapshot(vm.id, "opencode_due") === null);
      expect(opencode.starts).toBe(1);
      expect(fleet.backend(vm.id)).toBeUndefined();
    } finally {
      t3.release();
    }
    await until(() => !!fleet.backend(vm.id));
  });

  test("a late idle probe cannot erase the timer sampled during manual sleep", async () => {
    const { fleet, store, opencode } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    await fleet.opencode(vm.id);
    opencode.activityGate = gate();
    const probe = fleet.openCodeBusy(vm.id);
    const due = later();
    opencode.schedule = String(due);
    try {
      await fleet.sleep(vm.id);
      expect(store.snapshot(vm.id, "opencode_due")).toBe(due);
    } finally {
      opencode.activityGate.release();
    }
    expect(await probe).toBe(false);
    expect(store.snapshot(vm.id, "opencode_due")).toBe(due);
  });

  test("manual sleep saves a newly scheduled OpenCode timer even during active work", async () => {
    const { fleet, hub, store, opencode } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    await fleet.opencode(vm.id);
    const due = Date.now() + 90_000;
    opencode.busy = true;
    opencode.schedule = String(due);
    await hub.saveBeforeSleep(vm.id);
    await fleet.sleep(vm.id);
    expect(store.vm(vm.id)?.state).toBe("sleeping");
    expect(store.snapshot(vm.id, "opencode_due")).toBe(due);
    // A provider can finish confirming the stop after the recorded timer has passed.
    store.updateVm(vm.id, { lastSleptAt: due + 1 });
    await hub.sweep(due + 2);
    await until(() => store.snapshot(vm.id, "opencode_due") === null);
    expect(opencode.starts).toBe(2);
  });

  test("manual sleep during a scheduled OpenCode start keeps the timer for the next wake", async () => {
    const { fleet, hub, store, opencode } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    const due = Date.now();
    store.saveSnapshot(vm.id, "opencode_due", due);
    opencode.schedule = String(due);
    opencode.startGate = gate();
    try {
      await hub.sweep(due);
      await until(() => opencode.starts === 1);
      expect(fleet.leased(vm.id)).toBe(true);
      await fleet.sleep(vm.id);
    } finally {
      opencode.startGate.release();
    }
    await until(() => !fleet.leased(vm.id));
    expect(store.vm(vm.id)?.state).toBe("sleeping");
    expect(store.snapshot(vm.id, "opencode_due")).toBe(due);
    await hub.sweep(due + 15_000);
    await until(() => store.snapshot(vm.id, "opencode_due") === null);
    expect(opencode.starts).toBe(2);
  });

  test("failed scheduled starts stop retrying and allow idle cleanup", async () => {
    const { fleet, store, hub, opencode } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    const due = Date.now();
    store.saveSnapshot(vm.id, "opencode_due", due);
    store.updateVm(vm.id, { state: "error", lastActivityAt: due - 1000 });
    opencode.failStart = true;
    for (let i = 0; i < 3; i++) {
      await hub.sweep(due + i * 15_000);
      await until(() => opencode.starts === i + 1 && !fleet.leased(vm.id));
    }
    expect(store.vm(vm.id)?.lastActivityAt).toBe(due - 1000);
    await hub.sweep(later());
    expect(store.vm(vm.id)?.state).toBe("sleeping");
    await hub.sweep(later());
    expect(opencode.starts).toBe(3);
    expect(store.snapshot(vm.id, "opencode_due")).toBe(due);
  });

  test("manual sleep preserves a timer on probe failure and clears it after confirmed cancellation", async () => {
    const { fleet, store, opencode } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    await fleet.opencode(vm.id);
    const due = later();
    store.saveSnapshot(vm.id, "opencode_due", due);
    opencode.schedule = "unknown";
    await fleet.sleep(vm.id);
    expect(store.snapshot(vm.id, "opencode_due")).toBe(due);
    await fleet.ensure(vm.id);
    opencode.schedule = "none";
    await fleet.sleep(vm.id);
    expect(store.snapshot(vm.id, "opencode_due")).toBeNull();
  });

  test("persists the next OpenCode timer before sleep and starts OpenCode on the scheduled wake", async () => {
    const { fleet, hub, store, events, opencode } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    const due = later() + 600_000;
    opencode.answer = "idle " + due;
    await hub.sweep(later());
    expect(store.snapshot(vm.id, "opencode_due")).toBe(due);
    expect(events).toEqual(["create", "wake", "sleep"]);
    await hub.sweep(due - 180_000);
    expect(events).toHaveLength(3);
    await hub.sweep(due - 90_000);
    await until(() => store.snapshot(vm.id, "opencode_due") === null);
    expect(events).toContain("wake");
    expect(store.vm(vm.id)?.state).toBe("ready");
    expect(opencode.starts).toBe(1);
  });

  test("is dropped when the VM started work while transcripts were being saved", async () => {
    const { fleet, hub, t3, events } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    const read = t3.state.thread;
    t3.state.thread = (threadId) => {
      t3.state.shell = { threads: [{ id: "t1", status: "running" }] };
      return read(threadId);
    };

    await hub.sweep(later());
    expect(events).toEqual(["create", "wake"]);
    expect(fleet.backend(vm.id)).toBeDefined();
  });

  test("first saves the whole history of each thread with no copy, or one its row has moved past, and no other", async () => {
    const { fleet, hub, store, t3, events } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    const row = (id: string, updatedAt: string) => ({ id, status: "idle", updatedAt, itemCount: 2 });
    t3.state.shell = { threads: [row("new", "2026-01-02"), row("same", "2026-01-02"), row("moved", "2026-01-03")] };
    for (const id of ["same", "moved"]) store.setThreadVm(id, vm.id);
    const old = { thread: { id: "same" }, updatedAt: "2026-01-02", visibleTurnItems: [] };
    store.saveProjection("same", vm.id, old.updatedAt, threadStamp(row("same", "2026-01-02")), old);
    store.saveProjection("moved", vm.id, old.updatedAt, threadStamp(row("moved", "2026-01-02")), { ...old, thread: { id: "moved" } });
    // Longer than the newest turns `orchestration.getThreadProjection` would give.
    const rows = Array.from({ length: 300 }, (_, position) => ({ position, sourceItemId: `i${position}` }));
    const reads: string[] = [];
    t3.state.thread = async (threadId) => {
      reads.push(threadId);
      return Response.json({ snapshotSequence: 9, projection: { thread: { id: threadId }, updatedAt: "2026-01-03", visibleTurnItems: rows } });
    };

    await hub.sweep(later());
    expect(reads.sort()).toEqual(["moved", "new"]);
    expect(events).toEqual(["create", "wake", "sleep"]);
    expect(store.projection<Projection>("new", vm.id)?.visibleTurnItems).toHaveLength(300);
    expect(store.projection<Projection>("moved", vm.id)?.visibleTurnItems).toHaveLength(300);
    expect(store.projection<Projection>("same", vm.id)).toEqual(old);
  });

  test("a save that fails or never answers keeps the thread's last copy and does not keep the VM awake", async () => {
    const { fleet, hub, store, t3, events } = idleFleet();
    hub.sleepSaveMs = 100;
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    t3.state.shell = { threads: [{ id: "failing", status: "idle" }, { id: "stuck", status: "idle" }] };
    store.setThreadVm("failing", vm.id);
    const old = { thread: { id: "failing" }, updatedAt: "2026-01-01", visibleTurnItems: [{ position: 0 }] };
    store.saveProjection("failing", vm.id, old.updatedAt, null, old);
    t3.state.thread = (threadId) => (threadId === "failing" ? Promise.resolve(new Response(null, { status: 500 })) : new Promise(() => {}));

    const started = Date.now();
    await hub.sweep(later());
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(events).toEqual(["create", "wake", "sleep"]);
    expect(store.projection<Projection>("failing", vm.id)).toEqual(old);
    expect(store.projection("stuck", vm.id)).toBeNull();
  });

  test("keeps each project's local branches, so they are still known while the VM sleeps", async () => {
    const { fleet, hub, store, t3, events } = idleFleet();
    const vm = await fleet.create();
    store.insertProject({ id: "p1", url: "https://github.com/acme/app.git", branch: null, title: "app", createdAt: 0 });
    store.addProjectVm("p1", vm.id);
    store.setCheckout("p1", vm.id, "/workspace/app");
    await fleet.ensure(vm.id);
    t3.state.answer = (tag) => (tag === "vcs.listRefs" ? { refs: [{ name: "main" }, { name: "hand-made" }, { name: "origin/main", isRemote: true }] } : null);

    await hub.sweep(later());
    expect(events).toEqual(["create", "wake", "sleep"]);
    expect(await hub.localBranches("p1", vm.id)).toEqual(new Set(["main", "hand-made"]));
  });

  test("lists each worktree's files as it goes to sleep, and a VM that does not answer cannot hold the sleep up", async () => {
    const context = setup();
    const { fleet, store, box, t3, events } = context;
    const trees = new FileTrees(store.db, () => undefined, { branches: async () => ({ names: [], defaultBranch: "main", at: 0 }) }, 50);
    const hub = new Hub(store, context.settings, fleet, context.traffic, unmeasured, undefined, trees);
    fleet.onConnect = async () => {};
    const vm = await fleet.create();
    store.insertProject({ id: "p1", url: "https://git.example.com/acme/app.git", branch: null, title: "app", createdAt: 0 });
    store.addProjectVm("p1", vm.id);
    store.setCheckout("p1", vm.id, "/workspace/app");
    t3.state.shell = { threads: [{ id: "t1", status: "idle", projectId: "p1", worktreePath: "/workspace/wt/one" }], archivedThreads: [], projects: [] };
    const run = box.run.bind(box);
    let listing: "answer" | "hang" = "answer";
    box.run = (async (command: string, options?: { stdin?: string }) => {
      const path = /^git -C '(.+)' ls-files/.exec(command)?.[1];
      if (!path) return run(command, options);
      if (listing === "hang") return new Promise(() => {});
      return ok(`${path === "/workspace/app" ? "untracked.md" : "unpushed.ts"}\0`);
    }) as typeof box.run;
    const search = (path: string) => trees.search(store.project("p1")!, null, "", { query: "", limit: 10 }, { vmId: vm.id, path });

    await fleet.ensure(vm.id);
    await hub.sweep(later());
    expect(events).toEqual(["create", "wake", "sleep"]);
    expect((await search("/workspace/app"))?.entries).toEqual([{ path: "untracked.md", kind: "file" }]);
    expect((await search("/workspace/wt/one"))?.entries).toEqual([{ path: "unpushed.ts", kind: "file" }]);

    listing = "hang";
    await fleet.ensure(vm.id);
    await hub.sweep(later());
    expect(events).toEqual(["create", "wake", "sleep", "wake", "sleep"]);
    expect((await search("/workspace/app"))?.entries).toEqual([{ path: "untracked.md", kind: "file" }]);
  });

  test("a request arriving once the VM is going to sleep waits for it, then wakes the VM", async () => {
    const { fleet, hub, driver, events } = idleFleet();
    const vm = await fleet.create();
    const before = await fleet.ensure(vm.id);
    const asleep = gate();
    driver.sleep = async () => (events.push("sleep"), await asleep.promise, {});

    const sweeping = hub.sweep(later());
    await until(() => events.includes("sleep"));
    // The closing socket is no longer handed out.
    expect(fleet.backend(vm.id)).toBeUndefined();
    const waking = fleet.ensure(vm.id);
    asleep.release();
    await sweeping;
    const after = await waking;
    expect(after).not.toBe(before);
    expect(after.open).toBe(true);
    expect(events).toEqual(["create", "wake", "sleep", "wake"]);
  });

  test("a VM going to sleep is no longer ready, so a wake asked for then is not taken as activity", async () => {
    const { fleet, store } = setup();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    expect(fleet.machineReady(vm.id)).toBe(true);
    const readyWhileSleeping: boolean[] = [];
    fleet.on("changed", () => {
      if (store.vm(vm.id)?.state === "sleeping") readyWhileSleeping.push(fleet.machineReady(vm.id));
    });
    await fleet.sleep(vm.id);
    expect(readyWhileSleeping.length).toBeGreaterThan(0);
    expect(readyWhileSleeping).not.toContain(true);
  });

  test("streams the sleep ends see a sleeping VM, so T3 subscriptions stay open", async () => {
    const { fleet, store } = setup();
    const vm = await fleet.create();
    const backend = await fleet.ensure(vm.id);
    const seen: (string | undefined)[] = [];
    backend.request("orchestration.subscribeThread", { threadId: "t1" }, (frame) => {
      if (frame._tag === "Exit") seen.push(store.vm(vm.id)?.state);
    });
    await fleet.sleep(vm.id);
    expect(seen).toEqual(["sleeping"]);
  });
});

describe("T3 updates", () => {
  const working: Shell = { threads: [{ id: "t1", status: "running" }] };
  const idle: Shell = { threads: [{ id: "t1", status: "idle" }] };

  /** A VM awake on T3 1.0.0, after the version VMs should run moved to 1.0.1. */
  async function awakeBehind() {
    const context = idleFleet();
    const vm = await context.fleet.create();
    const before = await context.fleet.ensure(vm.id);
    context.settings.set("t3Version", "1.0.1");
    await context.fleet.checkT3();
    return { ...context, vm, before };
  }

  test("an idle VM installs the new T3 beside the running one, then restarts into it", async () => {
    const { fleet, hub, store, server, t3Install, vm, before } = await awakeBehind();
    expect(fleet.t3Update(store.vm(vm.id)!)).toEqual({ version: "1.0.1", installing: false });

    await hub.sweep();
    expect(t3Install).toMatchObject({ version: "1.0.1", installs: 2 });
    expect(server.restarts).toBe(1);
    expect(store.vm(vm.id)).toMatchObject({ t3Version: "1.0.1", state: "ready" });
    expect(fleet.t3Update(store.vm(vm.id)!)).toBeNull();
    expect(fleet.backend(vm.id)).not.toBe(before);

    await hub.sweep();
    expect(server.restarts).toBe(1);
  });

  test("a VM with a thread running updates only once the thread stops", async () => {
    const { fleet, hub, store, server, t3, t3Install, vm, before } = await awakeBehind();
    t3.state.shell = working;
    await hub.sweep();
    expect([t3Install.installs, server.restarts]).toEqual([1, 0]);
    expect(fleet.backend(vm.id)).toBe(before);

    t3.state.shell = idle;
    await hub.sweep();
    expect(server.restarts).toBe(1);
    expect(store.vm(vm.id)?.t3Version).toBe("1.0.1");
  });

  test("a thread that starts while the new T3 installs holds the restart until it stops", async () => {
    const { hub, store, server, t3, t3Install, vm } = await awakeBehind();
    const answer = t3.state;
    let reads = 0;
    // Idle when the sweep and the update look first, busy once the install is done.
    const shell = () => (++reads > 2 ? working : idle);
    Object.defineProperty(answer, "shell", { get: shell, configurable: true });
    await hub.sweep();
    expect([t3Install.version, server.restarts]).toEqual(["1.0.1", 0]);
    expect(store.vm(vm.id)?.t3Version).toBe("1.0.0");

    Object.defineProperty(answer, "shell", { value: idle, writable: true, configurable: true });
    await hub.sweep();
    // Installed already, so it only restarts.
    expect([t3Install.installs, server.restarts]).toEqual([2, 1]);
    expect(store.vm(vm.id)?.t3Version).toBe("1.0.1");
  });

  test("a failed install leaves the old T3 serving, and is not tried on every sweep", async () => {
    const { fleet, hub, store, server, t3Install, recorded, vm, before } = await awakeBehind();
    t3Install.fail = true;
    await hub.sweep();
    await hub.sweep();
    expect(server.restarts).toBe(0);
    expect(fleet.backend(vm.id)).toBe(before);
    expect(store.vm(vm.id)).toMatchObject({ t3Version: "1.0.0", state: "ready" });
    expect(recorded.filter((event) => event.operation === "install T3 1.0.1")).toHaveLength(1);
    expect(fleet.t3Update(store.vm(vm.id)!)).toBeNull();
  });

  test.each(["pause", "stop"])("a VM that sleeps by %s starts the new T3 when it wakes", async (style) => {
    const { fleet, driver, events, store, server, settings } = idleFleet();
    if (style === "stop") {
      driver.sleep = async () => {
        events.push("sleep");
        server.running = false;
        return {};
      };
    }
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    await fleet.sleep(vm.id);
    settings.set("t3Version", "1.0.1");
    await fleet.checkT3();
    expect(fleet.t3Update(store.vm(vm.id)!)).toEqual({ version: "1.0.1", installing: false });

    await fleet.ensure(vm.id);
    expect(store.vm(vm.id)?.t3Version).toBe("1.0.1");
    expect([server.starts, server.restarts]).toEqual(style === "pause" ? [1, 1] : [2, 0]);
  });
});

describe("sign-in changes", () => {
  const working: Shell = { threads: [{ id: "t1", status: "running" }] };
  const idle: Shell = { threads: [{ id: "t1", status: "idle" }] };

  test("an idle VM restarts T3 with the new sign-ins, and its streams see it starting rather than dropping", async () => {
    const { fleet, hub, store, server, signIns } = idleFleet();
    const vm = await fleet.create();
    const before = await fleet.ensure(vm.id);
    const ended: (string | undefined)[] = [];
    before.request("orchestration.subscribeThread", { threadId: "t1" }, (frame) => {
      if (frame._tag === "Exit") ended.push(store.vm(vm.id)?.state);
    });
    const awake: string[] = [];
    fleet.on("awake", (id) => awake.push(id));

    signIns.opencodeApiKey = "oc-new";
    await hub.credentialsChanged();
    expect(server.restarts).toBe(1);
    expect(server.env).toContain("export OPENCODE_API_KEY='oc-new'");
    expect(ended).toEqual(["starting"]);
    expect(awake).toEqual([vm.id]);
    expect(fleet.backend(vm.id)?.open).toBe(true);
    expect(fleet.backend(vm.id)).not.toBe(before);
    expect(store.vm(vm.id)?.state).toBe("ready");

    // Nothing changed since, so nothing restarts.
    await hub.credentialsChanged();
    await hub.sweep();
    expect(server.restarts).toBe(1);
  });

  test("only a Kubi VM gets the agents' screen tools, and Kubi's key for agents until it is removed", async () => {
    const other = idleFleet();
    await other.fleet.ensure((await other.fleet.create()).id);
    expect(Object.keys(other.files).filter((path) => /opencode\.json|desktop-mcp|codex-system/.test(path))).toEqual([]);
    expect(other.files[envPath]).not.toMatch(/KUBI_API_KEY=|OPENCODE_CONFIG=/);

    const { fleet, hub, settings, secrets, server, files } = idleFleet();
    settings.set("providers", ["kubi"]);
    settings.set("defaultProvider", "kubi");
    secrets.set("provider.kubi.agentKey", "kubi_agents");
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    expect(files[envPath]).toContain("export KUBI_API_KEY='kubi_agents'");
    expect(files[envPath]).toContain("export OPENCODE_CONFIG='/workspace/.vmbridge/opencode.json'");
    expect(Object.keys(JSON.parse(files["/workspace/.vmbridge/opencode.json"]!).mcp)).toEqual(["browser", "desktop", "kubi"]);

    secrets.set("provider.kubi.agentKey", null);
    await hub.credentialsChanged();
    expect(server.restarts).toBe(1);
    expect(server.env).not.toContain("KUBI_API_KEY=");
    expect(Object.keys(JSON.parse(files["/workspace/.vmbridge/opencode.json"]!).mcp)).toEqual(["browser", "desktop"]);
  });

  test("a busy VM gets the files now and restarts T3 only once its work ends", async () => {
    const { fleet, hub, t3, files, server, signIns } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    t3.state.shell = working;

    signIns.opencodeApiKey = "oc-new";
    await hub.credentialsChanged();
    expect(files[envPath]).toContain("export OPENCODE_API_KEY='oc-new'");
    await hub.sweep();
    expect(server.restarts).toBe(0);
    expect(server.env).not.toContain("OPENCODE_API_KEY=");

    t3.state.shell = idle;
    await hub.sweep();
    expect(server.restarts).toBe(1);
    expect(server.env).toContain("export OPENCODE_API_KEY='oc-new'");
  });

  test("a VM with an agent running in OpenCode restarts only once it stops, and then stops OpenCode too", async () => {
    const { fleet, hub, store, files, server, signIns, opencode } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    // As once OpenCode has started there.
    store.updateVm(vm.id, { opencodePassword: "vm-password" });
    opencode.busy = true;

    signIns.opencodeApiKey = "oc-new";
    await hub.credentialsChanged();
    expect(files[envPath]).toContain("export OPENCODE_API_KEY='oc-new'");
    await hub.sweep();
    expect(server.restarts).toBe(0);
    expect(opencode.stops).toBe(0);

    opencode.busy = false;
    await hub.sweep();
    expect(server.restarts).toBe(1);
    // The next OpenCode request starts it again, with the new key.
    expect(opencode.stops).toBe(1);
  });

  test("an OpenCode that does not answer may be running an agent, so the VM waits to restart", async () => {
    const { fleet, hub, store, server, signIns, opencode } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    store.updateVm(vm.id, { opencodePassword: "vm-password" });
    opencode.answer = "unknown";
    signIns.opencodeApiKey = "oc-new";
    await hub.credentialsChanged();
    await hub.sweep();
    expect(server.restarts).toBe(0);

    // Nothing listening is as good as idle.
    opencode.answer = "down";
    await hub.sweep();
    expect(server.restarts).toBe(1);
  });

  test("an OpenCode older than its clients runs no agents they started, so it counts as idle", async () => {
    const { fleet, hub, store, server, signIns, opencode } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    store.updateVm(vm.id, { opencodePassword: "vm-password" });
    opencode.answer = "old";
    signIns.opencodeApiKey = "oc-new";
    await hub.credentialsChanged();
    await hub.sweep();
    expect(server.restarts).toBe(1);
  });

  test("a stop that fails while OpenCode still answers holds back the restart, which the next sweep tries again", async () => {
    const { fleet, hub, store, server, signIns, opencode } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    store.updateVm(vm.id, { opencodePassword: "vm-password" });
    opencode.failStop = true;
    signIns.opencodeApiKey = "oc-new";
    await hub.credentialsChanged();
    await hub.sweep();
    expect(server.restarts).toBe(0);

    opencode.failStop = false;
    await hub.sweep();
    expect(server.restarts).toBe(1);
    expect(opencode.stops).toBe(1);
  });

  test("a VM held by a request restarts only once the request is done", async () => {
    const { fleet, hub, server, signIns } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    const release = fleet.lease(vm.id);

    signIns.opencodeApiKey = "oc-new";
    await hub.credentialsChanged();
    await hub.sweep();
    expect(server.restarts).toBe(0);

    release();
    await hub.sweep();
    expect(server.restarts).toBe(1);
  });

  test("a restart that reports failure after relaunching T3 still counts what T3 started with", async () => {
    const { fleet, hub, server, signIns } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);

    server.failRestart = true;
    signIns.opencodeApiKey = "oc-new";
    await hub.credentialsChanged();
    expect(server.env).toContain("export OPENCODE_API_KEY='oc-new'");

    // Going back to the old sign-ins must restart T3 again, as it now runs with the new ones.
    server.failRestart = false;
    delete signIns.opencodeApiKey;
    await hub.credentialsChanged();
    expect(server.restarts).toBe(2);
    expect(server.env).not.toContain("OPENCODE_API_KEY=");
  });

  test.each(["pause", "stop"])("a VM that sleeps by %s gets the new sign-ins when it wakes", async (style) => {
    const { fleet, hub, driver, events, server, signIns } = idleFleet();
    if (style === "stop") {
      driver.sleep = async () => {
        events.push("sleep");
        server.running = false;
        return {};
      };
    }
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    await fleet.sleep(vm.id);

    signIns.opencodeApiKey = "oc-new";
    await hub.credentialsChanged();
    expect(server.env).not.toContain("OPENCODE_API_KEY=");
    await fleet.ensure(vm.id);
    expect(server.env).toContain("export OPENCODE_API_KEY='oc-new'");
    expect([server.starts, server.restarts]).toEqual(style === "pause" ? [1, 1] : [2, 0]);
  });

  test("switching Codex accounts restarts T3, a Codex token refresh does not", async () => {
    const { fleet, hub, files, server, signIns } = idleFleet();
    Object.assign(signIns, { codexAuthJson: '{"account":"a","refresh":1}', codexSignIn: "codex-a@1" });
    const vm = await fleet.create();
    await fleet.ensure(vm.id);

    signIns.codexAuthJson = '{"account":"a","refresh":2}';
    await hub.credentialsChanged();
    expect(files["/workspace/.vmbridge/codex/auth.json"]).toBe(signIns.codexAuthJson);
    expect(server.restarts).toBe(0);

    Object.assign(signIns, { codexAuthJson: '{"account":"b","refresh":1}', codexSignIn: "codex-b@2" });
    await hub.credentialsChanged();
    expect(server.restarts).toBe(1);
  });

  test("adopting a VM's Codex tokens gives every VM the file, since that VM's refresh retired theirs", async () => {
    const { fleet, files, signIns, agents, calls } = setup();
    signIns.codexAuthJson = "bridge-tokens";
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    const codexPath = "/workspace/.vmbridge/codex/auth.json";
    files[codexPath] = "refreshed-on-vm";
    // As AgentAuth does: the adopted tokens are fresh, so nothing is due afterwards.
    Object.assign(agents, {
      codexDue: () => true,
      adoptCodex: async (text: string) => {
        signIns.codexAuthJson = `${text} as VM Bridge saved it`;
        return true;
      },
      refreshCodex: async (onlyChanged: boolean) => (onlyChanged ? undefined : signIns.codexAuthJson),
    });
    calls.length = 0;
    await fleet.syncCodexAuth();
    expect(calls).toContain(`write ${codexPath}`);
    expect(files[codexPath]).toBe("refreshed-on-vm as VM Bridge saved it");
  });

  test("after VM Bridge restarts, an idle VM with older sign-ins restarts T3 before it is used", async () => {
    const { fleet, newFleet, server, signIns } = setup();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    fleet.close();

    signIns.opencodeApiKey = "oc-new";
    const restarted = newFleet();
    await restarted.ensure(vm.id);
    expect(server.restarts).toBe(1);
    expect(server.env).toContain("export OPENCODE_API_KEY='oc-new'");
  });

  test("a VM whose T3 started with an unkeyed fingerprint from an older version restarts T3 with a keyed one", async () => {
    const { fleet, newFleet, store, files, server, db } = setup();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    const keyed = store.vm(vm.id)!.t3Credentials;
    fleet.close();
    const unkeyed = createHash("sha256").update("{}").digest("hex");
    files["/workspace/.vmbridge/t3/credentials"] = unkeyed;
    db.run("UPDATE vms SET t3_credentials = 'unkeyed'");

    await newFleet().ensure(vm.id);
    expect(server.restarts).toBe(1);
    expect(store.vm(vm.id)?.t3Credentials).toBe(keyed);
    expect(keyed).not.toBe(unkeyed);
  });

  test("after VM Bridge restarts, a busy VM with older sign-ins restarts T3 once its work ends", async () => {
    const { fleet, newFleet, store, settings, traffic, t3, server, signIns } = setup();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    fleet.close();
    t3.state.shell = working;

    signIns.opencodeApiKey = "oc-new";
    const restarted = newFleet();
    const hub = new Hub(store, settings, restarted, traffic, unmeasured);
    restarted.onConnect = async () => {};
    await restarted.ensure(vm.id);
    await hub.sweep();
    expect(server.restarts).toBe(0);

    t3.state.shell = idle;
    await hub.sweep();
    expect(server.restarts).toBe(1);
    expect(server.env).toContain("export OPENCODE_API_KEY='oc-new'");
  });

  test("a removed GitHub token leaves the VM at once, even mid-turn", async () => {
    const { fleet, hub, t3, files, secrets, settings, server } = idleFleet();
    secrets.set("github.token", "github_pat_old");
    settings.set("github", { login: "octo", name: null, avatarUrl: "", profileUrl: "", email: "1+octo@users.noreply.github.com", scopes: null, expiresAt: null, checkedAt: 0 });
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    expect(files["/workspace/.vmbridge/git-credentials"]).toContain("github_pat_old");
    t3.state.shell = working;

    secrets.set("github.token", null);
    settings.set("github", null);
    await hub.credentialsChanged();
    expect(files["/workspace/.vmbridge/git-credentials"]).toBeUndefined();
    expect(files[envPath]).not.toContain("GH_TOKEN=");
    expect(server.restarts).toBe(0);
  });

  test("sign-ins removed while a VM sleeps are scrubbed by the first command it runs on waking", async () => {
    const { fleet, hub, files, secrets, settings, server, signIns, calls } = idleFleet();
    secrets.set("github.token", "github_pat_old");
    settings.set("github", { login: "octo", name: null, avatarUrl: "", profileUrl: "", email: "1+octo@users.noreply.github.com", scopes: null, expiresAt: null, checkedAt: 0 });
    signIns.opencodeApiKey = "oc-old";
    saveEnvVars(secrets, { NPM_TOKEN: "npm-old" });
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    await fleet.sleep(vm.id);

    secrets.set("github.token", null);
    settings.set("github", null);
    delete signIns.opencodeApiKey;
    saveEnvVars(secrets, {});
    await hub.credentialsChanged();
    // Asleep: nothing could be written yet.
    expect(files["/workspace/.vmbridge/git-credentials"]).toContain("github_pat_old");

    calls.length = 0;
    await fleet.ensure(vm.id);
    expect(calls[0]).toBe("bash -s");
    expect(files["/workspace/.vmbridge/git-credentials"]).toBeUndefined();
    for (const old of ["github_pat_old", "oc-old", "npm-old"]) {
      expect(files[envPath]).not.toContain(old);
      expect(server.env).not.toContain(old);
    }
  });
});

describe("environment variables", () => {
  const working: Shell = { threads: [{ id: "t1", status: "running" }] };
  const idle: Shell = { threads: [{ id: "t1", status: "idle" }] };

  test("a busy VM gets them once its work ends, an idle one at once, and removing one restarts T3 again", async () => {
    const { fleet, hub, t3, store, secrets, files, server } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    t3.state.shell = working;

    saveEnvVars(secrets, { API_URL: "https://example.test" });
    await hub.credentialsChanged();
    await hub.sweep();
    expect(files[envPath]).toContain("export API_URL='https://example.test'");
    expect(server.restarts).toBe(0);
    expect(fleet.behind(store.vm(vm.id)!)).toBe(true);

    t3.state.shell = idle;
    await hub.sweep();
    expect(server.restarts).toBe(1);
    expect(server.env).toContain("export API_URL='https://example.test'");
    expect(fleet.behind(store.vm(vm.id)!)).toBe(false);

    // Saving the same value again changes nothing.
    saveEnvVars(secrets, { API_URL: "https://example.test" });
    await hub.credentialsChanged();
    expect(server.restarts).toBe(1);

    saveEnvVars(secrets, {});
    await hub.credentialsChanged();
    expect(server.restarts).toBe(2);
    expect(server.env).not.toContain("API_URL");
    expect(fleet.behind(store.vm(vm.id)!)).toBe(false);
  });

  test.each(["pause", "stop"])("a VM asleep (%s) through a change starts T3 with it on wake", async (style) => {
    const { fleet, hub, driver, events, secrets, server } = idleFleet();
    if (style === "stop") {
      driver.sleep = async () => {
        events.push("sleep");
        server.running = false;
        return {};
      };
    }
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    await fleet.sleep(vm.id);

    saveEnvVars(secrets, { API_URL: "https://example.test" });
    await hub.credentialsChanged();
    expect(server.env).not.toContain("API_URL");
    await fleet.ensure(vm.id);
    expect(server.env).toContain("export API_URL='https://example.test'");
    expect([server.starts, server.restarts]).toEqual(style === "pause" ? [1, 1] : [2, 0]);
  });

  test("a new VM starts T3 with them", async () => {
    const { fleet, secrets, server } = setup();
    saveEnvVars(secrets, { API_URL: "https://example.test" });
    await fleet.ensure((await fleet.create()).id);
    expect(server.env).toContain("export API_URL='https://example.test'");
    expect([server.starts, server.restarts]).toEqual([1, 0]);
  });
});

describe("skills", () => {
  /** This machine's skill folder, the only place local skills install from. */
  let root = "";
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "vmbridge-skill-"));
    temps.push(root);
  });

  /** A local skill folder holding just a SKILL.md, as written on this machine. */
  function folder(name: string, body: string) {
    const dir = join(root, name);
    mkdirSync(dir);
    writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${body}\n---\n${body}\n`);
    return dir;
  }

  test("reach an awake VM at once, even mid-turn, without restarting T3", async () => {
    const { fleet, store, skills, t3, synced, server } = setup([root]);
    const vm = await fleet.create();
    const backend = await fleet.ensure(vm.id);
    t3.state.shell = { threads: [{ id: "t1", status: "running" }] };

    skills.installLocal(folder("review", "Reviews code."));
    await fleet.shareSkills();
    expect(synced.map((sync) => sync.skills.map((skill) => skill.name))).toEqual([["review"]]);
    expect(store.vm(vm.id)?.skills).toBe(skills.state().fingerprint);
    expect([server.starts, server.restarts]).toEqual([1, 0]);
    expect(fleet.backend(vm.id)).toBe(backend);

    // Already there: nothing is sent again.
    await fleet.shareSkills();
    expect(synced).toHaveLength(1);
  });

  test("only a skill whose files changed is sent again", async () => {
    const { fleet, skills, synced } = setup([root]);
    const review = folder("review", "Reviews code.");
    skills.installLocal(review);
    skills.installLocal(folder("deploy", "Deploys."));
    const vm = await fleet.create();
    await fleet.ensure(vm.id);

    writeFileSync(join(review, "SKILL.md"), "---\nname: review\ndescription: Reviews code, carefully.\n---\n");
    expect(skills.refreshLocal()).toBe(true);
    await fleet.shareSkills();
    const last = synced.at(-1)!.skills;
    expect(last.map((skill) => [skill.name, Boolean(skill.files)])).toEqual([["deploy", false], ["review", true]]);
  });

  test.each(["pause", "stop"])("a VM asleep (%s) through changes has them before anything uses it on wake", async (style) => {
    const { fleet, store, skills, driver, events, server, synced, order } = setup([root]);
    if (style === "stop") {
      driver.sleep = async () => {
        events.push("sleep");
        server.running = false;
        return {};
      };
    }
    const kept = folder("review", "Reviews code.");
    skills.installLocal(kept);
    skills.installLocal(folder("deploy", "Deploys."));
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    await fleet.sleep(vm.id);
    order.length = 0;

    skills.remove("deploy");
    writeFileSync(join(kept, "SKILL.md"), "---\nname: review\ndescription: Reviews code, carefully.\n---\n");
    skills.refreshLocal();
    await fleet.shareSkills();
    expect(order).toEqual([]);
    expect(store.vm(vm.id)?.skills).not.toBe(skills.state().fingerprint);

    fleet.onConnect = async () => void order.push("connect");
    await fleet.ensure(vm.id);
    expect(order).toEqual(style === "pause" ? ["skills", "connect"] : ["skills", "start", "connect"]);
    expect(synced.at(-1)!.skills.map((skill) => skill.name)).toEqual(["review"]);
    expect(store.vm(vm.id)?.skills).toBe(skills.state().fingerprint);
  });

  test("with sync all, every local skill reaches an awake VM, new ones follow and deleted ones go", async () => {
    const base = mkdtempSync(join(tmpdir(), "vmbridge-roots-"));
    temps.push(base);
    const [claudeRoot, agentsRoot] = [join(base, "claude"), join(base, "agents")];
    const add = (root: string, name: string, body: string) => {
      mkdirSync(join(root, name), { recursive: true });
      writeFileSync(join(root, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${body}\n---\n`);
    };
    add(claudeRoot, "alpha", "Claude's alpha.");
    add(agentsRoot, "alpha", "Another alpha.");
    add(agentsRoot, "beta", "Beta.");
    const { fleet, skills, synced } = setup([claudeRoot, agentsRoot]);
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    const names = () => synced.at(-1)!.skills.map((skill) => skill.name);

    skills.setSyncAll(true);
    await fleet.shareSkills();
    expect(names()).toEqual(["alpha", "beta"]);
    // The first folder with a name wins.
    expect(skills.list().find((skill) => skill.name === "alpha")?.description).toBe("Claude's alpha.");

    add(agentsRoot, "gamma", "Gamma.");
    expect(skills.refreshLocal()).toBe(true);
    await fleet.shareSkills();
    expect(names()).toEqual(["alpha", "beta", "gamma"]);

    rmSync(join(agentsRoot, "beta"), { recursive: true });
    expect(skills.refreshLocal()).toBe(true);
    await fleet.shareSkills();
    expect(names()).toEqual(["alpha", "gamma"]);

    // Off: what it installed stays, and a deleted folder keeps its last copy.
    skills.setSyncAll(false);
    rmSync(join(agentsRoot, "gamma"), { recursive: true });
    add(agentsRoot, "delta", "Delta.");
    expect(skills.refreshLocal()).toBe(false);
    expect(skills.list().map((skill) => skill.name)).toEqual(["alpha", "gamma"]);
  });

  test("a new VM has every skill before T3 first starts", async () => {
    const { fleet, skills, order } = setup([root]);
    skills.installLocal(folder("review", "Reviews code."));
    await fleet.ensure((await fleet.create()).id);
    expect(order).toEqual(["skills", "start"]);
  });
});

describe("instructions", () => {
  const agentDirs = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_CONFIG_HOME"] as const;
  const saved = agentDirs.map((name) => process.env[name]);
  afterEach(() => agentDirs.forEach((name, at) => (saved[at] === undefined ? delete process.env[name] : (process.env[name] = saved[at]))));

  test("reach a new VM before T3 starts, then each edit and their removal while it is awake", async () => {
    // This machine's agent folders, with only Codex's file.
    const base = mkdtempSync(join(tmpdir(), "vmbridge-home-"));
    temps.push(base);
    for (const name of agentDirs) process.env[name] = join(base, name);
    mkdirSync(process.env.CODEX_HOME!);
    const agentsMd = join(process.env.CODEX_HOME!, "AGENTS.md");
    writeFileSync(agentsMd, "v1");

    const { fleet, store, skills, synced, order } = setup();
    skills.instructions.refresh();
    expect(skills.instructions.list()).toEqual([{ agent: "codex", path: agentsMd, sync: false }]);
    skills.instructions.setSync("codex", true);
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    expect(order).toEqual(["skills", "start"]);
    expect(synced.at(-1)!.instructions.map((file) => [file.agent, file.text])).toEqual([["codex", "v1"]]);

    writeFileSync(agentsMd, "v2");
    expect(skills.instructions.refresh()).toBe(true);
    await fleet.shareSkills();
    expect(synced.at(-1)!.instructions.map((file) => file.text)).toEqual(["v2"]);

    skills.instructions.setSync("codex", false);
    await fleet.shareSkills();
    expect(synced.at(-1)!.instructions).toEqual([]);
    expect(store.vm(vm.id)?.skills).toBe(skills.state().fingerprint);
    expect(synced).toHaveLength(3);
  });
});

describe("a thread stream", () => {
  /** Subscribes `clientId` to t1 and returns what the VM was asked for, and a way for the VM to send it items. */
  async function streams() {
    const { fleet, store, t3, traffic } = setup();
    const hub = new Hub(store, new Settings(store.db), fleet, traffic, unmeasured);
    fleet.onConnect = async () => {};
    const asked: Wire[] = [];
    let streamId: unknown;
    t3.state.answer = (tag, payload, requestId) => {
      if (tag === "orchestration.subscribeThread") {
        asked.push(payload);
        streamId = requestId;
      }
      return tag.toLowerCase().includes("subscribe") ? open : null;
    };
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    store.setThreadVm("t1", vm.id);
    const rpc = new Rpc(hub, {} as never, {} as never, traffic, () => false);
    let id = 0;
    const sent: Wire[] = [];
    const subscribe = async (clientId: string, payload: Wire) => {
      const client: RpcClient = { clientId, cancels: new Map(), send: (frame) => void sent.push(frame as Wire), open: () => true };
      const count = asked.length;
      await rpc.handle(client, { _tag: "Request", id: ++id, tag: "orchestration.subscribeThread", payload: { threadId: "t1", ...payload } });
      await until(() => asked.length === count + 1);
      return asked.at(-1)!;
    };
    /** Sends the last stream items from the VM, and waits for VM Bridge to pass them on. */
    const send = async (values: Wire[]) => {
      const count = sent.length;
      for (const socket of t3.sockets) socket.send(JSON.stringify({ _tag: "Chunk", requestId: streamId, values }));
      await until(() => sent.length === count + 1);
    };
    return { hub, store, vm, subscribe, send };
  }
  const client = { acceptBoundedSnapshot: true, acceptCompactIds: true, acceptCompactTurnItems: true, acceptDedupedBodies: true, acceptTextDeltas: true };

  test("resumes after what the device got from the VM, instead of loading the whole thread again", async () => {
    const { hub, store, vm, subscribe } = await streams();
    // Never got the thread from VM Bridge: its sequence may be from the saved copy.
    expect(await subscribe("c1", { ...client, afterSequence: 8 })).toEqual({ threadId: "t1", ...client, acceptCompactIds: false, acceptCompactTurnItems: false, acceptDedupedBodies: false });

    hub.sawLive("c1", vm.id, "t1", 8);
    expect((await subscribe("c1", { ...client, afterSequence: 8 })).afterSequence).toBe(8);
    expect((await subscribe("c1", { ...client, afterSequence: 9 })).afterSequence).toBeUndefined();
    expect((await subscribe("c2", { ...client, afterSequence: 8 })).afterSequence).toBeUndefined();
    expect((await subscribe("c1", { ...client, afterSequence: 8 })).afterSequence).toBe(8);

    // Shown the saved copy since: the whole thread again.
    hub.sawSaved("c1", "t1");
    expect((await subscribe("c1", { ...client, afterSequence: 8 })).afterSequence).toBeUndefined();
    expect(store.projection("t1", vm.id)).toBeNull();
    hub.close();
  });

  test("notes the sequences the VM sends, and keeps only a whole snapshot as the saved copy", async () => {
    const { hub, store, vm, subscribe, send } = await streams();
    const projection = (title: string) => ({ thread: { id: "t1", title }, updatedAt: "2026-01-01T00:00:00.000Z", turnItems: [], visibleTurnItems: [] });

    await subscribe("c1", client);
    await send([{ kind: "snapshot", snapshotSequence: 7, projection: projection("newest turns"), hasMoreHistory: true }, { kind: "event", sequence: 9, event: {} }]);
    expect(store.projection("t1", vm.id)).toBeNull();
    expect((await subscribe("c1", { ...client, afterSequence: 9 })).afterSequence).toBe(9);

    await subscribe("c1", { threadId: "t1" });
    await send([{ kind: "snapshot", snapshotSequence: 12, projection: projection("whole") }]);
    expect(store.projection<Projection>("t1", vm.id)?.thread?.title).toBe("whole");
    expect((await subscribe("c1", { ...client, afterSequence: 12 })).afterSequence).toBe(12);
    hub.close();
  });
});

describe("a dropped T3 connection", () => {
  /** Drops the VM's T3 socket from the VM's side, as when T3 restarts there or the network fails. */
  const drop = (t3: ReturnType<typeof fakeT3>) => {
    for (const socket of t3.sockets) socket.close();
  };

  test("reconnects, and an open thread stream picks up on the new connection without ending", async () => {
    const { fleet, store, t3, traffic } = setup();
    fleet.reconnectPausesMs = [1, 1, 1];
    const hub = new Hub(store, new Settings(store.db), fleet, traffic, unmeasured);
    fleet.onConnect = async () => {};
    const requested: string[] = [];
    t3.state.answer = (tag) => (requested.push(tag), tag.toLowerCase().includes("subscribe") ? open : null);
    const vm = await fleet.create();
    const before = await fleet.ensure(vm.id);
    store.setThreadVm("t1", vm.id);
    const rpc = new Rpc(hub, {} as never, {} as never, traffic, () => false);
    const sent: Wire[] = [];
    const client: RpcClient = { clientId: "c1", cancels: new Map(), send: (frame) => void sent.push(frame as Wire), open: () => true };
    await rpc.handle(client, { _tag: "Request", id: 1, tag: "orchestration.subscribeThread", payload: { threadId: "t1" } });
    await until(() => requested.includes("orchestration.subscribeThread"));

    drop(t3);
    await until(() => requested.filter((tag) => tag === "orchestration.subscribeThread").length === 2);
    expect(fleet.backend(vm.id)?.open).toBe(true);
    expect(fleet.backend(vm.id)).not.toBe(before);
    expect(store.vm(vm.id)?.state).toBe("ready");
    expect(sent.filter((frame) => frame._tag === "Exit")).toEqual([]);
    hub.close();
  });

  test("goes to sleep when it cannot reconnect, so the VM does not run unseen", async () => {
    const { fleet, store, t3, driver, events } = setup();
    fleet.reconnectPausesMs = [1, 1, 1];
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    driver.wake = async () => {
      events.push("wake");
      throw new Error("The provider did not answer.");
    };

    drop(t3);
    await until(() => store.vm(vm.id)?.state === "sleeping");
    expect(events).toEqual(["create", "wake", "wake", "wake", "wake", "sleep"]);
    expect(fleet.backend(vm.id)).toBeUndefined();
  });

  test("a VM that failed while it may still run is put to sleep by the idle sweep, and reconnected after a restart", async () => {
    const { fleet, newFleet, store, settings, traffic, events } = setup();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    fleet.close();
    store.updateVm(vm.id, { state: "error", error: "The T3 connection dropped." });

    const restarted = newFleet();
    restarted.onConnect = async () => {};
    await restarted.resume();
    await until(() => store.vm(vm.id)?.state === "ready");
    expect(events).toEqual(["create", "wake", "wake"]);

    restarted.close();
    store.updateVm(vm.id, { state: "error" });
    const hub = new Hub(store, settings, newFleet(), traffic, unmeasured);
    await hub.sweep();
    expect(events).toEqual(["create", "wake", "wake"]);
    await hub.sweep(Date.now() + 24 * 60 * 60_000);
    expect(events).toEqual(["create", "wake", "wake", "sleep"]);
    expect(store.vm(vm.id)?.state).toBe("sleeping");
  });
});

describe("stopping VM Bridge", () => {
  test("puts awake VMs with nothing running to sleep, however recently used, and leaves working ones awake", async () => {
    const { fleet, hub, t3, events } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    t3.state.shell = { threads: [{ id: "t1", status: "running" }] };
    await hub.sleepIdle(1_000);
    expect(events).toEqual(["create", "wake"]);

    t3.state.shell = { threads: [{ id: "t1", status: "idle" }] };
    await hub.sleepIdle(1_000);
    expect(events).toEqual(["create", "wake", "sleep"]);
  });

  test("gives up on a provider that does not answer, so stopping cannot hang", async () => {
    const { fleet, hub, driver } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    driver.sleep = () => new Promise(() => {});
    const started = Date.now();
    await hub.sleepIdle(50);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe("the npm registry being unreachable", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test("still wakes a VM on the T3 version it last ran", async () => {
    const { fleet, store, settings } = setup();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    await fleet.sleep(vm.id);

    settings.set("t3Version", null);
    const asked: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes("registry.npmjs.org")) {
        asked.push(url);
        throw new Error("getaddrinfo ENOTFOUND registry.npmjs.org");
      }
      return realFetch(input, init);
    }) as typeof fetch;
    await fleet.ensure(vm.id);
    expect(asked).toHaveLength(1);
    expect(store.vm(vm.id)).toMatchObject({ state: "ready", t3Version: "1.0.0" });
  });
});

describe("automations", () => {
  const minute = 60_000;

  /** An idle, connected VM with one enabled automation next running at `nextRunAt`. */
  async function scheduled(nextRunAt: number) {
    const context = setup();
    context.fleet.onConnect = async () => {};
    const vm = await context.fleet.create();
    await context.fleet.ensure(vm.id);
    context.store.saveSnapshot(vm.id, "scheduled_tasks", { tasks: [{ id: "a1", enabled: true, nextRunAt: new Date(nextRunAt).toISOString() }] });
    const hub = new Hub(context.store, context.settings, context.fleet, context.traffic, unmeasured);
    context.fleet.onConnect = async () => {};
    return { ...context, hub, vm };
  }

  test("do not keep their VM awake, which wakes a couple of minutes before the next run", async () => {
    const runAt = Date.now() + 3 * 60 * minute;
    const { fleet, hub, store, events, vm } = await scheduled(runAt);
    await hub.sweep(Date.now() + 60 * minute);
    expect(events).toEqual(["create", "wake", "sleep"]);

    // A manual Sleep stays asleep until the run is near.
    await hub.sweep(runAt - 10 * minute);
    expect(events).toEqual(["create", "wake", "sleep"]);
    await hub.sweep(runAt - minute);
    await until(() => Boolean(fleet.backend(vm.id)));
    expect(events).toEqual(["create", "wake", "sleep", "wake"]);

    // Awake for the run, however long the VM has been idle.
    store.updateVm(vm.id, { lastActivityAt: 0 });
    await hub.sweep(runAt);
    expect(fleet.backend(vm.id)).toBeDefined();
  });

  test("a run that came due while the VM slept wakes it once, not on every sweep", async () => {
    const runAt = Date.now() - 30 * minute;
    const { fleet, hub, store, events, vm } = await scheduled(runAt);
    // As when VM Bridge was stopped through the run: the VM slept before it was due.
    await fleet.sleep(vm.id);
    store.updateVm(vm.id, { lastSleptAt: runAt - minute });
    await hub.sweep();
    await until(() => Boolean(fleet.backend(vm.id)));

    // T3 reported nothing newer before the VM slept again: it is not woken for that run again.
    await hub.sweep(Date.now() + 60 * minute);
    expect(store.vm(vm.id)?.state).toBe("sleeping");
    await hub.sweep(Date.now() + 61 * minute);
    expect(events).toEqual(["create", "wake", "sleep", "wake", "sleep"]);
  });
});
