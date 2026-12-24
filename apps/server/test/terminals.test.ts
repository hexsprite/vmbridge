import { EventEmitter } from "node:events";
import { describe, expect, test } from "bun:test";
import { openDatabase } from "../src/bun/sqlite.ts";
import type { Fleet } from "../src/fleet.ts";
import { bridgeScopes, Hub } from "../src/gateway/hub.ts";
import { Rpc, type RpcClient } from "../src/gateway/rpc.ts";
import { Terminals } from "../src/gateway/terminals.ts";
import type { Wire } from "../src/gateway/types.ts";
import { Settings } from "../src/settings.ts";
import { Store } from "../src/store.ts";
import { Traffic } from "../src/traffic.ts";
import type { Backend } from "../src/vm/backend.ts";
import { testEncryption } from "./key.ts";

const traffic = new Traffic();
const unmeasured = { get: () => null, lastDisk: () => null };

/**
 * Two VMs with one project checked out on both, at different paths, and a thread on each: `t1` on vm1, `t2` on vm2.
 * The fleet wakes a VM only when the test resolves `wakes`.
 */
function setup(backends: Record<string, Backend | undefined>) {
  const store = new Store(openDatabase(":memory:"), testEncryption);
  for (const id of ["vm1", "vm2"]) store.insertVm({ id, provider: "instabox", name: id, size: "4x8", state: "ready", createdAt: 0 });
  store.insertProject({ id: "p1", url: "https://github.com/acme/app.git", branch: null, title: "app", createdAt: 0 });
  store.addProjectVm("p1", "vm1");
  store.addProjectVm("p1", "vm2");
  store.setCheckout("p1", "vm1", "/workspace/app");
  store.setCheckout("p1", "vm2", "/workspace/app-2");
  store.setThreadVm("t1", "vm1");
  store.setThreadVm("t2", "vm2");
  return start(store, backends);
}

function start(store: Store, backends: Record<string, Backend | undefined>) {
  const wakes: string[] = [];
  /** For each wake or join, what ends when the one who asked leaves. */
  const askers: (AbortSignal | undefined)[] = [];
  let wake = Promise.withResolvers<void>();
  const leases = new Map<string, number>();
  const touched: string[] = [];
  const keptAlive: string[] = [];
  const fleet = Object.assign(new EventEmitter(), {
    backend: (id: string) => backends[id],
    connected: () => Object.keys(backends).filter((id) => backends[id]),
    leaveMs: 5,
    join: () => undefined,
    ensure: async (id: string, signal?: AbortSignal) => {
      if (backends[id]) return backends[id];
      wakes.push(id);
      askers.push(signal);
      await wake.promise;
      return backends[id];
    },
    lease: (id: string) => {
      leases.set(id, (leases.get(id) ?? 0) + 1);
      let released = false;
      return () => {
        if (!released) leases.set(id, leases.get(id)! - 1);
        released = true;
      };
    },
    touch: (id: string) => touched.push(id),
    keepAlive: async (id: string) => void keptAlive.push(id),
  }) as unknown as Fleet;
  const hub = new Hub(store, new Settings(store.db), fleet, traffic, unmeasured);
  const rpc = new Rpc(hub, {} as never, {} as never, traffic, () => false, undefined, new Terminals(hub));
  const finishWake = () => {
    wake.resolve();
    wake = Promise.withResolvers();
  };
  return { store, fleet, hub, rpc, wakes, askers, finishWake, leases, touched, keptAlive };
}

function client() {
  const sent: Wire[] = [];
  const rpcClient: RpcClient = { clientId: "c1", cancels: new Map(), send: (frame) => sent.push(frame as Wire), open: () => true };
  return { sent, rpcClient };
}

/** A VM's T3 server as the RPC socket sees it: records requests, and lets the test answer them or drop the socket. */
function fakeVm() {
  const requests: { id: number; tag: string; payload: Wire; socket: number }[] = [];
  const handlers = new Map<number, (frame: Wire) => void>();
  const interrupted: number[] = [];
  const sockets: Backend[] = [];
  const disconnect = (socket: number) => {
    for (const [id, handler] of handlers) {
      if (requests[id]!.socket !== socket) continue;
      handlers.delete(id);
      handler({ _tag: "Exit", requestId: String(id), exit: { _tag: "Failure", cause: [{ _tag: "Die", defect: "The VM disconnected." }] } });
    }
  };
  function connect(): Backend {
    const socket = sockets.length;
    let open = true;
    const backend = {
      get open() {
        return open;
      },
      connectViewer: async () => connect(),
      close: async () => {
        open = false;
        disconnect(socket);
      },
      request: (tag: string, payload: Wire, handler: (frame: Wire) => void) => {
        if (!open) throw new Error("disconnected");
        const id = requests.length;
        requests.push({ id, tag, payload: JSON.parse(JSON.stringify(payload)), socket });
        handlers.set(id, handler);
        return () => {
          if (handlers.delete(id)) interrupted.push(id);
        };
      },
    } as unknown as Backend;
    sockets.push(backend);
    return backend;
  }
  const backend = connect();
  const sent = (tag: string) => requests.filter((request) => request.tag === tag);
  return {
    backend,
    requests,
    sockets,
    sent,
    interrupted,
    chunk: (tag: string, ...values: Wire[]) => handlers.get(sent(tag).at(-1)!.id)?.({ _tag: "Chunk", values }),
    exit: (tag: string, exit: Wire) => {
      const { id } = sent(tag).at(-1)!;
      const handler = handlers.get(id);
      handlers.delete(id);
      handler?.({ _tag: "Exit", requestId: String(id), exit });
    },
    /** The socket closes: every open request ends as `Backend` ends them. */
    disconnect: () => {
      for (const socket of sockets) void socket.close();
    },
  };
}

const request = (id: number, tag: string, payload: Wire) => ({ _tag: "Request", id, tag, payload });
const summary = (threadId: string, cwd: string, running = false): Wire => ({
  threadId,
  terminalId: "term-1",
  cwd,
  worktreePath: null,
  status: "running",
  pid: 10,
  exitCode: null,
  exitSignal: null,
  hasRunningSubprocess: running,
  label: running ? "npm" : null,
  updatedAt: "2026-12-12T00:00:00.000Z",
});
const values = (sent: Wire[]) => sent.filter((frame) => frame._tag === "Chunk").flatMap((frame) => frame.values as Wire[]);
const defects = (sent: Wire[]) =>
  sent.filter((frame) => (frame.exit as Wire | undefined)?._tag === "Failure").map((frame) => ((frame.exit as Wire).cause as Wire[])[0]!.defect);

describe("terminal RPC", () => {
  test("requests go to the thread's VM with client paths made the VM's, and answers come back with client paths", async () => {
    const vm1 = fakeVm();
    const vm2 = fakeVm();
    const { hub, rpc } = setup({ vm1: vm1.backend, vm2: vm2.backend });
    const { sent, rpcClient } = client();
    expect(bridgeScopes).toEqual(expect.arrayContaining(["terminal:read", "terminal:operate"]));

    await rpc.handle(
      rpcClient,
      request(1, "terminal.open", {
        threadId: "t2",
        terminalId: "term-1",
        cwd: "/projects/p1/app/src",
        worktreePath: "/vms/vm2/workspace/wt",
        env: { T3CODE_PROJECT_ROOT: "/projects/p1/app", T3CODE_WORKTREE_PATH: "/vms/vm2/workspace/wt", NOTE: "/projects/p1/app", cwd: "/projects/p1/app/src" },
        cols: 80,
        rows: 24,
      }),
    );
    expect(vm1.sent("terminal.open")).toEqual([]);
    expect(vm2.sent("terminal.open")[0]!.payload).toEqual({
      threadId: "t2",
      terminalId: "term-1",
      cwd: "/workspace/app-2/src",
      worktreePath: "/workspace/wt",
      // Only the variables T3 clients set to paths; the user's own are theirs.
      env: { T3CODE_PROJECT_ROOT: "/workspace/app-2", T3CODE_WORKTREE_PATH: "/workspace/wt", NOTE: "/projects/p1/app", cwd: "/projects/p1/app/src" },
      cols: 80,
      rows: 24,
    });
    vm2.exit("terminal.open", { _tag: "Success", value: { threadId: "t2", terminalId: "term-1", cwd: "/workspace/app-2/src", worktreePath: "/workspace/wt", status: "running", history: "$ " } });
    expect(sent.at(-1)).toEqual({
      _tag: "Exit",
      requestId: 1,
      exit: { _tag: "Success", value: { threadId: "t2", terminalId: "term-1", cwd: "/projects/p1/app/src", worktreePath: "/vms/vm2/workspace/wt", status: "running", history: "$ " } },
    });

    // Input goes as typed, even when it looks like a path.
    await rpc.handle(rpcClient, request(2, "terminal.write", { threadId: "t1", terminalId: "term-1", data: "cd /projects/p1/app\r" }));
    expect(vm1.sent("terminal.write")[0]!.payload).toEqual({ threadId: "t1", terminalId: "term-1", data: "cd /projects/p1/app\r" });
    vm1.exit("terminal.write", { _tag: "Success", value: null });
    expect(sent.at(-1)).toEqual({ _tag: "Exit", requestId: 2, exit: { _tag: "Success", value: null } });
    expect(rpcClient.cancels.size).toBe(0);
    hub.close();
  });

  test("a draft terminal keeps its input and close on the original VM after placement", async () => {
    const vm1 = fakeVm();
    const vm2 = fakeVm();
    const { hub, store, rpc } = setup({ vm1: vm1.backend, vm2: vm2.backend });
    const { rpcClient } = client();
    const draft = { threadId: "draft", terminalId: "term-1" };
    await rpc.handle(rpcClient, request(1, "terminal.open", { ...draft, cwd: "/vms/vm1/workspace/tmp" }));
    vm1.exit("terminal.open", { _tag: "Success", value: draft });
    store.setThreadVm("draft", "vm2");
    await rpc.handle(rpcClient, request(2, "terminal.write", { ...draft, data: "pwd" }));
    await rpc.handle(rpcClient, request(3, "terminal.close", draft));
    expect(vm1.sent("terminal.write")).toHaveLength(1);
    expect(vm1.sent("terminal.close")).toHaveLength(1);
    vm1.exit("terminal.close", { _tag: "Success", value: null });
    expect(hub.settings.get("terminalOwners")).toEqual([]);
    await rpc.handle(rpcClient, request(4, "terminal.open", { ...draft, cwd: "/vms/vm2/workspace/tmp" }));
    expect(vm2.sent("terminal.open")).toHaveLength(1);
    hub.close();
  });

  test("a restored draft waits for its sleeping host and never replays input or sends it to the placed VM", async () => {
    const original = fakeVm();
    const first = setup({ vm1: original.backend });
    const draft = { threadId: "draft", terminalId: "term-1" };
    await first.rpc.handle(client().rpcClient, request(1, "terminal.attach", { ...draft, cwd: "/projects/p1/app" }));
    original.chunk("terminal.attach", { type: "snapshot", snapshot: { sequence: 3, sessionGeneration: "a" } });
    first.store.setThreadVm("draft", "vm2");
    first.store.updateVm("vm1", { state: "sleeping" });
    first.hub.close();

    const placed = fakeVm();
    const backends: Record<string, Backend | undefined> = { vm2: placed.backend };
    const { hub, rpc, fleet, wakes, finishWake } = start(first.store, backends);
    const { sent, rpcClient } = client();
    const resume = { ...draft, resume: true, afterSequence: 3, sessionGeneration: "a" };
    await rpc.handle(rpcClient, request(1, "terminal.attach", resume));
    await rpc.handle(rpcClient, request(2, "terminal.observe", draft));
    expect(wakes).toEqual([]);
    await rpc.handle(rpcClient, request(3, "terminal.write", { ...draft, data: "lost" }));
    expect(defects(sent)).toEqual([expect.stringContaining("nothing was sent")]);
    expect(wakes).toEqual(["vm1"]);

    const back = fakeVm();
    backends.vm1 = back.backend;
    finishWake();
    fleet.emit("awake", "vm1");
    back.chunk("subscribeTerminalMetadata", { type: "snapshot", terminals: [], managerId: "new" });
    await Bun.sleep(0);
    expect(back.sent("terminal.attach")[0]?.payload).toEqual(resume);
    expect(back.sent("terminal.observe")).toHaveLength(1);
    expect(back.sent("terminal.write")).toHaveLength(0);
    await rpc.handle(rpcClient, request(4, "terminal.write", { ...draft, data: "fresh" }));
    expect(back.sent("terminal.write")).toMatchObject([{ socket: 1, payload: { data: "fresh" } }]);
    expect(placed.requests.map(({ tag }) => tag)).toEqual(["subscribeTerminalMetadata"]);
    back.chunk("terminal.attach", { ...draft, type: "closed" });
    hub.close();

    const next = start(first.store, { vm2: placed.backend });
    await next.rpc.handle(client().rpcClient, request(1, "terminal.open", { ...draft, cwd: "/projects/p1/app" }));
    expect(placed.sent("terminal.open")).toHaveLength(1);
    next.hub.close();
  });

  test("metadata confirms a draft independently of its launch and only its host can remove it after restart", async () => {
    const vm1 = fakeVm();
    const vm2 = fakeVm();
    const backends = { vm1: vm1.backend, vm2: vm2.backend };
    const first = setup(backends);
    const { rpcClient } = client();
    const draft = { threadId: "draft", terminalId: "term-1" };
    const launch = { ...draft, cwd: "/vms/vm1/workspace/app" };
    await first.rpc.handle(rpcClient, request(1, "terminal.open", launch));
    vm1.chunk("subscribeTerminalMetadata", { type: "snapshot", managerId: "old", terminals: [summary("draft", "/workspace/app")] });
    await first.rpc.handle(rpcClient, { _tag: "Interrupt", requestId: 1 });
    await first.rpc.handle(rpcClient, request(2, "terminal.open", { ...launch, terminalId: "pending" }));
    await first.rpc.handle(rpcClient, request(3, "terminal.open", { ...launch, terminalId: "failed" }));
    vm1.exit("terminal.open", { _tag: "Failure", cause: [] });
    first.store.setThreadVm("draft", "vm2");
    first.hub.close();

    const second = start(first.store, backends);
    const viewer = client();
    await second.rpc.handle(viewer.rpcClient, request(1, "subscribeTerminalMetadata", {}));
    vm2.chunk("subscribeTerminalMetadata", { type: "snapshot", managerId: "other", terminals: [summary("draft", "/workspace/app-2")] });
    vm2.chunk("subscribeTerminalMetadata", { type: "remove", ...draft });
    expect(values(viewer.sent).at(-1)?.terminals).toEqual([]);
    vm1.chunk("subscribeTerminalMetadata", { type: "snapshot", managerId: "new", terminals: [] });
    for (const [index, terminalId] of ["term-1", "pending", "failed"].entries()) {
      await second.rpc.handle(viewer.rpcClient, request(index + 2, "terminal.clear", { ...draft, terminalId }));
    }
    expect(vm1.sent("terminal.clear").map(({ payload }) => payload.terminalId)).toEqual(["term-1"]);
    expect(vm2.sent("terminal.clear").map(({ payload }) => payload.terminalId)).toEqual(["pending", "failed"]);
    vm1.chunk("subscribeTerminalMetadata", { type: "remove", ...draft });
    second.hub.close();

    const third = start(first.store, backends);
    await third.rpc.handle(client().rpcClient, request(1, "terminal.clear", draft));
    expect(vm2.sent("terminal.clear").at(-1)?.payload).toEqual(draft);
    third.hub.close();
  });

  test("startup drops missing and gone VMs, and the same manager can report a close missed during restart", async () => {
    const { hub, store } = setup({});
    const draft = { threadId: "draft", terminalId: "term-1", vmId: "vm1", managerId: "m1" };
    hub.settings.set("terminalOwners", [
      draft,
      { ...draft, terminalId: "gone", vmId: "vm2" },
      { ...draft, terminalId: "deleted", vmId: "missing" },
    ]);
    store.updateVm("vm2", { state: "gone" });
    hub.close();

    const vm1 = fakeVm();
    const next = start(store, { vm1: vm1.backend });
    expect(next.hub.settings.get("terminalOwners")).toEqual([draft]);
    vm1.chunk("subscribeTerminalMetadata", { type: "snapshot", managerId: "m1", terminals: [] });
    expect(next.hub.settings.get("terminalOwners")).toEqual([]);
    next.hub.close();
  });

  test("one viewer per socket and VM owns its resizes, query replies and split writes across overlapping attaches", async () => {
    const vm = fakeVm();
    const { hub, rpc } = setup({ vm1: vm.backend });
    // Two tabs of the same device, with separate cancellation maps but the same clientId.
    const a = client().rpcClient;
    const b = client().rpcClient;
    const terminal = { threadId: "t1", terminalId: "term-1" };
    const attach = { ...terminal, cwd: "/projects/p1/app", cols: 100, rows: 30 };
    await Promise.all([rpc.handle(a, request(1, "terminal.attach", attach)), rpc.handle({ ...a }, request(2, "terminal.attach", attach))]);
    await rpc.handle(b, request(1, "terminal.attach", { ...attach, cols: 60, rows: 45 }));
    await rpc.handle(client().rpcClient, request(1, "terminal.observe", terminal));
    expect(vm.sent("terminal.attach").map((entry) => entry.socket)).toEqual([1, 1, 2]);
    expect(vm.sent("terminal.observe")[0]!.socket).toBe(0);
    await rpc.handle({ ...a }, request(3, "terminal.resize", { ...terminal, cols: 123, rows: 40 }));
    expect(vm.sent("terminal.resize")[0]!.socket).toBe(1);

    const reply = { ...terminal, data: "\x1b[1;1R", reply: true };
    const paste = { ...terminal, data: "\x1b[200~cd /projects/p1/app", bracketedPaste: "start", expectedPid: 123 };
    const binary = { ...terminal, data: "\x00\xff", binary: true };
    await rpc.handle({ ...a }, request(4, "terminal.write", reply));
    await rpc.handle(b, request(2, "terminal.write", reply));
    await rpc.handle(b, request(3, "terminal.write", paste));
    await rpc.handle(a, request(5, "terminal.write", binary));
    expect(vm.sent("terminal.write").map(({ socket, payload }) => [socket, payload])).toEqual([
      [1, reply],
      [2, reply],
      [2, paste],
      [1, binary],
    ]);

    await rpc.handle(a, { _tag: "Interrupt", requestId: 1 });
    expect(vm.sockets[1]!.open).toBe(true);
    await rpc.handle(a, { _tag: "Interrupt", requestId: 2 });
    expect(vm.sockets[1]!.open).toBe(false);
    expect(vm.sockets[2]!.open).toBe(true);
    hub.close();
  });

  test("a dropped viewer resumes its current grid and cursor without replaying any in-flight input", async () => {
    const vm = fakeVm();
    const { hub, rpc } = setup({ vm1: vm.backend });
    const { sent, rpcClient } = client();
    const terminal = { threadId: "t1", terminalId: "term-1" };
    const attach = { ...terminal, cwd: "/projects/p1/app", cols: 100, rows: 30 };
    await rpc.handle(rpcClient, request(1, "terminal.attach", attach));
    vm.chunk("terminal.attach", { type: "snapshot", snapshot: { sessionGeneration: "a", sequence: 3 } });
    const size = { cols: 77, rows: 32 };
    await rpc.handle(rpcClient, request(2, "terminal.resize", { ...terminal, ...size }));
    vm.exit("terminal.resize", { _tag: "Success", value: null });
    vm.chunk("terminal.attach", { type: "activity", cols: 40, rows: 22, sequence: 4 });
    await rpc.handle(rpcClient, request(3, "terminal.write", { ...terminal, plainWrite: "start", expectedPid: 123, data: "echo " }));
    void vm.sockets[1]!.close();
    await rpc.handle(rpcClient, request(4, "terminal.write", { ...terminal, data: "lost" }));
    await Bun.sleep(0);
    expect(defects(sent)).toHaveLength(2);
    expect(vm.sent("terminal.attach").at(-1)).toMatchObject({
      socket: 2,
      payload: { ...attach, ...size, cwd: "/workspace/app", sessionGeneration: "a", afterSequence: 4, resume: true },
    });
    expect(vm.sent("terminal.write")).toHaveLength(1);
    vm.chunk("terminal.attach", { ...terminal, type: "closed" });
    expect(rpcClient.cancels.size).toBe(0);
    expect(vm.sockets[2]!.open).toBe(false);
    hub.close();
  });

  test("after restart close all waits for each distinct host and only forgets successful closes", async () => {
    const vm1 = fakeVm();
    const vm2 = fakeVm();
    const backends = { vm1: vm1.backend, vm2: vm2.backend };
    const first = setup(backends);
    const opener = client();
    const draft = { threadId: "draft", terminalId: "term-1" };
    for (const [terminalId, vmId, vm] of [["term-1", "vm1", vm1], ["term-2", "vm1", vm1], ["term-3", "vm2", vm2]] as const) {
      await first.rpc.handle(opener.rpcClient, request(1, "terminal.open", { ...draft, terminalId, cwd: `/vms/${vmId}/workspace/tmp` }));
      vm.exit("terminal.open", { _tag: "Success", value: { ...draft, terminalId } });
    }
    first.store.setThreadVm("draft", "vm2");
    first.hub.close();

    const { hub, rpc, leases } = start(first.store, backends);
    const { sent, rpcClient } = client();
    const close = { threadId: "draft", deleteHistory: true };
    await rpc.handle(rpcClient, request(2, "terminal.close", close));
    for (const vm of [vm1, vm2]) expect(vm.sent("terminal.close").map((entry) => entry.payload)).toEqual([close]);
    const failure = { _tag: "Failure", cause: [{ _tag: "Die", defect: "busy" }] };
    vm1.exit("terminal.close", failure);
    expect(sent).toHaveLength(0);
    vm2.exit("terminal.close", { _tag: "Success", value: null });
    expect(sent).toEqual([{ _tag: "Exit", requestId: 2, exit: failure }]);
    expect(hub.settings.get("terminalOwners").map(({ terminalId }) => terminalId)).toEqual(["term-1", "term-2"]);
    expect([...leases.values()]).toEqual([0, 0]);
    await rpc.handle(rpcClient, request(3, "terminal.write", { ...draft, data: "pwd" }));
    expect(vm1.sent("terminal.write")).toHaveLength(1);
    await rpc.handle(rpcClient, request(4, "terminal.close", close));
    vm2.exit("terminal.close", { _tag: "Success", value: null });
    vm1.exit("terminal.close", { _tag: "Success", value: null });
    expect(sent.at(-1)).toEqual({ _tag: "Exit", requestId: 4, exit: { _tag: "Success", value: null } });
    expect(hub.settings.get("terminalOwners")).toEqual([]);
    await rpc.handle(rpcClient, request(5, "terminal.open", { ...draft, cwd: "/projects/p1/app" }));
    expect(vm2.sent("terminal.open").at(-1)?.payload.terminalId).toBe("term-1");
    hub.close();
  });

  test("interrupting close all stops connected hosts and releases sleeping hosts without sending on wake", async () => {
    const vm1 = fakeVm();
    const vm2 = fakeVm();
    const backends: Record<string, Backend | undefined> = { vm1: vm1.backend };
    const { hub, store, rpc, leases, finishWake } = setup(backends);
    const { sent, rpcClient } = client();
    const draft = { threadId: "draft", terminalId: "term-1" };
    await rpc.handle(rpcClient, request(1, "terminal.open", { ...draft, cwd: "/vms/vm1/workspace/tmp" }));
    vm1.exit("terminal.open", { _tag: "Success", value: draft });
    store.setThreadVm("draft", "vm2");
    const closing = rpc.handle(rpcClient, request(2, "terminal.close", { threadId: "draft" }));
    await Bun.sleep(0);
    await rpc.handle(rpcClient, { _tag: "Interrupt", requestId: 2 });
    expect(vm1.interrupted).toContain(vm1.sent("terminal.close")[0]!.id);
    expect([...leases.values()]).toEqual([0, 0]);
    backends.vm2 = vm2.backend;
    finishWake();
    await closing;
    expect(vm2.sent("terminal.close")).toHaveLength(0);
    expect(sent).toHaveLength(1);
    hub.close();
  });

  test("failed draft attaches release their reservation, and VM removal drops sleeping metadata and streams", async () => {
    const vm1 = fakeVm();
    const vm2 = fakeVm();
    const backends: Record<string, Backend | undefined> = { vm1: vm1.backend, vm2: vm2.backend };
    const { hub, store, rpc, fleet } = setup(backends);
    const { sent, rpcClient } = client();
    const draft = { threadId: "draft", terminalId: "term-1" };
    await rpc.handle(rpcClient, request(1, "terminal.attach", { ...draft, cwd: "/vms/vm1/workspace/tmp" }));
    vm1.exit("terminal.attach", { _tag: "Failure", cause: [{ _tag: "Die", defect: "missing cwd" }] });
    await rpc.handle(rpcClient, request(2, "terminal.attach", { ...draft, cwd: "/vms/vm2/workspace/tmp" }));
    vm2.chunk("terminal.attach", { type: "snapshot", snapshot: { sequence: 1 } });
    await rpc.handle(rpcClient, request(3, "subscribeTerminalMetadata", {}));
    vm2.chunk("subscribeTerminalMetadata", { type: "snapshot", managerId: "m2", terminals: [summary("draft", "/workspace/tmp")] });
    store.setThreadVm("draft", "vm1");
    backends.vm2 = undefined;
    vm2.disconnect();
    fleet.emit("offline", "vm2");
    expect(rpcClient.cancels.has("2")).toBe(true);
    store.updateVm("vm2", { state: "gone" });
    fleet.emit("offline", "vm2");
    expect(hub.settings.get("terminalOwners")).toEqual([]);
    expect(values(sent).at(-1)).toEqual({ ...draft, type: "remove" });
    expect(sent.at(-1)).toEqual({ _tag: "Exit", requestId: 2, exit: { _tag: "Success" } });
    await rpc.handle(rpcClient, request(4, "terminal.open", { ...draft, cwd: "/projects/p1/app" }));
    expect(vm1.sent("terminal.open")).toHaveLength(1);
    hub.close();
  });

  test("a first attach holds its VM only until output or cancellation", async () => {
    const vm = fakeVm();
    const { hub, leases, rpc } = setup({ vm1: vm.backend });
    const { rpcClient } = client();
    const attach = { threadId: "t1", terminalId: "term-1", cwd: "/projects/p1/app" };
    await rpc.handle(rpcClient, request(1, "terminal.attach", attach));
    expect(leases.get("vm1")).toBe(1);
    vm.chunk("terminal.attach", { type: "snapshot", snapshot: { sequence: 1 } });
    expect(leases.get("vm1")).toBe(0);
    await rpc.handle(rpcClient, request(2, "terminal.attach", { ...attach, terminalId: "term-2" }));
    expect(leases.get("vm1")).toBe(1);
    await rpc.handle(rpcClient, { _tag: "Interrupt", requestId: 2 });
    expect(leases.get("vm1")).toBe(0);
    hub.close();
  });

  test("metadata merges every awake VM, keeps each to its own threads, and changes managerId as VMs come and go", async () => {
    const vm1 = fakeVm();
    const vm2 = fakeVm();
    const backends: Record<string, Backend | undefined> = { vm1: vm1.backend };
    const { fleet, hub, rpc } = setup(backends);
    const { sent, rpcClient } = client();
    await rpc.handle(rpcClient, request(1, "subscribeTerminalMetadata", {}));
    expect(values(sent)).toEqual([{ type: "snapshot", terminals: [], managerId: "vmbridge/" }]);

    // vm1 cannot list or change a terminal of vm2's thread.
    vm1.chunk("subscribeTerminalMetadata", { type: "snapshot", terminals: [summary("t1", "/workspace/app"), summary("t2", "/workspace/app")], managerId: "m1" });
    vm1.chunk("subscribeTerminalMetadata", { type: "upsert", terminal: summary("t2", "/workspace/app", true) });
    vm1.chunk("subscribeTerminalMetadata", { type: "upsert", terminal: summary("t1", "/workspace/app/src", true) });
    vm1.chunk("subscribeTerminalMetadata", { type: "remove", threadId: "t2", terminalId: "term-1" });

    backends.vm2 = vm2.backend;
    fleet.emit("awake", "vm2");
    vm2.chunk("subscribeTerminalMetadata", { type: "snapshot", terminals: [summary("t2", "/workspace/app-2")], managerId: "m2" });
    backends.vm2 = undefined;
    vm2.disconnect();
    fleet.emit("offline", "vm2");

    const events = values(sent).slice(1);
    expect(events.map((event) => [event.type, ...((event.terminals ?? [event.terminal ?? event]) as Wire[]).map((terminal) => `${terminal.threadId} ${terminal.cwd}`)])).toEqual([
      ["snapshot", "t1 /projects/p1/app"],
      ["upsert", "t1 /projects/p1/app/src"],
      ["snapshot", "t1 /projects/p1/app/src", "t2 /projects/p1/app"],
      ["snapshot", "t1 /projects/p1/app/src"],
    ]);
    // Each new list has a new ID, so T3 clients keep the tabs of terminals missing from it.
    const ids = events.filter((event) => event.type === "snapshot").map((event) => event.managerId);
    expect(ids).toEqual(["vmbridge/vm1:m1", "vmbridge/vm1:m1,vm2:m2", "vmbridge/vm1:m1"]);

    rpcClient.cancels.get("1")!();
    vm1.chunk("subscribeTerminalMetadata", { type: "upsert", terminal: summary("t1", "/workspace/app") });
    expect(values(sent).length).toBe(5);
    hub.close();
  });

  test("an attach outlives its VM's sleep, then resumes from the client's last output once the VM is back", async () => {
    const vm1 = fakeVm();
    const backends: Record<string, Backend | undefined> = { vm1: vm1.backend };
    const { fleet, hub, rpc, wakes } = setup(backends);
    const { sent, rpcClient } = client();
    const attach = { threadId: "t1", terminalId: "term-1", cwd: "/projects/p1/app", cols: 80, rows: 24, maxHistoryBytes: 1000, supportsSnapshotSequenceState: true };
    await rpc.handle(rpcClient, request(7, "terminal.attach", attach));
    expect(vm1.sent("terminal.attach")[0]!.payload).toEqual({ ...attach, cwd: "/workspace/app" });

    vm1.chunk("terminal.attach", { type: "snapshot", threadId: "t1", terminalId: "term-1", snapshot: { cwd: "/workspace/app", history: "$ ", sessionGeneration: "m1:1", sequence: 5 } });
    vm1.chunk("terminal.attach", { type: "output", threadId: "t1", terminalId: "term-1", data: "a", sequence: 6 }, { type: "output", threadId: "t1", terminalId: "term-1", data: "b", sequence: 7 });
    expect(values(sent).map((event) => event.type)).toEqual(["snapshot", "output", "output"]);
    expect((values(sent)[0]!.snapshot as Wire).cwd).toBe("/projects/p1/app");

    // The VM sleeps: its stream ends, the client's does not, and nothing wakes the VM again.
    backends.vm1 = undefined;
    vm1.disconnect();
    expect(sent.filter((frame) => frame._tag === "Exit")).toEqual([]);
    expect(wakes).toEqual([]);

    const back = fakeVm();
    backends.vm1 = back.backend;
    fleet.emit("awake", "vm1");
    await Bun.sleep(0);
    expect(back.sent("terminal.attach")[0]!.payload).toEqual({ ...attach, cwd: "/workspace/app", resume: true, sessionGeneration: "m1:1", afterSequence: 7 });

    // After a clear, the client holds no cursor, and the next resume asks for the whole session.
    back.chunk("terminal.attach", { type: "cleared", threadId: "t1", terminalId: "term-1" });
    backends.vm1 = undefined;
    back.disconnect();
    const again = fakeVm();
    backends.vm1 = again.backend;
    fleet.emit("awake", "vm1");
    await Bun.sleep(0);
    expect(again.sent("terminal.attach")[0]!.payload).toEqual({ ...attach, cwd: "/workspace/app", resume: true });

    // T3 ending the stream itself ends the client's.
    again.exit("terminal.attach", { _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "TerminalCwdNotFoundError", cwd: "/workspace/app" } }] });
    expect(sent.at(-1)).toEqual({ _tag: "Exit", requestId: 7, exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "TerminalCwdNotFoundError", cwd: "/projects/p1/app" } }] } });
    expect(rpcClient.cancels.size).toBe(0);
    hub.close();
  });

  test("resuming and observing wait for a sleeping VM, opening wakes it, and an interrupt during the wake sends nothing", async () => {
    const vm1 = fakeVm();
    const backends: Record<string, Backend | undefined> = {};
    const { fleet, hub, rpc, wakes, finishWake, leases } = setup(backends);
    const { sent, rpcClient } = client();
    await rpc.handle(rpcClient, request(1, "terminal.observe", { threadId: "t1", terminalId: "term-1" }));
    await rpc.handle(rpcClient, request(2, "terminal.attach", { threadId: "t1", terminalId: "term-1", cwd: "/projects/p1/app", resume: true }));
    expect(wakes).toEqual([]);

    const opening = rpc.handle(rpcClient, request(3, "terminal.open", { threadId: "t1", terminalId: "term-2", cwd: "/projects/p1/app" }));
    await Bun.sleep(0);
    expect(wakes).toEqual(["vm1"]);
    expect(leases.get("vm1")).toBe(1);
    await rpc.handle(rpcClient, { _tag: "Interrupt", requestId: "3" });
    expect(leases.get("vm1")).toBe(0);

    backends.vm1 = vm1.backend;
    finishWake();
    await opening;
    fleet.emit("awake", "vm1");
    await Bun.sleep(0);
    expect(vm1.requests.map((request) => request.tag).sort()).toEqual(["subscribeTerminalMetadata", "terminal.attach", "terminal.observe"]);
    expect(sent).toEqual([]);
    hub.close();
  });

  test("a sleeping VM can resume a terminal stream, but a deleted VM ends it", async () => {
    const { store, fleet, hub, rpc } = setup({});
    const { sent, rpcClient } = client();
    await rpc.handle(rpcClient, request(1, "terminal.observe", { threadId: "t1", terminalId: "term-1" }));
    store.updateVm("vm1", { state: "sleeping" });
    fleet.emit("offline", "vm1");
    expect(sent).toEqual([]);
    store.deleteVm("vm1");
    fleet.emit("offline", "vm1");
    expect(sent).toEqual([{ _tag: "Exit", requestId: 1, exit: { _tag: "Success" } }]);
    expect(rpcClient.cancels.size).toBe(0);
    hub.close();
  });

  test("input to a VM that is not connected fails at once, starts waking a sleeping VM, and is never sent later", async () => {
    const vm1 = fakeVm();
    const backends: Record<string, Backend | undefined> = {};
    const { store, fleet, hub, rpc, wakes, finishWake } = setup(backends);
    store.updateVm("vm1", { state: "sleeping" });
    const { sent, rpcClient } = client();
    await rpc.handle(rpcClient, request(1, "terminal.resize", { threadId: "t1", terminalId: "term-1", cols: 100, rows: 30 }));
    expect(wakes).toEqual([]);
    await rpc.handle(rpcClient, request(2, "terminal.write", { threadId: "t1", terminalId: "term-1", data: "ls\r" }));
    expect(wakes).toEqual(["vm1"]);
    expect(defects(sent)).toEqual([
      "This terminal's VM is not connected, so nothing was sent. Try again once the terminal is back.",
      "This terminal's VM is not connected, so nothing was sent. Try again once the terminal is back.",
    ]);

    backends.vm1 = vm1.backend;
    finishWake();
    fleet.emit("awake", "vm1");
    await Bun.sleep(0);
    expect(vm1.requests.map((request) => request.tag)).toEqual(["subscribeTerminalMetadata"]);
    hub.close();
  });

  test("a VM stays awake while a command runs in one of its terminals, and is idle from when it ends", async () => {
    const vm1 = fakeVm();
    const backends: Record<string, Backend | undefined> = { vm1: vm1.backend };
    const { fleet, hub, leases, touched, keptAlive } = setup(backends);
    // Another VM's thread does not hold vm1.
    vm1.chunk("subscribeTerminalMetadata", { type: "snapshot", terminals: [summary("t1", "/workspace/app"), summary("t2", "/workspace/app", true)], managerId: "m1" });
    expect(leases.get("vm1") ?? 0).toBe(0);

    vm1.chunk("subscribeTerminalMetadata", { type: "upsert", terminal: summary("t1", "/workspace/app", true) });
    expect(leases.get("vm1")).toBe(1);
    expect(keptAlive).toEqual(["vm1"]);
    vm1.chunk("subscribeTerminalMetadata", { type: "upsert", terminal: summary("t1", "/workspace/app", true) });
    expect(leases.get("vm1")).toBe(1);

    vm1.chunk("subscribeTerminalMetadata", { type: "upsert", terminal: summary("t1", "/workspace/app") });
    expect(leases.get("vm1")).toBe(0);
    expect(touched).toEqual(["vm1"]);

    // A VM that disconnects lets go too.
    vm1.chunk("subscribeTerminalMetadata", { type: "upsert", terminal: summary("t1", "/workspace/app", true) });
    expect(leases.get("vm1")).toBe(1);
    backends.vm1 = undefined;
    vm1.disconnect();
    fleet.emit("offline", "vm1");
    expect(leases.get("vm1")).toBe(0);
    hub.close();
  });

  test("Claude Code open in vb's terminal does not hold its VM, and only what a person types counts as activity", async () => {
    const vm1 = fakeVm();
    const backends: Record<string, Backend | undefined> = { vm1: vm1.backend };
    const { store, hub, rpc, leases, touched, wakes } = setup(backends);
    const { rpcClient } = client();
    const claude = { threadId: "vmbridge-claude-p1-ab12cd34", terminalId: "claude" };
    await rpc.handle(rpcClient, request(1, "terminal.attach", { ...claude, cwd: "/vms/vm1/workspace/app" }));
    await Bun.sleep(0);
    vm1.chunk("terminal.attach", { type: "snapshot", snapshot: { ...claude, cwd: "/workspace/app", status: "running", pid: 10, history: "" } });
    const running = { ...summary("t1", "/workspace/app", true), ...claude };
    vm1.chunk("subscribeTerminalMetadata", { type: "snapshot", terminals: [running], managerId: "m1" });
    expect(leases.get("vm1")).toBe(0);
    // An ordinary terminal beside it still does.
    vm1.chunk("subscribeTerminalMetadata", { type: "upsert", terminal: summary("t1", "/workspace/app", true) });
    expect(leases.get("vm1")).toBe(1);
    vm1.chunk("subscribeTerminalMetadata", { type: "upsert", terminal: summary("t1", "/workspace/app") });
    expect(leases.get("vm1")).toBe(0);
    touched.length = 0;

    const write = (id: number, data: string) => rpc.handle(rpcClient, request(id, "terminal.write", { ...claude, data }));
    // The pointer moved, a drag, and the window lost focus.
    for (const [index, data] of ["\x1b[<35;10;4M", "\x1b[<32;1;1M\x1b[<32;2;1M", "\x1b[O"].entries()) await write(2 + index, data);
    expect(vm1.sent("terminal.write")).toHaveLength(3);
    expect(touched).toEqual([]);
    await write(5, "a");
    expect(touched).toEqual(["vm1"]);

    store.updateVm("vm1", { state: "sleeping" });
    backends.vm1 = undefined;
    await write(6, "\x1b[I");
    expect(wakes).toEqual([]);
    // Neither do the answers of the terminal itself, nor the keys that quit.
    for (const [index, data] of ["\x1b[?62;22c", "\x03", "\x1b[99;5u", "\x04", "\x1b[100;5u"].entries()) await write(10 + index, data);
    expect(wakes).toEqual([]);
    // A click is something a person did.
    await write(7, "\x1b[<0;10;4M");
    expect(wakes).toEqual(["vm1"]);
    hub.close();
  });

  test("what Claude Code draws shows on the map as traffic of its device and VM, and an ordinary terminal's output does not", async () => {
    const vm1 = fakeVm();
    const { hub, rpc } = setup({ vm1: vm1.backend });
    const { rpcClient } = client();
    const from = traffic.recent.at(-1)?.id ?? 0;
    const sessions = () => traffic.recent.filter((event) => event.id > from && event.operation !== "terminal.attach");
    await rpc.handle(rpcClient, request(1, "terminal.attach", { threadId: "t1", terminalId: "term-1", cwd: "/vms/vm1/workspace/app" }));
    await Bun.sleep(0);
    vm1.chunk("terminal.attach", { type: "output", data: "x", sequence: 1 });
    expect(sessions()).toEqual([]);
    await rpc.handle(rpcClient, request(2, "terminal.attach", { threadId: "vmbridge-claude-p1-ab12cd34", terminalId: "claude", cwd: "/vms/vm1/workspace/app" }));
    await Bun.sleep(0);
    vm1.chunk("terminal.attach", { type: "output", data: "secret", sequence: 1 });
    vm1.chunk("terminal.attach", { type: "output", data: "secret", sequence: 2 });
    expect(sessions()).toEqual([{ id: expect.any(Number), at: expect.any(Number), kind: "rpc", operation: "Claude Code session", clientId: rpcClient.clientId, vmId: "vm1", status: "ok" }]);
    hub.close();
  });

  test("a VM woken from Claude Code's terminal is needed until that terminal is gone, and closing it wakes nothing", async () => {
    const vm1 = fakeVm();
    const backends: Record<string, Backend | undefined> = { vm1: vm1.backend };
    const { store, hub, rpc, askers, wakes } = setup(backends);
    const { rpcClient, sent } = client();
    const claude = { threadId: "vmbridge-claude-p1-ab12cd34", terminalId: "claude" };
    await rpc.handle(rpcClient, request(1, "terminal.attach", { ...claude, cwd: "/vms/vm1/workspace/app" }));
    await Bun.sleep(0);
    vm1.chunk("terminal.attach", { type: "snapshot", snapshot: { ...claude, cwd: "/workspace/app", status: "running", pid: 10, history: "" } });
    store.updateVm("vm1", { state: "sleeping" });
    backends.vm1 = undefined;
    vm1.disconnect();
    hub.fleet.emit("offline", "vm1");

    // What `vb` sends for keys it holds back, so it counts as typed.
    await rpc.handle(rpcClient, request(2, "terminal.write", { ...claude, data: "" }));
    expect(wakes).toEqual(["vm1"]);
    const [signal] = askers;
    expect(signal?.aborted).toBe(false);
    await rpc.handle(rpcClient, request(3, "terminal.close", { ...claude, deleteHistory: true }));
    expect(sent.findLast((frame) => frame.requestId === 3)?.exit).toMatchObject({ _tag: "Success" });
    expect(wakes).toEqual(["vm1"]);

    for (const cancel of [...rpcClient.cancels.values()]) cancel();
    // A dropped connection comes back within seconds.
    expect(signal?.aborted).toBe(false);
    await Bun.sleep(20);
    expect(signal?.aborted).toBe(true);
    hub.close();
  });
});
