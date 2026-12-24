import { EventEmitter } from "node:events";
import { describe, expect, test } from "bun:test";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { Fleet } from "../src/fleet.ts";
import { Hub } from "../src/gateway/hub.ts";
import { translate } from "../src/gateway/paths.ts";
import { frameText, Rpc, shellEveryMs, type RpcClient } from "../src/gateway/rpc.ts";
import { threadsOf, type Shell, type ShellItem, type Wire } from "../src/gateway/types.ts";
import { Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import type { Traffic } from "../src/traffic.ts";
import type { Backend, Frame } from "../src/vm/backend.ts";
import { testEncryption } from "./key.ts";

const traffic = { record: () => {} } as unknown as Traffic;

/** vm1 holds project p1 and threads t1 and t2, vm2 a thread t3. Both last reported before VM Bridge started. */
function setup() {
  const store = new Store(openDatabase(":memory:"), testEncryption);
  for (const id of ["vm1", "vm2"]) store.insertVm({ id, provider: "boxd", name: id, size: "2x8", state: "ready", createdAt: 0 });
  store.insertProject({ id: "p1", url: "https://github.com/acme/app.git", branch: null, title: "app", createdAt: 0 });
  store.addProjectVm("p1", "vm1");
  store.setCheckout("p1", "vm1", "/workspace/app");
  store.setThreadVm("t3", "vm2");
  store.saveSnapshot("vm1", "shell", {
    snapshotSequence: 1,
    threads: [
      { id: "t1", projectId: "p1", title: "Fix login", worktreePath: "/workspace/app/.t3/wt/1" },
      { id: "t2", projectId: "p1", title: "Add tests", latestMessagePreview: "Started in t3-thread://v2/env-b/t1" },
    ],
  });
  store.saveSnapshot("vm2", "shell", { snapshotSequence: 1, threads: [{ id: "t3", projectId: "p2", title: "On vm2" }] });
  const fleet = Object.assign(new EventEmitter(), { backend: () => undefined, touch: () => {} }) as unknown as Fleet;
  const settings = new Settings(store.db);
  const hub = new Hub(store, settings, fleet, traffic, { get: () => null, lastDisk: () => null });
  const rpc = new Rpc(hub, {} as never, {} as never, traffic, () => false);
  let shellStream: (frame: Frame) => void = () => {};
  /** vm1's T3 connects, as `environmentId`, and its shell stream starts. */
  const connect = async (environmentId: string) => {
    const backend = {
      call: async (tag: string) => (tag === "server.getConfig" ? { environment: { environmentId, orchestrationProtocolVersion: 2 }, providers: [] } : {}),
      request: (tag: string, _payload: unknown, handler: (frame: Frame) => void) => {
        if (tag === "orchestration.subscribeShell") shellStream = handler;
        return () => {};
      },
    } as unknown as Backend;
    await fleet.onConnect("vm1", backend);
  };
  const report = (item: Wire) => shellStream({ _tag: "Chunk", requestId: "1", values: [item] });
  const client = (clientId: string) => {
    const sent: Wire[] = [];
    const rpcClient: RpcClient = { clientId, cancels: new Map(), send: (frame) => sent.push(frame), open: () => true };
    return { sent, rpcClient };
  };
  const titles = async (threadIds: string[]) => {
    const { sent, rpcClient } = client("reader");
    await rpc.handle(rpcClient, { _tag: "Request", id: 1, tag: "orchestration.getThreadTitles", payload: { threadIds } });
    return (sent[0]!.exit as Wire).value;
  };
  return { store, settings, hub, rpc, connect, report, client, titles };
}

/**
 * A client that follows the merged shell by T3's rules (`applyShellStreamEvent`): a snapshot replaces what it has, and
 * any other item counts only when its sequence is above the last.
 */
async function follow({ rpc, client }: Pick<ReturnType<typeof setup>, "rpc" | "client">, clientId: string, payload: Wire = {}) {
  const { sent, rpcClient } = client(clientId);
  const threads = new Map<string, Wire>();
  const projects = new Map<string, Wire>();
  let sequence = -1;
  let read = 0;
  await rpc.handle(rpcClient, { _tag: "Request", id: 1, tag: "orchestration.subscribeShell", payload });
  const state = () => {
    for (const item of sent.slice(read).flatMap((frame) => frame.values as ShellItem[])) {
      if (item.kind === "snapshot") {
        threads.clear();
        projects.clear();
        for (const thread of item.snapshot!.threads!) threads.set(thread.id, thread);
        for (const project of item.snapshot!.projects!) projects.set(project.id, project);
        sequence = item.snapshot!.snapshotSequence!;
      } else if (item.sequence! > sequence) {
        sequence = item.sequence!;
        if (item.kind === "thread.updated") threads.set(item.thread!.id, item.thread!);
        else if (item.kind === "thread.removed") threads.delete(item.threadId!);
        else if (item.kind === "project.updated") projects.set(item.project!.id, item.project!);
        else if (item.kind === "project.removed") projects.delete(item.projectId!);
      }
    }
    read = sent.length;
    return { sequence, threads: Object.fromEntries(threads), projects: Object.fromEntries(projects) };
  };
  return { sent, rpcClient, state, kinds: () => sent.map((frame) => (frame.values as ShellItem[]).map((item) => item.kind)) };
}

/** What `follow` should have: the shell the hub shows. */
const shown = (shell: Shell) => ({
  sequence: shell.snapshotSequence!,
  threads: Object.fromEntries(shell.threads!.map((thread) => [thread.id, thread])),
  projects: Object.fromEntries(shell.projects!.map((project) => [project.id, project])),
});

const row = (shell: Shell, id: string) => threadsOf(shell).find((thread) => thread.id === id);

describe("the merged shell", () => {
  test("title reads never build the shell and follow renames, moves, deletes and held commands", async () => {
    const { hub, connect, report, titles, settings, store } = setup();
    await connect("env-a");
    hub.shell = () => { throw new Error("a title read rebuilt the shell"); };
    expect(await titles(["t1", "t3", "missing"])).toEqual({ t1: "Fix login", t3: "On vm2" });
    report({ kind: "thread.updated", thread: { id: "t1", title: "Renamed" }, location: "active", sequence: 2 });
    expect(await titles(["t1"])).toEqual({ t1: "Renamed" });
    report({ kind: "thread.updated", thread: { id: "new", title: "t3-thread://v2/env-a/t1" }, location: "archive", sequence: 3 });
    expect(await titles(["new"])).toEqual({ new: `t3-thread://v2/${settings.get("bridgeId")}/t1` });
    report({ kind: "thread.removed", threadId: "new", location: "archive", sequence: 4 });
    expect(await titles(["new"])).toEqual({});
    store.updateVm("vm2", { state: "sleeping" });
    hub.holdCommand({ type: "thread.metadata.update", threadId: "t3", commandId: "rename", title: "Pending" });
    expect(await titles(["t3"])).toEqual({ t3: "Pending" });
    hub.holdCommand({ type: "thread.delete", threadId: "t3", commandId: "remove" });
    expect(await titles(["t3"])).toEqual({});
    report({ kind: "snapshot", snapshot: { snapshotSequence: 5, threads: [] } });
    expect(await titles(["t1", "t2"])).toEqual({});
    hub.close();
  });

  test("a thread-only read resolves its owner once, while a mixed request still checks both owners", async () => {
    const { hub, store } = setup();
    const owner = store.threadVm.bind(store);
    const lookedUp: string[] = [];
    store.threadVm = (id) => {
      lookedUp.push(id);
      return owner(id);
    };
    const read = "orchestration.getThreadProjection";
    const payload = { threadId: "t1" };
    expect(await hub.prepare(read, payload, false)).toEqual({ vmId: "vm1", payload });
    expect(lookedUp).toEqual(["t1"]);
    await expect(hub.prepare(read, { ...payload, sourceThreadId: "t3" }, false)).rejects.toThrow("mixes projects");
    hub.close();
  });

  test("a repeated read reuses it, and a VM's report, a moved checkout, a VM's environment and a removed VM each show at once", async () => {
    const { store, settings, hub, connect, report, titles } = setup();
    await connect("env-a");
    const first = hub.shell();
    expect(hub.shell()).toBe(first);
    expect(await titles(["t1", "t2", "t3"])).toEqual({ t1: "Fix login", t2: "Add tests", t3: "On vm2" });

    // Only the thread that changed is translated again.
    report({ kind: "thread.updated", thread: { id: "t1", projectId: "p1", title: "Fix login on Safari", worktreePath: "/workspace/app/.t3/wt/1" }, location: "active", sequence: 2 });
    const second = hub.shell();
    expect(second).not.toBe(first);
    expect(row(second, "t2")).toBe(row(first, "t2")!);
    expect(await titles(["t1"])).toEqual({ t1: "Fix login on Safari" });
    expect(row(second, "t1")?.worktreePath).toBe("/projects/p1/app/.t3/wt/1");

    // None of these sends a shell event.
    store.setCheckout("p1", "vm1", "/workspace/app-2");
    expect(row(hub.shell(), "t1")?.worktreePath).toBe("/vms/vm1/workspace/app/.t3/wt/1");

    expect(row(hub.shell(), "t2")?.latestMessagePreview).toBe("Started in t3-thread://v2/env-b/t1");
    await connect("env-b");
    expect(row(hub.shell(), "t2")?.latestMessagePreview).toBe(`Started in t3-thread://v2/${settings.get("bridgeId")}/t1`);

    store.updateVm("vm2", { state: "gone" });
    expect(row(hub.shell(), "t3")).toBeUndefined();
    expect(await titles(["t3"])).toEqual({});
  });

  test("a client is sent only the threads that changed, and ends up with the list the server has", async () => {
    const context = setup();
    const { hub, connect, report } = context;
    await connect("env-a");
    const follower = await follow(context, "c1");
    expect(follower.state()).toEqual(shown(hub.shell()));

    report({ kind: "thread.updated", thread: { id: "t1", projectId: "p1", title: "Renamed" }, location: "active", sequence: 2 });
    expect(follower.sent.at(-1)!.values).toEqual([
      { kind: "thread.updated", location: "active", thread: row(hub.shell(), "t1"), sequence: hub.shell().snapshotSequence },
    ]);

    // Several at once: a new thread, one archived, one removed and a project's new settings.
    report({ kind: "thread.updated", thread: { id: "t9", projectId: "p1", title: "New" }, location: "active", sequence: 3 });
    report({ kind: "thread.updated", thread: { id: "t1", projectId: "p1", title: "Renamed", archivedAt: "2026-12-01T00:00:00Z" }, location: "archive", sequence: 4 });
    report({ kind: "thread.removed", threadId: "t2", location: "active", sequence: 5 });
    report({ kind: "project.updated", project: { id: "p1", title: "app", workspaceRoot: "/workspace/app", scripts: [{ id: "dev" }] }, sequence: 6 });
    await Bun.sleep(shellEveryMs + 50);
    expect(follower.kinds()).toEqual([["snapshot"], ["thread.updated"], ["project.updated", "thread.updated", "thread.removed", "thread.removed"]]);
    expect(Object.keys(follower.state().threads).sort()).toEqual(["t3", "t9"]);
    expect(follower.state()).toEqual(shown(hub.shell()));
  });

  test("when more changed than there are sequences for, every client is sent the whole list, made text once", async () => {
    const context = setup();
    const { hub, connect, report } = context;
    await connect("env-a");
    const followers = [await follow(context, "c1"), await follow(context, "c2")];
    report({ kind: "snapshot", snapshot: { snapshotSequence: 5, projects: [], threads: [{ id: "t1", title: "One" }, { id: "t2", title: "Two" }] } });
    const [first, second] = followers.map(({ sent }) => sent.at(-1)!);
    expect(followers[0]!.kinds()).toEqual([["snapshot"], ["snapshot"]]);
    expect((first!.values as Wire[])[0]).toBe((second!.values as Wire[])[0]!);
    for (const frame of [first!, second!]) expect(frameText(frame)).toBe(JSON.stringify(frame));
    for (const { state } of followers) expect(state()).toEqual(shown(hub.shell()));
  });

  test("a change that shows nothing new still moves a client's sequence on, which its own commands wait for", async () => {
    const context = setup();
    const { hub, connect, report } = context;
    await connect("env-a");
    const current = await follow(context, "current", { acceptShellDeltas: true });
    const older = await follow(context, "older");
    // The VM reconnects and reports the same threads.
    report({ kind: "snapshot", snapshot: { ...context.store.snapshot<Shell>("vm1", "shell"), snapshotSequence: 9 } });
    expect(current.sent.at(-1)!.values).toEqual([{ kind: "cursor", sequence: hub.shell().snapshotSequence }]);
    // Clients from before T3 had that item do not know it.
    expect(older.kinds()).toEqual([["snapshot"], ["snapshot"]]);
    for (const { state } of [current, older]) expect(state()).toEqual(shown(hub.shell()));
  });

  test("a burst of changes is sent at once, then twice a second at most, and always ends on the latest", async () => {
    const context = setup();
    const { hub, connect, report } = context;
    await connect("env-a");
    const rename = (title: string, sequence: number) => report({ kind: "thread.updated", thread: { id: "t1", projectId: "p1", title }, location: "active", sequence });
    const title = (follower: Awaited<ReturnType<typeof follow>>) => follower.state().threads.t1?.title;
    const early = await follow(context, "early");
    const gone = await follow(context, "gone");
    for (let step = 1; step <= 20; step++) rename(`Step ${step}`, step + 1);
    expect(early.sent).toHaveLength(2);
    expect(title(early)).toBe("Step 1");
    // One that connects in between starts from the latest, and is not sent it twice.
    const late = await follow(context, "late");
    gone.rpcClient.cancels.get("1")!();

    await Bun.sleep(shellEveryMs + 50);
    expect(early.sent).toHaveLength(3);
    expect(title(early)).toBe("Step 20");
    expect(late.sent).toHaveLength(1);
    expect(title(late)).toBe("Step 20");
    expect(title(gone)).toBe("Step 1");

    // Nothing more is sent until the next change, which goes out at once, also to a client that skipped one.
    await Bun.sleep(shellEveryMs + 50);
    expect(early.sent).toHaveLength(3);
    rename("Done", 30);
    for (const { state } of [early, late]) expect(state()).toEqual(shown(hub.shell()));
    expect(title(late)).toBe("Done");
  });

  test("a VM reporting hundreds of threads keeps its own and new ones, not another VM's", async () => {
    const { store, hub, connect, report } = setup();
    await connect("env-a");
    store.setThreadVm("t-150", "vm2");
    const threads = Array.from({ length: 250 }, (_, index) => ({ id: `t-${index}`, projectId: "p1", title: `Thread ${index}` }));
    report({ kind: "snapshot", snapshot: { snapshotSequence: 5, projects: [], threads } });
    const listed = () => threadsOf(hub.shell()).filter((thread) => thread.id.startsWith("t-")).map((thread) => thread.id);
    expect(listed()).toHaveLength(249);
    expect(listed()).not.toContain("t-150");
    expect(store.threadVm("t-249")).toBe("vm1");
    expect(store.threadVm("t-150")).toBe("vm2");

    report({ kind: "thread.updated", thread: { ...threads[200]!, title: "Renamed" }, location: "active", sequence: 6 });
    expect(listed()).toHaveLength(249);
    expect(row(hub.shell(), "t-200")?.title).toBe("Renamed");
  });
});

test("path translation keeps a `__proto__` key as a key", () => {
  const project = { id: "p1", url: "https://github.com/acme/app.git", branch: null, title: "app", createdAt: 0, vms: [{ vmId: "vm1", checkoutPath: "/workspace/app" }] };
  const sent = JSON.parse('{"__proto__": {"cwd": "/workspace/app"}, "cwd": "/workspace/app/src"}') as Wire;
  const shown = translate(sent, "vm1", "out", [project]) as Wire;
  expect(Object.getPrototypeOf(shown)).toBe(Object.prototype);
  expect(JSON.stringify(shown)).toBe('{"__proto__":{"cwd":"/projects/p1/app"},"cwd":"/projects/p1/app/src"}');
});
