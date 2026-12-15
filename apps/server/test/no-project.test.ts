import { EventEmitter } from "node:events";
import { describe, expect, test } from "bun:test";
import { openDatabase } from "../src/bun/sqlite.ts";
import { Clients } from "../src/auth/clients.ts";
import type { Fleet } from "../src/fleet.ts";
import { Clones } from "../src/gateway/clones.ts";
import { T3Gateway } from "../src/gateway/http.ts";
import { Hub } from "../src/gateway/hub.ts";
import { Rpc, type RpcClient } from "../src/gateway/rpc.ts";
import type { Wire } from "../src/gateway/types.ts";
import { Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import type { Traffic } from "../src/traffic.ts";
import type { Backend } from "../src/vm/backend.ts";
import { testEncryption } from "./key.ts";

const unmeasured = { get: () => null, lastDisk: () => null };
const scratch = "/workspace/.vmbridge/t3/scratch";
const config = (vmId: string) => ({
  environment: {
    orchestrationProtocolVersion: 2,
    environmentId: `env-${vmId}`,
    capabilities: { threadProjectFromScratch: vmId === "vm1", threadWorkspaceMoves: true },
  },
  scratchWorkspaceRoot: scratch,
  newProjectsRoot: "/workspace/.vmbridge/t3/projects",
});
/** The repository p1 as a VM's T3 lists it. */
const app = (extra: Wire = {}) => ({ id: "p1", title: "app", workspaceRoot: "/workspace/app", ...extra });

/**
 * Two VMs: vm1 is the oldest, so threads without a project and new projects are its. The repository p1 is on both,
 * vm1 its primary. `answer` gives each VM's answer to a request; `asleep` VMs wake on `ensure`.
 */
async function setup(answer: (vmId: string, tag: string, payload: Wire) => unknown = () => ({})) {
  const store = new Store(openDatabase(":memory:"), testEncryption);
  store.insertVm({ id: "vm1", provider: "boxd", name: "vm1", size: "medium", state: "ready", createdAt: 0 });
  store.insertVm({ id: "vm2", provider: "boxd", name: "vm2", size: "medium", state: "ready", createdAt: 1 });
  store.insertProject({ id: "p1", url: "https://github.com/acme/app.git", branch: null, title: "app", createdAt: 0 });
  for (const vmId of ["vm1", "vm2"]) {
    store.addProjectVm("p1", vmId);
    store.setCheckout("p1", vmId, "/workspace/app");
  }
  const shells: Record<string, (values: unknown[]) => void> = {};
  const requests: { vmId: string; tag: string; payload: Wire }[] = [];
  const calls: { vmId: string; tag: string; payload: Wire }[] = [];
  const fake = (vmId: string) =>
    ({
      call: async (tag: string, payload: Wire) => {
        if (tag === "server.getConfig") return config(vmId);
        if (tag === "projects.mutate") calls.push({ vmId, tag, payload });
        const value = answer(vmId, tag, payload);
        if (value instanceof Error) throw value;
        return value;
      },
      request: (tag: string, payload: Wire, handler: (frame: unknown) => void) => {
        if (tag === "orchestration.subscribeShell") shells[vmId] = (values) => handler({ _tag: "Chunk", values });
        else if (!tag.startsWith("subscribe") && !tag.endsWith(".subscribe")) {
          requests.push({ vmId, tag, payload });
          const value = answer(vmId, tag, payload);
          const exit = value instanceof Error ? { _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "ProjectMutationError", message: value.message } }] } : { _tag: "Success", value };
          queueMicrotask(() => handler({ _tag: "Exit", exit }));
        }
        return () => {};
      },
    }) as unknown as Backend;
  const backends: Record<string, Backend> = { vm1: fake("vm1"), vm2: fake("vm2") };
  const awake = new Set(["vm1", "vm2"]);
  const woken: string[] = [];
  const placed: string[] = [];
  const fleet = Object.assign(new EventEmitter(), {
    backend: (id: string) => (awake.has(id) ? backends[id] : undefined),
    ensure: async (id: string) => {
      if (!awake.has(id)) woken.push(id);
      awake.add(id);
      return backends[id];
    },
    lease: () => () => {},
    touch: () => {},
    machineAway: () => false,
    any: async () => "vm2",
    place: async () => {
      placed.push("place");
      return "vm1";
    },
    placeThread: async (_projectId: string, options: { placed: (vmId: string) => void }) => {
      placed.push("placeThread");
      options.placed("vm2");
      return { vmId: "vm2", notice: null };
    },
  }) as unknown as Fleet;
  const traffic = { record: () => {}, refused: () => {} } as unknown as Traffic;
  const hub = new Hub(store, new Settings(store.db), fleet, traffic, unmeasured);
  // The home VM need not connect first.
  for (const id of ["vm2", "vm1"]) await fleet.onConnect(id, backends[id]!);
  const clones = new Clones(hub);
  const rpc = new Rpc(hub, clones, {} as never, traffic, () => false);
  const clients = new Clients(store.db);
  const gateway = new T3Gateway(hub, rpc, clients);
  const sleep = (vmId: string) => {
    awake.delete(vmId);
    store.updateVm(vmId, { state: "sleeping" });
  };
  const snapshot = (vmId: string, projects: Wire[], threads: Wire[] = []) =>
    shells[vmId]!([{ kind: "snapshot", snapshot: { projects, threads, archivedThreads: [] } }]);

  const sent: Wire[] = [];
  const client: RpcClient = { clientId: "c1", cancels: new Map(), send: (frame) => sent.push(frame as Wire), open: () => true };
  let id = 0;
  const call = async (tag: string, payload: Wire) => {
    const requestId = ++id;
    await rpc.handle(client, { _tag: "Request", id: requestId, tag, payload });
    for (let tries = 0; tries < 20 && !sent.some((frame) => frame.requestId === requestId); tries++) await Bun.sleep(0);
    return sent.find((frame) => frame.requestId === requestId)!.exit as Wire;
  };
  const access = clients.exchange(clients.createLink("Desk").token)!;
  const post = (path: string, body: Wire) =>
    gateway.fetch(
      new Request(`http://bridge${path}`, { method: "POST", body: JSON.stringify(body), headers: { authorization: `Bearer ${access}` } }),
      () => undefined,
      () => undefined,
    ) as Promise<Response>;
  const close = () => {
    gateway.close();
    hub.close();
  };
  return { store, hub, fleet, clones, call, post, snapshot, sleep, requests, calls, woken, placed, close };
}

const value = (exit: Wire) => (exit as { value: Wire }).value;
const failure = (exit: Wire) => JSON.stringify(exit.cause);

describe("threads without a project and new projects", () => {
  test("go to the oldest VM, waking it, and clients see that VM's folders for them", async () => {
    const { hub, call, sleep, requests, woken, close } = await setup((_vmId, tag, payload) => {
      if (tag === "projects.ensureScratch") return { projectId: "s1" };
      if (tag === "projects.createNew") return { projectId: "n1", workspaceRoot: `/workspace/.vmbridge/t3/projects/${String(payload.name)}` };
      return {};
    });
    sleep("vm1");
    expect(hub.config()).toMatchObject({
      environment: { capabilities: { threadProjectFromScratch: true, threadWorkspaceMoves: true } },
      scratchWorkspaceRoot: "/vms/vm1/workspace/.vmbridge/t3/scratch",
      newProjectsRoot: "/vms/vm1/workspace/.vmbridge/t3/projects",
    });

    expect(value(await call("projects.ensureScratch", {}))).toEqual({ projectId: "s1" });
    expect(woken).toEqual(["vm1"]);
    expect(value(await call("projects.createNew", { name: "notes" }))).toEqual({
      projectId: "n1",
      workspaceRoot: "/vms/vm1/workspace/.vmbridge/t3/projects/notes",
    });
    expect(requests.map(({ vmId, tag }) => `${vmId} ${tag}`)).toEqual(["vm1 projects.ensureScratch", "vm1 projects.createNew"]);
    close();
  });

  test("a scratch project stays on its VM through sleep and a VM Bridge restart, and T3 there picks its folder", async () => {
    const { store, call, snapshot, sleep, requests, woken, close } = await setup();
    snapshot("vm1", [app(), { id: "s1", title: "Scratch", workspaceRoot: scratch }]);
    snapshot("vm2", [app()]);
    sleep("vm1");
    expect(failure(await call("workspace.listFolders", { projectId: "s1" }))).toContain("This VM is asleep");

    await call("orchestration.launchThread", { commandId: "l1", projectId: "s1", threadId: "t-s" });
    expect(woken).toEqual(["vm1"]);
    const launch = requests.find((request) => request.tag === "orchestration.launchThread")!;
    expect(launch.vmId).toBe("vm1");
    // Not VM Bridge's clone, so no worktree is forced on it.
    expect(launch.payload.workspaceStrategy).toBeUndefined();
    expect(store.threadVm("t-s")).toBe("vm1");

    // VM Bridge restarts while vm1 sleeps: the project, its folder and its thread are still vm1's.
    const restarted = new Hub(store, new Settings(store.db), Object.assign(new EventEmitter(), { backend: () => undefined }) as unknown as Fleet, { record: () => {} } as unknown as Traffic, unmeasured);
    expect(restarted.route({ projectId: "s1" })).toBe("vm1");
    expect(restarted.route({ threadId: "t-s" })).toBe("vm1");
    const listed = restarted.shell().projects?.find((project) => project.id === "s1");
    expect(listed?.workspaceRoot).toBe("/vms/vm1/workspace/.vmbridge/t3/scratch");
    expect(listed?.workspaceRoot).toBe(restarted.config().scratchWorkspaceRoot);
    restarted.close();
    close();
  });
});

describe("launching in a repository", () => {
  test("a thread asking for the checkout gets it on the primary VM, and one asking for nothing gets a worktree", async () => {
    const { hub, placed, close } = await setup();
    const root = await hub.prepare("orchestration.launchThread", { commandId: "l1", projectId: "p1", threadId: "t1", workspaceStrategy: { type: "root" } }, true);
    expect(root.vmId).toBe("vm1");
    expect(root.payload.workspaceStrategy).toEqual({ type: "root" });
    expect(hub.store.threadVm("t1")).toBe("vm1");

    const plain = await hub.prepare("orchestration.launchThread", { commandId: "l2", projectId: "p1", threadId: "t2" }, true);
    expect(plain.vmId).toBe("vm2");
    expect(plain.payload.workspaceStrategy).toEqual({ type: "worktree", baseRef: "HEAD" });
    expect(placed).toEqual(["place", "placeThread"]);
    close();
  });
});

describe("moving a thread's workspace", () => {
  test("stays on the thread's VM, and a move to another VM is refused before T3 starts it", async () => {
    const { store, call, snapshot, requests, close } = await setup((_vmId, tag) => (tag === "threads.moveWorkspace" ? { projectId: "s1", cwd: scratch } : {}));
    snapshot("vm1", [app(), { id: "s1", workspaceRoot: scratch }]);
    snapshot("vm2", [app(), { id: "n2", workspaceRoot: "/workspace/.vmbridge/t3/projects/notes" }]);
    store.setThreadVm("t1", "vm1");
    store.setThreadVm("t2", "vm2");

    const refused = [
      { threadId: "t2", target: { type: "scratch" } },
      { threadId: "t2", target: { type: "project", projectId: "s1" } },
      { threadId: "t1", target: { type: "project", projectId: "n2" } },
      { threadId: "t2", target: { type: "directory", path: "/vms/vm1/workspace/notes" } },
    ];
    for (const payload of refused) expect(failure(await call("threads.moveWorkspace", payload))).toContain("cannot move a thread between VMs");
    expect(requests).toEqual([]);

    expect(value(await call("threads.moveWorkspace", { threadId: "t1", target: { type: "scratch" } }))).toEqual({
      projectId: "s1",
      cwd: "/vms/vm1/workspace/.vmbridge/t3/scratch",
    });
    await call("threads.moveWorkspace", { threadId: "t2", target: { type: "project", projectId: "p1" } });
    await call("threads.moveWorkspace", { threadId: "t2", target: { type: "directory", path: "/vms/vm2/workspace/notes" } });
    expect(requests.map(({ vmId, payload }) => [vmId, payload.target])).toEqual([
      ["vm1", { type: "scratch" }],
      ["vm2", { type: "project", projectId: "p1" }],
      ["vm2", { type: "directory", path: "/workspace/notes" }],
    ]);
    close();
  });
});

describe("workspace folders", () => {
  test("go to the VM of the worktree or project they name, in that VM's paths and back in the client's", async () => {
    const { call, requests, close } = await setup((_vmId, tag) =>
      tag === "workspace.taskFolder"
        ? {
            root: "/workspace/.t3/wt/1",
            anchor: "/workspace/.t3/wt/1/app",
            projectRoot: "/workspace/app",
            repositories: [{ repositoryPath: "/workspace/app", worktreePath: "/workspace/.t3/wt/1/app" }],
          }
        : { folders: [] },
    );
    expect(value(await call("workspace.taskFolder", { worktreePath: "/vms/vm2/workspace/.t3/wt/1" }))).toEqual({
      root: "/vms/vm2/workspace/.t3/wt/1",
      anchor: "/vms/vm2/workspace/.t3/wt/1/app",
      projectRoot: "/projects/p1/app",
      repositories: [{ repositoryPath: "/projects/p1/app", worktreePath: "/vms/vm2/workspace/.t3/wt/1/app" }],
    });
    await call("workspace.listFolders", { projectId: "p1" });
    expect(requests.map(({ vmId, tag, payload }) => [vmId, tag, payload])).toEqual([
      ["vm2", "workspace.taskFolder", { worktreePath: "/workspace/.t3/wt/1" }],
      ["vm1", "workspace.listFolders", { projectId: "p1" }],
    ]);
    close();
  });
});

describe("changing a repository", () => {
  test("a change goes to its primary VM, VM Bridge's title follows, and its other VMs get it, one asleep once it connects", async () => {
    const { store, hub, fleet, call, snapshot, sleep, requests, calls, close } = await setup((_vmId, tag, payload) => (tag === "projects.mutate" ? { id: payload.projectId } : {}));
    snapshot("vm1", [app()]);
    snapshot("vm2", [app()]);
    sleep("vm2");
    const scripts = [{ id: "s", name: "Test", command: "bun test" }];
    await call("projects.mutate", { type: "project.update", commandId: "u1", projectId: "p1", title: "App 2", scripts });
    expect(requests.map(({ vmId, tag }) => [vmId, tag])).toEqual([["vm1", "projects.mutate"]]);

    // vm1's T3 applies it and reports the project.
    snapshot("vm1", [app({ title: "App 2", scripts })]);
    expect(store.project("p1")?.title).toBe("App 2");
    expect(hub.shell().projects?.find((project) => project.id === "p1")).toMatchObject({ title: "App 2", scripts, workspaceRoot: "/projects/p1/app" });
    expect(calls).toEqual([]);

    // vm2 wakes and reports what it had before.
    await fleet.ensure("vm2");
    snapshot("vm2", [app()]);
    expect(calls).toEqual([
      { vmId: "vm2", tag: "projects.mutate", payload: { type: "project.update", commandId: expect.any(String), projectId: "p1", title: "App 2", scripts } },
    ]);
    snapshot("vm2", [app({ title: "App 2", scripts })]);
    expect(calls.length).toBe(1);
    // The other VM's stale row does not override the primary's in what clients see.
    expect(hub.shell().projects?.find((project) => project.id === "p1")?.scripts).toEqual(scripts);
    close();
  });

  test("its folder is VM Bridge's, so a change to it is refused", async () => {
    const { call, requests, close } = await setup();
    const exit = await call("projects.mutate", { type: "project.update", commandId: "u1", projectId: "p1", workspaceRoot: "/projects/p1/elsewhere" });
    expect(exit.cause).toEqual([
      { _tag: "Fail", error: { _tag: "ProjectMutationError", commandId: "u1", message: "VM Bridge keeps this repository in a folder of its own on each VM, so the folder cannot change." } },
    ]);
    expect(requests).toEqual([]);
    close();
  });
});

describe("removing a repository", () => {
  test("is refused while it has threads, and otherwise leaves every VM, waking those asleep, then VM Bridge", async () => {
    const { store, hub, call, snapshot, sleep, calls, woken, close } = await setup((_vmId, tag, payload) =>
      tag === "projects.mutate" ? { id: payload.projectId, deletedAt: "2026-12-13T00:00:00.000Z" } : {},
    );
    snapshot("vm1", [app()], [{ id: "t1", projectId: "p1" }]);
    snapshot("vm2", [app()]);
    sleep("vm2");
    const remove = { type: "project.delete", commandId: "d1", projectId: "p1" };
    expect(failure(await call("projects.mutate", remove))).toContain("Project p1 is not empty.");
    expect(calls).toEqual([]);
    expect(store.project("p1")).not.toBeNull();

    expect(value(await call("projects.mutate", { ...remove, commandId: "d2", force: true }))).toEqual({ id: "p1", deletedAt: "2026-12-13T00:00:00.000Z" });
    expect(woken).toEqual(["vm2"]);
    // T3's delete keeps the folder; VM Bridge asks for nothing else.
    expect(calls.map(({ vmId, payload }) => [vmId, payload.type])).toEqual([
      ["vm1", "project.delete"],
      ["vm2", "project.delete"],
    ]);
    expect(store.project("p1")).toBeNull();
    expect(hub.shell().projects?.some((project) => project.id === "p1")).toBe(false);
    close();
  });

  test("over HTTP answers with T3's errors", async () => {
    let fail: Error | undefined;
    const { snapshot, post, store, close } = await setup((_vmId, tag, payload) => {
      if (tag !== "projects.mutate") return {};
      return fail ?? { id: payload.projectId, deletedAt: "2026-12-13T00:00:00.000Z" };
    });
    snapshot("vm1", [app(), { id: "own", title: "notes", workspaceRoot: "/workspace/notes" }], [{ id: "t1", projectId: "p1" }]);
    snapshot("vm2", [app()]);

    const notEmpty = await post("/api/projects/mutate", { type: "project.delete", commandId: "d1", projectId: "p1" });
    expect(notEmpty.status).toBe(400);
    expect(await notEmpty.json()).toMatchObject({ code: "invalid_request", reason: "project_not_empty" });
    expect((await post("/api/projects/mutate", { projectId: "p1" })).status).toBe(400);

    fail = new Error("Failed to mutate project.");
    const failed = await post("/api/projects/mutate", { type: "project.update", commandId: "u1", projectId: "own", title: "Notes" });
    expect(failed.status).toBe(500);
    expect(await failed.json()).toMatchObject({ code: "internal_error", reason: "project_mutation_failed" });

    fail = undefined;
    const removed = await post("/api/projects/mutate", { type: "project.delete", commandId: "d2", projectId: "p1", force: true });
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ id: "p1", deletedAt: "2026-12-13T00:00:00.000Z" });
    expect(store.project("p1")).toBeNull();
    close();
  });
});
