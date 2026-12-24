import { EventEmitter } from "node:events";
import { afterEach, expect, test } from "bun:test";
import { PrivatePeers } from "../src/bun/peer-routes.ts";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { Fleet } from "../src/fleet.ts";
import { Hub } from "../src/gateway/hub.ts";
import { Rpc, type RpcClient } from "../src/gateway/rpc.ts";
import { hasLiveWork, type Wire } from "../src/gateway/types.ts";
import { Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import type { Traffic } from "../src/traffic.ts";
import type { Backend, Frame } from "../src/vm/backend.ts";
import { testEncryption } from "./key.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const move = { threadId: "original", target: { type: "project", projectId: "other" } };
const start = { threadId: "original", environmentId: "there", projectId: "other" };
const departed = { state: "departed", threadId: "imported", environmentId: "there", handoffId: "move", label: "There" };
const original = { id: "original", projectId: "here", worktreePath: "/workspace/dirty" };
const imported = {
  id: "imported",
  historyOrigin: "v1_import",
  linkOrigin: { sessionId: "grant" },
  projectId: "other",
  worktreePath: "/workspace/worktrees/new",
};

function setup() {
  const db = openDatabase(":memory:");
  const store = new Store(db, testEncryption);
  const settings = new Settings(db);
  const requests: { vm: string; tag: string; payload: Wire }[] = [];
  const leases = new Set<string>();
  const links = [{ environmentId: "there", urls: ["http://127.0.0.1:40400"], access: "approval-required", status: "reachable" }];
  const options: Wire[] = [{ environmentId: "there", label: "There", projectId: "other", reason: null }];
  const replies = new Map<string, unknown>([
    ["peerLinks.list", { links }],
    ["threadHandoff.options", { options }],
    ["threadHandoff.start", departed],
    ["sourceProjection", { thread: original }],
    ["orchestration.getThreadProjection", { thread: imported }],
    ["vcs.listRefs", { isRepo: true, isAtRepositoryRoot: true, hasPrimaryRemote: true }],
  ]);
  const backends = new Map<string, Backend>();
  for (const [id, environmentId] of [
    ["dest", "there"],
    ["source", "here"],
  ] as const) {
    store.insertVm({ id, name: id, provider: "aws", size: "instance", state: "ready", createdAt: backends.size });
    store.saveSnapshot(id, "config", { environment: { environmentId, capabilities: { peerLinks: true, threadWorkspaceMoves: true } } });
    store.saveSnapshot(id, "shell", { threads: id === "source" ? [{ ...original }] : [] });
    const answer = (tag: string, payload: Wire) => {
      requests.push({ vm: id, tag, payload });
      const reply = replies.get(id === "source" && tag === "orchestration.getThreadProjection" ? "sourceProjection" : tag);
      return typeof reply === "function" ? reply() : (reply ?? {});
    };
    backends.set(id, {
      vmId: id,
      async call(tag: string, payload: Wire) {
        const reply = answer(tag, payload);
        if (reply instanceof Error) throw reply;
        return reply;
      },
      request(tag: string, payload: Wire, send: (frame: Frame) => void) {
        const value = answer(tag, payload);
        const exit =
          value instanceof Error
            ? { _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "ThreadHandoffError", reason: "refused", message: value.message } }] }
            : { _tag: "Success", value };
        queueMicrotask(() => send({ _tag: "Exit", requestId: "upstream", exit }));
        return () => {};
      },
    } as unknown as Backend);
  }
  store.insertProject({ id: "other", url: "https://github.com/example/repo.git", title: "repo", branch: null, createdAt: 0 });
  store.addProjectVm("other", "dest");
  store.setCheckout("other", "dest", "/workspace/repo");
  settings.set("peerRoutes", [{ source: "source", target: "dest", environmentId: "there", port: 40400, bearerHash: "pinned" }]);
  const fleet = Object.assign(new EventEmitter(), {
    backend: (id: string) => backends.get(id),
    ensure: async (id: string) => backends.get(id),
    lease: (id: string) => {
      leases.add(id);
      return () => leases.delete(id);
    },
  }) as unknown as Fleet;
  const traffic = { record() {} } as unknown as Traffic;
  const hub = new Hub(store, settings, fleet, traffic, { get: () => null, lastDisk: () => null });
  const rpc = new Rpc(hub, {} as never, {} as never, traffic, () => false);
  const sent: Wire[] = [];
  const client: RpcClient = { clientId: "client", open: () => true, cancels: new Map(), send: (frame) => sent.push(frame) };
  async function call(tag: string, payload: Wire) {
    const id = sent.length + 1;
    await rpc.handle(client, { _tag: "Request", id, tag, payload });
    return sent.find((frame) => frame.requestId === id)?.exit;
  }
  cleanups.push(() => {
    hub.close();
    db.close();
  });
  return { hub, settings, store, client, call, requests, replies, leases, links, options, sent };
}

test("handoff uses the thread owner, translates only managed destination choices and preserves native errors and IDs", async () => {
  const t = setup();
  t.options[0]!.projectChoices = [{ id: "other", workspaceRoot: "/workspace/repo" }];
  t.options.push({ environmentId: "external", projectChoices: [{ workspaceRoot: "/workspace/repo" }] });
  expect(await t.call("threadHandoff.options", { threadId: "original" })).toMatchObject({
    value: { options: [{ projectChoices: [{ workspaceRoot: "/projects/other/repo" }] }, { projectChoices: [{ workspaceRoot: "/workspace/repo" }] }] },
  });
  const input = { ...start, turnItemId: "card" };
  const pending = { ...departed, state: "pending", threadId: undefined };
  t.replies.set("threadHandoff.start", pending);
  expect(await t.call("threadHandoff.start", input)).toEqual({ _tag: "Success", value: pending });
  expect(t.requests.at(-1)).toEqual({ vm: "source", tag: "threadHandoff.start", payload: input });
  const cancel = { threadId: "original", handoffId: "stale" };
  t.replies.set("threadHandoff.cancel", new Error("A different move is pending."));
  expect(JSON.stringify(await t.call("threadHandoff.cancel", cancel))).toContain("A different move is pending.");
  expect(t.requests.at(-1)).toEqual({ vm: "source", tag: "threadHandoff.cancel", payload: cancel });
  expect(t.leases.size).toBe(0);
  expect(t.client.cancels.size).toBe(0);
  expect(hasLiveWork({ threads: [{ id: "original", handoff: pending }] })).toBe(true);
  expect(hasLiveWork({ threads: [{ id: "original", handoff: departed }] })).toBe(false);
});

test("native project migration confirms the imported worktree, retains the source and routes adoption to the destination", async () => {
  const t = setup();
  expect(await t.call("threads.moveWorkspace", move)).toEqual({
    _tag: "Success",
    value: { projectId: "other", cwd: "/vms/dest/workspace/worktrees/new" },
  });
  expect(t.requests.map(({ vm, tag }) => [vm, tag])).toEqual([
    ["source", "peerLinks.list"],
    ["source", "orchestration.getThreadProjection"],
    ["source", "threadHandoff.options"],
    ["source", "vcs.listRefs"],
    ["dest", "vcs.listRefs"],
    ["source", "threadHandoff.start"],
    ["dest", "orchestration.getThreadProjection"],
    ["dest", "vcs.listRefs"],
  ]);
  expect(t.requests[5]?.payload).toEqual(start);
  expect(t.store.threadVm("original")).toBe("source");
  expect(t.store.threadVm("imported")).toBe("dest");
  expect(t.hub.out({ handoff: departed }, "source")).toMatchObject({ handoff: { environmentId: t.settings.get("bridgeId") } });
  const foreign = { ...departed, environmentId: "elsewhere" };
  expect(t.hub.out(foreign, "source")).toEqual(foreign);
  await t.call("threadHandoff.adopt", { threadId: "imported" });
  expect(t.requests.at(-1)?.vm).toBe("dest");
  expect(t.leases.size).toBe(0);
});

test("interrupt during preflight cannot start a transfer, send a late reply or leak either lease", async () => {
  const t = setup();
  const waiting = Promise.withResolvers<unknown>();
  t.replies.set("threadHandoff.options", waiting.promise);
  const task = t.call("threads.moveWorkspace", move);
  await Bun.sleep(0);
  expect(t.requests.at(-1)?.tag).toBe("threadHandoff.options");
  t.client.cancels.get("1")!();
  waiting.resolve({ options: t.options });
  await task;
  expect(t.requests.some((row) => row.tag === "threadHandoff.start")).toBe(false);
  expect(t.sent).toEqual([]);
  expect(t.leases.size).toBe(0);
  expect(t.store.threadVm("original")).toBe("source");
});

test("refuse a read-only or changed route, wrong repository and unconfirmed imports without rebinding threads", async () => {
  const t = setup();
  const link = t.links[0]!;
  const refused = async () => expect(await t.call("threads.moveWorkspace", move)).toMatchObject({ _tag: "Failure" });
  link.access = "read-only";
  await refused();
  link.access = "auto";
  link.urls = ["https://different.example"];
  await refused();
  link.urls = ["http://127.0.0.1:40400"];
  t.options[0]!.projectId = "wrong";
  await refused();
  expect(t.requests.some((row) => row.tag === "threadHandoff.start")).toBe(false);
  t.options[0]!.projectId = "other";
  t.replies.set("threadHandoff.start", new Error("Git refused the dirty submodule."));
  await refused();
  t.replies.set("threadHandoff.start", departed);
  t.replies.set("orchestration.getThreadProjection", { thread: { ...imported, worktreePath: null } });
  await refused();
  expect(t.store.threadVm("original")).toBe("source");
  expect(t.store.threadVm("imported")).toBeFalsy();
  expect(t.leases.size).toBe(0);
  expect(t.requests.some((row) => row.tag === "threads.moveWorkspace")).toBe(false);
});

test("capability and managed policy are checked per owner even when other VMs support handoff", async () => {
  const t = setup();
  const source = t.hub.nativeConfig("source")!;
  source.managedPolicy = { limits: { linkedEnvironments: false } };
  expect(t.hub.descriptor().capabilities).toMatchObject({ peerLinks: true });
  expect(await t.call("threadHandoff.start", start)).toMatchObject({ _tag: "Failure" });
  t.hub.nativeConfig("dest")!.environment!.capabilities = {};
  expect(t.hub.descriptor().capabilities).toMatchObject({ peerLinks: false });
  expect(t.requests).toHaveLength(0);
});

test("private relay accepts only signed bundle paths on established links and forwards no bearer", async () => {
  const t = setup();
  let port = 0;
  t.store.updateVm("source", { sandboxId: "source" });
  t.hub.fleet.driver = (() => ({
    reverse: async (_id: string, _remote: number, local: number) => {
      port = local;
      return () => {};
    },
  })) as unknown as Fleet["driver"];
  const received: Wire[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/.well-known/t3/environment") return Response.json({ environmentId: "local" });
      received.push({ path: pathname, auth: request.headers.get("authorization"), body: await request.text() });
      return new Response(null, { status: 204 });
    },
  });
  const peers = new PrivatePeers(t.hub, async () => server.port!);
  cleanups.unshift(() => {
    peers.remove("source", "local");
    void server.stop(true);
  });
  const { url } = await peers.prepare("source", "local", "local", "code", "approval-required");
  const path = "/api/attachments/upload/claims." + "a".repeat(43);
  const send = (route: string, type = "application/x-git-bundle") =>
    fetch("http://127.0.0.1:" + port + route, {
      method: "POST",
      headers: { host: new URL(url).host, "content-type": type },
      body: "bundle",
    });
  expect((await send(path)).status).toBe(403);
  const routes = t.settings.get("peerRoutes");
  routes.find((row) => row.target === "local")!.bearerHash = "established";
  t.settings.set("peerRoutes", routes);
  expect((await send(path + "?x")).status).toBe(403);
  expect((await send(path, "application/json")).status).toBe(403);
  expect((await send("/api/attachments/upload/plain")).status).toBe(403);
  expect((await send(path)).status).toBe(204);
  expect(received).toEqual([{ path, auth: null, body: "bundle" }]);
});

test("revoking the link during repository matching stops the migration before upload", async () => {
  const t = setup();
  const waiting = Promise.withResolvers<unknown>();
  t.replies.set("threadHandoff.options", waiting.promise);
  const task = t.call("threads.moveWorkspace", move);
  await Bun.sleep(0);
  expect(t.requests.at(-1)?.tag).toBe("threadHandoff.options");
  t.settings.set("peerRoutes", []);
  waiting.resolve({ options: t.options });
  expect(await task).toMatchObject({ _tag: "Failure" });
  expect(t.requests.some((row) => row.tag === "threadHandoff.start")).toBe(false);
  expect(t.leases.size).toBe(0);
});

const confirming = { state: "departing", handoffId: "move", environmentId: "there", projectId: "other", confirmingImport: true };

test("a lost import reply waits for the same native handoff and a retry verifies the existing worktree without packing again", async () => {
  const t = setup();
  const source = t.hub.vmThreads("source")[0]!;
  t.replies.set("threadHandoff.start", () => {
    t.replies.set("sourceProjection", { thread: { ...original, handoff: confirming } });
    return new Error("Import reply lost");
  });
  const task = t.call("threads.moveWorkspace", move);
  await Bun.sleep(0);
  expect(t.hub.listenerCount("shell")).toBe(1);
  expect(t.store.threadVm("original")).toBe("source");
  expect(t.store.threadVm("imported")).toBeNull();
  source.handoff = { ...departed, handoffId: "another" };
  t.hub.emit("shell");
  await Bun.sleep(0);
  expect(t.sent).toEqual([]);
  source.handoff = departed;
  t.replies.set("sourceProjection", { thread: source });
  expect(t.hub.shell().threads?.[0]?.handoff).toMatchObject({ environmentId: "there" });
  t.hub.emit("shell");
  const result = await task;
  expect(result).toMatchObject({ _tag: "Success", value: { cwd: "/vms/dest/workspace/worktrees/new" } });
  expect(t.hub.shell().threads?.[0]?.handoff).toMatchObject({ environmentId: t.settings.get("bridgeId") });
  expect(await t.call("threads.moveWorkspace", move)).toEqual(result);
  expect(t.requests.filter((row) => row.tag === "threadHandoff.start")).toHaveLength(1);
  expect(t.requests.filter((row) => row.tag === "threadHandoff.options")).toHaveLength(1);
  expect(t.store.threadVm("original")).toBe("source");
  expect(t.store.threadVm("imported")).toBe("dest");
  expect(t.hub.listenerCount("shell")).toBe(0);
  expect(t.leases.size).toBe(0);
});

test("cancelling the wait does not cancel the native import or duplicate it after reconnect", async () => {
  const t = setup();
  t.replies.set("sourceProjection", { thread: { ...original, handoff: confirming } });
  const task = t.call("threads.moveWorkspace", move);
  await Bun.sleep(0);
  expect(t.hub.listenerCount("shell")).toBe(1);
  t.client.cancels.get("1")!();
  await task;
  expect(t.sent).toEqual([]);
  expect(t.hub.listenerCount("shell")).toBe(0);
  expect(t.leases.size).toBe(0);
  t.replies.set("sourceProjection", { thread: { ...original, handoff: departed } });
  expect(await t.call("threads.moveWorkspace", move)).toMatchObject({ _tag: "Success" });
  expect(t.requests.some(({ tag }) => tag.startsWith("threadHandoff."))).toBe(false);
});

test("a direct start recovers a lost result only for the requested destination, never for a stale card", async () => {
  const t = setup();
  t.replies.set("threadHandoff.start", new Error("Already moved"));
  t.replies.set("sourceProjection", { thread: { ...original, handoff: departed } });
  expect(await t.call("threadHandoff.start", { ...start, turnItemId: "old" })).toMatchObject({ _tag: "Failure" });
  expect(await t.call("threadHandoff.start", { ...start, projectId: "different" })).toMatchObject({ _tag: "Failure" });
  expect(t.store.threadVm("imported")).toBeNull();
  expect(await t.call("threadHandoff.start", start)).toEqual({
    _tag: "Success",
    value: { ...departed, environmentId: t.settings.get("bridgeId") },
  });
  expect(t.leases.size).toBe(0);
});

test("recovery rejects conflicting ownership, changed grants, and unrelated destination threads", async () => {
  const t = setup();
  const refused = async () => expect(await t.call("threads.moveWorkspace", move)).toMatchObject({ _tag: "Failure" });
  t.replies.set("sourceProjection", { thread: { ...original, handoff: { ...confirming, projectId: "different" } } });
  await refused();
  t.replies.set("sourceProjection", { thread: { ...original, handoff: departed } });
  t.replies.set("orchestration.getThreadProjection", { thread: { ...imported, historyOrigin: undefined } });
  await refused();
  t.replies.set("orchestration.getThreadProjection", { thread: { ...imported, projectId: "different" } });
  await refused();
  const saved = t.settings.get("peerRoutes");
  t.replies.set("orchestration.getThreadProjection", () => {
    t.settings.set("peerRoutes", []);
    return { thread: imported };
  });
  await refused();
  expect(t.store.threadVm("imported")).toBeNull();
  t.settings.set("peerRoutes", saved);
  t.store.setThreadVm("imported", "source");
  t.replies.set("orchestration.getThreadProjection", { thread: imported });
  await refused();
  expect(t.store.threadVm("imported")).toBe("source");
  expect(t.store.threadVm("original")).toBe("source");
  expect(t.requests.some(({ tag }) => tag === "threadHandoff.start")).toBe(false);
});

test("a local Git scratch folder can move into an explicit project, without bypassing native refusals or moving its parent", async () => {
  const t = setup();
  const choice = { environmentId: "there", projectId: null, projectSelectionRequired: true, reason: "Choose the destination project for this thread." };
  t.options[0] = choice;
  const refs = { isRepo: true, isAtRepositoryRoot: true, hasPrimaryRemote: false };
  const refused = async () => expect(await t.call("threads.moveWorkspace", move)).toMatchObject({ _tag: "Failure" });
  await refused();
  t.replies.set("vcs.listRefs", { ...refs, isAtRepositoryRoot: false });
  await refused();
  t.replies.set("vcs.listRefs", refs);
  t.options[0] = { ...choice, projectChoices: [{ id: "another" }] };
  await refused();
  t.options[0] = { environmentId: "there", projectId: null, reason: "This thread's folder is not a Git repository with a commit." };
  expect(JSON.stringify(await t.call("threads.moveWorkspace", move))).toContain("Git repository with a commit");
  expect(t.requests.some(({ tag }) => tag === "threadHandoff.start")).toBe(false);
  t.options[0] = choice;
  expect(await t.call("threads.moveWorkspace", move)).toMatchObject({ _tag: "Success" });
  expect(t.requests.find(({ tag }) => tag === "threadHandoff.start")?.payload).toEqual(start);
  expect(t.store.threadVm("original")).toBe("source");
});

test("a thread does not move into a repository kept separate on a VM it shares", async () => {
  const t = setup();
  t.settings.set("repoRules", [{ repo: "example/repo", provider: null, size: null, separate: { github: false, agent: null } }]);
  expect(await t.call("threads.moveWorkspace", move)).toMatchObject({ _tag: "Failure" });
  t.store.addProjectVm("other", "source");
  t.store.setCheckout("other", "source", "/workspace/repo");
  expect(JSON.stringify(await t.call("threads.moveWorkspace", move))).toContain("no longer uses for new work");
  expect(t.requests.filter(({ tag }) => tag === "threadHandoff.start" || tag === "threads.moveWorkspace")).toEqual([]);
});

test("a thread is not handed off to another repository's own VM", async () => {
  const t = setup();
  t.store.db.run("UPDATE vms SET own = ? WHERE id = 'dest'", JSON.stringify({ repo: "example/repo", separate: { github: false, agent: null } }));
  expect(JSON.stringify(await t.call("threadHandoff.start", { threadId: "original", environmentId: "there", projectId: "other" }))).toContain("may not go on that VM");
  expect(t.requests.some(({ tag }) => tag === "threadHandoff.start")).toBe(false);
});

test("a definitive native failure leaves the source in place and reports the reason without another start", async () => {
  const t = setup();
  const lastError = "Commit or stash changes in the tracked repository first.";
  t.replies.set("threadHandoff.start", () => {
    const handoff = { ...confirming, state: "failed", lastError };
    t.replies.set("sourceProjection", { thread: { ...original, handoff } });
    return new Error("T3 threadHandoff.start failed");
  });
  expect(await t.call("threads.moveWorkspace", move)).toMatchObject({
    _tag: "Failure",
    cause: [{ error: { _tag: "OrchestrationDispatchCommandError", message: lastError } }],
  });
  expect(t.requests.filter(({ tag }) => tag === "threadHandoff.start")).toHaveLength(1);
  expect(t.store.threadVm("original")).toBe("source");
  expect(t.store.threadVm("imported")).toBeNull();
});
