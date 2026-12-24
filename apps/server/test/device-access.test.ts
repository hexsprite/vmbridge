import { EventEmitter } from "node:events";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { DeviceAccess } from "@vmbridge/contracts";
import { Clients } from "../src/auth/clients.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import { migrations } from "../src/db.ts";
import type { Fleet } from "../src/fleet.ts";
import { Clones } from "../src/gateway/clones.ts";
import type { Commands } from "../src/gateway/exec.ts";
import { T3Gateway, type ClientSocket, type SocketData } from "../src/gateway/http.ts";
import { Hub } from "../src/gateway/hub.ts";
import type { Viewer } from "../src/gateway/relay.ts";
import { Rpc, shellEveryMs } from "../src/gateway/rpc.ts";
import { Terminals } from "../src/gateway/terminals.ts";
import type { ServerConfig, Shell, Wire } from "../src/gateway/types.ts";
import { Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import type { Traffic } from "../src/traffic.ts";
import type { Backend, Frame } from "../src/vm/backend.ts";
import { testEncryption } from "./key.ts";

const devices = {
  full: { level: "full", projects: null },
  view: { level: "view", projects: null },
  viewA: { level: "view", projects: ["a"] },
  fullA: { level: "full", projects: ["a"] },
  ci: { level: "vms", projects: null },
} satisfies Record<string, DeviceAccess>;
type Device = keyof typeof devices;
const names = Object.keys(devices) as Device[];

const thread = (id: string, projectId: string | null, more: Wire = {}) => ({ id, projectId, title: `Title of ${id}`, latestRunId: `run-${id}`, updatedAt: "2026-12-01T00:00:00Z", ...more });

/** One VM with projects A and B on it and a scratch thread, and a second with B alone, asleep. */
async function setup() {
  const store = new Store(openDatabase(":memory:"), testEncryption);
  for (const id of ["vm1", "vm2"]) store.insertVm({ id, provider: "boxd", name: id, size: "2x8", state: "ready", createdAt: 0 });
  for (const id of ["a", "b"]) {
    store.insertProject({ id, url: `https://github.com/acme/${id}.git`, branch: "main", title: `Project ${id}`, createdAt: 0 });
    store.addProjectVm(id, "vm1");
    store.setCheckout(id, "vm1", `/workspace/projects/${id}`);
  }
  const asked: { vmId: string; tag: string; payload: Wire }[] = [];
  const followed = new Map<string, (frame: Frame) => void>();
  const config = (vmId: string): ServerConfig => ({
    environment: { orchestrationProtocolVersion: 2, environmentId: `env-${vmId}`, capabilities: { localServerStop: true } },
    providers: [],
    settings: { enablePreviewTunnel: true, projectSettingsOverrides: { a: { x: 1 }, b: { secret: "of b" } } },
  });
  const shell: Shell = {
    projects: [],
    threads: [thread("ta", "a", { worktreePath: "/workspace/wt/a1", branch: "a1" }), thread("tb", "b", { worktreePath: "/workspace/wt/b1", branch: "b1" }), thread("scratch", null)],
    archivedThreads: [thread("tb-old", "b")],
  };
  const fake = (vmId: string) => {
    const answer = (tag: string): unknown => {
      if (tag === "server.getConfig") return config(vmId);
      if (tag === "orchestration.searchThreads") return { matches: [{ threadId: "ta" }, { threadId: "tb" }] };
      if (tag === "pullRequests.linkedThreads") return { threads: [{ id: "ta", projectId: "a" }, { id: "tb", projectId: "b" }] };
      if (tag === "issues.list") return { viewers: {}, trackers: [], entries: [{ projectId: "a", key: "1", updatedAt: "" }, { projectId: "b", key: "2", updatedAt: "" }], errors: [{ projectId: "b" }], nextCursors: {} };
      if (tag === "pullRequests.list") return { viewers: {}, providers: [], entries: [], errors: [], truncated: false, nextCursors: {} };
      return { from: tag };
    };
    return {
      open: true,
      async call(tag: string, payload: Wire) {
        asked.push({ vmId, tag, payload });
        return answer(tag);
      },
      json: async () => ({}),
      http: async (path: string) => {
        asked.push({ vmId, tag: path, payload: {} });
        return Response.json({ projection: null });
      },
      media: async () => new EventTarget(),
      request(tag: string, payload: Wire, handler: (frame: Frame) => void) {
        asked.push({ vmId, tag, payload });
        followed.set(`${vmId} ${tag}`, handler);
        if (tag === "orchestration.subscribeShell") handler({ _tag: "Chunk", values: [{ kind: "snapshot", snapshot: vmId === "vm1" ? shell : { projects: [], threads: [], archivedThreads: [] } }] });
        else if (tag === "scheduledTasks.subscribe" && vmId === "vm1") {
          const hook = (projectId: string) => ({ id: `hook-${projectId}`, projectId, enabled: true, schedule: { type: "webhook" }, webhook: { path: `/api/hooks/hook-${projectId}/token-${projectId}` } });
          handler({ _tag: "Chunk", values: [{ tasks: [hook("a"), hook("b")] }] });
        } else if (tag === "subscribeDiscoveredLocalServers") queueMicrotask(() => handler({ _tag: "Chunk", values: [{ servers: [], scannedAt: "2026-01-01T00:00:00.000Z", configuredUrlProbing: true }] }));
        else if (!/^subscribe|\.subscribe/.test(tag)) queueMicrotask(() => handler({ _tag: "Exit", exit: { _tag: "Success", value: answer(tag) } }));
        return () => {};
      },
    } as unknown as Backend;
  };
  const backends: Record<string, Backend> = { vm1: fake("vm1"), vm2: fake("vm2") };
  const awake = new Set(["vm1", "vm2"]);
  const woken: string[] = [];
  const fleet = Object.assign(new EventEmitter(), {
    backend: (id: string) => (awake.has(id) ? backends[id] : undefined),
    connected: () => [...awake],
    ensure: async (id: string) => {
      if (!awake.has(id)) woken.push(id);
      return backends[id];
    },
    any: async () => void woken.push("a new VM"),
    lease: () => () => {},
    touch: () => {},
    keepAlive: async () => {},
    nextThreadVm: () => null,
    refusal: () => null,
    machineAway: () => false,
    place: async () => "vm1",
    placeThread: async (_project: string, options: { placed: (vmId: string) => void }) => (options.placed("vm1"), { vmId: "vm1", notice: null }),
  }) as unknown as Fleet;
  const refusals: string[] = [];
  const traffic = { record: () => {}, refused: ({ reason }: { reason: string }) => refusals.push(reason) } as unknown as Traffic;
  const hub = new Hub(store, new Settings(store.db), fleet, traffic, { get: () => null, lastDisk: () => null });
  hub.prewake = (vmId) => void woken.push(`early ${vmId}`);
  for (const id of ["vm1", "vm2"]) await fleet.onConnect(id, backends[id]!);
  const clones = new Clones(hub);
  const rpc = new Rpc(hub, clones, { check: async () => {} } as never, traffic, () => true, undefined, new Terminals(hub));
  const clients = new Clients(store.db);
  const gateway = new T3Gateway(hub, rpc, clients, async () => new Response("opencode"));
  gateway.vms = async () => new Response("vms");
  gateway.commands = { fetch: async () => new Response("exec") } as unknown as Commands;
  const tokens = Object.fromEntries(names.map((name) => [name, clients.exchange(clients.createLink(name, true, devices[name]).token)!])) as Record<Device, string>;
  const id = (device: Device) => clients.authenticate(tokens[device])!.id;

  /** Sends one RPC request over a socket of the device's, as `/ws` serves it, and gives everything it answered. */
  let request = 0;
  const ask = async (device: Device, tag: string, payload: Wire = {}, wait = 40) => {
    const frames: Wire[] = [];
    const socket: ClientSocket = { data: { clientId: id(device), cancels: new Map() }, readyState: 1, send: (text) => frames.push(JSON.parse(text) as Wire), close: () => {} };
    gateway.opened(socket);
    gateway.received(socket, JSON.stringify({ _tag: "Request", id: ++request, tag, payload }));
    for (let i = 0; i < wait && !frames.some((frame) => frame._tag === "Exit"); i++) await Bun.sleep(1);
    gateway.closed(socket, 1000, "");
    const exit = frames.findLast((frame) => frame._tag === "Exit")?.exit as Wire | undefined;
    const error = ((exit?.cause as Wire[] | undefined)?.[0]?.error ?? {}) as Wire;
    return { refused: error._tag === "EnvironmentAuthorizationError", exit, value: exit?.value as Wire, values: frames.flatMap((frame) => (frame.values ?? []) as Wire[]) };
  };
  let upgraded: { data?: SocketData; viewer?: Viewer; request?: Request } = {};
  const http = async (device: Device, method: string, path: string, body?: Wire, headers: Record<string, string> = {}) => {
    upgraded = {};
    const response = await gateway.fetch(
      new Request(`http://bridge${path}`, { method, headers: { authorization: `Bearer ${tokens[device]}`, ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) }),
      (_request, data) => ((upgraded = { data }), undefined),
      (relayed, viewer) => ((upgraded = { viewer, request: relayed }), undefined),
    );
    return response ?? new Response("upgraded");
  };
  return {
    store, hub, clients, gateway, tokens, asked, awake, woken, refusals, followed, ask, http, id,
    upgraded: () => upgraded,
    stop: () => (gateway.close(), hub.close()),
  };
}

let t: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => {
  t = await setup();
});
afterAll(() => t.stop());
beforeEach(() => {
  t.asked.length = 0;
  t.woken.length = 0;
});

/** Which devices a request got past the access check for. */
const allowedFor = async (tag: string, payload: Wire) => {
  const answers = await Promise.all(names.map(async (device) => [device, (await t.ask(device, tag, payload, 15)).refused] as const));
  return answers.flatMap(([device, refused]) => (refused ? [] : [device]));
};

const aRoot = "/projects/a/a";
const bRoot = "/projects/b/b";
const issue = (project: string) => ({ projectId: project, tracker: "github", host: "github.com", scope: `acme/${project}`, key: "1" });
const pr = (project: string) => ({ projectId: project, repository: `acme/${project}`, number: 1 });

describe("requests on a socket", () => {
  test("each kind, by device", async () => {
    const all: Device[] = ["full", "view", "viewA", "fullA"];
    const cases: [tag: string, payload: Wire, allowed: Device[]][] = [
      // About the fleet.
      ["server.getConfig", {}, all],
      ["server.refreshProviders", { cwd: aRoot }, all],
      ["orchestration.subscribeShell", {}, all],
      ["server.updateSettings", { patch: {} }, ["full"]],
      ["server.upsertKeybinding", { key: "x", command: "y" }, ["full"]],
      ["server.updateProvider", { provider: "codex" }, ["full"]],
      ["mcpGateway.servers", {}, ["full", "view"]],
      ["tools.agentMcpServers", {}, ["full"]],
      ["projectClone.start", { provider: "github" }, ["full"]],
      ["projects.ensureScratch", {}, ["full"]],
      // Reads and changes in project A.
      ["orchestration.subscribeThread", { threadId: "ta" }, all],
      ["projects.readFile", { cwd: aRoot, relativePath: "README.md" }, all],
      ["projects.readFile", { cwd: "/vms/vm1/workspace/wt/a1", relativePath: "README.md" }, all],
      ["review.getDiffPreview", { cwd: aRoot }, all],
      ["pullRequests.detail", pr("a"), all],
      ["orchestration.dispatchCommand", { type: "message.dispatch", commandId: "m1", threadId: "ta", text: "hi" }, ["full", "fullA"]],
      ["orchestration.launchThread", { commandId: "l1", projectId: "a" }, ["full", "fullA"]],
      ["projects.writeFile", { cwd: aRoot, relativePath: "x", contents: "" }, ["full", "fullA"]],
      ["git.runStackedAction", { cwd: aRoot, action: "commit" }, ["full", "fullA"]],
      ["pullRequests.comment", { ...pr("a"), body: "hi" }, ["full", "fullA"]],
      ["pullRequests.reportState", { reference: pr("a"), state: "merged" }, ["full", "fullA"]],
      ["projects.mutate", { type: "project.delete", commandId: "d1", projectId: "gone" }, ["full"]],
      ["secrets.answerRequest", { threadId: "ta", answer: { projectId: "an agent's own field" } }, ["full", "fullA"]],
      ["attachments.createUploadUrl", { type: "file", name: "x", mimeType: "text/plain", sizeBytes: 1 }, ["full", "fullA"]],
      ["preview.list", { threadId: "ta" }, all],
      ["preview.open", { threadId: "ta" }, ["full", "fullA"]],
      ["assets.createUrl", { resource: { _tag: "workspace-file", threadId: "ta", path: "shot.png" } }, all],
      // The same in project B.
      ["orchestration.subscribeThread", { threadId: "tb" }, ["full", "view"]],
      ["orchestration.subscribeThread", { threadId: "scratch" }, ["full", "view"]],
      ["projects.readFile", { cwd: bRoot, relativePath: "README.md" }, ["full", "view"]],
      ["projects.readFile", { cwd: "/vms/vm1/workspace/wt/b1", relativePath: "README.md" }, ["full", "view"]],
      ["pullRequests.detail", pr("b"), ["full", "view"]],
      ["orchestration.dispatchCommand", { type: "message.dispatch", commandId: "m2", threadId: "tb", text: "hi" }, ["full"]],
      ["orchestration.launchThread", { commandId: "l2", projectId: "b" }, ["full"]],
      ["assets.createUrl", { resource: { _tag: "workspace-file", threadId: "tb", path: "shot.png" } }, ["full", "view"]],
      ["preview.list", { threadId: "tb" }, ["full", "view"]],
      // A shell on the whole VM, and its servers.
      ["terminal.open", { threadId: "ta", terminalId: "1", cwd: aRoot }, ["full"]],
      ["terminal.attach", { threadId: "ta", terminalId: "1" }, ["full"]],
      ["terminal.observe", { threadId: "ta", terminalId: "1" }, ["full"]],
      ["terminal.write", { threadId: "ta", terminalId: "1", data: "x" }, ["full"]],
      ["subscribeTerminalMetadata", {}, ["full"]],
      ["preview.stopLocalServer", { pid: 1, port: 1 }, ["full"]],
      // Links to other environments.
      ["peerLinks.list", {}, ["full"]],
      ["threadHandoff.options", { threadId: "ta" }, ["full"]],
      // Ones VM Bridge does not know, which it may serve one day.
      ["pullRequests.somethingNew", pr("a"), ["full"]],
      ["orchestration.somethingNew", { threadId: "ta" }, ["full"]],
      // Issues, and webhook automations.
      ["issues.detail", issue("a"), all],
      ["issues.detail", issue("b"), ["full", "view"]],
      ["issues.detail", { ...issue("a"), scope: "acme/b" }, ["full", "view"]],
      ["issues.comments", { ...issue("a"), cursor: "x" }, all],
      ["issues.comment", { ...issue("a"), body: "hi" }, ["full", "fullA"]],
      ["issues.setState", { ...issue("b"), state: "closed" }, ["full"]],
      ["issues.list", { state: "open", from: issue("a") }, ["full", "view"]],
      ["issueTrackers.connect", { tracker: "linear" }, ["full"]],
      ["scheduledTasks.rotateWebhookToken", { id: "hook-a" }, ["full", "fullA"]],
      ["scheduledTasks.rotateWebhookToken", { id: "hook-b" }, ["full"]],
      ["scheduledTasks.listWebhookDeliveries", { id: "hook-a" }, ["full", "fullA"]],
      ["scheduledTasks.getWebhookDelivery", { id: "hook-b", deliveryId: "1" }, ["full"]],
    ];
    for (const [tag, payload, allowed] of cases) expect({ tag, payload, allowed: await allowedFor(tag, payload) }).toEqual({ tag, payload, allowed });
  }, 40_000);

  test("nothing a limited device was refused reached a VM", async () => {
    for (const device of ["view", "viewA", "ci"] as const) {
      await t.ask(device, "projects.writeFile", { cwd: aRoot, relativePath: "x", contents: "" });
      await t.ask(device, "orchestration.dispatchCommand", { type: "thread.delete", commandId: "x", threadId: "ta" });
    }
    await t.ask("fullA", "projects.writeFile", { cwd: bRoot, relativePath: "x", contents: "" });
    expect(t.asked).toEqual([]);
  });

  test("a limited device reads files only inside a checkout or a worktree, never the VM's own", async () => {
    const outside: Wire[] = [
      { cwd: aRoot, relativePath: "/workspace/.vmbridge/env" },
      { cwd: aRoot, relativePath: "../../.vmbridge/env" },
      { cwd: `${aRoot}/../../../.vmbridge`, relativePath: "env" },
      { cwd: "/vms/vm1/", relativePath: "workspace/.vmbridge/env" },
      { cwd: "/vms/vm1/workspace/.vmbridge", relativePath: "env" },
      { cwd: "/workspace/.vmbridge", relativePath: "env" },
      { cwd: ".", relativePath: ".vmbridge/env", projectId: "a" },
      { cwd: ".vmbridge", relativePath: "env", threadId: "ta" },
      { cwd: aRoot, relativePath: "~/.ssh/id_ed25519" },
      { cwd: aRoot, relativePath: "file:///etc/passwd" },
    ];
    for (const payload of outside) {
      for (const device of ["view", "viewA", "fullA"] as const) expect({ device, payload, refused: (await t.ask(device, "projects.readFile", payload)).refused }).toEqual({ device, payload, refused: true });
    }
    for (const path of ["/workspace/.vmbridge/env", "/projects/a/../../.vmbridge/env", "../../env"]) {
      for (const _tag of ["workspace-file", "media-file"]) expect((await t.ask("view", "assets.createUrl", { resource: { _tag, threadId: "ta", path } })).refused).toBe(true);
    }
    expect((await t.ask("view", "filesystem.browse", { partialPath: "/vms/vm1/workspace/" })).refused).toBe(true);
    expect((await t.ask("view", "filesystem.browse", { partialPath: "workspace/" })).refused).toBe(true);
    expect((await t.ask("view", "filesystem.browse", { partialPath: "/projects/" })).value.entries).toHaveLength(2);
    expect((await t.ask("viewA", "filesystem.browse", { partialPath: "/projects/" })).refused).toBe(true);
    expect(t.asked).toEqual([]);
  });

  test("naming an allowed project does not carry another one along", async () => {
    const mixed: [string, Wire][] = [
      ["orchestration.launchThread", { projectId: "a", threadId: "tb" }],
      ["orchestration.dispatchCommand", { type: "thread.merge_back", threadId: "ta", sourceThreadId: "tb", targetThreadId: "ta" }],
      ["orchestration.getTurnDiff", { threadId: "ta", runId: "run-tb" }],
      ["pullRequests.detail", { projectId: "a", repository: "acme/b", number: 1 }],
      ["pullRequests.listStats", { refs: [pr("a"), pr("b")] }],
      ["threads.moveWorkspace", { threadId: "ta", target: { type: "project", projectId: "b" } }],
      ["orchestration.dispatchCommand", { type: "thread.create", threadId: "new", projectId: "b" }],
      ["scheduledTasks.setEnabled", { id: "unknown", enabled: true }],
      ["projects.readFile", { relativePath: "README.md" }],
    ];
    for (const [tag, payload] of mixed) expect({ tag, refused: (await t.ask("fullA", tag, payload)).refused }).toEqual({ tag, refused: true });
  });

  test("a device can follow the thread it just started, before the VM lists it, and others cannot", async () => {
    await t.ask("fullA", "orchestration.launchThread", { commandId: "fresh", projectId: "a", threadId: "fresh" });
    expect(t.store.threadVm("fresh")).toBe("vm1");
    expect((await t.ask("fullA", "orchestration.subscribeThread", { threadId: "fresh" }, 10)).refused).toBe(false);
    // Another device waits to hear whose thread it is.
    const waiting = t.ask("viewA", "orchestration.subscribeThread", { threadId: "fresh" }, 400);
    await Bun.sleep(20);
    expect(t.asked.filter(({ tag }) => tag === "orchestration.subscribeThread")).toHaveLength(1);
    const listed = (projectId: string) => t.followed.get("vm1 orchestration.subscribeShell")!({ _tag: "Chunk", values: [{ kind: "thread.updated", thread: thread("fresh", projectId), sequence: 5 }] });
    listed("b");
    expect((await waiting).refused).toBe(true);
    // What the VM says wins over what the device said.
    expect((await t.ask("fullA", "orchestration.subscribeThread", { threadId: "fresh" })).refused).toBe(true);
  });

  test("lists and streams leave out other projects", async () => {
    const ids = (rows: unknown) => (rows as { id: string }[]).map((row) => row.id);
    const shell = async (device: Device) => (await t.ask(device, "orchestration.subscribeShell", {}, 5)).values[0]!.snapshot as Shell;
    expect(ids((await shell("view")).projects)).toEqual(["a", "b"]);
    const own = await shell("viewA");
    expect([ids(own.projects), ids(own.threads), ids(own.archivedThreads)]).toEqual([["a"], ["ta"], []]);
    expect(ids((await t.ask("viewA", "orchestration.getArchivedShellSnapshot")).value.threads)).toEqual([]);
    expect((await t.ask("viewA", "orchestration.getThreadTitles", { threadIds: ["ta", "tb", "scratch"] })).value).toEqual({ ta: "Title of ta" });
    expect((await t.ask("viewA", "orchestration.searchThreads", { query: "x" })).value).toEqual({ matches: [{ threadId: "ta" }] });
    expect((await t.ask("viewA", "pullRequests.linkedThreads", { repository: "acme/a", number: 1 })).value).toEqual({ threads: [expect.objectContaining({ id: "ta" })] });
    t.asked.length = 0;
    for (const projectIds of [undefined, ["b"], ["a", "b"]]) await t.ask("viewA", "pullRequests.list", projectIds ? { projectIds } : {});
    expect(t.asked.map(({ payload }) => payload.projectIds)).toEqual([["a"], ["a"]]);
    const issues = (await t.ask("viewA", "issues.list", { state: "open" })).value;
    expect([issues.entries, issues.errors]).toEqual([[expect.objectContaining({ projectId: "a" })], []]);
    const tasks = async (device: Device) => JSON.stringify((await t.ask(device, "scheduledTasks.subscribe", {}, 5)).values);
    expect(await tasks("full")).toContain("token-b");
    // Who has a webhook's address can run its automation, which viewing should not allow.
    expect(await tasks("view")).toContain("hook-b");
    expect(await tasks("view")).not.toContain("token-");
    expect(await tasks("fullA")).toContain("token-a");
    expect(await tasks("fullA")).not.toContain("hook-b");
    const metadata = await t.ask("viewA", "filesystem.getMetadata", { paths: [aRoot, bRoot, "/etc/passwd"] });
    expect(metadata.value.entries).toEqual([{ kind: "directory" }, null, null]);
    const { settings } = (await t.ask("viewA", "server.getConfig")).value as ServerConfig;
    expect(settings).toMatchObject({ projectSettingsOverrides: { a: { x: 1 } }, mcpServers: {}, enablePreviewTunnel: false });
    expect(JSON.stringify(settings)).not.toContain("of b");
  });

  test("a device follows the threads of its projects as they change, and hears nothing of the others", async () => {
    const report = (row: Wire) => t.followed.get("vm1 orchestration.subscribeShell")!({ _tag: "Chunk", values: [{ kind: "thread.updated", thread: row, sequence: 9 }] });
    const sockets = Object.fromEntries(
      (["view", "viewA"] as const).map((device) => {
        const frames: string[] = [];
        const socket: ClientSocket = { data: { clientId: t.id(device), cancels: new Map() }, readyState: 1, send: (text) => frames.push(text), close: () => {} };
        t.gateway.opened(socket);
        t.gateway.received(socket, JSON.stringify({ _tag: "Request", id: 1, tag: "orchestration.subscribeShell", payload: { acceptShellDeltas: true } }));
        return [device, { socket, frames }];
      }),
    );
    const heard = async (device: string) => {
      await Bun.sleep(shellEveryMs + 50);
      return sockets[device]!.frames.splice(0).join();
    };
    await Bun.sleep(5);
    for (const { frames } of Object.values(sockets)) frames.length = 0;

    report(thread("tb", "b", { title: "Secret plan" }));
    expect(await heard("viewA")).not.toContain("Secret plan");
    expect(await heard("view")).toContain("Secret plan");
    report(thread("ta2", "a", { title: "New in A" }));
    expect(await heard("viewA")).toContain("New in A");
    // Moved to B: it leaves the list of a device that is only for A.
    report(thread("ta2", "b", { title: "Moved away" }));
    const last = await heard("viewA");
    expect(last).toContain('"id":"ta"');
    expect(last).not.toContain("ta2");
    for (const { socket } of Object.values(sockets)) t.gateway.closed(socket, 1000, "");
  });

  test("viewing never wakes a VM, or creates one", async () => {
    t.awake.delete("vm1");
    try {
      await t.ask("view", "pullRequests.detail", pr("a"));
      await t.ask("view", "projects.searchEntries", { cwd: aRoot, query: "x" });
      await t.ask("view", "issues.comments", { ...issue("a"), cursor: "x" });
      await t.ask("view", "issues.detail", { ...issue("a"), refresh: true });
      await t.ask("view", "server.refreshProviders", { cwd: aRoot });
      await t.ask("view", "orchestration.subscribeThread", { threadId: "ta" }, 10);
      await t.http("view", "POST", "/api/pull-requests/diff", pr("a"));
      expect(t.woken).toEqual([]);
      await t.ask("fullA", "pullRequests.detail", pr("a"));
      expect(t.woken).toEqual(["vm1"]);
    } finally {
      t.awake.add("vm1");
    }
  });

  test("a removed device gets nothing more", async () => {
    const access = t.clients.exchange(t.clients.createLink("Lost phone", true, devices.fullA).token)!;
    const { id } = t.clients.authenticate(access)!;
    const closed: number[] = [];
    const socket: ClientSocket = { data: { clientId: id, cancels: new Map() }, readyState: 1, send: () => {}, close: (code) => closed.push(code!) };
    t.clients.revoke(id);
    t.gateway.received(socket, JSON.stringify({ _tag: "Request", id: 1, tag: "server.probe" }));
    expect(closed).toEqual([1008]);
  });
});

describe("HTTP routes", () => {
  test("each route, by device", async () => {
    const all: Device[] = ["full", "view", "viewA", "fullA"];
    const cases: [method: string, path: string, allowed: Device[], body?: Wire][] = [
      ["GET", "/api/auth/session", [...all, "ci"]],
      ["POST", "/api/auth/websocket-ticket", all],
      ["POST", "/api/auth/websocket-ticket/media", all],
      ["GET", "/api/orchestration/shell", all],
      ["GET", "/api/projects", all],
      ["GET", "/api/orchestration/threads/ta", all],
      ["GET", "/api/orchestration/threads/ta/transcript", all],
      ["GET", "/api/orchestration/threads/tb", ["full", "view"]],
      ["GET", "/api/orchestration/threads/tb/bounded", ["full", "view"]],
      ["POST", "/api/pull-requests/diff", all, pr("a")],
      ["POST", "/api/pull-requests/diff", ["full", "view"], pr("b")],
      ["POST", "/api/projects/mutate", ["full", "fullA"], { type: "project.meta.update", commandId: "p1", projectId: "a" }],
      ["POST", "/api/vmbridge/opencode", ["full"], { remote: "https://github.com/acme/a.git" }],
      ["GET", "/api/vmbridge/opencode", ["full"]],
      ["GET", "/api/vmbridge/links/prepare", ["full"]],
      ["GET", "/api/vmbridge/peer-links", ["full"]],
      ["POST", "/api/auth/pairing-token", ["full"], { purpose: "none" }],
      ["GET", "/api/vmbridge/vms", ["full", "view", "ci"]],
      ["GET", "/api/vmbridge/vms/vm1", ["full", "view", "ci"]],
      ["POST", "/api/vmbridge/vms", ["full", "ci"], {}],
      ["POST", "/api/vmbridge/vms/vm1/wake", ["full", "ci"], {}],
      ["POST", "/api/vmbridge/vms/vm1/sleep", ["full", "ci"], {}],
      ["DELETE", "/api/vmbridge/vms/vm1", ["full", "ci"]],
      ["POST", "/api/vmbridge/exec", ["full", "ci"], {}],
      // Moving a VM to another provider is the dashboard's alone.
      ["POST", "/api/vmbridge/vms/vm1/move", ["full"], { provider: "e2b" }],
      ["DELETE", "/api/vmbridge/vms/vm1/move", ["full"]],
      // `vb cp`, `vb port` and what `vb shell` lists.
      ["POST", "/api/vmbridge/copies/vm1/upload", ["full", "ci"], {}],
      ["GET", "/api/vmbridge/copies/vm1/part?path=/workspace/x", ["full", "ci"]],
      ["GET", "/api/vmbridge/ports/3000", ["full"]],
      ["POST", "/api/vmbridge/tokens", ["full"], { name: "" }],
      ["GET", "/api/vmbridge/vms/vm1/something-new", ["full"]],
      ["GET", "/api/vmbridge/something-new", ["full"]],
      ["GET", "/api/something-new", ["full"]],
    ];
    for (const [method, path, allowed, body] of cases) {
      const got = [];
      for (const device of names) if ((await t.http(device, method, path, body)).status !== 403) got.push(device);
      expect({ method, path, allowed: got }).toEqual({ method, path, allowed });
    }
  });

  test("the CI token opens no socket, with a header or a ticket", async () => {
    const path = "/ws?orchestrationProtocol=2";
    for (const device of names) {
      const { status } = await t.http(device, "GET", path);
      expect({ device, status, socket: t.upgraded().data !== undefined }).toEqual({ device, status: device === "ci" ? 403 : 200, socket: device !== "ci" });
    }
    const { ticket } = t.clients.ticket(t.id("ci"));
    expect((await t.http("ci", "GET", `${path}&wsTicket=${ticket}`, undefined, { authorization: "" })).status).toBe(403);
  });

  test("lists leave out other projects, and the session says what the device may do", async () => {
    const projects = async (device: Device) => ((await (await t.http(device, "GET", "/api/projects")).json()) as { projects: { id: string }[] }).projects.map((project) => project.id);
    expect(await projects("view")).toEqual(["a", "b"]);
    expect(await projects("fullA")).toEqual(["a"]);
    const shell = (await (await t.http("viewA", "GET", "/api/orchestration/shell")).json()) as Shell;
    expect(JSON.stringify(shell)).not.toContain("tb");
    const scopes = async (device: Device) => ((await (await t.http(device, "GET", "/api/auth/session")).json()) as { scopes: string[] }).scopes;
    expect(await scopes("full")).toEqual(expect.arrayContaining(["terminal:operate", "settings:write", "access:write"]));
    expect(await scopes("view")).toEqual(["orchestration:read", "filesystem:read"]);
    expect(await scopes("fullA")).not.toEqual(expect.arrayContaining(["terminal:operate"]));
    expect(await scopes("fullA")).not.toEqual(expect.arrayContaining(["settings:write"]));
    expect(await scopes("ci")).toEqual([]);
  });

  test("previews, their files and tunnels, by device", async () => {
    const media = async (device: Device, path: string, method = "GET") => {
      const { ticket } = t.clients.ticket(t.id(device), "media");
      const response = await t.http(device, method, `${path}&wsTicket=${ticket}`, undefined, { authorization: "", upgrade: "websocket" });
      return response.status;
    };
    const refused = async (path: string, method?: string) => {
      const got: Device[] = [];
      for (const device of names) if ((await media(device, path, method)) === 403) got.push(device);
      return got;
    };
    expect(await refused("/api/preview-stream/ws?threadId=ta&tabId=1")).toEqual(["ci"]);
    expect(await refused("/api/preview-stream/ws?threadId=tb&tabId=1")).toEqual(["viewA", "fullA", "ci"]);
    expect(await refused("/api/preview-stream/download?threadId=ta&tabId=1&id=x")).toEqual(["ci"]);
    expect(await refused("/api/preview-stream/download?threadId=tb&tabId=1&id=x")).toEqual(["viewA", "fullA", "ci"]);
    expect(await refused("/api/preview-stream/upload?threadId=ta&tabId=1&chooser=x", "POST")).toEqual(["view", "viewA", "ci"]);
    // A tunnel reaches any server on a VM.
    expect(await refused("/api/preview/tunnel?port=3000")).toEqual(["view", "viewA", "fullA", "ci"]);
    expect(await refused("/api/preview/tunnel?port=3000&vm=vm1")).toEqual(["view", "viewA", "fullA", "ci"]);
  });
});

describe("pairing", () => {
  test("only a device with full access can manage links, however it was asked for", () => {
    for (const device of names) {
      const { link } = t.clients.createLink(device, true, devices[device]);
      expect(link.manageLinks).toBe(device === "full");
      expect(t.hub.managesLinks(t.id(device))).toBe(device === "full");
      expect(t.clients.setManageLinks(t.id(device), true)).toBe(device === "full");
    }
    // Even if a row said otherwise.
    t.store.db.run("UPDATE clients SET manage_links = 1");
    for (const device of names) expect(t.hub.managesLinks(t.id(device))).toBe(device === "full");
  });

  test("devices and links from before access levels keep full access", () => {
    const db = openDatabase(":memory:");
    for (const table of ["pairing_links", "clients"]) for (const column of ["access", "projects"]) db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
    db.exec(`
      INSERT INTO clients (id, name, token_hash, created_at, expires_at, manage_links) VALUES ('old', 'Old laptop', 'x', 1, 9e15, 0);
      INSERT INTO pairing_links (id, name, token_hash, created_at, expires_at) VALUES ('link', 'Phone', 'y', 1, 9e15);
    `);
    db.exec(migrations.find((entry) => entry.includes("ALTER TABLE clients ADD COLUMN access"))!);
    const clients = new Clients(db);
    expect(clients.access("old")).toEqual({ level: "full", projects: null });
    expect(clients.list(new Set())[0]).toMatchObject({ name: "Old laptop", manageLinks: false, access: { level: "full", projects: null } });
    expect(clients.links()[0]!.access).toEqual({ level: "full", projects: null });
    db.close();
  });
});
