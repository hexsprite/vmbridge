import { EventEmitter } from "node:events";
import { describe, expect, test } from "bun:test";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { Fleet } from "../src/fleet.ts";
import { Hub } from "../src/gateway/hub.ts";
import { Rpc, type RpcClient } from "../src/gateway/rpc.ts";
import type { ServerConfig, Wire } from "../src/gateway/types.ts";
import { Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import type { Traffic } from "../src/traffic.ts";
import type { Backend } from "../src/vm/backend.ts";
import { testEncryption } from "./key.ts";

const traffic = { record: () => {}, refused: () => {} } as unknown as Traffic;
const unmeasured = { get: () => null, lastDisk: () => null };

/** A T3 release with the thread and pull request features VM Bridge relays, and one from before them. */
const newer: ServerConfig = {
  environment: {
    orchestrationProtocolVersion: 2,
    capabilities: {
      threadForceStop: true,
      threadStop: true,
      commandOutputStreaming: true,
      sideChats: true,
      freshContext: true,
      pullRequests: true,
      threadPullRequests: true,
      threadPullRequestLinking: true,
      pullRequestChecks: true,
    },
  },
  providers: [],
};
const older: ServerConfig = { environment: { orchestrationProtocolVersion: 2, capabilities: {} }, providers: [] };

interface Options {
  /** Connected VMs. The others sleep. */
  awake?: Record<string, Backend>;
  /** What a sleeping VM is once woken. */
  asleep?: Record<string, Backend>;
  /** The T3 config each VM last reported. */
  configs?: Record<string, ServerConfig>;
  shells?: Record<string, Wire>;
  /** Waking waits for this. */
  wake?: Promise<void>;
}

/** Three VMs: p1 on vm1, p2 on vm2, p3 on vm3, thread tN on vmN. p4 is on no VM yet. */
function setup({ awake = {}, asleep = {}, configs = {}, shells = {}, wake }: Options = {}) {
  const store = new Store(openDatabase(":memory:"), testEncryption);
  for (const [index, vmId] of ["vm1", "vm2", "vm3"].entries()) {
    const n = index + 1;
    store.insertVm({ id: vmId, provider: "instabox", name: vmId, size: "4x8", state: awake[vmId] ? "ready" : "sleeping", createdAt: 0 });
    store.insertProject({ id: `p${n}`, url: `https://github.com/acme/app${n}.git`, branch: null, title: `app${n}`, createdAt: 0 });
    store.addProjectVm(`p${n}`, vmId);
    store.setCheckout(`p${n}`, vmId, `/workspace/app${n}`);
    store.setThreadVm(`t${n}`, vmId);
  }
  store.insertProject({ id: "p4", url: "https://github.com/acme/app4.git", branch: null, title: "app4", createdAt: 0 });
  for (const [vmId, config] of Object.entries(configs)) store.saveSnapshot(vmId, "config", config);
  for (const [vmId, shell] of Object.entries(shells)) store.saveSnapshot(vmId, "shell", shell);
  const woken: string[] = [];
  let leases = 0;
  const fleet = Object.assign(new EventEmitter(), {
    backend: (id: string) => awake[id],
    connected: () => Object.keys(awake),
    ensure: async (id: string) => {
      woken.push(id);
      await wake;
      return awake[id] ?? asleep[id];
    },
    lease: () => {
      leases++;
      return () => leases--;
    },
    join: () => undefined,
    machineAway: () => false,
    refusal: () => null,
  }) as unknown as Fleet;
  const hub = new Hub(store, new Settings(store.db), fleet, traffic, unmeasured);
  return { hub, store, woken, leases: () => leases, rpc: new Rpc(hub, {} as never, {} as never, traffic, () => false) };
}

function client() {
  const sent: Wire[] = [];
  const rpcClient: RpcClient = { clientId: "c1", cancels: new Map(), send: (frame) => sent.push(frame as Wire), open: () => true };
  return { sent, rpcClient };
}

/** A VM's T3 server: answers each tag with `answer(tag, payload)`, fails where it throws, and streams on `push`. */
function fakeVm(answer: (tag: string, payload: Wire) => unknown = (tag) => ({ from: tag })) {
  const requests: { tag: string; payload: Wire }[] = [];
  const streams = new Set<(values: unknown[]) => void>();
  const backend = {
    request: (tag: string, payload: Wire, handler: (frame: Wire) => void) => {
      requests.push({ tag, payload });
      if (tag.includes("subscribe")) {
        const push = (values: unknown[]) => handler({ _tag: "Chunk", values });
        streams.add(push);
        return () => streams.delete(push);
      }
      queueMicrotask(() => {
        try {
          handler({ _tag: "Exit", exit: { _tag: "Success", value: answer(tag, payload) } });
        } catch {
          handler({ _tag: "Exit", exit: { _tag: "Failure", cause: [] } });
        }
      });
      return () => {};
    },
    call(tag: string, payload: Wire) {
      requests.push({ tag, payload });
      return Promise.resolve().then(() => answer(tag, payload));
    },
  } as unknown as Backend;
  return { backend, requests, push: (values: unknown[]) => streams.forEach((push) => push(values)) };
}

const request = (id: number, tag: string, payload: Wire = {}) => ({ _tag: "Request" as const, id, tag, payload });
const exitOf = (sent: Wire[], id: number) => sent.find((frame) => frame.requestId === id && frame._tag === "Exit")?.exit as Wire;
const valueOf = (sent: Wire[], id: number) => exitOf(sent, id).value as Wire;
const errorOf = (sent: Wire[], id: number) => ((exitOf(sent, id).cause as Wire[])[0] as Wire).error as Wire;
const dispatch = (id: number, command: Wire) => request(id, "orchestration.dispatchCommand", { commandId: `c${id}`, ...command });

describe("thread and pull request features across a mixed fleet", () => {
  test("actions show while any VM's T3 serves them, reads only while every VM's does", () => {
    const capabilities = (configs: Record<string, ServerConfig>) => {
      const { hub } = setup({ configs });
      return hub.descriptor().capabilities as Wire;
    };
    const mixed = capabilities({ vm1: newer, vm2: older });
    expect(mixed).toMatchObject({ threadForceStop: true, sideChats: true, freshContext: true, linkedThreadRefreshes: true });
    expect(mixed).not.toHaveProperty("commandOutputStreaming");
    expect(mixed).not.toHaveProperty("pullRequestChecks");
    expect(capabilities({ vm1: newer, vm2: newer })).toMatchObject({ commandOutputStreaming: true, pullRequestChecks: true });
    const none = capabilities({ vm1: older });
    for (const capability of ["threadForceStop", "sideChats", "freshContext", "commandOutputStreaming", "pullRequestChecks"]) {
      expect(none).not.toHaveProperty(capability);
    }

    // A removed VM's older T3 holds nothing back.
    const { hub, store } = setup({ configs: { vm1: newer, vm2: older } });
    store.updateVm("vm2", { state: "gone" });
    expect(hub.descriptor().capabilities).toMatchObject({ commandOutputStreaming: true });
    expect(hub.config().threadLinkMetadata).toBe(true);
  });

  test("a single machine cannot enable fleet-wide reads, thread stop or VM-local settings", () => {
    const current = {
      ...newer,
      threadResumeCompletionMarker: true,
      threadFind: true,
      threadFindProgressive: true,
      threadFindServerSkills: true,
      secretProviderSettings: true,
      secretReferences: true,
      secretRequestReferences: true,
      featureFlags: { secretProviders: true },
    };
    for (const configs of [
      { vm1: current, vm2: older },
      { vm1: older, vm2: current },
    ]) {
      const { hub } = setup({ configs });
      const config = hub.config();
      expect(config.threadFind).not.toBe(true);
      expect(config.threadFindProgressive).not.toBe(true);
      expect(config.threadResumeCompletionMarker).not.toBe(true);
      expect(hub.descriptor().capabilities).not.toHaveProperty("threadStop");
      hub.close();
    }
    const { hub } = setup({ configs: { vm1: current, vm2: current } });
    expect(hub.descriptor().capabilities).toMatchObject({ threadStop: true, pullRequests: true, threadPullRequests: true, threadPullRequestLinking: true });
    const config = hub.config();
    expect(config).toMatchObject({ threadFind: true, threadFindProgressive: true, threadResumeCompletionMarker: true });
    for (const key of ["secretProviderSettings", "secretReferences", "secretRequestReferences", "threadFindServerSkills"]) expect(config[key]).not.toBe(true);
    expect((config.featureFlags as Wire)?.secretProviders).not.toBe(true);
    hub.close();
  });

  test("a side chat, fresh context, force stop or command output on an older VM's thread is refused before it reaches the VM", async () => {
    const vm1 = fakeVm(() => ({ sequence: 1 }));
    const vm2 = fakeVm(() => ({ sequence: 1 }));
    const { store, rpc } = setup({ awake: { vm1: vm1.backend, vm2: vm2.backend }, configs: { vm1: newer, vm2: older } });
    const { sent, rpcClient } = client();
    const sideChat = (sourceThreadId: string, targetThreadId: string) => ({
      type: "thread.fork",
      sourceThreadId,
      targetThreadId,
      sourcePoint: { type: "latest_stable" },
      sideChat: true,
    });
    const fresh = (threadId: string) => ({ type: "message.dispatch", threadId, text: "Start over", freshContext: true });

    await rpc.handle(rpcClient, dispatch(1, sideChat("t2", "side2")));
    await rpc.handle(rpcClient, dispatch(2, fresh("t2")));
    await rpc.handle(rpcClient, request(3, "orchestration.forceStopThread", { threadId: "t2" }));
    await rpc.handle(rpcClient, request(4, "orchestration.subscribeCommandOutput", { threadId: "t2", itemId: "i1" }));
    expect(errorOf(sent, 1)).toMatchObject({ _tag: "OrchestrationV2DispatchCommandError", message: "This thread's VM runs a T3 release without side chats." });
    expect(errorOf(sent, 2)).toMatchObject({ _tag: "OrchestrationV2DispatchCommandError", commandType: "message.dispatch" });
    expect(errorOf(sent, 3)).toEqual({ _tag: "OrchestrationV2ForceStopThreadError", threadId: "t2" });
    expect(errorOf(sent, 4)).toMatchObject({ _tag: "OrchestrationV2CommandOutputError", threadId: "t2" });
    expect(vm2.requests).toEqual([]);

    // The newer VM serves them, and its side chat is routed to it before its shell lists it.
    await rpc.handle(rpcClient, dispatch(5, sideChat("t1", "side1")));
    await rpc.handle(rpcClient, dispatch(6, fresh("t1")));
    await rpc.handle(rpcClient, request(7, "orchestration.forceStopThread", { threadId: "t1" }));
    await rpc.handle(rpcClient, request(8, "orchestration.subscribeCommandOutput", { threadId: "t1", itemId: "i1" }));
    await Bun.sleep(0);
    expect(vm1.requests.map((sent) => sent.tag)).toEqual([
      "orchestration.dispatchCommand",
      "orchestration.dispatchCommand",
      "orchestration.forceStopThread",
      "orchestration.subscribeCommandOutput",
    ]);
    for (const id of [5, 6, 7]) expect(exitOf(sent, id)._tag).toBe("Success");
    vm1.push([{ kind: "replace", text: "building\n", truncated: false, running: true }]);
    expect(sent.at(-1)).toMatchObject({ _tag: "Chunk", requestId: 8, values: [{ kind: "replace", text: "building\n" }] });
    expect(store.threadVm("side1")).toBe("vm1");
  });

  test("a fresh context for a VM last seen on an older T3 waits for its wake instead of being held, and is refused if still older", async () => {
    const asleep = { vm2: fakeVm().backend };
    const message = { type: "message.dispatch", threadId: "t2", text: "Start over", freshContext: true };
    const stale = setup({ asleep, configs: { vm2: older } });
    const { sent, rpcClient } = client();
    await stale.rpc.handle(rpcClient, dispatch(1, message));
    expect(stale.woken).toEqual(["vm2"]);
    expect(errorOf(sent, 1)).toMatchObject({ _tag: "OrchestrationV2DispatchCommandError", message: "This thread's VM runs a T3 release that cannot start a fresh context." });
    expect(stale.store.heldCommands("vm2")).toEqual([]);
    expect(stale.leases()).toBe(0);

    const current = setup({ asleep, configs: { vm2: newer } });
    await current.rpc.handle(rpcClient, dispatch(2, message));
    expect(exitOf(sent, 2)._tag).toBe("Success");
    expect(current.store.heldCommands("vm2")).toHaveLength(1);
  });

  test("an interrupt while the VM wakes stops the request before it reaches the VM, and lets the VM sleep", async () => {
    let wakeUp = () => {};
    const vm2 = fakeVm(() => null);
    const comment = { projectId: "p2", repository: "acme/app2", number: 7, body: "Looks good" };
    const run = async (interrupt: boolean) => {
      const wake = new Promise<void>((resolve) => (wakeUp = resolve));
      const { rpc, woken, leases } = setup({ asleep: { vm2: vm2.backend }, wake });
      const { sent, rpcClient } = client();
      const handled = rpc.handle(rpcClient, request(1, "pullRequests.comment", comment));
      await Bun.sleep(5);
      // A comment wakes its project's VM and holds it awake.
      expect(woken).toEqual(["vm2"]);
      expect(leases()).toBe(1);
      if (interrupt) await rpc.handle(rpcClient, { _tag: "Interrupt", requestId: 1 });
      wakeUp();
      await handled;
      await Bun.sleep(0);
      return { sent, leases: leases(), cancels: rpcClient.cancels.size };
    };

    expect(await run(true)).toEqual({ sent: [], leases: 0, cancels: 0 });
    expect(vm2.requests).toEqual([]);

    const answered = await run(false);
    expect(vm2.requests).toEqual([{ tag: "pullRequests.comment", payload: comment }]);
    expect(answered).toMatchObject({ leases: 0, cancels: 0 });
    expect(exitOf(answered.sent, 1)).toEqual({ _tag: "Success", value: null });
  });

  test("a new repository in a checkout wakes its VM, and one for a project on no VM places nothing", async () => {
    const vm2 = fakeVm(() => null);
    const { rpc, woken } = setup({ asleep: { vm2: vm2.backend } });
    const { sent, rpcClient } = client();
    await rpc.handle(rpcClient, request(1, "vcs.init", { cwd: "/projects/p2/app2" }));
    await Bun.sleep(0);
    expect(vm2.requests).toEqual([{ tag: "vcs.init", payload: { cwd: "/workspace/app2" } }]);
    await rpc.handle(rpcClient, request(2, "vcs.init", { cwd: "/projects/p4/app4" }));
    expect(JSON.stringify(exitOf(sent, 2))).toContain("cannot tell which VM");
    expect(woken).toEqual(["vm2"]);
  });

  test("a sleeping VM's finished command shows the output its saved transcript holds, without waking it", async () => {
    const { store, rpc, woken } = setup({ configs: { vm2: newer } });
    store.saveProjection("t2", "vm2", null, null, {
      turnItems: [
        { id: "i1", type: "command_execution", output: "ok\n" },
        { id: "i2", type: "command_execution", outputOmitted: true },
      ],
    });
    const { sent, rpcClient } = client();
    await rpc.handle(rpcClient, request(1, "orchestration.subscribeCommandOutput", { threadId: "t2", itemId: "i1" }));
    await rpc.handle(rpcClient, request(2, "orchestration.subscribeCommandOutput", { threadId: "t2", itemId: "i2" }));
    expect(sent.filter((frame) => frame.requestId === 1)).toEqual([
      { _tag: "Chunk", requestId: 1, values: [{ kind: "replace", text: "ok\n", truncated: false, running: false }] },
      { _tag: "Exit", requestId: 1, exit: { _tag: "Success", value: null } },
    ]);
    expect(errorOf(sent, 2)).toMatchObject({ _tag: "OrchestrationV2CommandOutputError", threadId: "t2", message: "This thread's VM is asleep. Sending a message wakes it." });
    expect(woken).toEqual([]);
  });

  test("thread link metadata names every VM's threads, archived ones too", async () => {
    const { rpc } = setup({
      shells: {
        vm1: { threads: [{ id: "t1", title: "Fix login", projectId: "p1" }], archivedThreads: [] },
        vm2: { threads: [], archivedThreads: [{ id: "t2", title: "Old work", projectId: "p2", archivedAt: "2026-12-01T00:00:00.000Z" }] },
      },
    });
    const { sent, rpcClient } = client();
    await rpc.handle(rpcClient, request(1, "orchestration.getThreadLinkMetadata", { threadIds: ["t1", "t2", "t9"] }));
    expect(valueOf(sent, 1)).toEqual({ t1: { title: "Fix login", projectId: "p1" }, t2: { title: "Old work", projectId: "p2" } });
  });
});

describe("pull requests across VMs", () => {
  test("line counts and filter options are read per owning VM and merged, and no VM is woken", async () => {
    const answer = (labels: string[]) => (tag: string, payload: Wire) =>
      tag === "pullRequests.listStats"
        ? { stats: (payload.refs as Wire[]).map((ref) => ({ ...ref, additions: 1, deletions: 0 })) }
        : { labels: labels.map((name) => ({ name })), authors: [], references: [], truncated: false };
    const vm1 = fakeVm(answer(["bug"]));
    const vm2 = fakeVm(answer(["bug", "ui"]));
    const { rpc, woken } = setup({ awake: { vm1: vm1.backend, vm2: vm2.backend } });
    const { sent, rpcClient } = client();
    const ref = (n: number) => ({ projectId: `p${n}`, repository: `acme/app${n}`, number: n });
    await rpc.handle(rpcClient, request(1, "pullRequests.listStats", { refs: [ref(1), ref(2), ref(3)] }));
    expect(vm1.requests[0]?.payload).toEqual({ refs: [ref(1)] });
    expect(vm2.requests[0]?.payload).toEqual({ refs: [ref(2)] });
    expect((valueOf(sent, 1).stats as Wire[]).map((stat) => stat.projectId)).toEqual(["p1", "p2"]);

    await rpc.handle(rpcClient, request(2, "pullRequests.filterOptions", { kind: "labels", query: "b" }));
    expect(vm2.requests[1]?.payload).toEqual({ kind: "labels", query: "b", projectIds: ["p2"] });
    // p3's VM sleeps and p4 is on none, so their labels are missing.
    expect(valueOf(sent, 2)).toEqual({ labels: [{ name: "bug" }, { name: "ui" }], authors: [], references: [], truncated: true });
    await rpc.handle(rpcClient, request(3, "pullRequests.filterOptions", { kind: "labels", projectIds: ["p1", "p2"] }));
    expect(valueOf(sent, 3).truncated).toBe(false);
    expect(woken).toEqual([]);
  });

  test("a host's account comes from any awake VM that reads it, and fails as T3's own error when none does", async () => {
    const identity = { accountId: "1", host: "github.com", provider: "github", viewer: "octo" };
    const vm1 = fakeVm(() => {
      throw new Error("no project on this host");
    });
    const vm2 = fakeVm(() => identity);
    const { rpc } = setup({ awake: { vm1: vm1.backend, vm2: vm2.backend } });
    const { sent, rpcClient } = client();
    await rpc.handle(rpcClient, request(1, "pullRequests.routingIdentity", { host: "github.com" }));
    expect(valueOf(sent, 1)).toEqual(identity);

    const asleep = setup();
    await asleep.rpc.handle(rpcClient, request(2, "pullRequests.routingIdentity", { host: "github.com" }));
    expect(errorOf(sent, 2)).toEqual({ _tag: "PullRequestOperationError", operation: "routingIdentity", detail: "No awake VM reads this host." });
  });

  test("linked threads come from each awake VM for its own threads and from a sleeping VM's shell, and their changes are signalled", async () => {
    const link = { host: "github.com", repository: "Acme/App1", number: 7, url: "https://github.com/acme/app1/pull/7", source: "manual" };
    const row = (id: string, updatedAt: string, extra: Wire = {}) => ({ id, title: id, projectId: "p1", updatedAt, archivedAt: null, ...extra });
    const answered = (id: string) => ({ id, projectId: "p1", title: id, archivedAt: null, settled: false });
    // vm1 also claims vm2's thread, which must be dropped.
    const vm1 = fakeVm(() => ({ threads: [answered("t1"), answered("t2")] }));
    const { hub, store, rpc, woken } = setup({
      awake: { vm1: vm1.backend },
      shells: {
        vm1: { threads: [row("t1", "2026-12-01T00:00:00.000Z", { pullRequests: [link] })] },
        vm2: {
          threads: [
            row("t2", "2026-12-02T00:00:00.000Z", { pullRequests: [link] }),
            row("t2-dismissed", "2026-12-03T00:00:00.000Z", { pullRequests: [{ ...link, source: "stack-dismissed" }] }),
            row("t2-side", "2026-12-03T00:00:00.000Z", { pullRequests: [link], lineage: { sideChat: true } }),
            row("t2-other", "2026-12-03T00:00:00.000Z", { pullRequests: [{ ...link, number: 8 }] }),
          ],
        },
        vm3: { threads: [row("t3", "2026-12-01T00:00:00.000Z")] },
      },
    });
    for (const id of ["t2-dismissed", "t2-side", "t2-other"]) store.setThreadVm(id, "vm2");
    const { sent, rpcClient } = client();
    const ref = { projectId: "p1", host: "github.com", repository: "acme/app1", number: 7 };
    await rpc.handle(rpcClient, request(1, "pullRequests.linkedThreads", ref));
    expect(vm1.requests).toEqual([{ tag: "pullRequests.linkedThreads", payload: ref }]);
    expect(valueOf(sent, 1)).toEqual({ threads: [answered("t2"), answered("t1")] });
    expect(woken).toEqual([]);

    const listeners = hub.listenerCount("shell");
    await rpc.handle(rpcClient, request(2, "pullRequests.subscribeLinkedThreadRefreshes"));
    vm1.push([1]);
    // Settling a linked thread on a sleeping VM changes the answer; settling an unlinked one does not.
    await rpc.handle(rpcClient, dispatch(3, { type: "thread.settle", threadId: "t2" }));
    await rpc.handle(rpcClient, dispatch(4, { type: "thread.settle", threadId: "t3" }));
    expect(sent.filter((frame) => frame.requestId === 2).map((frame) => frame.values)).toEqual([[1], [2]]);

    await rpc.handle(rpcClient, { _tag: "Interrupt", requestId: 2 });
    vm1.push([2]);
    expect(sent.filter((frame) => frame.requestId === 2)).toHaveLength(2);
    expect(hub.listenerCount("shell")).toBe(listeners);
  });
});

describe("issues across the fleet", () => {
  const withIssues: ServerConfig = { environment: { orchestrationProtocolVersion: 2, capabilities: { issues: true, issueLinkedThreads: true } }, providers: [] };
  const configs = { vm1: withIssues, vm2: withIssues, vm3: withIssues };
  const ref = (n: number, key = "7") => ({ projectId: `p${n}`, tracker: "github", host: "github.com", scope: `acme/app${n}`, key });
  const issue = (n: number, key: string, updatedAt: string, createdAt = updatedAt) => ({ ...ref(n, key), projectTitle: `app${n}`, title: key, updatedAt, createdAt });
  const list = (n: number, entries: Wire[], extra: Wire = {}) => ({
    viewers: { "github.com": "octo" },
    trackers: [{ tracker: "github", host: "github.com", projectCount: 1, capabilities: {}, configured: true, detail: null }],
    entries,
    errors: [],
    nextCursors: { [`github.com acme/app${n}`]: `c${n}` },
    scopes: [{ projectId: `p${n}`, tracker: "github", host: "github.com", scope: `acme/app${n}` }],
    ...extra,
  });

  test("show only once every VM's T3 has them", () => {
    const capabilities = (reported: Record<string, ServerConfig>) => setup({ configs: reported }).hub.descriptor().capabilities as Wire;
    expect(capabilities({ vm1: withIssues, vm2: older })).not.toHaveProperty("issues");
    expect(capabilities({ vm1: withIssues, vm2: older })).not.toHaveProperty("issueLinkedThreads");
    expect(capabilities(configs)).toMatchObject({ issues: true, issueLinkedThreads: true });
  });

  test("are listed per primary VM and merged, each once, with projects no VM reads now as errors and hidden ones left out", async () => {
    // A fork on vm2 also lists its source's issue, and an older T3 there does not know which projects to leave out.
    const vm1 = fakeVm(() => list(1, [issue(1, "1", "2026-11-01T00:00:00Z", "2026-10-09T00:00:00Z")]));
    const vm2 = fakeVm(() =>
      list(2, [issue(2, "2", "2026-11-02T00:00:00Z", "2026-10-01T00:00:00Z"), { ...issue(1, "1", "2026-11-01T00:00:00Z"), projectId: "p2" }, issue(3, "3", "2026-11-03T00:00:00Z")], {
        trackers: [{ tracker: "github", host: "github.com", projectCount: 2, capabilities: {}, configured: false, detail: "Signed out." }],
      }),
    );
    const { rpc, store, woken } = setup({ awake: { vm1: vm1.backend, vm2: vm2.backend }, configs });
    // p1 has a second checkout on vm2, which must not read it too.
    store.addProjectVm("p1", "vm2");
    store.setCheckout("p1", "vm2", "/workspace/app1");
    const { sent, rpcClient } = client();
    await rpc.handle(rpcClient, request(1, "issues.list", { state: "open", limit: 20 }));
    expect(vm1.requests).toEqual([{ tag: "issues.list", payload: { state: "open", limit: 20, excludeProjectIds: ["p2", "p3", "p4"] } }]);
    expect(vm2.requests).toEqual([{ tag: "issues.list", payload: { state: "open", limit: 20, excludeProjectIds: ["p1", "p3", "p4"] } }]);
    const merged = valueOf(sent, 1);
    expect((merged.entries as Wire[]).map(({ projectId, key }) => [projectId, key])).toEqual([["p2", "2"], ["p1", "1"]]);
    expect(merged).toMatchObject({
      viewers: { "github.com": "octo" },
      trackers: [{ host: "github.com", projectCount: 3, configured: true, detail: null }],
      errors: [
        { projectId: "p3", projectTitle: "app3", message: "Its VM is asleep. Sending a message in one of its threads wakes it." },
        { projectId: "p4", projectTitle: "app4", message: "This project is not on a VM yet." },
      ],
      nextCursors: { "github.com acme/app1": "c1", "github.com acme/app2": "c2" },
      scopes: [{ scope: "acme/app1" }, { scope: "acme/app2" }],
    });

    await rpc.handle(rpcClient, request(2, "issues.list", { state: "open", sort: "created", excludeProjectIds: ["p3", "p4"] }));
    expect((valueOf(sent, 2).entries as Wire[]).map(({ key }) => key)).toEqual(["1", "2"]);
    expect(valueOf(sent, 2).errors).toEqual([]);
    expect(woken).toEqual([]);
  });

  test("a list of one project or scope is read by its VM alone, and a VM that fails it is an error", async () => {
    const vm1 = fakeVm(() => list(1, []));
    const vm2 = fakeVm(() => {
      throw new Error("gone");
    });
    const { rpc } = setup({ awake: { vm1: vm1.backend, vm2: vm2.backend }, configs });
    const { sent, rpcClient } = client();
    const { key: _, ...from } = ref(1);
    await rpc.handle(rpcClient, request(1, "issues.list", { state: "all", projectId: "p1" }));
    await rpc.handle(rpcClient, request(2, "issues.list", { state: "all", from }));
    expect(vm1.requests.map(({ payload }) => payload)).toEqual([{ state: "all", projectId: "p1" }, { state: "all", from }]);
    expect(vm2.requests).toEqual([]);
    expect(valueOf(sent, 2).errors).toEqual([]);
    await rpc.handle(rpcClient, request(3, "issues.list", { state: "all", projectId: "p2" }));
    expect(valueOf(sent, 3).errors).toEqual([{ projectId: "p2", projectTitle: "app2", message: "Its issues could not be read." }]);
  });

  test("the reads T3 makes on its own leave a sleeping VM alone, and the ones someone asks for wake it", async () => {
    const vm1 = fakeVm();
    const { rpc, woken } = setup({ asleep: { vm1: vm1.backend }, configs });
    const { sent, rpcClient } = client();
    // As the sidebar reads the state of every thread's linked issue.
    await rpc.handle(rpcClient, request(1, "issues.detail", ref(1)));
    await rpc.handle(rpcClient, request(2, "issues.candidates", ref(1)));
    expect(errorOf(sent, 1)).toEqual({ _tag: "IssueOperationError", operation: "detail", detail: "This VM is asleep. Sending a message wakes it." });
    expect([errorOf(sent, 2).operation, woken]).toEqual(["candidates", []]);

    for (const [id, tag, extra] of [[3, "issues.detail", { refresh: true }], [4, "issues.comments", { cursor: "c" }], [5, "issues.templates", {}]] as const) {
      await rpc.handle(rpcClient, request(id, tag, { ...ref(1), ...extra }));
      await Bun.sleep(0);
      expect(valueOf(sent, id)).toEqual({ from: tag });
    }
    expect(woken).toEqual(["vm1", "vm1", "vm1"]);
  });

  test("changes go to the VM of the project they name and no other, waking it, and are refused without one", async () => {
    const held: number[] = [];
    const vm1 = fakeVm((tag) => (held.push(leases()), { from: tag }));
    const vm2 = fakeVm();
    const { rpc, store, woken, leases } = setup({ awake: { vm2: vm2.backend }, asleep: { vm1: vm1.backend }, configs });
    store.addProjectVm("p1", "vm2");
    store.setCheckout("p1", "vm2", "/workspace/app1");
    const { sent, rpcClient } = client();
    const changes: [string, Wire][] = [
      ["issues.create", { title: "Broken", body: "See p2 at /workspace/app2", labels: [], assignees: [] }],
      ["issues.comment", { body: "Done" }],
      ["issues.updateComment", { commentId: "1", body: "Done" }],
      ["issues.deleteComment", { commentId: "1" }],
      ["issues.update", { title: "Fixed" }],
      ["issues.setState", { state: "Closed" }],
      ["issues.react", { content: "heart", reacted: true }],
    ];
    for (const [index, [tag, change]] of changes.entries()) {
      await rpc.handle(rpcClient, request(index, tag, { ...ref(1), ...change }));
      await Bun.sleep(0);
      expect([valueOf(sent, index), leases()]).toEqual([{ from: tag }, 0]);
    }
    // Held awake until T3 answered.
    expect(held).toEqual(changes.map(() => 1));
    expect(vm1.requests).toEqual(changes.map(([tag, change]) => ({ tag, payload: { ...ref(1), ...change } })));
    expect(woken).toEqual(changes.map(() => "vm1"));

    const { projectId: _, ...nameless } = ref(1);
    for (const [id, payload] of [[20, nameless], [21, { ...ref(1), projectId: "p9" }], [22, { ...ref(1), threadId: "t3" }]] as const) {
      await rpc.handle(rpcClient, request(id, "issues.comment", { ...payload, body: "Done" }));
      expect(errorOf(sent, id)).toMatchObject({ _tag: "IssueOperationError", operation: "comment" });
    }
    expect([vm1.requests.length, vm2.requests]).toEqual([changes.length, []]);
  });

  test("a VM whose T3 turns out not to have issues says so", async () => {
    const vm1 = fakeVm();
    const { rpc } = setup({ asleep: { vm1: vm1.backend }, configs: { vm1: older } });
    const { sent, rpcClient } = client();
    await rpc.handle(rpcClient, request(1, "issues.setState", { ...ref(1), state: "Closed" }));
    expect([errorOf(sent, 1).detail, vm1.requests]).toEqual(["This project's VM runs a T3 release without issues.", []]);
  });

  test("a link goes to the thread's VM whichever VM the issue is read on, and linked threads include a sleeping VM's", async () => {
    const link = { ...ref(1), url: "https://github.com/acme/app1/issues/7", displayKey: "#7", title: "Broken", source: "manual" };
    const row = (id: string, updatedAt: string, extra: Wire = {}) => ({ id, title: id, projectId: "p2", updatedAt, archivedAt: null, ...extra });
    const vm1 = fakeVm(() => ({ threads: [{ id: "t1", projectId: "p1", title: "t1", archivedAt: null, settled: false }] }));
    const vm2 = fakeVm();
    const { hub, store, rpc, woken } = setup({
      awake: { vm1: vm1.backend },
      asleep: { vm2: vm2.backend },
      configs,
      shells: {
        vm1: { threads: [row("t1", "2026-12-01T00:00:00.000Z")] },
        vm2: {
          threads: [
            row("t2", "2026-12-02T00:00:00.000Z", { issues: [{ ...link, scope: "Acme/App1" }] }),
            row("t2-side", "2026-12-03T00:00:00.000Z", { issues: [link], lineage: { sideChat: true } }),
            row("t2-other", "2026-12-03T00:00:00.000Z", { issues: [{ ...link, key: "8" }] }),
          ],
        },
      },
    });
    for (const id of ["t2-side", "t2-other"]) store.setThreadVm(id, "vm2");
    const { sent, rpcClient } = client();
    const { projectId: _, ...key } = ref(1);
    await rpc.handle(rpcClient, request(1, "issues.linkedThreads", key));
    expect((valueOf(sent, 1).threads as Wire[]).map(({ id }) => id)).toEqual(["t2", "t1"]);
    expect(woken).toEqual([]);

    // The same signal tells clients to read them again.
    await rpc.handle(rpcClient, request(2, "pullRequests.subscribeLinkedThreadRefreshes"));
    await rpc.handle(rpcClient, dispatch(3, { type: "thread.settle", threadId: "t2" }));
    expect(sent.filter((frame) => frame.requestId === 2).map((frame) => frame.values)).toEqual([[1]]);

    await rpc.handle(rpcClient, dispatch(4, { type: "thread.issue.link", threadId: "t2", ...link }));
    await Bun.sleep(0);
    expect(vm2.requests.at(-1)?.payload).toEqual({ commandId: "c4", type: "thread.issue.link", threadId: "t2", ...link });
    hub.close();
  });
});
