import { afterEach, beforeEach, describe, expect, jest, setSystemTime, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import type { AgentAuth, AgentSecrets } from "../src/agent-auth/profiles.ts";
import { BudgetReached } from "../src/budget.ts";
import { hashToken } from "../src/auth/tokens.ts";
import { bunMachine } from "../src/bun/machine.ts";
import { PrivatePeers } from "../src/bun/peer-routes.ts";
import { openSocket } from "../src/bun/socket.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import { Fleet, FolderNotListed, NotTrusted, watchRunningMs } from "../src/fleet.ts";
import { githubOwners, saveGitHubOwner } from "../src/github.ts";
import { heldBy } from "../src/given.ts";
import { Clones } from "../src/gateway/clones.ts";
import { FileTrees } from "../src/gateway/files.ts";
import { Hub } from "../src/gateway/hub.ts";
import { LinkedTasks } from "../src/gateway/linked-tasks.ts";
import { Rpc, type RpcClient } from "../src/gateway/rpc.ts";
import { projectRoot } from "../src/gateway/paths.ts";
import { threadStamp } from "../src/gateway/saved.ts";
import { restartUnlessRunning, sleepUnlessRunning, sleepWhenDone } from "../src/gateway/sleep.ts";
import type { Projection, Shell, Wire } from "../src/gateway/types.ts";
import { SandboxError } from "@opencoredev/sandbox-sdk";
import type { SandboxInfo } from "@opencoredev/sandbox-sdk/provider";
import type { BudgetStatus, ProviderId } from "@vmbridge/contracts";
import { providers, sizeOf, type Box, type Driver } from "../src/providers/index.ts";
import { failureText, noCapacity, type CreateVm, type WakeVm } from "../src/providers/types.ts";
import { envVars, saveEnvVars, saveRepoEnvVars, Secrets, Settings } from "../src/settings.ts";
import { skillDescription, Skills } from "../src/skills.ts";
import type { VmLoad } from "../src/placement.ts";
import { Store } from "../src/store.ts";
import { Traffic } from "../src/traffic.ts";
import { T3Rejected } from "../src/vm/backend.ts";
import { VmFacts } from "../src/vm/facts.ts";
import { vmSkill } from "../src/vm/vm-skill.ts";
import { codexPort } from "../src/vm/codex.ts";
import { devRelayHeaders, devRelayPort } from "../src/vm/opencode.ts";
import { outdatedNote, takeCheckout } from "../src/vm/saved-checkout.ts";
import { needMemoryPath } from "../src/vm/memory-skill.ts";
import type { Stats } from "../src/vm/stats.ts";
import { programFiles } from "./vm-program.ts";
import { fakeGitHub } from "./fake-github.ts";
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
    /** What T3 says about itself, which a VM's address answers once it works. */
    descriptor: async () => Response.json({ orchestrationProtocolVersion: 2 }),
    /** A thread's whole history, as `GET /api/orchestration/threads/:threadId` answers it. */
    thread: async (threadId: string): Promise<Response> =>
      Response.json({ snapshotSequence: 1, projection: { thread: { id: threadId }, updatedAt: "2026-01-01T00:00:00.000Z", turnItems: [], visibleTurnItems: [] } }),
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      const path = new URL(request.url).pathname;
      if (path === "/.well-known/t3/environment") return state.descriptor();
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
  /** The T3 version setup installed last, how often setup ran for a new one, whether installing fails, and the protocol each version speaks. */
  const t3Install = { version: "", installs: 0, fail: false, speaks: (_version: string) => 2 };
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
  /** What Codex's server on the VM says of its turns, and how often VM Bridge started and stopped it. */
  const codex = { answer: "down", starts: 0, stops: 0, startGate: undefined as ReturnType<typeof gate> | undefined };
  /** The worktrees in the VM's checkout, as `listWorktreesProgram` prints them. */
  const worktrees = { list: "" };
  /** What Claude Code does in vb's terminals on the VM. */
  const claude = { open: false, busy: false, prompt: null as { text: string; at: number } | null };
  /** What each skills sync sent, and the order skill syncs and T3 starts happened in. */
  const synced: { skills: { name: string; hash: string; files?: unknown[] }[]; instructions: { agent: string; text: string }[] }[] = [];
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
  const descriptor = () => JSON.stringify({ orchestrationProtocolVersion: t3Install.speaks(files[startedVersionPath] ?? "") });
  /** What the VM reports of its T3 server, as `t3Report` prints it. */
  const t3Report = () =>
    [
      server.running && `t3 ${btoa(descriptor())}`,
      files[startedPath] !== undefined && `started ${files[startedPath]}`,
      files[startedVersionPath] !== undefined && `version ${files[startedVersionPath]}`,
    ].filter(Boolean);
  /** Does what a program `prepareVm` or `writeCredentials` sends does to the files, and reports as `prepareVm` reads it. */
  const runProgram = async (program: string) => {
    if (program.includes("codex-server/server.pid")) {
      if (program.includes("app-server --listen")) {
        codex.starts++;
        await codex.startGate?.promise;
      } else codex.stops++;
      return ok();
    }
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
    if (program.includes("-terminals")) {
      // What each worktree asked about does, as the only session on the VM does it.
      if (program.includes("lastPrompt(worktree)")) {
        const asked = program.match(/"worktree":/g) ?? [];
        return ok(JSON.stringify(asked.map(() => ({ state: claude.busy ? "working" : "waiting", prompt: claude.prompt }))));
      }
      if (!program.includes("printf open")) return ok(claude.busy ? "busy" : "idle");
      // It answers once one that was left has ended.
      if (!claude.open) claude.busy = false;
      return ok(claude.open ? "open" : "");
    }
    if (program.includes("git worktree remove")) return ok("removed");
    if (program.includes('for path in')) return ok(worktrees.list);
    if (program.includes("branch --show-current") || program.includes("rev-parse --abbrev-ref HEAD")) return ok("fix/login");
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
    const skillsManifest = files["/workspace/.vmbridge/skills.json"];
    return ok([...(skillsManifest === undefined ? [] : [`skills ${btoa(skillsManifest)}`]), ...t3Report()].join("\n"));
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
      if (command.includes("well-known")) return ok(t3Report().join("\n"));
      if (command.startsWith("rm -f ")) for (const path of command.slice(6).split(" ")) delete files[path];
      if (command.includes(" schedule ||")) return ok(opencode.schedule);
      if (command.includes("codex-server/token")) return ok(codex.answer);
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
    id: "boxd",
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
  return { t3, db, store, settings, secrets, fleet, newFleet, driver, box, events, traffic, recorded, signIns, agents, files, server, t3Install, opencode, codex, claude, worktrees, skills, synced, order, calls };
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

  describe("what T3 is told about a clone that ended", () => {
    afterEach(() => void jest.useRealTimers());

    /** `gateway`, with a placement that only waits for `placing`, so timers can be faked. `reload` answers what a T3 window gets first. */
    function ending() {
      const context = gateway();
      const { fleet, client, request } = context;
      let placing: Promise<unknown> = Promise.resolve();
      fleet.place = (() => placing) as never;
      jest.useFakeTimers();
      const chunks = new Map<string, Wire[][]>();
      const send = client.send;
      client.send = (frame) => (frame._tag === "Chunk" ? void chunks.get(String(frame.requestId))!.push((frame.values as Wire[][])[0]!) : send(frame));
      let id = 100;
      const reload = async () => {
        const received: Wire[][] = [];
        chunks.set(String(++id), received);
        await request(id, "subscribeProjectClones", {});
        return received;
      };
      return { ...context, reload, place: (next: Promise<unknown>) => void (placing = next) };
    }

    test("a finished one leaves open windows after 30 seconds, and neither a reload nor a restart brings it back", async () => {
      const { request, clones, hub, reload } = ending();
      const window = await reload();
      await request(1, "projectClone.start", project);
      await clones.settle();
      expect(window.at(-1)).toMatchObject([{ projectId: "p1", phase: "done" }]);
      expect(new Clones(hub).list()).toEqual([]);
      jest.advanceTimersByTime(29_000);
      expect(await reload()).toMatchObject([[{ phase: "done" }]]);
      jest.advanceTimersByTime(1_000);
      expect(window.at(-1)).toEqual([]);
      expect(await reload()).toEqual([[]]);
      hub.close();
    });

    test("one an earlier version saved as finished is dropped at startup", () => {
      const { clones, store, hub } = ending();
      clones.add(project.remoteUrl, { id: "p1" });
      store.saveClone("p1", { projectId: "p1", phase: "done", sequence: 4 });
      expect(new Clones(hub).list()).toEqual([]);
      expect(store.clones()).toEqual([]);
      hub.close();
    });

    test("one that finished as VM Bridge restarted is still announced, once", async () => {
      const { clones, store, fleet, hub } = ending();
      clones.add(project.remoteUrl, { id: "p1" });
      const vm = await fleet.create();
      store.addProjectVm("p1", vm.id);
      store.setCheckout("p1", vm.id, "/workspace/app");
      store.saveClone("p1", { projectId: "p1", phase: "running", sequence: 4 });
      const restarted = new Clones(hub);
      expect(restarted.list()).toMatchObject([{ phase: "done", sequence: 5 }]);
      expect(new Clones(hub).list()).toEqual([]);
      jest.advanceTimersByTime(30_000);
      expect(restarted.list()).toEqual([]);
      hub.close();
    });

    test("a failed one stays through a restart, for Retry", async () => {
      const { request, clones, hub, place } = ending();
      place(Promise.reject(new Error("no room")));
      await request(1, "projectClone.start", project);
      await clones.settle();
      jest.advanceTimersByTime(30_000);
      expect(clones.list()).toMatchObject([{ phase: "failed", error: "no room" }]);
      expect(new Clones(hub).list()).toEqual(clones.list());
      hub.close();
    });

    test("one started again within the 30 seconds keeps its progress", async () => {
      const { request, clones, hub, place } = ending();
      await request(1, "projectClone.start", project);
      await clones.settle();
      const again = gate();
      place(again.promise);
      await request(2, "projectClone.start", project);
      jest.advanceTimersByTime(30_000);
      expect(clones.list()).toMatchObject([{ phase: "running" }]);
      again.release();
      await clones.settle();
      expect(clones.list()).toMatchObject([{ phase: "done" }]);
      hub.close();
    });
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
    const { fleet, store, driver, box, events, recorded } = setup();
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
    // Its name goes with it, as nothing else has it any more.
    expect(recorded.at(-1)).toMatchObject({ operation: "delete VM", vmId: vm!.id, vmName: vm!.name });
  });

  test("a VM the provider refused is created again as the same VM, once, with the provider and size it had", async () => {
    const { fleet, store, driver, box, events } = setup();
    const asked: { key: string; size: string }[] = [];
    let refuse = true;
    driver.create = (async ({ key, size }: { key: string; size: { id: string } }) => {
      asked.push({ key, size: size.id });
      if (refuse) throw new SandboxError("boxd create failed (429).", { code: "quota", provider: "boxd" });
      return box;
    }) as unknown as typeof driver.create;
    await expect(fleet.create({ size: "4x16" })).rejects.toThrow("429");
    const vm = store.vms()[0]!;
    expect(vm).toMatchObject({ state: "error", sandboxId: null, error: "boxd create failed (429). Your boxd plan may be at its limit. Delete a VM you no longer need or upgrade the plan, then try again." });
    await expect(fleet.createAgain(vm.id)).rejects.toThrow("429");
    expect(store.vm(vm.id)?.state).toBe("error");

    refuse = false;
    const again = fleet.createAgain(vm.id);
    expect(store.vm(vm.id)).toMatchObject({ state: "provisioning", error: null });
    // A second click while the first is under way.
    await expect(fleet.createAgain(vm.id)).rejects.toThrow("never created");
    await again;
    await fleet.ensure(vm.id);
    expect(asked).toEqual([1, 2, 3].map(() => ({ key: vm.id, size: "4x16" })));
    expect(store.vms().map(({ id, state }) => ({ id, state }))).toEqual([{ id: vm.id, state: "ready" }]);
    // One that exists is woken, never created over.
    await fleet.sleep(vm.id);
    await expect(fleet.createAgain(vm.id)).rejects.toThrow("never created");
    expect(events).toEqual(["wake", "sleep"]);
  });

  test("a VM created again is not deleted as one its failed create left behind", async () => {
    const { fleet, store, settings, driver, box, events } = setup();
    driver.create = async () => Promise.reject(new Error("The answer was lost."));
    await fleet.create().catch(() => {});
    const { id } = store.vms()[0]!;
    // Made at the provider after all, under the VM's key.
    const left = { id: "sb1", key: id, labels: { vmbridge: settings.get("bridgeId").slice(0, 12) }, state: "running", createdAt: 0 } as unknown as SandboxInfo;
    const listing = gate();
    driver.list = async () => (await listing.promise, [left]);
    const clearing = fleet.clearFailedCreates();
    driver.create = async () => box;
    const again = fleet.createAgain(id);
    listing.release();
    await Promise.all([clearing, again]);
    await fleet.clearFailedCreates(Date.now() + 60_000);
    expect(events).not.toContain("destroy sb1");
    expect(store.vm(id)?.sandboxId).toBe("sb1");
  });

  test("creating a refused VM again needs its provider and a budget that allows it", async () => {
    const { fleet, store, driver, settings } = setup();
    driver.create = async () => Promise.reject(new Error("No room."));
    await fleet.create().catch(() => {});
    const { id } = store.vms()[0]!;
    fleet.refusal = () => "The budget is spent.";
    await expect(fleet.createAgain(id)).rejects.toThrow("The budget is spent.");
    fleet.refusal = () => null;
    settings.set("providers", []);
    await expect(fleet.createAgain(id)).rejects.toThrow("Add boxd in Accounts first.");
    expect(store.vm(id)).toMatchObject({ state: "error", error: "No room." });
  });

  test("a failure says what to do about it, once", () => {
    const text = (code: ConstructorParameters<typeof SandboxError>[1]["code"], message = "Request failed.") => failureText(new SandboxError(message, { code }), "Daytona");
    expect(text("auth")).toBe("Request failed. Check your Daytona key in Accounts.");
    expect(text("unavailable")).toBe("Request failed. Daytona may be full or down. Try again in a few minutes.");
    expect(text("provider")).toBe("Request failed.");
    // Already worded with what to do.
    const full = "Your Instabox plan's machine limit is reached. Delete a machine or upgrade the plan.";
    expect(text("quota", full)).toBe(full);
    expect(failureText(new Error("Request failed."), "Daytona")).toBe("Request failed.");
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

  test("keeps how long each step of a create and wake took, and where and why one failed", async () => {
    const { fleet, store, driver, box, recorded } = setup();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    await fleet.sleep(vm.id);
    await Bun.sleep(2);
    driver.wake = async () => (await Bun.sleep(40), box);
    await fleet.ensure(vm.id);
    const [wake, start, create] = store.starts(vm.id);
    expect(create).toMatchObject({ kind: "create", error: null });
    expect(create?.steps.map((step) => step.name)).toEqual(["Checking for leftover VMs", "Waiting for boxd"]);
    expect(start).toMatchObject({ kind: "start", error: null });
    expect(wake).toMatchObject({ kind: "wake", error: null });
    expect(wake?.steps.map((step) => [step.part, step.name])).toEqual([
      ["provider", "Waiting for boxd"],
      ["vm", "Preparing the VM"],
      ["t3", "Starting T3"],
      ["t3", "Waiting for T3 to answer"],
      ["t3", "Reading T3's settings"],
    ]);
    expect(wake?.steps[0]?.ms).toBeGreaterThanOrEqual(35);
    expect(wake?.steps[1]?.ms).toBeLessThan(35);

    await fleet.sleep(vm.id);
    await Bun.sleep(2);
    box.start = async () => {
      throw new Error("T3 did not start.\nthe rest of its log");
    };
    Object.assign(box, { run: async (command: string) => (command.includes("well-known") ? failed : ok()) });
    await expect(fleet.ensure(vm.id)).rejects.toThrow("T3 did not start.");
    const [broken] = store.starts(vm.id);
    // Only the first line: the rest can be a command's output.
    expect(broken).toMatchObject({ kind: "wake", error: "T3 did not start." });
    expect(broken?.steps.at(-1)?.name).toBe("Starting T3");

    driver.create = async () => {
      throw new Error("Your plan allows 5 VMs.");
    };
    await expect(fleet.create()).rejects.toThrow("Your plan");
    const refused = store.vms().find((entry) => entry.id !== vm.id)!;
    expect(recorded.at(-1)).toMatchObject({ operation: "create VM", vmId: refused.id, status: "error", reason: "Your plan allows 5 VMs." });
    expect(store.starts(refused.id)).toMatchObject([{ kind: "create", error: "Your plan allows 5 VMs.", steps: [{}, { name: "Waiting for boxd" }] }]);
  });
});

describe("a VM made for one command", () => {
  test("is deleted at its time, though not while it is in use, and again later when the provider refuses", async () => {
    const { fleet, store, events, driver } = setup();
    const { id } = await fleet.create({ deleteAt: 1_000 });
    const other = await fleet.create();
    fleet.deleteExpired(999);
    const release = fleet.lease(id);
    fleet.deleteExpired(1_000);
    expect(events).toEqual(["create", "create"]);
    release();

    const { destroy } = driver;
    driver.destroy = async () => {
      events.push("refused");
      throw new Error("Not now");
    };
    fleet.deleteExpired(1_000);
    await until(() => events.includes("refused"));
    driver.destroy = destroy;
    fleet.deleteExpired(2_000);
    expect(events).toEqual(["create", "create", "refused"]);
    fleet.deleteExpired(1_000 + 10 * 60_000);
    await until(() => store.vm(id) === null);
    expect(store.vms().map((vm) => vm.id)).toEqual([other.id]);
    fleet.deleteExpired(0);
    expect(fleet.temporary(id)).toBe(false);
  });

  test("gets no repository, though it has room", async () => {
    const { fleet, store } = setup();
    const { id } = await fleet.create({ deleteAt: Date.now() + 60_000 });
    store.insertProject({ id: "p1", url: "https://github.com/acme/app.git", branch: null, title: "app", createdAt: 0 });
    expect(await fleet.place("p1")).not.toBe(id);
    expect(await fleet.any()).not.toBe(id);
  });
});

describe("a VM on its way up", () => {
  test("says what it does now and how long this usually takes, until it is up or failed", async () => {
    const { fleet, store, driver, box } = setup();
    const other = { id: "other", provider: "boxd", size: "2x8" } as const;
    for (const ms of [18_000, 20_000, 90_000]) store.recordVmEvent(other, "wake", ms);
    store.recordVmEvent(other, "start", 40_000);
    const vm = await fleet.create();
    expect(fleet.progress(vm.id)).toBeNull();

    let waking = gate();
    driver.wake = async () => (await waking.promise, box);
    const started = fleet.ensure(vm.id);
    await until(() => fleet.progress(vm.id) !== null);
    // A first start takes longer than a wake, so it is measured against other first starts.
    expect(fleet.progress(vm.id)).toEqual({ usualMs: 40_000, steps: [{ name: "Waiting for boxd", startedAt: expect.any(Number) }] });
    const seen: string[] = [];
    fleet.on("changed", () => {
      const name = fleet.progress(vm.id)?.steps.at(-1)?.name;
      if (name && name !== seen.at(-1)) seen.push(name);
    });
    waking.release();
    await started;
    expect(seen).toEqual(["Preparing the VM", "Starting T3", "Waiting for T3 to answer", "Reading T3's settings"]);
    expect(fleet.progress(vm.id)).toBeNull();

    await fleet.sleep(vm.id);
    await Bun.sleep(2);
    waking = gate();
    driver.wake = async () => {
      await waking.promise;
      throw new Error("boxd is down.");
    };
    const failing = fleet.ensure(vm.id);
    failing.catch(() => {});
    await until(() => fleet.progress(vm.id) !== null);
    expect(fleet.progress(vm.id)?.usualMs).toBe(20_000);
    waking.release();
    await expect(failing).rejects.toThrow("boxd is down.");
    expect(fleet.progress(vm.id)).toBeNull();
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

  test("a name the user gave stays through wakes, and an empty one brings back the machine's", async () => {
    const { fleet, store, driver } = setup();
    let read = 0;
    Object.assign(driver, { machine: async () => (read++, { name: "dev box", machine: "t3.large", runningHourly: 0.1, asleepHourly: 0.01 }) });
    const { id, name } = await fleet.create();
    fleet.rename(id, "Checkout rewrite");
    await fleet.ensure(id);
    await until(() => read === 1 && store.vm(id)?.machine === "t3.large");
    expect(store.vm(id)).toMatchObject({ name: "Checkout rewrite", named: true });
    fleet.rename(id, "");
    expect(store.vm(id)).toMatchObject({ name, named: false });
    await until(() => store.vm(id)?.name === "dev box");
    expect(store.vm(id)?.named).toBe(false);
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

  test("deletes the sandbox a sleep left behind once its files were saved, and not the one of a VM that is awake", async () => {
    const { fleet, store, settings, driver, events } = setup();
    const vm = await fleet.create();
    driver.list = async () => [sandbox("sb1", vm.id, settings.get("bridgeId").slice(0, 12))];
    await fleet.reconcileSleeping();
    await fleet.reconcile("boxd");
    expect(events).toEqual(["create"]);
    store.updateVm(vm.id, { state: "sleeping", checkpoint: "cp1" });
    await fleet.reconcileSleeping();
    expect(events).toEqual(["create", "destroy sb1"]);
    expect(store.vm(vm.id)).toMatchObject({ state: "sleeping", checkpoint: "cp1" });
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
  test("a VM connects once its address works, which can be after T3 started, and one still running T3 is not asked", async () => {
    const { t3, fleet, box, server } = setup();
    const starts: unknown[] = [];
    const start = box.start.bind(box);
    box.start = ((command: string, options: { ready: unknown }) => (starts.push(options.ready), start(command, options as never))) as typeof box.start;
    let asked = 0;
    t3.state.descriptor = async () => new Response(null, { status: ++asked < 3 ? 404 : 200 });
    fleet.onConnect = async () => {};
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    expect(asked).toBe(3);
    // Whether T3 is up is asked inside the VM: from far away, no try through the preview fits the SDK's 1 second.
    expect(starts).toEqual([{ http: { port: 3773, path: "/.well-known/t3/environment" }, from: "sandbox" }]);

    // Paused with its memory, so T3 and its address are there right away.
    await fleet.sleep(vm.id);
    await fleet.ensure(vm.id);
    expect(server.running).toBe(true);
    expect(asked).toBe(3);
  });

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

  test("a VM OpenCode never ran on opens its ports with a password of its own, which is not taken for OpenCode's", async () => {
    const { fleet, store, box, files } = setup();
    const vm = await fleet.create();
    expect(await fleet.portPreview(vm.id, 3000)).toBeNull();
    await fleet.ensure(vm.id);
    const programs: string[] = [];
    const run = box.run.bind(box);
    box.run = (async (command: string, options?: { stdin?: string }) => (options?.stdin && programs.push(options.stdin), run(command, options))) as typeof box.run;
    const password = async () => (await fleet.portPreview(vm.id, 3000))?.headers?.[devRelayHeaders.password];
    const own = await password();
    expect(own).toBeString();
    expect(files["/workspace/.vmbridge/opencode/password"]).toBe(own);
    // Started once for every request.
    expect(await password()).toBe(own);
    expect(programs).toHaveLength(1);
    expect(store.vm(vm.id)?.opencodePassword).toBeNull();
    // OpenCode's takes over in the file the relay reads.
    await fleet.opencode(vm.id);
    expect(await password()).toBe(store.vm(vm.id)!.opencodePassword!);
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

  /** A VM whose disk is full until `room` says its caches are cleared, or for good. */
  async function fullDisk(room: boolean) {
    const context = setup();
    const { fleet, box, events } = context;
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    await fleet.sleep(vm.id);
    events.length = 0;
    let full = true;
    const cleared: string[] = [];
    const run = box.run.bind(box);
    box.run = (async (command: string, options?: { stdin?: string }) => {
      if (command.startsWith("rm -rf /workspace/.vmbridge/npm-cache")) {
        cleared.push(command);
        full = !room;
        return ok();
      }
      if (command.includes("du -xk")) return ok("home /home/user\n2097152\t/workspace/app/node_modules");
      if (full && command === "bash -s") return { ...failed, stderr: "mktemp: failed to create file via template: No space left on device" };
      return run(command, options);
    }) as Box["run"];
    return { ...context, vm, cleared };
  }

  test("a full disk is cleared of VM Bridge's own caches, and the wake tried once more", async () => {
    const { fleet, vm, cleared, events } = await fullDisk(true);
    const details: string[] = [];
    fleet.on("wakeDetail", (_, detail) => details.push(detail));
    await fleet.ensure(vm.id);
    expect(cleared).toHaveLength(1);
    expect(events).toEqual(["wake"]);
    expect(details).toContain("Disk full, clearing VM Bridge's caches");
  });

  test("a disk still full says so, names the largest folders and puts the VM back to sleep", async () => {
    const { fleet, vm, cleared, events, store } = await fullDisk(false);
    await expect(fleet.ensure(vm.id)).rejects.toThrow("Disk full. Largest folders: /workspace/app/node_modules (2.0 GB)");
    expect(cleared).toHaveLength(1);
    expect(events).toEqual(["wake", "sleep"]);
    expect(store.vm(vm.id)).toMatchObject({ state: "error", error: "Disk full." });
    expect(fleet.fullDisk(vm.id)).toEqual([{ path: "/workspace/app/node_modules", bytes: 2 * 2 ** 30 }]);
  });

  test("on a machine that is not only VM Bridge's, no folder of the user's is looked for or offered", async () => {
    const { fleet, store, vm, box, cleared } = await fullDisk(false);
    store.db.run("UPDATE vms SET provider = 'ssh', size = 'machine' WHERE id = ?", vm.id);
    const commands: string[] = [];
    const run = box.run.bind(box);
    box.run = ((command: string, options?: { stdin?: string }) => (commands.push(command), run(command, options))) as Box["run"];
    await expect(fleet.ensure(vm.id)).rejects.toThrow(/^Disk full\.$/);
    expect(cleared).toHaveLength(1);
    expect(commands.filter((command) => command.includes("du -xk"))).toEqual([]);
    expect(fleet.fullDisk(vm.id)).toEqual([]);
    expect(() => fleet.deleteFolder(vm.id, "/home/user/photos")).toThrow("no longer listed");
  });

  test("a listed folder is deleted once the user says so, as part of the wake that follows, and never later", async () => {
    const { fleet, vm, box } = await fullDisk(false);
    const path = "/workspace/app/node_modules";
    const deletes: string[] = [];
    const run = box.run.bind(box);
    let room = false;
    let denied = true;
    box.run = (async (command: string, options?: { stdin?: string }) => {
      if (command.startsWith("rm -rf -- ")) {
        deletes.push(command);
        if (denied) return { ...failed, output: "rm: cannot remove 'x': Permission denied" };
        room = true;
        return ok();
      }
      return room && command === "bash -s" ? ok() : run(command, options);
    }) as Box["run"];

    // Nothing was listed yet.
    expect(() => fleet.deleteFolder(vm.id, path)).toThrow(FolderNotListed);
    await fleet.ensure(vm.id).catch(() => {});
    for (const other of ["/workspace/app", `${path}/`, "/"]) expect(() => fleet.deleteFolder(vm.id, other)).toThrow(FolderNotListed);
    expect(deletes).toEqual([]);

    // One that could not be deleted says why, stays listed, and is not tried by the next wake.
    await expect(fleet.deleteFolder(vm.id, path)).rejects.toThrow("Permission denied");
    expect(fleet.fullDisk(vm.id)).toHaveLength(1);
    await fleet.ensure(vm.id).catch(() => {});
    expect(deletes).toHaveLength(1);

    denied = false;
    await fleet.deleteFolder(vm.id, path).catch(() => {});
    expect(deletes).toEqual([`rm -rf -- '${path}'`, `rm -rf -- '${path}'`]);
    expect(fleet.fullDisk(vm.id)).toBeNull();
  });

  test("a full disk is cleared for a wake OpenCode asked for too", async () => {
    const { fleet, store, vm, cleared } = await fullDisk(true);
    store.updateVm(vm.id, { opencodePassword: "pw" });
    await fleet.machine(vm.id);
    expect(cleared).toHaveLength(1);
    await fleet.ensure(vm.id);
  });

  test("another failure is not tried again, and clears nothing", async () => {
    const { fleet, vm, box, calls } = await fullDisk(true);
    const run = box.run.bind(box);
    let setups = 0;
    box.run = (async (command: string, options?: { stdin?: string }) => {
      if (command === "bash -s") return setups++, { ...failed, stderr: "npm error 503" };
      if (command.startsWith("df ")) return ok("/dev/vda 8000000 1000000 7000000 13% /workspace\n");
      return run(command, options);
    }) as Box["run"];
    await expect(fleet.ensure(vm.id)).rejects.toThrow("npm error 503");
    expect(setups).toBe(1);
    expect(calls.filter((command) => command.startsWith("rm -rf"))).toEqual([]);
  });

  test("low disk space is told once, and again only after there was clear room", async () => {
    const { fleet } = setup();
    const vm = await fleet.create();
    const notices: string[] = [];
    fleet.on("notice", ({ title, body }) => notices.push(`${title}. ${body}`));
    const free = (gb: number) => fleet.diskRead(vm.id, { total: 20 * 2 ** 30, used: (20 - gb) * 2 ** 30 });
    for (const gb of [5, 2.4, 2, 3.2, 2.9]) free(gb);
    expect(notices).toEqual([`${vm.name} is low on disk space. 2.4 GB is free. New threads go to other VMs until it has 3 GB.`]);
    for (const gb of [4.5, 1]) free(gb);
    expect(notices).toHaveLength(2);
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

  test("is asked about the VM's own provider, so one whose VMs are free still starts and wakes", async () => {
    const { fleet } = setup();
    fleet.onConnect = async () => {};
    const asked: string[] = [];
    fleet.refusal = (provider) => (asked.push(provider), provider === "boxd" ? null : reason);
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    expect(asked).toEqual(["boxd", "boxd"]);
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
    const notices: string[] = [];
    fleet.on("notice", ({ title }) => notices.push(title));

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
    // One notice when the wait starts, however many tries it takes, and one when it ends.
    expect(notices).toEqual([`boxd is taking longer to start ${vm.name}`, `${vm.name} is up`]);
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

  test("a working VM AWS warns it takes back is told about once, saves its threads, and holds messages until it is back", async () => {
    const { fleet, store, driver, box, t3, recorded, hub } = idleFleet();
    fleet.reconnectPausesMs = [1, 1, 1];
    t3.state.shell = { threads: [{ id: "t1", status: "running" }], archivedThreads: [], projects: [] } as Shell;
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

    // The reconnect has to be refused first, or it takes the working wake below and nothing is left to tell.
    await until(() => fleet.waitingForMachine(vm.id));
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
    // Nor do its tries fill the VM's latest starts.
    expect(store.starts(vm.id).map((entry) => [entry.kind, entry.error === null])).toEqual([["wake", false], ["start", true], ["create", true]]);
  });

  test("a VM is waited for only while someone needs it, and not again once the last of them left", async () => {
    const { fleet, store, driver, events } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    await fleet.sleep(vm.id);
    driver.wake = async () => {
      events.push("wake");
      throw noRoom();
    };
    const tries = async () => {
      events.length = 0;
      fleet.retryWaiting(Date.now() + 10 * 60_000);
      await Bun.sleep(5);
      return events.length;
    };
    const people = [new AbortController(), new AbortController()];
    await Promise.all(people.map(({ signal }) => expect(fleet.ensure(vm.id, signal)).rejects.toThrow("no capacity")));
    people[0]!.abort();
    expect(await tries()).toBe(1);
    expect(fleet.waitingForMachine(vm.id)).toBe(true);
    people[1]!.abort();
    expect(fleet.waitingForMachine(vm.id)).toBe(false);
    expect(store.vm(vm.id)?.state).toBe("sleeping");
    expect(await tries()).toBe(0);

    // A message or a click in the dashboard cannot be taken back, so whoever else leaves changes nothing.
    const passing = new AbortController();
    await expect(fleet.ensure(vm.id, passing.signal)).rejects.toThrow("no capacity");
    expect(fleet.join(vm.id)).toBeTruthy();
    passing.abort();
    expect(await tries()).toBe(1);
    expect(fleet.waitingForMachine(vm.id)).toBe(true);
  });

  test("a message held while a VM is waited for keeps it waited for once whoever woke it left", async () => {
    const { fleet, store, driver, hub } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    store.setThreadVm("t1", vm.id);
    await fleet.sleep(vm.id);
    driver.wake = async () => {
      throw noRoom();
    };
    const person = new AbortController();
    await expect(fleet.ensure(vm.id, person.signal)).rejects.toThrow("no capacity");
    hub.holdCommand({ type: "message.dispatch", commandId: "m1", threadId: "t1", message: { text: "go on" } });
    person.abort();
    expect(fleet.waitingForMachine(vm.id)).toBe(true);
    hub.close();
  });

  test("someone back before the machine is up shares the wake they left, and one back while it is stopped gets a new one", async () => {
    const { fleet, store, driver, box, events, hub } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    await fleet.sleep(vm.id);
    const [starting, stopping] = [gate(), gate()];
    driver.wake = async () => (events.push("wake"), await starting.promise, box);
    driver.sleep = async () => (events.push("sleep"), await stopping.promise, {});
    events.length = 0;
    const visits = [new AbortController(), new AbortController(), new AbortController()] as const;
    const type = (visit: AbortController) => hub.prewake(vm.id, "terminal input", visit.signal);
    type(visits[0]);
    await until(() => events.includes("wake"));
    visits[0].abort();
    type(visits[1]);
    expect(fleet.stoppingWake(vm.id)).toBe(false);
    visits[1].abort();
    starting.release();
    await until(() => events.includes("sleep"));
    type(visits[2]);
    // Typing on asks again, and shares the new wake.
    type(visits[2]);
    stopping.release();
    await until(() => store.vm(vm.id)?.state === "ready");
    expect(events).toEqual(["wake", "sleep", "wake"]);
    hub.close();
  });

  test("a machine the provider gives just as the last one leaves goes back to sleep", async () => {
    const { fleet, store, driver, box, events } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    await fleet.sleep(vm.id);
    driver.wake = async () => {
      throw noRoom();
    };
    const person = new AbortController();
    await expect(fleet.ensure(vm.id, person.signal)).rejects.toThrow("no capacity");
    const starting = gate();
    driver.wake = async () => {
      events.push("wake");
      await starting.promise;
      return box;
    };
    events.length = 0;
    fleet.retryWaiting(Date.now() + 5_000);
    await until(() => events.includes("wake"));
    person.abort();
    starting.release();
    await until(() => store.vm(vm.id)?.state === "sleeping");
    expect(events).toEqual(["wake", "sleep"]);
    expect(fleet.waitingForMachine(vm.id)).toBe(false);
  });

  test("an idle VM AWS warns it takes back goes to sleep, so nothing brings it back for nobody", async () => {
    const { fleet, store, driver, events } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    Object.assign(driver, { reclaiming: async () => new Set(["sb1"]) });
    events.length = 0;
    await fleet.watchReclaims();
    await until(() => store.vm(vm.id)?.state === "sleeping" && events.includes("sleep"));
    expect(fleet.machineAway(vm.id)).toBe(false);
    fleet.retryWaiting(Date.now() + 10 * 60_000);
    await Bun.sleep(5);
    expect(events).toEqual(["sleep"]);
  });

  test("a VM AWS warns it takes back while OpenCode works stays up, and is told about once", async () => {
    const { fleet, store, driver, events, opencode, recorded } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    Object.assign(driver, { reclaiming: async () => new Set(["sb1"]) });
    opencode.busy = true;
    await fleet.watchReclaims();
    await until(() => recorded.some((event) => event.operation === "Save threads before the VM is taken back"));
    await fleet.watchReclaims();
    expect(store.vmEventTimes(vm.id, "reclaim", 0)).toHaveLength(1);
    expect(events).toEqual(["create", "wake"]);
  });

  test("a VM whose connection drops around the idle check is left to the reconnect, as work may have started on it", async () => {
    const { fleet, store, t3, events } = idleFleet();
    fleet.reconnectPausesMs = [20];
    const vm = await fleet.create();
    const drop = async () => {
      for (const socket of t3.sockets) socket.close();
      await until(() => !fleet.backend(vm.id));
    };
    for (const when of ["before", "during"]) {
      await fleet.ensure(vm.id);
      events.length = 0;
      if (when === "before") await drop();
      await fleet.sleep(vm.id, async () => {
        if (when === "during") await drop();
        return true;
      });
      expect([when, events]).toEqual([when, []]);
      await until(() => store.vm(vm.id)?.state === "ready");
    }
  });

  test("a message for a VM AWS took back wakes it when nothing else tries any more", async () => {
    const { fleet, store, driver, box, t3, hub } = idleFleet();
    fleet.reconnectPausesMs = [1];
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    store.setThreadVm("t1", vm.id);
    let failure: Error = noCapacity("This spot instance cannot start until AWS has capacity for it again.", "aws", "sb1", true);
    driver.wake = async () => {
      throw failure;
    };
    for (const socket of t3.sockets) socket.close();
    await until(() => fleet.waitingForMachine(vm.id) && store.vm(vm.id)?.state === "error");
    // Any other failure ends the tries.
    failure = new Error("The provider did not answer.");
    fleet.retryWaiting(Date.now() + 5_000);
    await until(() => !fleet.waitingForMachine(vm.id));

    driver.wake = async () => box;
    const message = { type: "message.dispatch", commandId: "m1", threadId: "t1", message: { text: "go on" } };
    expect(hub.holdsMessage(message)).toBe(true);
    hub.holdCommand(message);
    await until(() => Boolean(fleet.backend(vm.id)));
    hub.close();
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

describe("a provider that is down or full when a new VM is needed", () => {
  const down = (code: "unavailable" | "quota" | "timeout" | "outcome_unknown" = "unavailable") => new SandboxError("boxd did not answer.", { code, provider: "boxd" });
  const notice = "This thread is on Daytona, as boxd could not create a VM: boxd did not answer.";

  /** boxd, which is down, as the default provider, with Daytona added after it, and one project. */
  function twoProviders() {
    const context = idleFleet();
    const { fleet, store, settings, driver, box, events } = context;
    // The VMs share one fake T3 server, so setting up a second drops the first one's connection.
    fleet.reconnectPausesMs = [60_000];
    settings.set("providers", ["boxd", "daytona"]);
    const boxd = { ...driver };
    const daytonaBox = { ...box, id: "sb-daytona" };
    const daytona = {
      ...driver,
      create: async () => (events.push("create on Daytona"), daytonaBox),
      wake: async () => (events.push("wake on Daytona"), daytonaBox),
    };
    fleet.driver = (id) => (id === "daytona" ? daytona : boxd) as unknown as Driver;
    boxd.create = async () => {
      events.push("create on boxd");
      throw down();
    };
    store.insertProject({ id: "p1", url: "https://github.com/acme/app.git", branch: null, title: "app", createdAt: 0 });
    const steps: string[] = [];
    const placeThread = () => fleet.placeThread("p1", { placed: () => {}, progress: (step) => steps.push(step) });
    return { ...context, boxd, daytona, steps, placeThread };
  }

  for (const code of ["unavailable", "quota", "timeout", "outcome_unknown"] as const) {
    test(`a new project goes to the next provider at its own size, and the thread says so (${code})`, async () => {
      const { store, settings, boxd, steps, placeThread } = twoProviders();
      settings.set("vmSizes", { daytona: "4x8" });
      boxd.create = async () => {
        throw down(code);
      };
      const placed = await placeThread();
      expect(placed.notice).toBe(notice);
      // No error card is left for boxd.
      expect(store.vms().map((vm) => [vm.id, vm.provider, vm.size, vm.state])).toEqual([[placed.vmId, "daytona", "4x8", "ready"]]);
      expect(store.project("p1")?.vms.map((entry) => entry.vmId)).toEqual([placed.vmId]);
      expect(steps.slice(0, 2)).toEqual(["Creating a VM on boxd", "Creating a VM on Daytona"]);
      // Only the thread that caused it is told.
      expect((await placeThread()).notice).toBeNull();
    });
  }

  test("a thread that works in the project's checkout says so too", async () => {
    const { hub } = twoProviders();
    await hub.prepare("orchestration.launchThread", { commandId: "c1", projectId: "p1", threadId: "t9", workspaceStrategy: { type: "root" } }, true);
    expect(hub.withBusyNotice("t9", { stages: [{ id: "agent", detail: null }] }).stages).toEqual([{ id: "agent", detail: notice }]);
  });

  test("a VM with room on the next provider is shared rather than another one made", async () => {
    const { fleet, events, placeThread } = twoProviders();
    const other = await fleet.create({ provider: "daytona" });
    events.length = 0;
    expect(await placeThread()).toEqual({ vmId: other.id, notice });
    expect(events).toEqual(["create on boxd", "wake on Daytona"]);
  });

  test("an extra VM for a busy project goes there too, and with every provider down it shares the busy one", async () => {
    const { fleet, store, driver, boxd, daytona, events, placeThread } = twoProviders();
    const refuse = boxd.create;
    boxd.create = driver.create;
    const turns = new Map<string, number>();
    fleet.load = (vm): VmLoad => ({ vmId: vm.id, awake: true, turns: turns.get(vm.id) ?? 0, vcpus: 2, memory: null, disk: null });
    const primary = (await placeThread()).vmId;
    turns.set(primary, 4);
    boxd.create = refuse;
    const second = await placeThread();
    expect(second.notice).toBe(notice);
    expect(store.vm(second.vmId)?.provider).toBe("daytona");

    turns.set(second.vmId, 5);
    daytona.create = async () => {
      events.push("create on Daytona");
      throw down();
    };
    events.length = 0;
    expect(await placeThread()).toEqual({ vmId: primary, notice: "This VM is running 4 threads on 2 vCPUs, so this one may be slow." });
    expect(events).toEqual(["create on boxd", "create on Daytona"]);
  });

  test("with every provider down, the thread fails with the first one's reason", async () => {
    const { daytona, placeThread } = twoProviders();
    daytona.create = async () => {
      throw new SandboxError("Daytona is down too.", { code: "unavailable" });
    };
    await expect(placeThread()).rejects.toThrow("boxd did not answer.");
  });

  test("the user's own computer and the clouds never stand in for each other, either way", async () => {
    for (const [first, second] of [["docker", "daytona"], ["ssh", "daytona"], ["boxd", "docker"], ["aws", "ssh"]] as const) {
      const { fleet, settings, boxd, daytona, events, placeThread } = twoProviders();
      settings.set("providers", [first, second]);
      settings.set("defaultProvider", first);
      fleet.driver = (id) => (id === second ? daytona : boxd) as unknown as Driver;
      await expect(placeThread()).rejects.toThrow("boxd did not answer.");
      expect(events).toEqual(["create on boxd"]);
    }
  });

  test("nor while one sets up, where clouds still do", async () => {
    const { fleet, store, settings, daytona, events, placeThread } = twoProviders();
    fleet.setup = (provider) => (provider === "daytona" ? { state: "none" } : { state: "building", startedAt: 0 });
    settings.set("providers", ["docker", "boxd", "daytona"]);
    settings.set("defaultProvider", "docker");
    await expect(placeThread()).rejects.toThrow("Docker is still setting up");
    // A rule that names it says where that code may go.
    settings.set("defaultProvider", "daytona");
    settings.set("repoRules", [{ repo: "acme/app", provider: "docker", size: null }]);
    await expect(placeThread()).rejects.toThrow("Docker is still setting up");
    expect(events).toEqual([]);

    settings.set("repoRules", []);
    settings.set("defaultProvider", "boxd");
    fleet.driver = () => daytona as unknown as Driver;
    expect(store.vm((await placeThread()).vmId)?.provider).toBe("daytona");
  });

  test("a repository rule that names a provider is kept to, and one with only a size is not in the way", async () => {
    const { settings, events, store, placeThread } = twoProviders();
    settings.set("repoRules", [{ repo: "Acme/App", provider: "boxd", size: null }]);
    await expect(placeThread()).rejects.toThrow("boxd did not answer.");
    expect(events).toEqual(["create on boxd"]);

    settings.set("repoRules", [{ repo: "acme/app", provider: null, size: "4x8" }]);
    const { vmId } = await placeThread();
    expect(store.vm(vmId)).toMatchObject({ provider: "daytona", size: "4x8" });
  });

  test("a VM someone makes themselves, as with `vb new`, stays with the provider they named or the default one", async () => {
    const { fleet, events } = twoProviders();
    await expect(fleet.create({ provider: "boxd" })).rejects.toThrow("boxd did not answer.");
    await expect(fleet.create()).rejects.toThrow("boxd did not answer.");
    expect(events).toEqual(["create on boxd", "create on boxd"]);
  });

  test("a key the provider refuses is for the user to fix, so nothing is made elsewhere", async () => {
    const { boxd, events, placeThread } = twoProviders();
    boxd.create = async () => {
      throw new SandboxError("boxd refused the API key.", { code: "auth" });
    };
    await expect(placeThread()).rejects.toThrow("refused the API key");
    expect(events).toEqual([]);
  });

  test("a budget spent meanwhile stops it before the next provider is asked", async () => {
    const { fleet, boxd, events, placeThread } = twoProviders();
    boxd.create = async () => {
      fleet.refusal = () => "VM Bridge reached this month's budget of $1.00.";
      throw down();
    };
    await expect(placeThread()).rejects.toBeInstanceOf(BudgetReached);
    expect(events).toEqual([]);
  });

  test("a project whose VM cannot wake stays on it, as its files are there", async () => {
    const { fleet, store, driver, boxd, events, placeThread } = twoProviders();
    boxd.create = driver.create;
    const { vmId } = await placeThread();
    await fleet.sleep(vmId);
    boxd.wake = async () => {
      throw down();
    };
    events.length = 0;
    await expect(placeThread()).rejects.toThrow("boxd did not answer.");
    expect(events).toEqual([]);
    expect(store.vms()).toHaveLength(1);
  });

  test("a VM the failed create made all the same is deleted, even when it shows up later, and nothing else is", async () => {
    const { fleet, settings, boxd, events, placeThread } = twoProviders();
    const vmbridge = settings.get("bridgeId").slice(0, 12);
    const sandbox = (id: string, key: string, bridge = vmbridge): SandboxInfo => ({ id, key, labels: { vmbridge: bridge }, state: "running", createdAt: 0 });
    let asked = 0;
    let key = "";
    let answer: () => SandboxInfo[] = () => {
      throw down();
    };
    Object.assign(boxd, {
      create: async (input: { key: string }) => {
        key = input.key;
        throw down("outcome_unknown");
      },
      list: async () => (asked++, answer()),
    });
    const { vmId } = await placeThread();
    expect(events).toEqual(["create on Daytona", "wake on Daytona"]);

    // boxd is back, and lists what it made.
    answer = () => [sandbox("sb-left", `${key}-m1abc`), sandbox("sb-untracked", "aaaaaaaaaaaa"), sandbox("sb-kept", vmId), sandbox("sb-other-bridge", key, "otherbridge0")];
    events.length = 0;
    await fleet.clearFailedCreates();
    expect(events).toEqual(["destroy sb-left"]);

    // Looked for once more after ten minutes, then never again.
    answer = () => [];
    asked = 0;
    await fleet.clearFailedCreates(Date.now() + 11 * 60_000);
    await fleet.clearFailedCreates(Date.now() + 12 * 60_000);
    expect(asked).toBe(1);
  });
});

describe("a provider with no room to wake a VM", () => {
  // As on Cubicle, whose machines are its own, so it never takes one back.
  test("is tried again until it has, then says the VM is up, and does not count as a risk of losing the VM", async () => {
    const { fleet, store, driver } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    await fleet.sleep(vm.id);
    const { wake } = driver;
    driver.wake = async () => {
      throw noCapacity("Cubicle has no room for this VM right now.", "cubicle", "sb1");
    };
    const notices: string[] = [];
    fleet.on("notice", (notice) => notices.push(notice.title));
    await expect(fleet.ensure(vm.id)).rejects.toThrow("no room");
    expect(store.vm(vm.id)?.error).toBe("Cubicle has no room for this VM right now. VM Bridge keeps trying and tells you when it is up.");
    expect(store.vmEventTimes(vm.id, "no_capacity", 0)).toEqual([]);

    driver.wake = wake;
    fleet.retryWaiting(Date.now() + 5_000);
    await until(() => Boolean(fleet.backend(vm.id)));
    expect(notices).toEqual([`boxd is taking longer to start ${vm.name}`, `${vm.name} is up`]);
  });
});

describe("VMs that run without a connection", () => {
  const days = () => Date.now() + 3 * 24 * 60 * 60_000;
  /** Past the wait after a create or sleep. */
  const soon = () => Date.now() + watchRunningMs + 1_000;

  /** A fleet whose provider says what `machine` says of its one VM, and counts how often it is asked. */
  function watched() {
    const context = idleFleet();
    const provider = { machine: "running" as string | null, asked: 0 };
    Object.assign(context.driver, {
      states: async () => (provider.asked++, new Map(provider.machine === null ? [] : [["sb1", provider.machine]])),
    });
    context.store.insertProject({ id: "p1", url: "https://github.com/acme/app.git", branch: null, title: "app", createdAt: 0 });
    return { ...context, provider };
  }

  /** A VM that slept, then one wake of it that timed out although the machine started. */
  async function timedOutWake() {
    const context = watched();
    const { fleet, store, driver } = context;
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    store.addProjectVm("p1", vm.id);
    await Bun.sleep(2);
    await fleet.sleep(vm.id);
    const wake = driver.wake;
    driver.wake = async () => {
      throw new SandboxError("The VM did not start in time.", { code: "timeout" });
    };
    await expect(fleet.ensure(vm.id)).rejects.toThrow("in time");
    driver.wake = wake;
    context.events.length = 0;
    return { ...context, vm };
  }

  const lost: Record<string, () => Promise<ReturnType<typeof watched> & { vmId: string }>> = {
    "a wake timed out after the machine started": async () => {
      const context = await timedOutWake();
      return { ...context, vmId: context.vm.id };
    },
    "the first setup failed, then the sleep after it": async () => {
      const context = watched();
      const { fleet, driver } = context;
      const { sleep } = driver;
      fleet.onConnect = async () => {
        throw new Error("Setup failed.");
      };
      driver.sleep = async () => {
        throw new Error("HTTP 500");
      };
      const vm = await fleet.create();
      await expect(fleet.ensure(vm.id)).rejects.toThrow("Setup failed.");
      // As when it never got as far as T3.
      context.store.updateVm(vm.id, { lastConnectedAt: null });
      fleet.onConnect = async () => {};
      driver.sleep = sleep;
      return { ...context, vmId: vm.id };
    },
    "a delete got a 500": async () => {
      const context = watched();
      const { fleet, driver } = context;
      const { destroy } = driver;
      const vm = await fleet.create();
      await fleet.ensure(vm.id);
      driver.destroy = async () => {
        throw new Error("HTTP 500");
      };
      await expect(fleet.destroy(vm.id)).rejects.toThrow("HTTP 500");
      driver.destroy = destroy;
      return { ...context, vmId: vm.id };
    },
    "VM Bridge restarted during a sleep": async () => {
      const context = watched();
      const { fleet, driver, store, settings, traffic, newFleet } = context;
      const { sleep } = driver;
      const vm = await fleet.create();
      await fleet.ensure(vm.id);
      driver.sleep = () => new Promise(() => {});
      void fleet.sleep(vm.id);
      await until(() => store.vm(vm.id)?.state === "sleeping");
      fleet.close();
      driver.sleep = sleep;
      const restarted = newFleet();
      const hub = new Hub(store, settings, restarted, traffic, unmeasured);
      restarted.onConnect = async () => {};
      return { ...context, fleet: restarted, hub, vmId: vm.id };
    },
  };
  for (const [what, arrange] of Object.entries(lost)) {
    test(`${what}: it is connected to, and the idle sweep puts it to sleep`, async () => {
      const { fleet, hub, store, events, vmId } = await arrange();
      events.length = 0;
      // Nothing else ever stopped it.
      await hub.sweep(days());
      expect(events).toEqual([]);

      await fleet.watchRunning(soon());
      await until(() => Boolean(fleet.backend(vmId)));
      expect(store.vm(vmId)).toMatchObject({ state: "ready", error: null });
      expect(events).toEqual(["wake"]);
      await hub.sweep();
      expect(events).toEqual(["wake"]);
      await hub.sweep(days());
      expect(events).toEqual(["wake", "sleep"]);
    });
  }

  test("an agent at work there goes on: T3 is not restarted for new sign-ins, and the VM stays awake", async () => {
    const { fleet, hub, t3, events, server, signIns, vm } = await timedOutWake();
    t3.state.shell = { threads: [{ id: "t1", status: "running" }], archivedThreads: [], projects: [] } as Shell;
    signIns.claudeOAuthToken = "new";
    await fleet.watchRunning(soon());
    await until(() => Boolean(fleet.backend(vm.id)));
    await hub.sweep(days());
    expect(server.restarts).toBe(0);
    expect(events).toEqual(["wake"]);
  });

  test("a VM used before that cannot be connected to shows why and is left running, as an agent may be at work there", async () => {
    const { fleet, hub, box, store, events, vm } = await timedOutWake();
    box.run = (async () => {
      throw new Error("The VM did not answer.");
    }) as unknown as Box["run"];
    await fleet.watchRunning(soon());
    await until(() => store.vm(vm.id)?.error === "The VM did not answer.");
    await hub.sweep(days());
    expect(events).toEqual(["wake"]);
  });

  test("one lost while awake that cannot be connected to has a whole idle period before the idle sweep stops it", async () => {
    const { fleet, hub, box, store, events, vmId } = await lost["a delete got a 500"]!();
    store.updateVm(vmId, { lastActivityAt: 0 });
    box.run = (async () => {
      throw new Error("The VM did not answer.");
    }) as unknown as Box["run"];
    events.length = 0;
    await fleet.watchRunning(soon());
    await until(() => store.vm(vmId)?.error === "The VM did not answer.");
    await hub.sweep();
    expect(events).toEqual(["wake"]);
    await hub.sweep(days());
    expect(events).toEqual(["wake", "sleep"]);
  });

  test("a VM no agent ever ran on is put to sleep when its setup fails again", async () => {
    const { fleet, box, store, events, vmId } = await lost["the first setup failed, then the sleep after it"]!();
    box.run = (async () => {
      throw new Error("Setup failed again.");
    }) as unknown as Box["run"];
    events.length = 0;
    await fleet.watchRunning(soon());
    await until(() => events.includes("sleep"));
    expect(events).toEqual(["wake", "sleep"]);
    await until(() => store.vm(vmId)?.error === "Setup failed again.");
  });

  test("a VM left out of the answer, not running, or a provider that does not answer changes nothing", async () => {
    const { fleet, store, driver, provider, events, vm } = await timedOutWake();
    const before = store.vm(vm.id);
    for (const machine of [null, "paused", "stopped"]) {
      provider.machine = machine;
      await fleet.watchRunning(soon());
    }
    Object.assign(driver, {
      states: async () => {
        throw new SandboxError("No such sandbox.", { code: "not_found" });
      },
    });
    await fleet.watchRunning(soon());
    expect(events).toEqual([]);
    expect(store.vm(vm.id)).toEqual(before);
    expect(store.project("p1")?.vms).toHaveLength(1);
  });

  test("a \"not found\" while connecting leaves the VM and its project as they were", async () => {
    const { fleet, store, driver, events, vm } = await timedOutWake();
    const before = store.vm(vm.id);
    driver.wake = async () => {
      events.push("wake");
      throw new SandboxError("No such sandbox.", { code: "not_found" });
    };
    const reasons: string[] = [];
    fleet.on("wakeFailed", (_, reason) => reasons.push(reason));
    await fleet.watchRunning(soon());
    await until(() => reasons.length === 1);
    expect(events).toEqual(["wake"]);
    expect(store.vm(vm.id)).toMatchObject({ state: before!.state, error: before!.error });
    expect(store.project("p1")?.vms).toHaveLength(1);
  });

  test("a provider is asked once for all its VMs, and not at all while they are connected, new or just put to sleep", async () => {
    const { fleet, store, provider, events } = watched();
    const vm = await fleet.create();
    await fleet.watchRunning();
    expect(provider.asked).toBe(0);
    await fleet.ensure(vm.id);
    await fleet.watchRunning(soon());
    expect(provider.asked).toBe(0);
    await fleet.sleep(vm.id);
    await fleet.watchRunning();
    expect(provider.asked).toBe(0);
    provider.machine = "paused";
    store.insertVm({ id: "bbbbbbbbbbbb", provider: "boxd", name: "vm-bbbbbb", size: "2x8", state: "sleeping", createdAt: 0 });
    store.updateVm("bbbbbbbbbbbb", { sandboxId: "sb2", lastSleptAt: 1 });
    events.length = 0;
    await fleet.watchRunning(soon());
    expect(provider.asked).toBe(1);
    expect(events).toEqual([]);
  });

  test("a VM being woken, or put to sleep while its provider answers, is left alone", async () => {
    const { fleet, store, driver, provider, box, events, vm } = await timedOutWake();
    const waking = gate();
    driver.wake = async () => (events.push("wake"), await waking.promise, box);
    const wake = fleet.ensure(vm.id);
    await until(() => events.includes("wake"));
    await fleet.watchRunning(soon());
    expect(provider.asked).toBe(0);
    waking.release();
    await wake;

    const answering = gate();
    store.updateVm(vm.id, { state: "ready" });
    await fleet.sleep(vm.id);
    Object.assign(driver, { states: async () => (await answering.promise, new Map([["sb1", "running"]])) });
    store.updateVm(vm.id, { state: "error", lastSleptAt: Date.now() - 2 * watchRunningMs });
    events.length = 0;
    const looking = fleet.watchRunning();
    const sleeping = fleet.sleep(vm.id);
    answering.release();
    await Promise.all([looking, sleeping]);
    await Bun.sleep(5);
    expect(events).toEqual(["sleep"]);
    expect(store.vm(vm.id)?.state).toBe("sleeping");
  });

  test("a dropped connection is left to the reconnect, which would put a VM connected meanwhile to sleep", async () => {
    const { fleet, store, provider, t3 } = watched();
    fleet.reconnectPausesMs = [50];
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    for (const socket of t3.sockets) socket.close();
    await until(() => !fleet.backend(vm.id));
    await fleet.watchRunning(soon());
    expect(provider.asked).toBe(0);
    await until(() => store.vm(vm.id)?.state === "ready");
  });

  test("a spent budget does not leave it running unseen", async () => {
    const { fleet, events, vm } = await timedOutWake();
    fleet.refusal = () => "VM Bridge reached this month's budget of $1.00.";
    await fleet.watchRunning(soon());
    await until(() => Boolean(fleet.backend(vm.id)));
    expect(events).toEqual(["wake"]);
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
    let onRecord: string[] = [];
    driver.deleteCheckpoint = async (checkpoint) => {
      events.push(`delete checkpoint ${checkpoint}`);
      onRecord = store.retiredSnapshots("boxd");
    };
    await fleet.ensure(vm.id);
    expect(events).toEqual(["create", "wake", "sleep", "wake", "delete checkpoint cp1"]);
    expect(store.vm(vm.id)).toMatchObject({ sandboxId: "sb2", checkpoint: null });
    // Until it is deleted, as VM Bridge may stop before.
    expect(onRecord).toEqual(["cp1"]);
    expect(store.retiredSnapshots("boxd")).toEqual([]);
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

  test("a sleep deletes the checkpoints it could not finish, and keeps the one it did", async () => {
    const { fleet, store, driver, events } = setup();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    const saves: Driver["sleep"] = async (_box, saved, saving) => {
      saving?.("cp1");
      saving?.("cp2");
      saved?.("cp2");
      return { checkpoint: "cp2" };
    };
    Object.assign(driver, { sleep: saves });
    await fleet.sleep(vm.id);
    await Bun.sleep(5);
    expect(events).toEqual(["create", "wake", "delete checkpoint cp1"]);
    expect(store.vm(vm.id)).toMatchObject({ checkpoint: "cp2" });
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
    const context = idleFleet();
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

  test("with every VM full, one created early takes the next thread, however often it is asked for", async () => {
    const { primary, turns, fleet, store, events, driver, box, placeThread } = await placed();
    fleet.createEarly("p1");
    expect(events).toEqual(["create", "wake"]);

    turns.set(primary, 4);
    const creating = gate();
    driver.create = async () => (events.push("create"), await creating.promise, box);
    fleet.createEarly("p1");
    fleet.createEarly("p1");
    // Sent before it is there.
    const placing = placeThread();
    await until(() => events.length === 3);
    creating.release();
    const { vmId, notice } = await placing;
    expect(notice).toBeNull();
    expect(vmId).not.toBe(primary);
    fleet.createEarly("p1");
    expect(events).toEqual(["create", "wake", "create", "wake"]);
    expect(store.project("p1")?.vms.map((entry) => entry.vmId)).toEqual([primary, vmId]);
  });

  test("one created early and not used sleeps once idle, and is woken early for a later thread", async () => {
    const { primary, turns, fleet, store, events, hub, t3, placeThread } = await placed();
    turns.set(primary, 4);
    fleet.createEarly("p1");
    await until(() => store.vms().length === 2 && store.vms().every((vm) => vm.state === "ready"));
    const early = store.vms().find((vm) => vm.id !== primary)!.id;
    expect(store.project("p1")?.vms).toHaveLength(1);
    expect(fleet.nextThreadVm("p1")).toBe(early);

    // The primary's threads keep it awake.
    const release = fleet.lease(primary);
    t3.state.shell = { threads: [] };
    await hub.sweep(Date.now() + 60_000);
    expect(store.vm(early)?.state).toBe("ready");
    await hub.sweep(Date.now() + 6 * 60_000);
    expect([store.vm(early)?.state, store.vm(primary)?.state]).toEqual(["sleeping", "ready"]);
    release();

    events.length = 0;
    fleet.createEarly("p1");
    expect(fleet.nextThreadVm("p1")).toBe(early);
    expect(await placeThread()).toEqual({ vmId: early, notice: null });
    expect(events).toEqual(["wake"]);
  });

  test("a VM that cannot be created early is not asked for again, by typing or by the thread, and leaves nothing behind", async () => {
    const { primary, turns, fleet, store, driver, events, placeThread } = await placed();
    turns.set(primary, 4);
    const creating = gate();
    driver.create = async () => {
      events.push("create");
      await creating.promise;
      throw new Error("Quota exceeded.");
    };
    events.length = 0;
    fleet.createEarly("p1");
    const placing = placeThread();
    creating.release();
    expect((await placing).vmId).toBe(primary);
    fleet.createEarly("p1");
    expect((await placeThread()).notice).not.toBeNull();
    expect(events).toEqual(["create"]);
    expect(store.vms().map((vm) => vm.id)).toEqual([primary]);
  });

  test("when the provider is down as a VM is created early, the thread still gets one on the next provider", async () => {
    const { primary, turns, fleet, store, settings, driver, box, events, placeThread } = await placed();
    settings.set("providers", ["boxd", "e2b"]);
    turns.set(primary, 4);
    const boxd = { ...driver, create: async () => (events.push("create"), Promise.reject(new SandboxError("boxd is down.", { provider: "boxd", code: "unavailable" }))) };
    const e2b = { ...driver, create: async () => (events.push("create elsewhere"), box) };
    fleet.driver = (provider) => (provider === "boxd" ? boxd : e2b) as unknown as Driver;
    events.length = 0;
    fleet.createEarly("p1");
    await until(() => store.vms().length === 1 && events.length === 1);
    await Bun.sleep(5);
    fleet.createEarly("p1");
    expect(events).toEqual(["create"]);
    const { vmId, notice } = await placeThread();
    expect(store.vm(vmId)?.provider).toBe("e2b");
    expect(notice).toContain("could not create a VM");
    expect(events.filter((event) => event.startsWith("create"))).toEqual(["create", "create", "create elsewhere"]);
  });

  test("nothing is created early with the budget spent, or on machines the user picked that are all in use", async () => {
    const { primary, turns, fleet, events } = await placed();
    turns.set(primary, 4);
    events.length = 0;
    const definition = providers.boxd;
    definition.machineCount = () => 1;
    try {
      fleet.createEarly("p1");
    } finally {
      delete definition.machineCount;
    }
    fleet.refusal = () => "VM Bridge reached this month's budget.";
    fleet.createEarly("p1");
    await Bun.sleep(10);
    expect(events).toEqual([]);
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

  test("a snapshot whose packages a new VM finds outdated is built again, unless a newer one replaced it meanwhile", async () => {
    for (const [createdAt, builds] of [[1, ["boxd acme/meteor true"]], [Date.now() + 60_000, []]] as const) {
      const { fleet, store, settings, box } = await withScript();
      const built: string[] = [];
      fleet.bases.rebuild = (provider, _size, _version, _retry, init, renew) => void built.push(`${provider} ${init?.repo} ${renew}`);
      const rests: string[] = [];
      fleet["fetchRest"] = async (_vmId, path) => rests.push(path) > 0;
      const run = box.run.bind(box);
      box.run = (async (command: string, options?: { stdin?: string }) => {
        const result = await run(command, options);
        return command.includes("git clone") ? { ...result, stdout: `${outdatedNote}\npartial\n` } : result;
      }) as typeof box.run;
      store.saveBase("boxd", fleet["defaultSize"]("boxd"), { snapshot: "snap1", stamp: "s", createdAt }, "acme/meteor");
      await fleet.place("p2");
      expect(built).toEqual([...builds]);
      // The clone says both, and the other branches still have to come.
      expect(rests).toEqual(["/workspace/meteor"]);
      // A repository without a setup script has no snapshot of its own to build.
      settings.set("repoRules", []);
      store.insertProject({ id: "p3", url: "https://github.com/acme/web.git", branch: null, title: "web", createdAt: 0 });
      await fleet.place("p3");
      expect(built).toEqual([...builds]);
    }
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

  test("a VM created for a launch that left meanwhile is still set up, so the idle sweep can put it to sleep", async () => {
    const { fleet, store, driver, box, events } = setup();
    fleet.onConnect = async () => {};
    store.insertProject({ id: "p1", url: "https://github.com/acme/app.git", branch: null, title: "app", createdAt: 0 });
    const creating = gate();
    driver.create = async () => (events.push("create"), await creating.promise, box);
    const leaving = new AbortController();
    const placement = fleet.placeThread("p1", { placed: () => {}, progress: () => {}, forOpenCode: true, leaving: leaving.signal });
    placement.catch(() => {});
    await until(() => events.includes("create"));
    leaving.abort();
    creating.release();
    await expect(placement).rejects.toThrow();
    await until(() => store.vms()[0]?.state === "ready");
    expect(store.vms()).toHaveLength(1);
  });

  test("a caller leaving a shared wake gets no VM, and OpenCode still starts early for the one who stays", async () => {
    const { fleet, driver, box, opencode, events } = setup();
    fleet.onConnect = async () => {};
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    await fleet.opencode(vm.id);
    await fleet.sleep(vm.id);
    await Bun.sleep(2);
    const starting = gate();
    driver.wake = async () => (events.push("wake"), await starting.promise, box);
    events.length = 0;
    const staying = fleet.machine(vm.id, undefined, new AbortController().signal);
    await until(() => events.includes("wake"));
    const person = new AbortController();
    const leaving = fleet.machine(vm.id, undefined, person.signal);
    person.abort();
    await expect(leaving).rejects.toThrow();
    // Gone before it even asked, as when it left during the step before.
    const gone = fleet.machine(vm.id, undefined, person.signal).then(
      () => "got the VM",
      () => "rejected",
    );
    starting.release();
    await staying;
    expect(await gone).toBe("rejected");
    await until(() => opencode.starts === 2);
  });

  test("a launch right after one that left shares its wake", async () => {
    const { primary, fleet, store, driver, box, events } = await placed();
    await fleet.sleep(primary);
    await Bun.sleep(2);
    const starting = gate();
    driver.wake = async () => (events.push("wake"), await starting.promise, box);
    events.length = 0;
    const launch = (leaving: AbortSignal) => fleet.placeThread("p1", { placed: () => {}, progress: () => {}, forOpenCode: true, leaving });
    const [first, second] = [new AbortController(), new AbortController()];
    const left = launch(first.signal);
    left.catch(() => {});
    await until(() => events.includes("wake"));
    first.abort();
    const placement = launch(second.signal);
    await expect(left).rejects.toThrow();
    await Bun.sleep(5);
    starting.release();
    expect((await placement).vmId).toBe(primary);
    await until(() => store.vm(primary)?.state === "ready");
    expect(events).toEqual(["wake"]);
  });

  test("a launch that leaves while its VM wakes does not go on to another VM", async () => {
    const { primary, turns, fleet, store, driver, box, events, placeThread } = await placed();
    turns.set(primary, 9);
    const second = (await placeThread()).vmId;
    expect(second).not.toBe(primary);
    await fleet.sleep(second);
    await Bun.sleep(2);
    const starting = gate();
    driver.wake = async () => (events.push("wake"), await starting.promise, box);
    events.length = 0;
    const leaving = new AbortController();
    const placement = fleet.placeThread("p1", { placed: () => {}, progress: () => {}, forOpenCode: true, leaving: leaving.signal });
    placement.catch(() => {});
    await until(() => events.includes("wake"));
    // Full by now, so the next choice would be a new VM.
    turns.set(second, 9);
    leaving.abort();
    starting.release();
    await expect(placement).rejects.toThrow();
    await until(() => store.vm(second)?.state === "sleeping");
    expect(events).toEqual(["wake", "sleep"]);
    expect(store.vms()).toHaveLength(2);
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

describe("setting up a new VM", () => {
  /** A project with no VM yet and one skill to copy. Each of its three slow steps waits for its gate, noted in `begun`. */
  function slow() {
    const context = setup();
    const { fleet, store, skills, box, order } = context;
    fleet.onConnect = async () => void order.push("connect");
    store.insertProject({ id: "p1", url: "https://github.com/acme/app.git", branch: null, title: "app", createdAt: 0 });
    skills.installUpload("review", [{ path: "SKILL.md", data: btoa("---\nname: review\ndescription: Reviews code\n---\n") }]);
    const begun: string[] = [];
    const gates = { clone: gate(), skills: gate(), t3: gate() };
    /** What each step does once its gate opens, instead of succeeding. */
    const fails: Partial<Record<keyof typeof gates, () => unknown>> = {};
    let stopped: AbortSignal | undefined;
    const run = box.run.bind(box);
    box.run = (async (command: string, options?: { stdin?: string; signal?: AbortSignal }) => {
      const step = command.includes("git clone") ? "clone" : command.includes("skills.mjs") ? "skills" : undefined;
      if (!step) return run(command, options);
      begun.push(step);
      if (step === "clone") stopped = options?.signal;
      const abort = Promise.withResolvers<never>();
      options?.signal?.addEventListener("abort", () => abort.reject(new Error("The command was aborted.")));
      await Promise.race([gates[step].promise, abort.promise]);
      return fails[step]?.() ?? run(command, options);
    }) as typeof box.run;
    const start = box.start.bind(box);
    box.start = (async (...input: Parameters<typeof box.start>) => {
      begun.push("t3");
      await gates.t3.promise;
      fails.t3?.();
      return start(...input);
    }) as typeof box.start;
    return { ...context, begun, gates, fails, cloneSignal: () => stopped };
  }

  test("clones the repository and copies skills while T3 starts, and is not used before all three are done", async () => {
    const { fleet, store, begun, gates, order } = slow();
    const steps: string[] = [];
    let placed = false;
    const placing = fleet.place("p1", (step) => steps.push(step)).then((vmId) => ((placed = true), vmId));
    await until(() => begun.length === 3);
    expect(begun.toSorted()).toEqual(["clone", "skills", "t3"]);

    // OpenCode's agents would run without the skills.
    const vmId = store.vms()[0]!.id;
    gates.t3.release();
    await until(() => order.includes("start"));
    expect(fleet.machineReady(vmId)).toBe(false);
    expect(order).not.toContain("connect");
    gates.skills.release();
    await until(() => Boolean(fleet.backend(vmId)));
    expect(order.indexOf("connect")).toBeGreaterThan(order.indexOf("skills"));

    expect(placed).toBe(false);
    expect(fleet.leased(vmId)).toBe(true);
    gates.clone.release();
    await placing;
    expect(store.project("p1")?.vms).toEqual([{ vmId, checkoutPath: "/workspace/app" }]);
    expect(fleet.leased(vmId)).toBe(false);
    expect(steps.slice(1)).toEqual([`Starting ${store.vm(vmId)!.name} on boxd`, "Cloning the repository", "Registering the project with T3"]);
  });

  test("a clone that fails is reported at once, while its VM goes on starting", async () => {
    const { fleet, store, gates, fails } = slow();
    fails.clone = () => ({ ...failed, stderr: "fatal: could not read Username for 'https://github.com'" });
    gates.clone.release();
    await expect(fleet.place("p1")).rejects.toThrow("The VM could not read this repository. Check GitHub access in the VM Bridge dashboard.");
    const vmId = store.vms()[0]!.id;
    expect(fleet.leased(vmId)).toBe(false);
    expect(store.project("p1")?.vms[0]?.checkoutPath).toBeNull();
    gates.skills.release();
    gates.t3.release();
    await until(() => store.vm(vmId)?.state === "ready");
  });

  test.each(["running", "done"])("T3 failing with the clone %s reports T3's failure and puts the VM back to sleep", async (clone) => {
    const { fleet, store, begun, gates, fails, events, calls, cloneSignal } = slow();
    fails.t3 = () => {
      throw new Error("T3 did not start.");
    };
    const steps: string[] = [];
    const placing = fleet.place("p1", (step) => steps.push(step));
    placing.catch(() => {});
    await until(() => begun.length === 3);
    if (clone === "done") {
      gates.clone.release();
      await until(() => steps.includes("Registering the project with T3"));
    }
    // The skills still going over are left to finish first.
    gates.t3.release();
    await Bun.sleep(10);
    expect(events).not.toContain("sleep");
    gates.skills.release();
    await expect(placing).rejects.toThrow("T3 did not start.");
    expect(cloneSignal()?.aborted).toBe(true);
    if (clone === "running") expect(calls.at(-1)).toStartWith("rm -rf -- '/workspace/.vmbridge/clone-");
    expect(events).toEqual(["create", "wake", "sleep"]);
    const [vm] = store.vms();
    expect(vm).toMatchObject({ state: "error", error: "T3 did not start." });
    expect(fleet.leased(vm!.id)).toBe(false);
  });

  test("skills that cannot be copied fail the wake, once T3 has started", async () => {
    const { fleet, store, gates, fails, events, server } = slow();
    fails.skills = () => failed;
    gates.skills.release();
    gates.clone.release();
    const placing = fleet.place("p1");
    placing.catch(() => {});
    await Bun.sleep(10);
    expect(events).not.toContain("sleep");
    gates.t3.release();
    await expect(placing).rejects.toThrow("failed (exit 1)");
    expect(server.starts).toBe(1);
    expect(events).toEqual(["create", "wake", "sleep"]);
    expect(fleet.machineReady(store.vms()[0]!.id)).toBe(false);
  });
});

describe("the branches a clone leaves for later", () => {
  const url = "https://github.com/acme/app.git";

  /**
   * A project whose clone brought one branch. The fetch of the rest waits for `rest`, unless the VM stops it. `named`
   * holds each other thing fetched first, answered with `answer`.
   */
  function partly() {
    const context = idleFleet();
    const { store, box, fleet, hub, traffic, t3 } = context;
    store.insertProject({ id: "p1", url, branch: null, title: "app", createdAt: 0 });
    const state = { rest: gate(), fails: false, rests: 0, answer: "", left: false, named: [] as string[] };
    const run = box.run.bind(box);
    box.run = (async (command: string, options?: { stdin?: string; signal?: AbortSignal }) => {
      const program = options?.stdin ?? command;
      if (program.includes("git clone")) return (state.left = true), ok("partial\n");
      if (program.includes("git pack-refs")) {
        state.rests++;
        await state.rest.promise;
        if (state.fails) return failed;
        return (state.left = false), ok();
      }
      const ref = /^ref='(.+)'$/m.exec(program)?.[1];
      if (ref) return state.named.push(ref), ok(state.answer);
      const result = await run(command, options);
      return program.includes("setup.sh") && state.left ? ok(`${result.stdout}\npartial ${btoa("app/.git/vmbridge-partial\n")}`) : result;
    }) as typeof box.run;
    const remote = { refs: async () => ({ refs: [{ name: "origin/feat/x" }], nextCursor: null, totalCount: 1 }) };
    const rpc = new Rpc(hub, new Clones(hub), remote as never, traffic, () => false);
    const sent = new Map<number, Wire>();
    const client: RpcClient = { clientId: "device", cancels: new Map(), open: () => true, send: (frame) => void sent.set(Number(frame.requestId ?? frame.id), frame.exit as Wire) };
    const request = async (id: number, tag: string, payload: Wire) => {
      await rpc.handle(client, { _tag: "Request", id, tag, payload });
      return sent.get(id);
    };
    const forwarded: string[] = [];
    t3.state.answer = (tag) => {
      forwarded.push(tag);
      return tag.toLowerCase().includes("subscribe") ? open : {};
    };
    let id = 0;
    const launch = (workspaceStrategy: Wire) => request(++id, "orchestration.launchThread", { commandId: `c${id}`, projectId: "p1", threadId: `t-${id}`, workspaceStrategy });
    return { ...context, state, request, forwarded, launch, launched: () => forwarded.filter((tag) => tag === "orchestration.launchThread").length };
  }

  test("come in the background, which keeps the VM awake until they are there", async () => {
    const { fleet, hub, state, events } = partly();
    const vmId = await fleet.place("p1");
    expect([state.rests, fleet.partialClone(vmId, "/workspace/app"), fleet.leased(vmId)]).toEqual([1, true, true]);
    await hub.sweep(Date.now() + 24 * 60 * 60_000);
    expect(events).not.toContain("sleep");
    state.rest.release();
    await until(() => !fleet.leased(vmId));
    expect(fleet.partialClone(vmId, "/workspace/app")).toBe(false);
    await hub.sweep(Date.now() + 24 * 60 * 60_000);
    expect(events).toContain("sleep");
  });

  test("a thread from one of them has it fetched first, before T3 is asked, and later ones ask for nothing", async () => {
    const { state, launch, launched } = partly();
    await launch({ type: "worktree", baseRef: "HEAD" });
    await until(() => launched() === 1);
    expect(state.named).toEqual([]);
    await launch({ type: "worktree", baseRef: "origin/feat/x" });
    await launch({ type: "worktree", baseRef: "v2", startFromOrigin: true });
    await until(() => launched() === 3);
    expect(state.named).toEqual(["origin/feat/x", "v2"]);

    state.answer = "wait";
    const waiting = launch({ type: "root", branch: "1a2b3c4" });
    await until(() => state.named.length === 3);
    await Bun.sleep(10);
    expect(launched()).toBe(3);
    state.rest.release();
    await waiting;
    await until(() => launched() === 4);
    await launch({ type: "worktree", baseRef: "origin/feat/y" });
    expect(state.named).toHaveLength(3);
  });

  test("a thread that needs them all fails when they cannot be fetched, and works once they can", async () => {
    const { state, launch, launched, recorded } = partly();
    state.fails = true;
    state.answer = "wait";
    state.rest.release();
    expect(JSON.stringify(await launch({ type: "worktree", baseRef: "1a2b3c4" }))).toContain("Could not fetch the repository's other branches.");
    expect([state.rests, launched()]).toEqual([2, 0]);
    expect(recorded.filter((event) => event.operation === "fetch other branches")).toHaveLength(2);
    state.fails = false;
    await launch({ type: "worktree", baseRef: "1a2b3c4" });
    await until(() => launched() === 1);
  });

  test("one cut short by a sleep goes on when the VM wakes, and by a restart of VM Bridge when it connects", async () => {
    const { fleet, newFleet, state } = partly();
    const vmId = await fleet.place("p1");
    state.fails = true;
    state.rest.release();
    await until(() => !fleet.leased(vmId));
    await fleet.sleep(vmId);
    await fleet.ensure(vmId);
    expect([state.rests, fleet.partialClone(vmId, "/workspace/app")]).toEqual([2, true]);
    fleet.close();

    state.fails = false;
    const next = newFleet();
    await next.ensure(vmId);
    await until(() => state.rests === 3 && !next.leased(vmId));
    expect(next.partialClone(vmId, "/workspace/app")).toBe(false);
    await next.sleep(vmId);
    await next.ensure(vmId);
    expect(state.rests).toBe(3);
  });

  test("the branch list comes from the remote until they are there, then from the VM", async () => {
    const { fleet, hub, state, request, forwarded } = partly();
    const vmId = await fleet.place("p1");
    const list = (id: number) => request(id, "vcs.listRefs", { cwd: projectRoot(hub.store.project("p1")!), limit: 50 });
    expect(JSON.stringify(await list(101))).toContain("origin/feat/x");
    expect(forwarded).not.toContain("vcs.listRefs");
    state.rest.release();
    await until(() => !fleet.partialClone(vmId, "/workspace/app"));
    await list(102);
    await until(() => forwarded.includes("vcs.listRefs"));
  });

  test("an OpenCode worktree fetches only the branch it starts from", async () => {
    const { fleet, state, box } = partly();
    const vmId = await fleet.place("p1");
    const programs: string[] = [];
    const run = box.run.bind(box);
    box.run = (async (command: string, options?: { stdin?: string }) => (programs.push(options?.stdin ?? ""), run(command, options))) as typeof box.run;
    await fleet.worktree(vmId, "p1", "feat/x");
    await fleet.worktree(vmId, "p1", null);
    expect(state.named).toEqual(["origin/feat/x", "origin/HEAD"]);
    expect(programs.filter((program) => program.includes("git worktree add"))).toHaveLength(2);
    for (const program of programs.filter((program) => program.includes("git worktree add"))) {
      expect(program).toContain("[ -e .git/vmbridge-partial ] || git fetch --quiet origin");
    }
  });
});

function idleFleet() {
  const context = setup();
  const hub = new Hub(context.store, context.settings, context.fleet, context.traffic, unmeasured);
  // Only the fleet's own lifecycle is under test here, not T3's streams.
  context.fleet.onConnect = async () => {};
  return { ...context, hub };
}

describe("Codex on a VM", () => {
  test("is reached through the VM's relay with the VM's own password, where OpenCode never ran", async () => {
    const { fleet, store, box, codex } = setup();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    expect(store.vm(vm.id)?.opencodePassword).toBeNull();
    await expect(fleet.codexSocket(vm.id)).rejects.toThrow("Codex does not run");
    expect(codex.starts).toBe(0);

    const asked: Headers[] = [];
    const relay = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request, server) => (asked.push(request.headers), server.upgrade(request) ? undefined : new Response(null, { status: 400 })),
      websocket: { message() {} },
    });
    servers.push(relay);
    const ports: number[] = [];
    box.preview = (async (port: number) => (ports.push(port), { url: `http://127.0.0.1:${relay.port}`, headers: { "x-provider": "key" } })) as typeof box.preview;
    await fleet.codex(vm.id);
    const socket = await fleet.codexSocket(vm.id);
    socket.close();
    const password = store.vm(vm.id)!.opencodePassword!;
    expect(ports).toEqual([devRelayPort]);
    expect(Object.fromEntries(asked[0]!)).toMatchObject({ authorization: `Bearer ${password}`, "x-provider": "key", [devRelayHeaders.port]: String(codexPort), [devRelayHeaders.password]: password });
  });

  test("holds its VM and its lock until it has started, even when the relay to it fails first", async () => {
    const { fleet, box, codex } = setup();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    const startGate = gate();
    codex.startGate = startGate;
    box.preview = async () => Promise.reject(new Error("No preview."));
    const first = fleet.codex(vm.id);
    first.catch(() => {});
    await until(() => codex.starts === 1);
    const second = fleet.codex(vm.id);
    second.catch(() => {});
    await Bun.sleep(20);
    expect(fleet.leased(vm.id)).toBe(true);
    expect(codex.starts).toBe(1);
    startGate.release();
    await expect(first).rejects.toThrow("No preview.");
    await expect(second).rejects.toThrow("No preview.");
    expect(codex.starts).toBe(2);
    expect(fleet.leased(vm.id)).toBe(false);
  });

  test("keeps its VM awake when T3 fails after it started", async () => {
    const { fleet, store, events } = setup();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    await fleet.sleep(vm.id);
    await Bun.sleep(2);
    const t3Answers = gate();
    fleet.onConnect = async () => {
      await t3Answers.promise;
      throw new Error("T3 sent something unexpected.");
    };
    const wake = fleet.ensure(vm.id);
    wake.catch(() => {});
    await fleet.machine(vm.id);
    await fleet.codex(vm.id);
    events.length = 0;
    t3Answers.release();
    await expect(wake).rejects.toThrow("T3 sent something unexpected.");
    expect(events).toEqual([]);
    expect(store.vm(vm.id)).toMatchObject({ state: "error" });
    expect(fleet.machineReady(vm.id)).toBe(true);
  });

  test.each(["busy", "used", "unreachable"])("a VM kept awake for it without T3 ever answering still sleeps once idle: %s", async (state) => {
    const { fleet, store, settings, hub, box, events, codex: server } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    await fleet.sleep(vm.id);
    await Bun.sleep(2);
    box.preview = async () => ({ url: "http://127.0.0.1:1", headers: {} });
    let codex: Promise<void> | undefined;
    fleet.once("prepared", () => (codex = fleet.codex(vm.id)));
    events.length = 0;
    await expect(fleet.ensure(vm.id)).rejects.toThrow();
    await codex;
    expect(store.vm(vm.id)).toMatchObject({ state: "error" });
    expect(events).toEqual(["wake"]);
    await hub.sweep(Date.now() + fleet.idleMinutes(vm.provider) * 60_000 - 1_000);
    expect(events).toEqual(["wake"]);
    const idleMs = fleet.idleMinutes(vm.provider) * 60_000;
    let now = Date.now() + idleMs + 1_000;
    if (state === "busy") {
      // A turn goes on after the app that started it is gone.
      server.answer = "busy";
      await hub.sweep(now);
      expect(events).toEqual(["wake"]);
      server.answer = "idle";
      await hub.sweep(now + idleMs - 1_000);
      expect(events).toEqual(["wake"]);
      now += idleMs;
    } else if (state === "used") {
      const { openCodeBusy } = fleet;
      fleet.openCodeBusy = async (id) => {
        const busy = await openCodeBusy.call(fleet, id);
        fleet.touch(id, now);
        return busy;
      };
      await hub.sweep(now);
      expect(events).toEqual(["wake"]);
      fleet.openCodeBusy = openCodeBusy;
      now += idleMs;
    } else {
      // Nobody can use it either, so it must not run on.
      box.run = (() => Promise.reject(new Error("The machine does not answer."))) as unknown as typeof box.run;
    }
    await hub.sweep(now);
    expect(events).toEqual(["wake", "sleep"]);
    hub.close();
  });

  test("keeps every worktree on the VM while a turn runs", async () => {
    const { fleet, store, codex } = setup();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    store.insertProject({ id: "p1", url: "https://github.com/acme/app.git", branch: null, title: "app", createdAt: 0 });
    store.addProjectVm("p1", vm.id);
    store.setCheckout("p1", vm.id, "/workspace/app");
    for (const answer of ["busy", "unknown"]) {
      codex.answer = answer;
      expect(await fleet.removeWorktree(vm.id, "p1", "ab12cd34", "codex")).toEqual({ removed: false });
    }
    codex.answer = "idle";
    expect(await fleet.removeWorktree(vm.id, "p1", "ab12cd34", "codex")).toEqual({ removed: true });
  });

  test("keeps a worktree with a conversation to go back to until it is old, whether VM Bridge noted the prompt or the VM has it", async () => {
    const { fleet, store, codex, claude } = setup();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    store.insertProject({ id: "p1", url: "https://github.com/acme/app.git", branch: null, title: "app", createdAt: 0 });
    store.addProjectVm("p1", vm.id);
    store.setCheckout("p1", vm.id, "/workspace/app");
    codex.answer = "idle";
    const remove = (agent: "codex" | "claude", options?: { prompted?: boolean; old?: boolean }) => fleet.removeWorktree(vm.id, "p1", "ab12cd34", agent, options);
    expect(await remove("codex", { prompted: true })).toEqual({ removed: false, branch: "fix/login" });
    expect(await remove("codex", { prompted: true, old: true })).toEqual({ removed: true });

    claude.prompt = { text: "why does it wake twice?", at: 1 };
    expect(await remove("claude")).toEqual({ removed: false, branch: "fix/login", prompt: "why does it wake twice?" });
    expect(await remove("claude", { old: true })).toMatchObject({ removed: true });
    claude.prompt = null;
    expect(await remove("claude")).toEqual({ removed: true });
  });
});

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

describe("picking the VM for a project", () => {
  const gb = 2 ** 30;
  const prices = { "2x4": 0.015, "4x8": 0.03, "8x16": 0.06, "16x32": 0.12 };
  const market = {
    providers: [
      { id: "modal", name: "Modal", hourly: { "4x8": 0.2, "8x16": 0.4 } },
      { id: "orble", name: "Orble", hourly: prices },
    ],
    builds: {},
  };
  /** E2B by default, with Daytona, and Orble and Modal behind ComputeSDK. By price and speed: Orble, Modal, Daytona, E2B. */
  function picking() {
    const context = setup();
    const { settings, store, fleet, driver, box, events } = context;
    settings.set("providers", ["e2b", "daytona", "computesdk"]);
    settings.set("defaultProvider", "e2b");
    settings.set("pickVms", true);
    fleet.onConnect = async () => {};
    store.insertProject({ id: "p1", url: "https://github.com/acme/app.git", branch: null, title: "app", createdAt: 0 });
    store.insertProject({ id: "p2", url: "https://github.com/acme/web.git", branch: null, title: "web", createdAt: 0 });
    /** Where creates and wakes fail, as "create Orble" and "wake 8x16". */
    const broken = new Set<string>();
    let restored = 1;
    const act = async (action: string, where: string, size: string, checkpoint?: string | null) => {
      events.push(`${action} ${where} ${size}`);
      if (broken.has(`${action} ${where}`) || broken.has(`${action} ${size}`)) throw new Error("No room.");
      // A VM restored from a snapshot is a new sandbox.
      return checkpoint ? (Object.create(box, { id: { value: `sb${++restored}` } }) as Box) : box;
    };
    fleet.driver = ((provider: ProviderId) => ({
      ...driver,
      id: provider,
      create: ({ at, size }: CreateVm) => act("create", at ?? provider, size.id),
      wake: ({ size, checkpoint }: WakeVm) => act("wake", provider, size.id, checkpoint),
      ...(provider === "computesdk" && { market: async () => market, resizes: () => true }),
    })) as unknown as Fleet["driver"];
    const placeThread = async (message?: string) => {
      const placed = await fleet.placeThread("p1", { message, placed: () => {}, progress: () => {} });
      return { ...placed, vm: store.vm(placed.vmId)! };
    };
    return { ...context, broken, placeThread };
  }

  test("off, the default provider and size are used", async () => {
    const { settings, fleet, store, events } = picking();
    settings.set("pickVms", false);
    const vm = store.vm(await fleet.place("p1"));
    expect(events).toEqual(["create e2b 4x4", "wake e2b 4x4"]);
    expect(vm).toMatchObject({ machine: null, reason: null });
  });

  test("on, the best of every provider is used, and the VM says why", async () => {
    const { fleet, store, events } = picking();
    const vm = store.vm(await fleet.place("p1"));
    expect(events).toEqual(["create orble 4x8", "wake computesdk 4x8"]);
    expect(vm).toMatchObject({ provider: "computesdk", machine: "Orble", size: "4x8", reason: "Best mix of price and speed of 4 providers, at $0.030 an hour." });
  });

  test("when the best cannot start a VM the next one is used, and it is not asked first again after two failures", async () => {
    const { fleet, store, broken, events } = picking();
    broken.add("create orble");
    const first = store.vm(await fleet.place("p1"))!;
    expect(first).toMatchObject({ machine: "Modal", reason: "Next best mix of price and speed of 4 providers, at $0.20 an hour." });
    expect(store.vms()).toHaveLength(1);

    await fleet.createAny(store.project("p1"));
    events.length = 0;
    await fleet.createAny(store.project("p1"));
    expect(events[0]).toBe("create modal 4x8");
  });

  test("a VM that does not come up is deleted, and the next provider is used", async () => {
    const { fleet, store, broken, events } = picking();
    broken.add("wake computesdk");
    const vm = store.vm(await fleet.place("p1"));
    expect(vm).toMatchObject({ provider: "daytona", state: "ready" });
    expect(events).toEqual(["create orble 4x8", "wake computesdk 4x8", "destroy sb1", "create modal 4x8", "wake computesdk 4x8", "destroy sb1", "create daytona 2x4", "wake daytona 2x4"]);
    expect(store.vms()).toHaveLength(1);
  });

  test("when ComputeSDK's prices cannot be read, the others are compared without it", async () => {
    const { fleet, events } = picking();
    const { driver } = fleet;
    fleet.driver = (provider) => ({ ...driver(provider), ...(provider === "computesdk" && { market: () => Promise.reject(new Error("Down.")) }) });
    await fleet.place("p1");
    expect(events[0]).toBe("create daytona 2x4");
  });

  test("a repository rule wins", async () => {
    const { fleet, settings, events } = picking();
    settings.set("repoRules", [
      { repo: "acme/app", provider: "e2b", size: null },
      { repo: "acme/web", provider: null, size: "16x32" },
    ]);
    await fleet.place("p1");
    await fleet.place("p2");
    expect(events.filter((event) => event.startsWith("create"))).toEqual(["create e2b 4x4", "create orble 16x32"]);
  });

  test("a project seen using more memory gets a bigger VM", async () => {
    const { fleet, store, events } = picking();
    store.recordMemory("p1", 7 * gb);
    const vm = store.vm(await fleet.place("p1"));
    expect(events[0]).toBe("create orble 8x16");
    expect(vm?.reason).toBe("Best mix of price and speed of 4 providers, at $0.060 an hour. This project has used up to 7.0 GB of memory.");
  });

  test("a VM another project is on is shared when it has the memory, wherever it is", async () => {
    const { fleet, store } = picking();
    const small = (await fleet.create({ provider: "e2b", size: "2x2" })).id;
    const big = (await fleet.create({ provider: "daytona", size: "4x8" })).id;
    expect(await fleet.place("p1")).toBe(big);
    store.recordMemory("p2", 10 * gb);
    expect([small, big]).not.toContain(await fleet.place("p2"));
  });

  test("a message can ask for a machine, which the project's other VMs do not count as", async () => {
    const { placeThread, events } = picking();
    const usual = await placeThread("Fix the login page");
    expect(usual.vm.machine).toBe("Orble");

    const modal = await placeThread("Run this on Modal. Fix the login page.");
    expect(modal).toMatchObject({ notice: null, vm: { machine: "Modal", size: "4x8", reason: "You asked for this machine." } });
    const big = await placeThread("Use 16 GB");
    expect(big).toMatchObject({ notice: null, vm: { machine: "Orble", size: "8x16" } });
    expect((await placeThread("Run this on Modal")).vmId).toBe(modal.vmId);
    expect(events.filter((event) => event.startsWith("create"))).toHaveLength(3);
  });

  test("a machine nobody has, or that cannot start, gives a usual one, and the thread says so", async () => {
    const { placeThread, broken, store } = picking();
    const notice = "The machine you asked for was not available, so this thread runs on a usual one.";
    broken.add("wake daytona");
    // Before the project has a VM, and after.
    const first = await placeThread("Run this on Daytona");
    expect(first).toMatchObject({ notice, vm: { machine: "Orble" } });
    expect(store.vms()).toHaveLength(1);
    broken.add("create modal");
    expect(await placeThread("Run this on Modal")).toMatchObject({ notice, vmId: first.vmId });
    expect(await placeThread("Use 512 GB")).toMatchObject({ notice, vmId: first.vmId });
    expect(store.vms()).toHaveLength(1);
  });

  test("a sleeping VM wakes with more memory once its project needs it, and at its own size when that fails", async () => {
    const { fleet, store, driver, events, broken } = picking();
    driver.sleep = async () => ({ checkpoint: "cp1" });
    const vmId = await fleet.place("p1");
    const wake = async () => {
      await fleet.sleep(vmId);
      events.length = 0;
      await fleet.ensure(vmId);
      return [store.vm(vmId)?.size, ...events.filter((event) => event.startsWith("wake"))];
    };
    expect(await wake()).toEqual(["4x8", "wake computesdk 4x8"]);

    store.recordMemory("p1", 7.5 * gb);
    broken.add("wake 8x16");
    expect(await wake()).toEqual(["4x8", "wake computesdk 8x16", "wake computesdk 4x8"]);
    // Not tried on every wake.
    expect(await wake()).toEqual(["4x8", "wake computesdk 4x8"]);
  });

  test("a VM never wakes smaller", async () => {
    const { fleet, store, driver } = picking();
    driver.sleep = async () => ({ checkpoint: "cp1" });
    store.recordMemory("p1", 10 * gb);
    const vmId = await fleet.place("p1");
    expect(store.vm(vmId)?.size).toBe("8x16");
    store.db.run("UPDATE project_memory SET peak_bytes = ?", gb);
    await fleet.sleep(vmId);
    await fleet.ensure(vmId);
    expect(store.vm(vmId)?.size).toBe("8x16");
  });

  test("an agent that asks for more memory goes on with more of it, once per request", async () => {
    const { fleet, store, settings, traffic, driver, box, events } = picking();
    const total = 7.7 * gb;
    const stats = { get: () => ({ memory: { used: gb, total } }), lastDisk: () => null } as unknown as Stats;
    const hub = new Hub(store, settings, fleet, traffic, stats);
    fleet.onConnect = async () => {};
    driver.sleep = async () => ({ checkpoint: "cp1" });
    const vmId = await fleet.place("p1");
    expect(fleet.skillState(store.vm(vmId)!).skills.map((skill) => skill.name)).toContain("vmbridge-memory");

    const { run } = box;
    let asked = true;
    box.run = ((command, options) => {
      if (command !== `rm ${needMemoryPath}`) return run(command, options);
      const removed = asked;
      asked = false;
      return Promise.resolve(removed ? ok() : failed);
    }) as typeof box.run;
    events.length = 0;
    fleet.emit("wantsMemory", vmId);
    fleet.emit("wantsMemory", vmId);
    await until(() => store.vm(vmId)?.size === "8x16" && Boolean(fleet.backend(vmId)));
    expect(events.filter((event) => event.startsWith("wake"))).toEqual(["wake computesdk 8x16"]);
    expect(store.vm(vmId)?.reason).toBe("Moved up to 16 GB because its project needed more memory.");
    hub.close();
  });
});

test("where it depends on the sleep, a running OpenCode is looked for after a pause, but not after a wake from a checkpoint", async () => {
  const { fleet, driver, box } = setup();
  Object.assign(driver, { keepsMemory: (checkpoint: string | null) => checkpoint === null });
  let looked: boolean | undefined;
  const run = box.run.bind(box);
  box.run = (async (command: string, options?: { stdin?: string }) => {
    if (options?.stdin?.includes("Starting OpenCode") || options?.stdin?.includes("opencode/server.log")) looked = !options.stdin.includes("state=down");
    return run(command, options);
  }) as unknown as Box["run"];
  const vm = await fleet.create();
  await fleet.ensure(vm.id);
  await fleet.opencode(vm.id);
  const lookedAfter = async (slept: { checkpoint?: string }) => {
    driver.sleep = async () => slept;
    await fleet.sleep(vm.id);
    await fleet.ensure(vm.id);
    await fleet.opencode(vm.id);
    return looked;
  };
  expect(await lookedAfter({})).toBe(true);
  expect(await lookedAfter({ checkpoint: "saved" })).toBe(false);
});

describe("a VM its provider soon deletes", () => {
  /** An awake VM that is due for a new machine until it gets one, or until `hopeless`. */
  async function endingVm() {
    const context = idleFleet();
    const { fleet, driver, box, events, hub } = context;
    const state = { hopeless: false };
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    const notices: string[] = [];
    fleet.on("notice", ({ title }) => void notices.push(title));
    Object.assign(driver, {
      ending: async ({ id }: Box) => id === "sb1" && !state.hopeless,
      wake: async ({ checkpoint }: { checkpoint: string | null }) => (events.push("wake"), checkpoint ? { ...box, id: "sb2" } : box),
    });
    driver.sleep = async () => (events.push("sleep"), { checkpoint: "saved" });
    events.length = 0;
    return { ...context, vm, state, notices, sweep: () => hub.sweep() };
  }

  test("is moved to a new machine once, whatever runs in its terminals, without holding up the sweep", async () => {
    const { fleet, store, driver, events, opencode, vm, sweep, notices } = await endingVm();
    await fleet.opencode(vm.id);
    const due = Date.now() + 60 * 60_000;
    opencode.schedule = String(due);
    const release = fleet.lease(vm.id);
    const saving = gate();
    driver.sleep = async () => {
      events.push("sleep");
      await saving.promise;
      return { checkpoint: "saved" };
    };
    await sweep();
    await until(() => events.includes("sleep"));
    await sweep();
    saving.release();
    await until(() => store.vm(vm.id)?.state === "ready");
    await sweep();
    expect(events).toEqual(["sleep", "wake", "delete checkpoint saved"]);
    expect(store.vm(vm.id)).toMatchObject({ sandboxId: "sb2", checkpoint: null });
    // OpenCode is not started again by the move, so its next automation must be known.
    expect(store.snapshot(vm.id, "opencode_due")).toBe(due);
    expect(notices).toEqual([]);
    release();
  });

  test("stays asleep when it could only be paused, as awake it would be as close to its end", async () => {
    const { hub, store, t3, driver, events, vm, sweep, notices } = await endingVm();
    store.insertProject({ id: "p1", url: "https://github.com/acme/app.git", branch: null, title: "app", createdAt: 0 });
    store.addProjectVm("p1", vm.id);
    store.setCheckout("p1", vm.id, "/workspace/app");
    t3.state.answer = (tag) => (tag === "vcs.listRefs" ? { refs: [{ name: "main" }, { name: "hand-made" }] } : null);
    driver.sleep = async () => (events.push("sleep"), {});
    await sweep();
    await until(() => notices.length > 0);
    expect(notices).toEqual([`${vm.name} is paused`]);
    expect(events).toEqual(["sleep"]);
    expect(store.vm(vm.id)?.state).toBe("sleeping");
    expect(await hub.localBranches("p1", vm.id)).toEqual(new Set(["main", "hand-made"]));
  });

  test("stays asleep when it was put to sleep from the dashboard meanwhile", async () => {
    const { fleet, hub, store, events, vm, sweep } = await endingVm();
    hub.saveBeforeSleep = async () => void (await fleet.sleep(vm.id));
    await sweep();
    await until(() => store.vm(vm.id)?.checkpoint === "saved");
    await Bun.sleep(20);
    expect(events).toEqual(["sleep"]);
    expect(store.vm(vm.id)?.state).toBe("sleeping");
  });

  test("goes on running when it cannot be saved, and a notice says to push its work", async () => {
    const { fleet, driver, events, vm, state, sweep, notices } = await endingVm();
    driver.sleep = async () => {
      events.push("sleep");
      state.hopeless = true;
      throw new Error("Could not save the files.");
    };
    await sweep();
    await until(() => notices.length > 0);
    expect(notices).toEqual([`boxd deletes ${vm.name} in a few minutes`]);
    expect(events).toEqual(["sleep", "wake"]);
    expect(fleet.backend(vm.id)).toBeDefined();
  });
});

describe("idle sleep", () => {
  const later = () => Date.now() + 24 * 60 * 60_000;

  test("comes after the provider's own minutes, or the ones Settings has for it", async () => {
    const minute = 60_000;
    const cases = [
      { provider: "boxd", saved: {}, minutes: 5 },
      { provider: "boat", saved: { boxd: 7 }, minutes: 30 },
      { provider: "boat", saved: { boat: 12 }, minutes: 12 },
    ] as const;
    for (const { provider, saved, minutes } of cases) {
      const { fleet, hub, store, settings, recorded, events } = idleFleet();
      settings.set("providers", ["boxd", "boat"]);
      settings.set("providerIdleMinutes", saved);
      const vm = await fleet.create({ provider });
      await fleet.ensure(vm.id);
      const active = store.vm(vm.id)!.lastActivityAt!;
      await hub.sweep(active + minutes * minute - 1);
      expect(events).toEqual(["create", "wake"]);
      await hub.sweep(active + minutes * minute);
      expect(events).toEqual(["create", "wake", "sleep"]);
      expect(recorded.map((event) => event.operation)).toContain(`Idle ${minutes} min, sleeping VM`);
    }
  });

  test("of a failed VM that may still run waits as long", async () => {
    const { fleet, hub, store, settings, driver, events } = idleFleet();
    settings.set("providers", ["boxd", "boat"]);
    const vm = await fleet.create({ provider: "boat" });
    await fleet.ensure(vm.id);
    const active = store.vm(vm.id)!.lastActivityAt!;
    driver.sleep = async () => {
      events.push("sleep failed");
      throw new Error("Boat is down.");
    };
    await fleet.sleep(vm.id).catch(() => {});
    expect(store.vm(vm.id)?.state).toBe("error");
    await hub.sweep(active + 29 * 60_000);
    expect(events).toEqual(["create", "wake", "sleep failed"]);
    await hub.sweep(active + 31 * 60_000);
    expect(events).toEqual(["create", "wake", "sleep failed", "sleep failed"]);
  });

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

  test("is dropped when a prompt comes while the VM is asked whether an agent is at work", async () => {
    const { fleet, hub, opencode, events } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    await fleet.opencode(vm.id);
    opencode.activityGate = gate();
    events.length = 0;
    const asked = Promise.withResolvers<void>();
    const { openCodeBusy } = fleet;
    fleet.openCodeBusy = (id) => {
      asked.resolve();
      return openCodeBusy.call(fleet, id);
    };
    await Bun.sleep(2);
    const swept = hub.sweep(later());
    await asked.promise;
    fleet.touch(vm.id);
    opencode.activityGate.release();
    await swept;
    expect(events).toEqual([]);
    expect(fleet.backend(vm.id)).toBeDefined();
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

  test("waits while a turn runs in `vb codex`, or while Codex cannot say, and goes ahead once it is idle", async () => {
    const { fleet, hub, events, codex } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    const day = 24 * 60 * 60_000;
    for (const [days, answer] of ["busy", "unknown", ""].entries()) {
      codex.answer = answer;
      await hub.sweep(later() + days * day);
      expect(events).toEqual(["create", "wake"]);
    }
    codex.answer = "idle";
    await hub.sweep(later() + 4 * day);
    expect(events).toEqual(["create", "wake", "sleep"]);
  });

  test("waits while Claude Code works in vb's terminal, whose worktree stays as long as it is open", async () => {
    const { fleet, hub, store, events, claude } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    store.insertProject({ id: "p1", url: "https://github.com/acme/app.git", branch: null, title: "app", createdAt: 0 });
    store.addProjectVm("p1", vm.id);
    store.setCheckout("p1", vm.id, "/workspace/app");
    claude.open = claude.busy = true;
    const first = later();
    await hub.sweep(first);
    expect(events).toEqual(["create", "wake"]);
    expect(await fleet.removeWorktree(vm.id, "p1", "ab12cd34", "claude")).toEqual({ removed: false });

    // At its prompt it does not hold the VM, but its worktree is still in use.
    claude.busy = false;
    expect(await fleet.removeWorktree(vm.id, "p1", "ab12cd34", "claude")).toEqual({ removed: false });
    await hub.sweep(first + 24 * 60 * 60_000);
    expect(events).toEqual(["create", "wake", "sleep"]);

    // Left while it was starting, with its first commands still running.
    claude.open = false;
    claude.busy = true;
    await fleet.ensure(vm.id);
    expect(await fleet.removeWorktree(vm.id, "p1", "ab12cd34", "claude")).toEqual({ removed: true });
  });

  test("notes the last prompt and branch of each session on the way, for the resume list, and sleeps all the same", async () => {
    const { fleet, hub, store, events, claude, worktrees } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    store.insertProject({ id: "p1", url: "https://github.com/acme/app.git", branch: null, title: "app", createdAt: 0 });
    store.addProjectVm("p1", vm.id);
    store.setCheckout("p1", vm.id, "/workspace/app");
    store.addOpenCodeWorktree({ projectId: "p1", vmId: vm.id, agent: "claude", name: "ab12cd34", branch: "claude/ab12cd34", base: "main" }, 1);
    worktrees.list = "ab12cd34\tfix/login\t1\n";
    claude.prompt = { text: "fix the\n login", at: 5 };
    await hub.sweep(later());
    expect(events).toEqual(["create", "wake", "sleep"]);
    expect(store.openCodeWorktrees("p1")).toMatchObject([{ branch: "fix/login", lastPrompt: "fix the login", lastUsedAt: 5, unused: 0 }]);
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
    // The attempt is noted as failed just after the VM is.
    await Bun.sleep(1);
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

  describe("asked for on the dashboard", () => {
    const thread = (over: Wire) => ({ id: "t1", title: "Fix the cart", status: "idle", ...over });
    const awake = async () => {
      const context = idleFleet();
      const vm = await context.fleet.create();
      await context.fleet.ensure(vm.id);
      const runs = (over: Wire) => void (context.t3.state.shell.threads = [thread(over)]);
      const deps = { store: context.store, hub: context.hub, openCodeSessions: { get: () => [] }, commands: { on: () => [] } };
      return { ...context, id: vm.id, runs, sleep: () => sleepUnlessRunning(deps, vm.id), whenDone: () => sleepWhenDone(deps, vm.id) };
    };

    test("goes ahead on an idle VM and names what runs on any other, whatever the dashboard last heard", async () => {
      const { fleet, events, opencode, runs, id, sleep } = await awake();
      const refused = async (...running: string[]) => {
        expect(await sleep()).toEqual(running);
        expect(fleet.backend(id)).toBeDefined();
      };
      runs({ status: "running" });
      await refused("Fix the cart");
      runs({ status: "completed", pendingBackgroundTasks: [{ id: "b1" }] });
      await refused("Fix the cart");
      runs({});
      const release = fleet.lease(id);
      await refused("A command or request");
      release();
      await fleet.opencode(id);
      opencode.busy = true;
      await refused("OpenCode");
      opencode.busy = false;
      expect(await sleep()).toEqual([]);
      expect(events).toEqual(["create", "wake", "sleep"]);
    });

    test("is refused when an agent starts while the threads are being saved", async () => {
      const { hub, t3, events, runs, sleep } = await awake();
      hub.saveBeforeSleep = async () => runs({ status: "running" });
      expect(await sleep()).toEqual(["Fix the cart"]);
      expect(events).toEqual(["create", "wake"]);
      expect(t3.sockets.size).toBe(1);
    });

    test("when done, waits for the work and its background tasks, then sleeps without the idle minutes", async () => {
      const { hub, store, events, runs, id, whenDone } = await awake();
      runs({ status: "running" });
      expect(await whenDone()).toEqual([]);
      expect(store.vm(id)?.sleepWhenDone).toBe(true);
      await hub.sweep();
      runs({ status: "completed", pendingBackgroundTasks: [{ id: "b1" }] });
      await hub.sweep();
      expect(events).toEqual(["create", "wake"]);
      runs({ status: "completed" });
      await hub.sweep();
      expect(events).toEqual(["create", "wake", "sleep"]);
      // Once: after the next wake it idles as any other.
      expect(store.vm(id)).toMatchObject({ state: "sleeping", sleepWhenDone: false });
    });

    test("when done, sleeps at once with nothing running, and not at all once taken back", async () => {
      const { hub, store, events, runs, id, whenDone } = await awake();
      runs({ status: "running" });
      await whenDone();
      store.updateVm(id, { sleepWhenDone: false });
      runs({ status: "completed" });
      await hub.sweep();
      expect(events).toEqual(["create", "wake"]);
      expect(await whenDone()).toEqual([]);
      expect(events).toEqual(["create", "wake", "sleep"]);
    });

    test("a failed VM is refused while its last thread ran, as nobody can tell when it is done", async () => {
      const { hub, fleet, store, id, whenDone } = await awake();
      hub.vmThreads = () => [thread({ status: "running" })];
      fleet.backend = () => undefined;
      store.updateVm(id, { state: "error" });
      expect(await whenDone()).toEqual(["Fix the cart"]);
      expect(store.vm(id)?.sleepWhenDone).toBe(false);
    });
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
    opencode.answer = "down";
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
    await until(() => store.snapshot(vm.id, "opencode_due") === null && store.vm(vm.id)?.state === "ready" && opencode.starts > 0);
    expect(events).toContain("wake");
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
  const later = () => Date.now() + 24 * 60 * 60_000;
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

  test("an idle VM moves to the new T3 once its idle time is up, just before it sleeps, and wakes on it at once", async () => {
    const { fleet, hub, store, server, events, order, t3Install, vm, before } = await awakeBehind();
    expect(fleet.t3Update(store.vm(vm.id)!)).toEqual({ version: "1.0.1", installing: false });

    // Its user may be about to write the next message.
    await hub.sweep();
    expect([t3Install.installs, server.restarts]).toEqual([1, 0]);
    expect(fleet.backend(vm.id)).toBe(before);

    await hub.sweep(later());
    expect(t3Install).toMatchObject({ version: "1.0.1", installs: 2 });
    expect(order.at(-1)).toBe("restart");
    expect(events).toEqual(["create", "wake", "sleep"]);
    expect(store.vm(vm.id)).toMatchObject({ t3Version: "1.0.1", state: "sleeping" });
    expect(fleet.t3Update(store.vm(vm.id)!)).toBeNull();

    await fleet.ensure(vm.id);
    expect([t3Install.installs, server.starts, server.restarts]).toEqual([2, 1, 1]);
  });

  test("a VM with a thread running neither updates nor sleeps", async () => {
    const { fleet, hub, server, events, t3, t3Install, vm, before } = await awakeBehind();
    t3.state.shell = working;
    await hub.sweep(later());
    expect([t3Install.installs, server.restarts]).toEqual([1, 0]);
    expect(fleet.backend(vm.id)).toBe(before);
    expect(events).not.toContain("sleep");
  });

  test("a thread that starts while the new T3 installs stops the restart and the sleep", async () => {
    const { hub, store, server, events, t3, t3Install, vm } = await awakeBehind();
    const answer = t3.state;
    let reads = 0;
    // Idle when the sweep and the update look first, busy once the install is done.
    const shell = () => (++reads > 2 ? working : idle);
    Object.defineProperty(answer, "shell", { get: shell, configurable: true });
    await hub.sweep(later());
    expect([t3Install.version, server.restarts]).toEqual(["1.0.1", 0]);
    expect(store.vm(vm.id)).toMatchObject({ t3Version: "1.0.0", state: "ready" });
    expect(events).not.toContain("sleep");

    Object.defineProperty(answer, "shell", { value: idle, writable: true, configurable: true });
    await hub.sweep(later());
    // Installed already, so it only restarts.
    expect([t3Install.installs, server.restarts]).toEqual([2, 1]);
    expect(store.vm(vm.id)).toMatchObject({ t3Version: "1.0.1", state: "sleeping" });
  });

  test("a VM used while it updates stays awake for another idle period", async () => {
    const { fleet, hub, store, box, events, vm } = await awakeBehind();
    const run = box.run.bind(box);
    box.run = (async (command: string, options?: { stdin?: string }) => {
      // As a device opening one of its threads.
      if (options?.stdin?.includes("setup.sh")) fleet.touch(vm.id, Date.now() + 1);
      return run(command, options);
    }) as typeof box.run;
    await hub.sweep(later());
    expect(store.vm(vm.id)).toMatchObject({ t3Version: "1.0.1", state: "ready" });
    expect(events).not.toContain("sleep");
  });

  test("a failed install does not keep the VM awake, nor is it tried before every sleep", async () => {
    const { fleet, hub, store, server, recorded, t3Install, vm } = await awakeBehind();
    t3Install.fail = true;
    for (let i = 0; i < 2; i++) {
      await hub.sweep(later());
      expect(store.vm(vm.id)).toMatchObject({ t3Version: "1.0.0", state: "sleeping" });
      await fleet.ensure(vm.id);
    }
    expect(server.restarts).toBe(0);
    expect(recorded.filter((event) => event.operation === "install T3 1.0.1")).toHaveLength(1);
    expect(fleet.t3Update(store.vm(vm.id)!)).toBeNull();
  });

  test("a new T3 that does not come up leaves the VM to sleep, and to wake on the T3 it had", async () => {
    const { fleet, hub, store, server, events, t3Install, vm } = await awakeBehind();
    fleet.onConnect = async () => {
      if (t3Install.version === "1.0.1") throw new Error("T3 sent something unexpected.");
    };
    await hub.sweep(later());
    expect(store.vm(vm.id)?.state).toBe("error");
    await hub.sweep(later());
    expect(store.vm(vm.id)?.state).toBe("sleeping");
    expect(events).toEqual(["create", "wake", "sleep"]);

    await Bun.sleep(2);
    await fleet.ensure(vm.id);
    expect(store.vm(vm.id)).toMatchObject({ t3Version: "1.0.0", state: "ready" });
    const { restarts } = server;
    await hub.sweep(later());
    expect(store.vm(vm.id)?.state).toBe("sleeping");
    expect(server.restarts).toBe(restarts);
  });

  /** A VM asleep on T3 1.0.0, after the version VMs should run moved to 1.0.1. */
  async function asleepBehind(style = "pause") {
    const context = idleFleet();
    const { fleet, driver, events, server, settings } = context;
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
    await Bun.sleep(2);
    return { ...context, vm };
  }

  test.each(["pause", "stop"])("a VM that sleeps by %s wakes on the T3 it has, and updates before it next sleeps", async (style) => {
    const { fleet, hub, store, server, t3Install, vm } = await asleepBehind(style);
    await fleet.ensure(vm.id);
    expect(store.vm(vm.id)?.t3Version).toBe("1.0.0");
    expect([t3Install.installs, server.starts, server.restarts]).toEqual([1, style === "pause" ? 1 : 2, 0]);
    expect(fleet.t3Update(store.vm(vm.id)!)).toEqual({ version: "1.0.1", installing: false });

    await hub.sweep(later());
    expect(store.vm(vm.id)).toMatchObject({ t3Version: "1.0.1", state: "sleeping" });
  });

  test.each(["pause", "stop"])("a T3 too old for this VM Bridge to talk to updates as its VM wakes (%s)", async (style) => {
    const { fleet, store, t3Install, vm } = await asleepBehind(style);
    t3Install.speaks = (version) => (version === "1.0.0" ? 1 : 2);
    await fleet.ensure(vm.id);
    expect(store.vm(vm.id)).toMatchObject({ t3Version: "1.0.1", state: "ready" });
    expect(t3Install.installs).toBe(2);
  });

  test("a T3 too old for this VM Bridge is left alone on a VM that kept running, where agents may work", async () => {
    const { fleet, newFleet, settings, store, server, t3Install } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    settings.set("t3Version", "1.0.1");
    t3Install.speaks = (version) => (version === "1.0.0" ? 1 : 2);
    fleet.close();
    await expect(newFleet().ensure(vm.id)).rejects.toThrow("VM Bridge supports 2.");
    expect([t3Install.installs, server.restarts]).toEqual([1, 0]);
    expect(store.vm(vm.id)?.state).toBe("error");
  });
});

describe("T3 on a VM, from the dashboard", () => {
  test("restarts it when asked with the VM ready again after, and leaves OpenCode running", async () => {
    const { fleet, store, server, opencode, events, recorded } = idleFleet();
    const vm = await fleet.create();
    await expect(fleet.restartNow(vm.id)).rejects.toThrow("not awake");
    await fleet.ensure(vm.id);
    await fleet.opencode(vm.id);
    const before = fleet.backend(vm.id);
    const states: (string | undefined)[] = [];
    fleet.on("changed", () => states.push(store.vm(vm.id)?.state));
    await fleet.restartNow(vm.id);
    expect(server.restarts).toBe(1);
    expect(opencode.stops).toBe(0);
    expect(fleet.backend(vm.id)).not.toBe(before);
    // Starting rather than asleep or failed, so open threads wait for it.
    expect([...new Set(states)]).toEqual(["starting", "ready"]);
    expect(events).toEqual(["create", "wake"]);
    expect(recorded.filter((event) => event.operation === "restart T3")).toMatchObject([{ status: "ok" }]);
  });

  test("a restart waits for a yes while a thread runs, but not for OpenCode or a terminal", async () => {
    const { fleet, hub, store, t3, server, opencode } = idleFleet();
    const { id } = await fleet.create();
    await fleet.ensure(id);
    const deps = { store, hub, openCodeSessions: { get: () => [] }, commands: { on: () => ["npm test"] } };
    t3.state.shell.threads = [{ id: "t1", title: "Fix the cart", status: "running" }];
    expect(await restartUnlessRunning(deps, id)).toEqual(["Fix the cart"]);
    expect(server.restarts).toBe(0);
    t3.state.shell.threads = [{ id: "t1", title: "Fix the cart", status: "completed" }];
    opencode.busy = true;
    const release = fleet.lease(id);
    expect(await restartUnlessRunning(deps, id)).toEqual([]);
    release();
    expect(server.restarts).toBe(1);
  });

  test("its log is read only while the VM runs, without any sign-in or variable VM Bridge gave it", async () => {
    const { fleet, store, secrets, signIns, files, box, events } = idleFleet();
    saveEnvVars(secrets, { SHOP_ID: "shop-4711-private" });
    signIns.claudeOAuthToken = "claude-sign-in";
    signIns.codexAuthJson = JSON.stringify({ tokens: { refresh_token: "codex-refresh" } });
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    const run = box.run.bind(box);
    box.run = (async (command: string, options?: { stdin?: string }) => {
      const path = /tail .* > (\S+)$/.exec(command)?.[1];
      if (path) files[path] = `Ot3 ${store.vm(vm.id)?.t3Token} shop-4711-private claude-sign-in codex-refresh ready\n`;
      return run(command, options);
    }) as typeof box.run;
    // The fake T3's token, "token", is too short to be one: a real one is far longer.
    store.updateVm(vm.id, { t3Token: "t3-session-token" });
    expect(await fleet.t3Log(vm.id)).toBe("t3 [hidden] [hidden] [hidden] [hidden] ready");
    await fleet.sleep(vm.id);
    expect(await fleet.t3Log(vm.id)).toBeNull();
    expect(events).toEqual(["create", "wake", "sleep"]);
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

  test("a VM with a turn running in `vb codex` restarts only once it stops, and then stops Codex's server too", async () => {
    const { fleet, hub, server, signIns, codex } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    await fleet.codex(vm.id);
    codex.answer = "busy";
    signIns.opencodeApiKey = "oc-new";
    await hub.credentialsChanged();
    await hub.sweep();
    expect([server.restarts, codex.stops]).toEqual([0, 0]);

    codex.answer = "idle";
    await hub.sweep();
    expect([server.restarts, codex.stops]).toEqual([1, 1]);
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

  test("an awake VM gets a renewed Codex sign-in within the hour, again after a failed write, and only once", async () => {
    const { fleet, files, signIns, calls, box, recorded } = setup();
    const codexPath = "/workspace/.vmbridge/codex/auth.json";
    const writes = () => calls.filter((call) => call === `write ${codexPath}`).length;
    signIns.codexAuthJson = "first";
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    expect(files[codexPath]).toBe("first");
    // It got that one as it connected.
    await fleet.syncCodexAuth();
    expect(writes()).toBe(0);

    // Renewed as another VM woke, so nothing is due any more. The provider does not answer the first time.
    signIns.codexAuthJson = "renewed";
    const write = box.files.write;
    box.files.write = async () => Promise.reject(new Error("The provider did not answer."));
    await fleet.syncCodexAuth();
    expect(files[codexPath]).toBe("first");
    expect(recorded).toContainEqual(expect.objectContaining({ operation: "write Codex sign-in", vmId: vm.id, status: "error" }));

    box.files.write = write;
    await fleet.syncCodexAuth();
    expect(files[codexPath]).toBe("renewed");
    await fleet.syncCodexAuth();
    expect(writes()).toBe(1);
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

  test("a missed owner removal retries while busy even when T3 already has the desired startup credentials", async () => {
    const { fleet, hub, t3, files, secrets, server, box, store } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    t3.state.shell = working;
    const path = "/workspace/.vmbridge/git-credentials";
    secrets.set("github.owners", JSON.stringify([{ owner: "acme", account: { login: "octo" }, token: "work-secret" }]));
    await hub.credentialsChanged();
    expect(files[path]).toContain("work-secret");

    const run = box.run;
    box.run = () => { throw new Error("Provider unavailable"); };
    secrets.set("github.owners", null);
    await hub.credentialsChanged();
    expect(files[path]).toContain("work-secret");
    expect(fleet.stale(vm.id)).toBe(false);
    expect(fleet.behind(store.vm(vm.id)!)).toBe(true);

    box.run = run;
    await hub.sweep();
    await until(() => files[path] === undefined && !fleet.behind(store.vm(vm.id)!));
    expect(files[path]).toBeUndefined();
    expect(fleet.behind(store.vm(vm.id)!)).toBe(false);
    expect(server.restarts).toBe(0);
  });

  test("a stuck credential retry neither delays the idle sweep for other VMs nor piles up on the same VM", async () => {
    const { fleet, hub, driver, box, t3, secrets, store } = idleFleet();
    const quietProcess = (() => ({ stop: async () => {}, restart: async () => {} })) as unknown as Box["process"];
    const stuckBox = { ...box, id: "sb-stuck", process: quietProcess };
    const otherBox = { ...box, id: "sb-other", process: quietProcess };
    const byId = new Map<string, typeof box>([
      ["sb-stuck", stuckBox],
      ["sb-other", otherBox],
    ]);
    let next = 0;
    driver.create = async () => (next++ === 0 ? stuckBox : otherBox);
    (driver as unknown as Driver).wake = async (vm) => byId.get(vm.sandboxId)!;

    const stuck = await fleet.create();
    const other = await fleet.create();
    await fleet.ensure(stuck.id);
    await fleet.ensure(other.id);
    t3.state.shell = working;
    const run = box.run;
    secrets.set("github.owners", JSON.stringify([{ owner: "acme", account: { login: "octo" }, token: "work-secret" }]));
    await hub.credentialsChanged();

    stuckBox.run = () => {
      throw new Error("Provider unavailable");
    };
    secrets.set("github.owners", null);
    await hub.credentialsChanged();
    expect(fleet.stale(stuck.id)).toBe(false);
    expect(fleet.behind(store.vm(stuck.id)!)).toBe(true);
    expect(fleet.behind(store.vm(other.id)!)).toBe(false);

    t3.state.shell = idle;
    // Leave both VMs unleased and idle so the sweep must avoid queueing behind the stuck VM's lock.
    const hang = gate();
    let retries = 0;
    stuckBox.run = (async (command: string, options?: Parameters<typeof box.run>[1]) => {
      retries++;
      await hang.promise;
      return run(command, options);
    }) as typeof box.run;

    const later = Date.now() + 24 * 60 * 60_000;
    // Start the hung retry before the sweep so the sweep must avoid queueing behind the stuck VM's lock.
    void fleet.shareCredentials(true);
    await until(() => retries === 1);
    // The hung retry must not delay sleeping the other VM, and repeated sweeps must not pile up retries.
    await hub.sweep(later);
    expect(store.vm(other.id)?.state).toBe("sleeping");
    expect(store.vm(stuck.id)?.state).toBe("ready");

    await hub.sweep(later);
    await hub.sweep(later);
    await Bun.sleep(10);
    expect(retries).toBe(1);

    hang.release();
    await until(() => !fleet.behind(store.vm(stuck.id)!));
    expect(retries).toBe(1);
    // Once the retry settles, the next sweep can put the idle VM to sleep normally.
    await hub.sweep(later);
    expect(store.vm(stuck.id)?.state).toBe("sleeping");
  });

  test("an idle VM still sleeps when its credential retry keeps failing", async () => {
    const { fleet, hub, t3, secrets, box, store } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    t3.state.shell = working;
    secrets.set("github.owners", JSON.stringify([{ owner: "acme", account: { login: "octo" }, token: "work-secret" }]));
    await hub.credentialsChanged();

    const run = box.run;
    let failures = 0;
    box.run = ((command: string, options?: Parameters<typeof box.run>[1]) => {
      if (command === "bash -s" && options?.stdin?.includes("git-credentials")) {
        failures++;
        throw new Error("Provider unavailable");
      }
      return run(command, options);
    }) as typeof box.run;
    secrets.set("github.owners", null);
    await hub.credentialsChanged();
    expect(fleet.stale(vm.id)).toBe(false);
    expect(fleet.behind(store.vm(vm.id)!)).toBe(true);

    t3.state.shell = idle;
    const now = Date.now();
    // Repeated failing retries while not yet past the idle limit must not keep the VM awake once idle.
    await hub.sweep(now);
    await until(() => failures >= 2);
    await hub.sweep(now);
    await until(() => failures >= 3);
    await hub.sweep(now + 24 * 60 * 60_000);
    expect(store.vm(vm.id)?.state).toBe("sleeping");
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

describe("a VM the user does not trust", () => {
  const github = { login: "octocat", name: null, avatarUrl: "", profileUrl: "", email: "1+octocat@users.noreply.github.com", scopes: null, expiresAt: null, checkedAt: 1 };
  const saved = ({ secrets }: ReturnType<typeof setup>) => ({ github: secrets.get("github.token"), githubOwners: Object.fromEntries(githubOwners(secrets).map(({ owner, token }) => [owner, token])), env: envVars(secrets), agents: [] });

  test("is stopped and never woken or sent anything again, while its repository's new work goes to another VM", async () => {
    const context = idleFleet();
    const { fleet, hub, store, secrets, settings, events, calls, driver, box } = context;
    secrets.set("github.token", "github_pat_one");
    settings.set("github", github);
    store.insertProject({ id: "p1", url: "https://github.com/acme/app.git", branch: null, title: "app", createdAt: 0 });
    const bad = await fleet.place("p1");
    store.setThreadVm("t1", bad);
    expect(store.vm(bad)?.t3Token).toBe("token");

    await fleet.distrust(bad);
    expect(events).toEqual(["create", "wake", "sleep"]);
    // The T3 session and OpenCode password VM Bridge made for it are gone, so a copy of them opens nothing.
    expect(store.vm(bad)).toMatchObject({ state: "sleeping", t3Token: null, opencodePassword: null });

    const before = calls.length;
    await expect(fleet.ensure(bad)).rejects.toBeInstanceOf(NotTrusted);
    // A message there fails with the reason rather than waiting for a wake that never comes.
    expect(hub.holdsMessage({ type: "message.dispatch", threadId: "t1" })).toBe(false);
    hub.prewake(bad, "thread opened");
    store.saveSnapshot(bad, "opencode_due", Date.now());
    await hub.sweep();
    secrets.set("github.token", "github_pat_two");
    await fleet.shareCredentials();
    await fleet.resume();
    expect(calls).toHaveLength(before);
    expect(store.vm(bad)?.state).toBe("sleeping");

    driver.create = async () => (events.push("create"), { ...box, id: "sb2" });
    const next = await fleet.place("p1");
    expect(next).not.toBe(bad);
    expect(store.project("p1")?.vms).toEqual([{ vmId: bad, checkoutPath: "/workspace/app", distrusted: true }, { vmId: next, checkoutPath: "/workspace/app" }]);
    expect(events).not.toContain("destroy sb1");

    fleet.trust(bad);
    await fleet.ensure(bad);
    expect(store.vm(bad)).toMatchObject({ state: "ready", distrustedAt: null });
    hub.close();
  });

  test("gets no sign-ins when it is marked while it wakes", async () => {
    const { fleet, store, secrets, driver, box, events, files } = idleFleet();
    const waking = gate();
    driver.wake = async () => (events.push("wake"), await waking.promise, box);
    saveEnvVars(secrets, { API_KEY: "secret" });
    const vm = await fleet.create();
    const wake = fleet.ensure(vm.id);
    wake.catch(() => {});
    await until(() => events.includes("wake"));
    const cut = fleet.distrust(vm.id);
    waking.release();
    await expect(wake).rejects.toBeInstanceOf(NotTrusted);
    await cut;
    expect(files[envPath]).toBeUndefined();
    expect(store.given(vm.id)).toEqual([]);
    expect(events.at(-1)).toBe("sleep");
    expect(store.vm(vm.id)?.state).toBe("sleeping");
  });

  test("is stopped by a later sweep when the provider does not stop it at once", async () => {
    const { fleet, hub, store, driver, events } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    const stop = driver.sleep;
    driver.sleep = async () => {
      throw new Error("The provider is down.");
    };
    await expect(fleet.distrust(vm.id)).rejects.toThrow("The provider is down.");
    expect(store.vm(vm.id)).toMatchObject({ state: "error", error: "The provider is down." });
    await hub.sweep();
    expect(store.vm(vm.id)?.state).toBe("error");
    driver.sleep = stop;
    await hub.sweep();
    await until(() => store.vm(vm.id)?.state === "sleeping");
    expect(events.at(-1)).toBe("sleep");
    hub.close();
  });

  test("whose machine cannot be reached does not count as stopped, and is stopped once it can", async () => {
    const { driver, store, fleet, hub, events } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    const { connect } = driver;
    driver.connect = async () => Promise.reject(new Error("The machine does not answer."));
    await expect(fleet.distrust(vm.id)).rejects.toThrow("The machine does not answer.");
    expect(store.vm(vm.id)).toMatchObject({ state: "error", error: "The machine does not answer." });
    await hub.sweep();
    expect([store.vm(vm.id)?.state, events.at(-1)]).toEqual(["error", "wake"]);
    driver.connect = connect;
    await hub.sweep();
    await until(() => store.vm(vm.id)?.state === "sleeping");
    expect(events.at(-1)).toBe("sleep");
    hub.close();
  });

  test("is stopped after a restart that came before its provider was asked", async () => {
    const { newFleet, store, settings, traffic, events, fleet, calls } = idleFleet();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    fleet.close();
    store.setDistrusted(vm.id, Date.now());
    const before = calls.length;
    const restarted = newFleet();
    const hub = new Hub(store, settings, restarted, traffic, unmeasured);
    await restarted.resume();
    expect(events).toEqual(["create", "wake"]);
    await hub.sweep();
    expect(events).toEqual(["create", "wake", "sleep"]);
    expect(store.vm(vm.id)?.state).toBe("sleeping");
    expect(calls).toHaveLength(before);
    hub.close();
  });

  for (const [provider, look] of [["boxd", "watchRunning"], ["aws", "watchMachines"]] as const) {
    test(`is stopped again when something else starts it, and never connected to or deleted (${provider})`, async () => {
      const { db, fleet, store, driver, events, calls, recorded } = idleFleet();
      const vm = await fleet.create();
      await fleet.ensure(vm.id);
      await fleet.distrust(vm.id);
      db.run("UPDATE vms SET provider = ? WHERE id = ?", provider, vm.id);
      const before = calls.length;
      let machine = "paused";
      Object.assign(driver, { states: async () => new Map([["sb1", machine]]) });
      const later = Date.now() + 2 * watchRunningMs;
      await fleet[look](later);
      expect(events).toEqual(["create", "wake", "sleep"]);
      machine = "running";
      await fleet[look](later);
      await until(() => events.length === 4);
      expect(events).toEqual(["create", "wake", "sleep", "sleep"]);
      await until(() => store.vm(vm.id)?.state === "sleeping");
      expect(calls).toHaveLength(before);
      expect(recorded.some((event) => event.operation.includes("started again, stopping it"))).toBe(true);
    });
  }

  test("is out of reach of all that acts on one VM", async () => {
    const { fleet, store, driver, events, calls } = idleFleet();
    store.insertProject({ id: "p1", url: "https://github.com/acme/app.git", branch: null, title: "app", createdAt: 0 });
    const id = await fleet.place("p1");
    // Still running, as its provider is slow to stop it.
    const stopping = gate();
    driver.sleep = async () => (events.push("sleep"), await stopping.promise, {});
    const cut = fleet.distrust(id);
    await until(() => events.at(-1) === "sleep");
    const before = calls.length;
    expect(await fleet.t3Log(id)).toBeNull();
    expect(await fleet.portPreview(id, 5173)).toBeNull();
    expect(await fleet.runningOpenCode(id)).toBeNull();
    await fleet.fetchRef(id, "/workspace/app", "origin/next");
    await fleet.shareSkills();
    const restart = fleet.restartNow(id);
    stopping.release();
    await cut;
    await expect(restart).rejects.toThrow("not awake");
    await expect(fleet.machine(id)).rejects.toBeInstanceOf(NotTrusted);
    expect(() => fleet.checkWake(id)).toThrow(NotTrusted);
    expect(() => fleet.deleteFolder(id, "/workspace/app")).toThrow(FolderNotListed);
    expect(calls).toHaveLength(before);
    expect(events).toEqual(["create", "wake", "sleep"]);

    store.insertVm({ id: "refused", provider: "boxd", name: "refused", size: "2x8", state: "error", createdAt: 0 });
    store.setDistrusted("refused", Date.now());
    await expect(fleet.createAgain("refused")).rejects.toBeInstanceOf(NotTrusted);
  });

  test("lists the GitHub tokens of single owners it had too", async () => {
    const context = setup();
    const { fleet, store, secrets, settings } = context;
    fleet.onConnect = async () => {};
    secrets.set("github.token", "ghp_one");
    settings.set("github", github);
    saveGitHubOwner(secrets, "acme", { account: github, token: "github_pat_acme" });
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    await fleet.distrust(vm.id);
    expect(heldBy(store.given(vm.id), saved(context), testEncryption)).toMatchObject([
      { kind: "github", name: "octocat", method: "classic", inUse: true },
      { kind: "github-owner", name: "acme", method: "fine-grained", inUse: true },
    ]);
  });

  test("ends a clone that runs beside its first wake at once, however long T3 takes to start", async () => {
    const { fleet, store, box, events } = idleFleet();
    const starting = gate();
    const start = box.start.bind(box);
    box.start = (async (...args: Parameters<typeof start>) => (await starting.promise, start(...args))) as typeof box.start;
    store.insertProject({ id: "p1", url: "https://github.com/acme/app.git", branch: null, title: "app", createdAt: 0 });
    const run = box.run.bind(box);
    const cloning = Promise.withResolvers<AbortSignal | undefined>();
    box.run = ((command: string, options?: { signal?: AbortSignal }) => {
      if (!command.includes("git clone")) return run(command, options);
      cloning.resolve(options?.signal);
      return new Promise((_, reject) => options?.signal?.addEventListener("abort", () => reject(new Error("stopped"))));
    }) as typeof box.run;
    const placing = fleet.place("p1");
    placing.catch(() => {});
    const signal = await cloning.promise;
    const [vm] = store.vms();
    const cut = fleet.distrust(vm!.id);
    await expect(placing).rejects.toBeInstanceOf(NotTrusted);
    expect(signal?.aborted).toBe(true);
    starting.release();
    await cut;
    expect(events.at(-1)).toBe("sleep");
    expect(store.vm(vm!.id)?.state).toBe("sleeping");
    expect(fleet.leased(vm!.id)).toBe(false);
  });

  test("lists every value it had, telling those VM Bridge still uses from those replaced while it was awake or asleep", async () => {
    const context = setup();
    const { fleet, store, secrets, settings, signIns } = context;
    fleet.onConnect = async () => {};
    const held = () => heldBy(store.given(vm.id), saved(context), testEncryption);
    secrets.set("github.token", "ghp_one");
    settings.set("github", { ...github, scopes: ["repo"] });
    saveEnvVars(secrets, { API_KEY: "one", REGION: "eu" });
    signIns.opencodeApiKey = "key";
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    // Replaced while it runs, so it has both. Then again while it sleeps, so it never gets the third.
    saveEnvVars(secrets, { API_KEY: "two", REGION: "eu" });
    await fleet.shareCredentials();
    await fleet.sleep(vm.id);
    expect(held().find((entry) => entry.name === "API_KEY")).toMatchObject({ inUse: true, earlier: 1 });
    saveEnvVars(secrets, { API_KEY: "three", REGION: "eu" });
    await fleet.distrust(vm.id);
    expect(held()).toEqual([
      { kind: "github", name: "octocat", method: "classic", inUse: true, earlier: 0, profileId: null },
      { kind: "opencode", name: "", method: "api-key", inUse: false, earlier: 0, profileId: null },
      { kind: "env", name: "API_KEY", method: null, inUse: false, earlier: 1, profileId: null },
      { kind: "env", name: "REGION", method: null, inUse: true, earlier: 0, profileId: null },
    ]);
    expect(JSON.stringify([held(), store.given(vm.id)])).not.toMatch(/ghp_one|"one"|"two"|"key"/);
    // A new token on GitHub's side leaves the old one to revoke, and nothing more to enter.
    secrets.set("github.token", "github_pat_new");
    expect(held()[0]).toMatchObject({ kind: "github", inUse: false });
  });

  test("that last ran before VM Bridge noted what it gives counts as having what every VM gets now", async () => {
    const context = setup();
    const { db, fleet, store, secrets, settings } = context;
    fleet.onConnect = async () => {};
    secrets.set("github.token", "github_pat_one");
    settings.set("github", github);
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    db.run("DELETE FROM vm_credentials");
    await fleet.distrust(vm.id);
    expect(heldBy(store.given(vm.id), saved(context), testEncryption)).toMatchObject([{ kind: "github", name: "octocat", method: "fine-grained", inUse: true }]);
  });
});

describe("a GitHub App", () => {
  const realFetch = globalThis.fetch;
  const account = { login: "octocat", name: null, avatarUrl: "", profileUrl: "", email: "1+octocat@users.noreply.github.com", scopes: null, expiresAt: null, checkedAt: 1 };
  const tokensPath = "/workspace/.vmbridge/git-credentials";
  afterEach(() => {
    globalThis.fetch = realFetch;
    setSystemTime();
  });

  async function withApp(...repositories: string[]) {
    const context = idleFleet();
    const { fleet, store, files, driver, box } = context;
    const github = fakeGitHub();
    globalThis.fetch = github.fetch(realFetch);
    const { action } = fleet.githubApps.start("http://a", null);
    await fleet.githubApps.finish(github.create(), new URL(action).searchParams.get("state")!);
    github.install("octocat", ...repositories);
    await fleet.checkGitHubApps();
    const project = (id: string, repo: string) => store.insertProject({ id, url: `https://github.com/${repo}.git`, branch: null, title: id, createdAt: 0 });
    /** What the VM's tokens cover, by owner. */
    const given = () => Object.fromEntries((files[tokensPath] ?? "").split("\n").filter(Boolean).map((line) => [line.split("\t")[0], github.covers(line.split("\t")[2]!) ?? line.split("\t")[2]]));
    driver.create = async () => box;
    return { ...context, github, project, given };
  }

  test("gives a VM tokens for the repositories on it, before it clones another, and never in the environment", async () => {
    const { fleet, store, secrets, settings, github, project, given, files, box } = await withApp("octocat/app", "octocat/web", "octocat/private");
    secrets.set("github.token", "ghp_saved");
    settings.set("github", account);
    project("p1", "octocat/app");
    project("p2", "octocat/web");
    const cloned: unknown[] = [];
    const run = box.run.bind(box);
    box.run = ((command: string, options?: object) => {
      if (command.includes("git clone")) cloned.push(given());
      return run(command, options as never);
    }) as typeof box.run;
    const vmId = await fleet.place("p1");
    await fleet.place("p2");
    expect(cloned).toEqual([{ octocat: ["octocat/app"] }, { octocat: ["octocat/app", "octocat/web"] }]);
    expect(files[envPath]).not.toMatch(/export G\w+_TOKEN|ghs_/);
    expect(Object.values(files).join()).not.toContain("ghp_saved");
    // Every token GitHub handed out covers only what the VM held then.
    expect([...github.state.tokens.values()].flatMap((token) => token.repositories)).not.toContain("octocat/private");
    expect(fleet.behind(store.vm(vmId)!)).toBe(false);
  });

  test("the branches a clone leaves for later come with a token that works then, also for a checkout of one command", async () => {
    const { fleet, github, project, given, files, box } = await withApp("octocat/app", "octocat/web");
    project("p1", "octocat/app");
    const rest = gate();
    const fetching: string[] = [];
    const run = box.run.bind(box);
    box.run = (async (command: string, options?: { stdin?: string }) => {
      const program = options?.stdin ?? command;
      if (program.includes("git clone")) return ok("partial\n");
      if (!program.includes("git pack-refs")) return run(command, options);
      fetching.push(program);
      await rest.promise;
      return ok();
    }) as typeof box.run;
    const vmId = await fleet.place("p1");
    const path = await fleet.cloneAside(vmId, "https://github.com/octocat/web.git");
    expect([fetching.length, fleet.partialClone(vmId, path)]).toEqual([2, true]);
    const first = files[tokensPath];
    setSystemTime(Date.now() + 45 * 60_000);
    await fleet.renewGitHubTokens();
    expect(files[tokensPath]).not.toBe(first);
    expect(given()).toEqual({ octocat: ["octocat/app", "octocat/web"] });
    rest.release();
    await fleet.wholeClone(vmId, path);
  });

  test("T3's log is shown without the VM's tokens or the saved one", async () => {
    const { fleet, secrets, project, files, box } = await withApp("octocat/app");
    secrets.set("github.token", "ghp_saved_token");
    project("p1", "octocat/app");
    const vmId = await fleet.place("p1");
    const run = box.run.bind(box);
    box.run = (async (command: string, options?: { stdin?: string }) => {
      const path = /tail .* > (\S+)$/.exec(command)?.[1];
      if (path) files[path] = `Ooctocat ${files[tokensPath]!.trim().split("\t")[2]} ghp_saved_token ready\n`;
      return run(command, options);
    }) as typeof box.run;
    expect(await fleet.t3Log(vmId)).toBe("octocat [hidden] [hidden] ready");
  });

  test("the saved token goes only to a VM with a repository the app does not reach", async () => {
    const { fleet, store, secrets, settings, project, given } = await withApp("octocat/app");
    secrets.set("github.token", "ghp_saved");
    settings.set("github", account);
    project("p1", "octocat/app");
    project("p2", "acme/web");
    const vmId = await fleet.place("p1");
    expect(given()).toEqual({ octocat: ["octocat/app"] });
    expect(store.given(vmId)).toEqual([]);
    await fleet.place("p2");
    expect(given()).toEqual({ octocat: ["octocat/app"], "*": "ghp_saved" });
    // So the user is told to replace it when this VM turns bad.
    expect(store.given(vmId)).toMatchObject([{ kind: "github", name: "octocat", method: "classic" }]);
  });

  test("a token saved for an owner goes only to a VM with a repository of theirs the app does not reach, and is listed as held", async () => {
    const { fleet, store, secrets, settings, project, given, files } = await withApp("octocat/app");
    secrets.set("github.token", "ghp_saved");
    settings.set("github", account);
    saveGitHubOwner(secrets, "acme", { account, token: "ghp_acme" });
    saveGitHubOwner(secrets, "other", { account, token: "ghp_other" });
    project("p1", "octocat/app");
    project("p2", "Acme/web");
    const vmId = await fleet.place("p1");
    expect(given()).toEqual({ octocat: ["octocat/app"] });
    await fleet.place("p2");
    expect(given()).toEqual({ octocat: ["octocat/app"], acme: "ghp_acme" });
    expect(files[envPath]).not.toMatch(/ghp_/);
    const held = () => heldBy(store.given(vmId), { github: "ghp_saved", githubOwners: Object.fromEntries(githubOwners(secrets).map(({ owner, token }) => [owner, token])), env: {}, agents: [] }, testEncryption);
    expect(held()).toMatchObject([{ kind: "github-owner", name: "acme", method: "classic", inUse: true }]);
    saveGitHubOwner(secrets, "acme", { account, token: "github_pat_new" });
    expect(held()).toMatchObject([{ kind: "github-owner", name: "acme", inUse: false }]);
  });

  test("an awake VM gets a new token before its own runs out, with nothing restarted, and a woken one as it wakes", async () => {
    const { fleet, github, project, given, files, server, calls, events } = await withApp("octocat/app");
    project("p1", "octocat/app");
    const vmId = await fleet.place("p1");
    const first = files[tokensPath];
    const before = [calls.length, server.starts, server.restarts];
    await fleet.renewGitHubTokens();
    expect(calls).toHaveLength(before[0]!);
    setSystemTime(Date.now() + 45 * 60_000);
    await fleet.renewGitHubTokens();
    expect(files[tokensPath]).not.toBe(first);
    expect(given()).toEqual({ octocat: ["octocat/app"] });
    expect([server.starts, server.restarts]).toEqual(before.slice(1) as [number, number]);
    expect(fleet.stale(vmId)).toBe(false);

    await fleet.sleep(vmId);
    const asleep = github.state.requests.length;
    setSystemTime(Date.now() + 3 * 60 * 60_000);
    await fleet.renewGitHubTokens();
    expect(github.state.requests).toHaveLength(asleep);
    expect(given()).not.toEqual({ octocat: ["octocat/app"] });
    await fleet.ensure(vmId);
    expect(given()).toEqual({ octocat: ["octocat/app"] });
    expect(events.at(-1)).toBe("wake");
  });

  test("GitHub being down neither stops a wake nor fills the log, and the VM gets its token once it is back", async () => {
    const { fleet, github, project, given, recorded } = await withApp("octocat/app");
    project("p1", "octocat/app");
    const vmId = await fleet.place("p1");
    await fleet.sleep(vmId);
    setSystemTime(Date.now() + 2 * 60 * 60_000);
    github.state.down = true;
    await fleet.ensure(vmId);
    for (let i = 0; i < 3; i++) await fleet.renewGitHubTokens();
    const renewals = () => recorded.filter((event) => event.operation === "renew GitHub App tokens").map((event) => event.status);
    expect(renewals()).toEqual(["error"]);
    github.state.down = false;
    await fleet.renewGitHubTokens();
    expect(given()).toEqual({ octocat: ["octocat/app"] });
    expect(renewals()).toEqual(["error", "ok"]);
  });

  test("a VM nobody trusts loses its tokens at once, and a deleted one too", async () => {
    const { fleet, github, project, files } = await withApp("octocat/app");
    project("p1", "octocat/app");
    const vmId = await fleet.place("p1");
    const held = () => files[tokensPath]!.trim().split("\t")[2]!;
    const token = held();
    await fleet.distrust(vmId);
    await until(() => github.covers(token) === null);
    fleet.trust(vmId);
    await fleet.ensure(vmId);
    const next = held();
    expect(github.covers(next)).toEqual(["octocat/app"]);
    await fleet.destroy(vmId);
    await until(() => github.covers(next) === null);
  });

  test("until it is installed, and once it is removed, VMs have the saved token as before", async () => {
    const context = setup();
    const { fleet, secrets, settings, files } = context;
    fleet.onConnect = async () => {};
    const github = fakeGitHub();
    globalThis.fetch = github.fetch(realFetch);
    secrets.set("github.token", "ghp_saved");
    settings.set("github", account);
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    const before = { ...files };
    const { action } = fleet.githubApps.start("http://a", null);
    const app = await fleet.githubApps.finish(github.create(), new URL(action).searchParams.get("state")!);
    await fleet.shareCredentials();
    expect(files).toEqual(before);
    github.install("octocat", "octocat/app");
    await fleet.checkGitHubApps();
    await fleet.shareCredentials();
    expect(files[envPath]).not.toContain("ghp_saved");
    // Its agents still have the old environment, so T3 restarts once nothing runs there.
    expect(fleet.stale(vm.id)).toBe(true);
    fleet.githubApps.remove(app.id);
    await fleet.shareCredentials();
    expect(files).toEqual(before);
    expect(fleet.stale(vm.id)).toBe(false);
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
    expect(synced.map((sync) => sync.skills.map((skill) => skill.name))).toEqual([["vmbridge-vm"], ["review", "vmbridge-vm"]]);
    expect(store.vm(vm.id)?.skills).toBe(skills.state().fingerprint);
    expect([server.starts, server.restarts]).toEqual([1, 0]);
    expect(fleet.backend(vm.id)).toBe(backend);

    // Already there: nothing is sent again.
    await fleet.shareSkills();
    expect(synced).toHaveLength(2);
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
    expect(last.map((skill) => [skill.name, Boolean(skill.files)])).toEqual([["deploy", false], ["review", true], ["vmbridge-vm", false]]);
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
    expect(synced.at(-1)!.skills.map((skill) => skill.name)).toEqual(["review", "vmbridge-vm"]);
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
    const names = () => synced.at(-1)!.skills.map((skill) => skill.name).filter((name) => name !== "vmbridge-vm");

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

  test("every VM gets the one about itself, and an installed skill of that name replaces it", async () => {
    const { fleet, skills, synced } = setup([root]);
    await fleet.ensure((await fleet.create()).id);
    expect(synced.at(-1)!.skills.map((skill) => [skill.name, Boolean(skill.files)])).toEqual([["vmbridge-vm", true]]);
    // Not something the user installed.
    expect(skills.list()).toEqual([]);
    expect(skillDescription(Buffer.from(skills.files("vmbridge-vm")[0]!.data, "base64").toString())).toContain("sleeps when no agent works");

    skills.installLocal(folder("vmbridge-vm", "The user's own."));
    await fleet.shareSkills();
    const [sent, ...others] = synced.at(-1)!.skills;
    expect(others).toEqual([]);
    expect(Buffer.from((sent!.files![0] as { data: string }).data, "base64").toString()).toContain("The user's own.");

    skills.remove("vmbridge-vm");
    await fleet.shareSkills();
    expect(synced.at(-1)!.skills[0]!.hash).toBe(vmSkill.hash);
  });

  test("a new VM has every skill before anything can use it", async () => {
    const { fleet, skills, order } = setup([root]);
    skills.installLocal(folder("review", "Reviews code."));
    fleet.on("prepared", () => order.push("prepared"));
    fleet.onConnect = async () => void order.push("connect");
    await fleet.ensure((await fleet.create()).id);
    expect(order.toSorted()).toEqual(["connect", "prepared", "skills", "start"]);
    expect(order.indexOf("skills")).toBeLessThan(order.indexOf("prepared"));
    expect(order.at(-1)).toBe("connect");
  });
});

describe("what agents can look up about their VM", () => {
  const path = "/workspace/.vmbridge/vm.json";

  test("is there once the VM is awake, and follows settings and the budget without needless writes", async () => {
    const { fleet, store, settings, files, calls } = setup();
    const status = { monthlyUsd: null as number | null, spent: { amount: 12.4 } };
    const facts = new VmFacts(store, { status: () => status as BudgetStatus }, fleet);
    const written = () => JSON.parse(files[path] ?? "null") as unknown;
    const writes = () => calls.filter((call) => call === `write ${path}`).length;
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    await until(() => files[path] !== undefined);
    const first = { name: vm.name, provider: "boxd", size: sizeOf(vm.provider, vm.size).label, sleepsAfterIdleMinutes: 5, memorySurvivesSleep: providers.boxd.features.keepsMemory, budget: null };
    expect(written()).toEqual(first);
    await facts.refresh();
    expect(writes()).toBe(1);

    settings.set("providerIdleMinutes", { boxd: 20 });
    status.monthlyUsd = 50;
    await facts.refresh();
    expect(written()).toEqual({ ...first, sleepsAfterIdleMinutes: 20, budget: { monthlyUsd: 50, leftUsd: 37 } });
    // Some cents later the whole dollars are the same.
    status.spent.amount = 12.9;
    await facts.refresh();
    expect(writes()).toBe(2);
    status.spent.amount = 61;
    await facts.refresh();
    expect(written()).toMatchObject({ budget: { monthlyUsd: 50, leftUsd: 0 } });

    // Asleep, nothing is written. It wakes with the file written again, as its disk may be an older one.
    await fleet.sleep(vm.id);
    delete files[path];
    await facts.refresh();
    expect(files[path]).toBeUndefined();
    await fleet.ensure(vm.id);
    await until(() => files[path] !== undefined);
  });

  test("says so on the user's own computer, where an agent has to leave the rest alone", async () => {
    const { fleet, store, files } = setup();
    const facts = new VmFacts(store, { status: () => ({ monthlyUsd: null, spent: { amount: 0 } }) as BudgetStatus }, fleet);
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    await until(() => files[path] !== undefined);
    expect(files[path]).not.toContain("usersOwnMachine");
    store.db.run("UPDATE vms SET provider = 'ssh', size = 'machine' WHERE id = ?", vm.id);
    await facts.refresh();
    expect(JSON.parse(files[path]!)).toMatchObject({ provider: "SSH", usersOwnMachine: true, sleepsAfterIdleMinutes: 30 });
  });

  test("is tried again after a write that failed", async () => {
    const { fleet, store, settings, box, files } = setup();
    const facts = new VmFacts(store, { status: () => ({ monthlyUsd: null, spent: { amount: 0 } }) as BudgetStatus }, fleet);
    const write = box.files.write;
    let refused = 0;
    box.files.write = (async (written: Record<string, string>) => {
      if (path in written && !refused++) throw new Error("The upload broke off.");
      return write(written);
    }) as typeof write;
    await fleet.ensure((await fleet.create()).id);
    await until(() => refused === 1);
    await Bun.sleep(0);
    await facts.refresh();
    expect(files[path]).toContain("sleepsAfterIdleMinutes");
  });
});

describe("instructions", () => {
  const agentDirs = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_CONFIG_HOME"] as const;
  const saved = agentDirs.map((name) => process.env[name]);
  afterEach(() => agentDirs.forEach((name, at) => (saved[at] === undefined ? delete process.env[name] : (process.env[name] = saved[at]))));

  test("reach a new VM before anything can use it, then each edit and their removal while it is awake", async () => {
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
    fleet.onConnect = async () => void order.push("connect");
    await fleet.ensure(vm.id);
    expect(order.toSorted()).toEqual(["connect", "skills", "start"]);
    expect(order.at(-1)).toBe("connect");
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

  test("a VM whose sleep a stop of VM Bridge cut short is reconnected on the next start without what it saved, and one asleep is not", async () => {
    const { fleet, newFleet, store, driver, events } = setup();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    const { sleep } = driver;
    const cutShort: Driver["sleep"] = (_box, _saved, saving) => {
      saving?.("cp1");
      return new Promise(() => {});
    };
    Object.assign(driver, { sleep: cutShort, states: async () => new Map([["sb1", "running"]]) });
    void fleet.sleep(vm.id);
    await until(() => store.snapshot(vm.id, "unfinished_checkpoint") === "cp1");
    fleet.close();

    const restarted = newFleet();
    restarted.onConnect = async () => {};
    await restarted.resume();
    await until(() => store.vm(vm.id)?.state === "ready");
    expect(events.sort()).toEqual(["create", "delete checkpoint cp1", "wake", "wake"]);
    events.splice(0);

    driver.sleep = sleep;
    // Sleeping and connecting are told apart by their times.
    await Bun.sleep(2);
    await restarted.sleep(vm.id);
    restarted.close();
    await newFleet().resume();
    await Bun.sleep(20);
    expect(events).toEqual(["sleep"]);
  });

  test("a VM the provider had paused before a stop of VM Bridge cut its sleep short stays asleep", async () => {
    const { fleet, newFleet, store, driver, events } = setup();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    Object.assign(driver, { sleep: () => new Promise(() => {}), states: async () => new Map([["sb1", "paused"]]) });
    void fleet.sleep(vm.id);
    await until(() => store.vm(vm.id)?.state === "sleeping");
    fleet.close();

    await newFleet().resume();
    await until(() => store.vm(vm.id)!.lastSleptAt !== null);
    await Bun.sleep(20);
    expect(events).toEqual(["create", "wake"]);
    expect(store.vm(vm.id)?.state).toBe("sleeping");
  });

  test("a late answer about a cut short sleep does not touch a VM that was used and put to sleep meanwhile", async () => {
    const { fleet, newFleet, store, driver, events } = setup();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    const { sleep } = driver;
    const answer = gate();
    Object.assign(driver, { sleep: () => new Promise(() => {}), states: async () => (await answer.promise, new Map([["sb1", "running"]])) });
    void fleet.sleep(vm.id);
    await until(() => store.vm(vm.id)?.state === "sleeping");
    fleet.close();

    driver.sleep = sleep;
    const restarted = newFleet();
    restarted.onConnect = async () => {};
    await restarted.resume();
    await Bun.sleep(2);
    await restarted.ensure(vm.id);
    await Bun.sleep(2);
    await restarted.sleep(vm.id);
    events.splice(0);
    answer.release();
    await Bun.sleep(20);
    expect(events).toEqual([]);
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

describe("a T3 version chosen in Settings", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test("applies however new it is, and clearing it moves no VM back", async () => {
    const { fleet, store, settings, t3Install } = setup();
    let release = "1.0.1";
    let asked = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (!String(input instanceof Request ? input.url : input).includes("registry.npmjs.org")) return realFetch(input, init);
      asked++;
      return Response.json({ "dist-tags": { latest: release }, time: { [release]: "2026-01-01T00:00:00Z" }, versions: { [release]: {} } });
    }) as typeof fetch;
    // An urgent fix, out for minutes. npm is not asked how old it is.
    settings.set("t3Version", "1.0.2");
    await fleet.checkT3();
    const vm = await fleet.create();
    await fleet.ensure(vm.id);
    expect(asked).toBe(0);
    expect(store.vm(vm.id)?.t3Version).toBe("1.0.2");

    settings.set("t3Version", null);
    await fleet.checkT3();
    expect(asked).toBe(1);
    expect(fleet.t3Update(store.vm(vm.id)!)).toBeNull();
    await fleet.sleep(vm.id);
    await fleet.ensure(vm.id);
    expect(store.vm(vm.id)?.t3Version).toBe("1.0.2");

    // Choosing the older one is still possible.
    settings.set("t3Version", "1.0.1");
    await fleet.checkT3();
    expect(fleet.t3Update(store.vm(vm.id)!)?.version).toBe("1.0.1");

    settings.set("t3Version", null);
    release = "1.0.3";
    await fleet.checkT3();
    await fleet.sleep(vm.id);
    await fleet.ensure(vm.id);
    // Woken on the T3 it has, it moves up just before it next sleeps.
    expect(fleet.t3Update(store.vm(vm.id)!)?.version).toBe("1.0.3");

    // Not even a T3 this VM Bridge cannot talk to is replaced by an older one.
    release = "1.0.1";
    await fleet.checkT3();
    await fleet.sleep(vm.id);
    await Bun.sleep(2);
    t3Install.speaks = () => 3;
    const { installs } = t3Install;
    await expect(fleet.ensure(vm.id)).rejects.toThrow("VM Bridge supports 2.");
    expect([t3Install.installs, store.vm(vm.id)?.t3Version]).toEqual([installs, "1.0.2"]);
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

describe("tasks on linked machines", () => {
  const later = () => Date.now() + 24 * 60 * 60_000;
  const port = 46672;
  const bearer = "Bearer link-token";
  const waiting = { id: "t1", status: "completed", pendingBackgroundTasks: [{ taskId: "node:delegated-task:1", kind: "subagent" }] };
  const done = { id: "t1", status: "completed", pendingBackgroundTasks: [] };

  /** T3 on the Mac VM Bridge runs on: what it answers a `t3_thread_wait` with, and every call it got. */
  function fakeMac() {
    const calls: { authorization: string | null; session: string | null; arguments: Wire }[] = [];
    const state = { calls, online: true, answer: (): Response => wait(true) };
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (!state.online) return new Response(null, { status: 502 });
        if (new URL(request.url).pathname !== "/mcp") return Response.json({ environmentId: "mac", label: "Mac mini" });
        const { params } = (await request.json()) as { params: { name: string; arguments: Wire } };
        expect(params.name).toBe("t3_thread_wait");
        calls.push({ authorization: request.headers.get("authorization"), session: request.headers.get("mcp-session-id"), arguments: params.arguments });
        return state.answer();
      },
    });
    servers.push(server);
    return Object.assign(state, { port: server.port });
  }
  const wait = (timedOut: boolean) =>
    new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify({ threadId: "remote", timedOut }) }] } })}\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });

  /** An awake VM whose thread t1 ended its turn after giving a task to an agent on `environmentId`. */
  async function delegated(environmentId = "mac", target = "local") {
    const context = idleFleet();
    const { fleet, hub, store, settings, driver, t3 } = context;
    const mac = fakeMac();
    let relay = 0;
    // As on AWS: the VM reaches the relay through a reverse SSH tunnel.
    Object.assign(driver, { reverse: async (_id: string, _remote: number, local: number) => ((relay = local), () => {}) });
    const vm = await fleet.create();
    if (environmentId === "mac") settings.set("peerRoutes", [{ source: vm.id, target, environmentId, port, bearerHash: hashToken(bearer) }]);
    const restart = () => {
      const peers = new PrivatePeers(hub, async () => mac.port);
      const tasks = new LinkedTasks(hub, peers);
      hub.awaitsLinked = (vmId, threads) => tasks.holds(vmId, threads);
      return { peers, tasks };
    };
    const { peers, tasks } = restart();
    const projection = {
      thread: { id: "t1" },
      updatedAt: "2026-01-01T00:00:00.000Z",
      subagents: [
        { completedAt: "2026-01-01T00:00:00.000Z", remoteChild: { environmentId, threadId: "earlier", runId: "r0" } },
        { completedAt: null, remoteChild: { environmentId, threadId: "remote", runId: "r1" } },
      ],
    };
    t3.state.shell = { threads: [waiting] };
    t3.state.thread = async () => Response.json({ projection });
    await fleet.ensure(vm.id);
    store.setThreadVm("t1", vm.id);
    hub.cacheProjection("t1", vm.id, projection);
    /** What T3 on the VM does while it is awake: it waits for the task over its link. */
    const follow = async () => {
      await until(() => relay > 0);
      const headers = { host: `127.0.0.1:${port}`, authorization: bearer, "mcp-session-id": "s1", "content-type": "application/json" };
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "t3_thread_wait", arguments: { threadId: "remote", timeoutMs: 600_000 } } });
      expect((await fetch(`http://127.0.0.1:${relay}/mcp`, { method: "POST", headers, body })).status).toBe(200);
      mac.calls.length = 0;
    };
    return { ...context, vm, mac, peers, tasks, follow, restart };
  }

  test("the VM sleeps while a task runs on the Mac, and wakes once it ended", async () => {
    const { fleet, hub, vm, mac, peers, tasks, events, follow, t3 } = await delegated();
    await follow();
    await hub.sweep(later());
    expect(events).toEqual(["create", "wake", "sleep"]);

    await tasks.watch();
    // The Mac sleeps too, or T3 there is closed: nothing to wake for yet.
    mac.online = false;
    await tasks.watch();
    mac.online = true;
    mac.answer = () => new Response(null, { status: 503 });
    await tasks.watch();
    expect(events).toEqual(["create", "wake", "sleep"]);
    expect(mac.calls[0]).toEqual({
      authorization: bearer,
      session: "s1",
      arguments: { threadId: "remote", runId: "r1", timeoutMs: 1, untilDelegatedWorkSettled: true },
    });

    mac.answer = () => wait(false);
    await tasks.watch();
    await until(() => Boolean(fleet.backend(vm.id)));
    expect(events).toEqual(["create", "wake", "sleep", "wake"]);

    // T3 took the result, and the thread went on and ended: the VM sleeps again and stays asleep.
    t3.state.shell = { threads: [done] };
    await hub.sweep(later());
    await tasks.watch();
    expect(events).toEqual(["create", "wake", "sleep", "wake", "sleep"]);
    peers.close();
  });

  test("after VM Bridge restarts, the VM wakes to use its link again, 3 times at most if its task never settles", async () => {
    const { fleet, hub, vm, mac, peers, events, follow, restart } = await delegated();
    await follow();
    await hub.sweep(later());
    peers.close();
    const next = restart();
    for (let i = 0; i < 5; i++) {
      await next.tasks.watch();
      await until(() => i >= 3 || Boolean(fleet.backend(vm.id)));
      await hub.sweep(later());
    }
    expect(events.filter((event) => event === "wake")).toHaveLength(1 + 3);
    expect(mac.calls).toEqual([]);
    next.peers.close();
  });

  test("a spent budget leaves the VM asleep", async () => {
    const { fleet, hub, mac, peers, tasks, events, follow } = await delegated();
    await follow();
    await hub.sweep(later());
    mac.answer = () => wait(false);
    fleet.refusal = () => "This month's budget is spent.";
    await tasks.watch();
    expect(events).toEqual(["create", "wake", "sleep"]);
    peers.close();
  });

  test("a link VM Bridge does not carry keeps the VM awake until the task ends", async () => {
    const { hub, peers, events, t3 } = await delegated("msi");
    await hub.sweep(later());
    await hub.sleepIdle(1_000);
    expect(events).toEqual(["create", "wake"]);

    t3.state.shell = { threads: [done] };
    await hub.sweep(later() + 24 * 60 * 60_000);
    expect(events).toEqual(["create", "wake", "sleep"]);
    peers.close();
  });

  test("a task on another VM ends once its thread there has nothing left to wait for", async () => {
    const { hub, vm, peers } = await delegated("mac", "vm2");
    const ended = (thread: Wire) => {
      Object.assign(hub, { vmThreads: () => [{ id: "remote", ...thread }] });
      return peers.settled(vm.id, { environmentId: "mac", threadId: "remote", runId: "r1" });
    };
    expect(await ended({ status: "running" })).toBe(false);
    expect(await ended({ status: "completed", pendingBackgroundTasks: [{ kind: "subagent" }] })).toBe(false);
    // A dev server it left running is not part of its answer.
    expect(await ended({ status: "completed", pendingBackgroundTasks: [{ kind: "command" }] })).toBe(true);
    peers.close();
  });
});
